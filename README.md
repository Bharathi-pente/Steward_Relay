# Steward Relay

**One file. This is the whole plan** — architecture, data model, contracts, security, runtime, deployment, UI and phases. Nothing here points at another document.

**What it is:** our own multi-channel integration platform. Steward owns users, customers and the UI. **Steward Relay** owns provider credentials, tenancy mapping, normalization, publishing, inbox, analytics and reliability. Relay is the only thing that ever talks to a platform.

**Stack:** Next.js 15 (App Router) for UI + REST API + docs · a dedicated ingress app · a long-running Node worker for queues · Postgres · Redis · S3-compatible object storage.

**Naming:** product `Steward Relay` · package `steward-relay` · subdomain `relay.steward.ai`.

**Status:** implementation in progress — P0–P2 (foundation, tenancy, Telegram, inbox) plus LinkedIn and iMessage connectors.

---

## Contents

1. The one-sentence model
2. Who owns what
3. Architecture and processes
4. The tenancy spine
5. Data model
6. The adapter contract
7. Pipelines (inbox · publishing · media · analytics)
8. Idempotency — three layers
9. Failure semantics
10. API surface
11. Security
12. Runtime, queues and schedules
13. UI
14. Docs
15. Phases
16. Decisions
17. Deliberate non-goals
18. Verification

---

## 1. The one-sentence model

**Steward sends by API call and receives by webhook; Relay is the only thing that talks to a platform in either direction.**

```
Steward ——— POST /api/v1/… ———▶ Relay ——— adapter ———▶ Telegram · Slack · WhatsApp
Steward ◀—— signed RelayEvent — Relay ◀—— webhook ——— Telegram · Slack · WhatsApp
```

Two corrections worth stating because they are the most common misreading:

- **Steward does not send messages by webhook.** It calls Relay's API. There is no route Relay POSTs a message to.
- **Steward never calls a platform.** Relay's adapters do, using credentials Steward never sees.

And one nuance: Steward's *own* send does not come back to it as an "inbound message" event. The `201` already said *accepted*; later `message.status_changed` events carry delivery truth. Treating your own outbound as inbound is how reply loops start.

---

## 2. Who owns what

| Thing | Steward | Relay | Platform |
|---|---|---|---|
| End-customer record | **Owns** | Mirrors as a profile (`externalId`) | — |
| Channel account | Requests a connect | **Owns** credential + health | Issues the token |
| Conversation list | Renders it | **Owns** the copy it serves | Source of truth |
| Message content | Composes, displays | **Owns** the stored copy | Delivers it |
| Post | Composes, schedules | **Owns** fan-out + per-leg status | Publishes it |
| Delivery status | Displays | **Translates** provider events | Reports it |
| Metrics | Displays | **Owns** the cached copy | Reports them slowly |

**Rule:** Steward reads Relay, never a platform. If Steward ever calls a platform directly, the middle layer has been bypassed and credentials have leaked upward.

---

## 3. Architecture and processes

**Three deployables**, one shared core. Ingress is deliberately separate: a slow render, a deploy or an analytics query must never eat the webhook acknowledgement budget.

```
Steward UI + API (Next.js)          Ingress (verify-only)        Worker (Node)
  /inbox /publish /analytics          raw body                      queue consumers
  /docs (fumadocs + OpenAPI)          signature check               cron: analytics·backfill·health
  /api/v1/**                          insert event                  publish dispatch · event apply
  /api/webhooks/{provider}            enqueue → 2xx                 outbound event delivery
        │                                   │                              │
        └───────────────────┬───────────────┴──────────────────────────────┘
                            │
                  ┌─────────┴──────────────────────────┐
                  │  packages/core                     │
                  │  db · config · services · jobs     │
                  │  packages/adapters/{telegram,      │
                  │  slack, whatsapp}                  │
                  └─────────┬──────────────────────────┘
                            │
              Postgres · Redis (queues) · S3 (media)
                            │
        Telegram Bot API · Slack Web API · WhatsApp Cloud API
```

| Process | Role | Scale lever |
|---|---|---|
| **web** | UI, `/api/v1`, docs. Writes intent and small reads only | Replicas behind a load balancer |
| **ingress** | Verify → insert → enqueue → `2xx`. Nothing else | Replicas; stateless |
| **apply-worker** | Provider events → domain writes. Sole writer of inbox tables | Queue depth |
| **dispatch-worker** | Publish legs, sends, retries, velocity | Queue depth; concurrency per account |
| **sync-worker** | Backfill, analytics, health | Cron-scheduled, capped |
| **fanout-worker** | Outbound delivery, DLQ replay | Queue depth |
| **housekeeping** | Prune payloads, expire keys, media sweep, partitions | Cron |

### Repo layout

```
steward-relay/
  package.json                 # npm workspaces: apps/*, packages/*
  docker-compose.yml           # postgres · redis · minio
  .env.example
  packages/core/
    src/config.ts              # zod-validated env, fails at boot
    src/db/schema.ts           # Drizzle tables (§5)
    src/db/client.ts           # pooled, globalThis singleton
    src/db/migrations/
    src/services/              # framework-free domain logic
      customers.ts channels.ts inbox.ts publishing.ts analytics.ts
      webhook-apply.ts usage.ts
    src/jobs/queue.ts          # BullMQ wrapper
    src/security/hmac.ts       # timingSafeEqual per scheme
    src/security/idempotency.ts
    src/security/vault.ts      # KMS envelope encryption
    src/events/normalize.ts    # RelayEvent envelope
    src/openapi/registry.ts    # zod → OpenAPI 3.1
    src/schemas/*.ts           # zod, also drives docs
  packages/adapters/
    src/types.ts               # PlatformAdapter (§6)
    src/registry.ts
    src/telegram/  src/slack/  src/whatsapp/
      index.ts connect.ts inbox.ts publish.ts webhook.ts fixture.test.ts
  apps/web/
    app/(auth)/login/page.tsx
    app/(app)/inbox/** publish/** analytics/** channels/** customers/**
    app/docs/[[...slug]]/page.tsx
    app/api/v1/**/route.ts
    lib/api-handler.ts         # auth + tenant + zod + envelope + idempotency
  apps/ingress/src/index.ts    # verify → insert → enqueue → 2xx
  apps/worker/src/index.ts     # consumers + repeatable jobs
```

**Why a shared core:** web, ingress and worker must execute identical apply/publish/analytics logic. Duplicating it is how guarantees rot.

### Non-negotiable Next.js rules

- Every API/webhook route: `export const runtime = 'nodejs'`, `export const dynamic = 'force-dynamic'`.
- Webhook body via `await req.text()` / `arrayBuffer()`. **Never** a body-parsing middleware — signatures are over the raw bytes.
- Next 15 route params are async: `{ params }: { params: Promise<{ id: string }> }`.
- One DB client singleton pinned on `globalThis`.
- All tenant data fetched per-request; no cached Server Components over tenant rows.

---

## 4. The tenancy spine

```
tenant (billing + rate budget + access boundary)
  └── profile   ← one per end customer; external_id = Steward's customer id
        └── account ← one connected channel identity (bot, workspace, number)
              └── conversation ← belongs to an account, never to a profile
                    └── message
```

Five load-bearing decisions — if any is wrong, the rest is wrong with it:

| # | Decision | Consequence |
|---|---|---|
| 1 | **One profile per end customer; `externalId` returns on every event** | Routing an inbound event needs no lookup table |
| 2 | **Conversations and messages are account-scoped, not profile-scoped** | Every inbox write resolves the account first |
| 3 | **Ingress only records; workers apply** | The ack budget holds, and no malformed payload does domain work on a request |
| 4 | **Three idempotency layers** | A retried transport, a retried request and a human double-tap are three different problems |
| 5 | **Capabilities are data, served by `/v1/capabilities`** | UI and validation never branch on a channel name |

**Invariant behind all five:** no provider vocabulary above the adapter layer, and no domain work on the request path.

**Isolation** is `tenant_id` + `profile_id` on every row — one cluster, row-scoped queries, no cross-tenant joins. Enforced in the application through **one fail-closed scoped-query helper**: a query cannot be written without a scope, and the helper rejects a missing one. Row-level security is a later hardening step; the owner columns already exist so adding it needs no change of intent.

---

## 5. Data model

Postgres via Drizzle. Provider identifiers are **never** primary keys — they live in `*_ref` columns.

| Table | Key columns | Purpose |
|---|---|---|
| `tenants` | id, name, plan, status, zero_retention, message_retention_days | Billing + request budget |
| `users` / `memberships` | user↔tenant, role `owner\|admin\|agent\|viewer` | Access |
| `profiles` | id, tenant_id, **external_id** (unique per tenant), name, timezone | One per end customer |
| `accounts` | id, profile_id, platform, platform_account_ref, status, health, needs_reconnect, capabilities jsonb | Connected account |
| `credentials` | id, account_id, kind, **ciphertext**, nonce, key_ref, expires_at | Tokens — encrypted, never returned |
| `connection_attempts` | id, profile_id, platform, state, code_hash, instructions, expires_at | In-flight connect |
| `conversations` | id, account_id, profile_id, platform_thread_ref, participant jsonb, last_message_at, unread_count | Account-scoped |
| `messages` | id, conversation_id, direction, body, attachments jsonb, status, platform_message_ref, idempotency_key, sent_at | Keyed on provider id |
| `posts` | id, profile_id, content, status, scheduled_for, timezone, content_hash | Fan-out header |
| `post_targets` | post_id, account_id, platform, status, platform_post_ref, content_hash, attempts, next_attempt_at | The leg |
| `queues` / `queue_slots` | profile_id, day_of_week, time_of_day | Drip calendar |
| `media_assets` | id, tenant_id, bytes, checksum, storage_key, status(temp\|durable), expires_at | Presign lifecycle |
| `webhook_events` | **id (PK)**, received_at (partition key), payload jsonb, applied_at, attempts, dead_lettered_at | Dedupe + replay + DLQ |
| `dead_letters` | id, kind, ref_id, payload, error, attempts, replayed_at | Poison + exhausted |
| `webhook_endpoints` / `outbound_deliveries` | secret, events[], scope; attempts | Fan-out to Steward |
| `api_keys` | key_hash, key_prefix, scope, permission, disabled_groups[], expires_at | Scoped access |
| `idempotency_keys` | key, scope, request_hash, status_code, response_body, expires_at | 24h, `2xx` only |
| `post_metrics` / `analytics_daily` / `account_followers` / `analytics_cursors` | metrics jsonb, sync_status, attribution | Analytics cache |
| `usage_records` | tenant_id, profile_id, metric, quantity, occurred_at | Metering per profile |

### Constraints that prevent real incidents

| Constraint | Prevented incident |
|---|---|
| `unique (platform, platform_account_ref)` on accounts | A double-connect forking one bot into two accounts |
| `unique partial (account_id, platform_message_ref)` | One provider message written twice (webhook + backfill race) |
| `unique (account_id, platform_thread_ref)` | Duplicate threads for one chat |
| `pk (post_id, account_id)` on post_targets | Two legs for one account, double-posting |
| `check (unread_count >= 0)` | A receipt clearing a counter never incremented |
| `check (bytes > 0)` | Zero-byte uploads reaching a provider |
| `unique (tenant_id, external_id)` on profiles | A retried signup creating a second profile |
| **only `2xx`** in idempotency_keys | A failed request replaying as fake success |

### Hot indices

| Table | Index | Serves |
|---|---|---|
| conversations | `(profile_id, last_message_at desc)` | Inbox list — hottest read |
| conversations | partial `where unread_count > 0` | Unread badge |
| messages | `(conversation_id, sent_at, id)` | Thread paging |
| posts | partial `where status in (scheduled,pending_approval)` on `scheduled_for` | Scheduler |
| post_targets | `(account_id, content_hash, created_at desc)` | 24h duplicate guard |
| post_targets | partial `where status='pending'` on `next_attempt_at` | Dispatch |
| media_assets | partial `where status='temp'` on `expires_at` | Prune |
| webhook_events | partial `where applied_at is null` on `next_attempt_at` | Apply worker |

**Partition caveat:** `webhook_events` is partitioned by month, so a unique `id` is only enforced *within* a month. That covers every real retry window (seconds to hours), and the **domain unique constraints are the backstop** — which is exactly why those upserts must stay idempotent. It is a correctness requirement, not tidiness.

### Retention

| Data | Default | Notes |
|---|---|---|
| Messages / conversations | **Indefinite** | Deletion + per-tenant override are the controls |
| Raw provider payloads | **30 days** | Ids + apply state retained for audit |
| Media | 7 days temp → durable on use | Pruned when orphaned |
| Metrics | 366 days + lifetime totals | Aggregated before pruning |
| Dead letters | 30 days | Replay before expiry |
| Credentials | Until disconnect + grace | Encrypted, never logged |
| Usage records | Forever | Billing evidence |

Zero-retention is a **write-path flag**, not a cleanup job: for an opted-in tenant, bodies are never written at all. It cannot be retried after the fact.

---

## 6. The adapter contract

The core asset. Adding a channel should be a 2–5 day job, not 3 weeks.

```ts
export type PlatformKey = 'telegram' | 'slack' | 'whatsapp';

export interface AdapterCapabilities {
  publish: boolean;
  inbox: boolean;
  analytics: boolean;
  media: { maxItems: number; images: boolean; video: boolean; maxBytes: number };
  postTypes: Array<'text' | 'image' | 'video' | 'carousel' | 'story'>;
  features: { typing: boolean; readReceipts: boolean; edit: boolean;
              delete: boolean; reactions: boolean; templates: boolean };
  rules: { replyWindowHours: number | null; requiresTemplate: boolean;
           canStartConversation: boolean; perMessageStatus: boolean };
}

export interface PlatformAdapter {
  key: PlatformKey;
  capabilities: AdapterCapabilities;

  connect: {
    start(ctx: ConnectCtx, req: ConnectRequest): Promise<
      | { kind: 'redirect'; url: string; state: string }
      | { kind: 'code'; code: string; instructions: string[]; expiresAt: string }
      | { kind: 'selection'; options: SelectionOption[] }
    >;
    complete(ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount>;
    refresh(account: Account, cred: Credential): Promise<Credential>;
    health(account: Account, cred: Credential): Promise<AccountHealth>;
    disconnect(account: Account, cred: Credential): Promise<void>;
  };

  publish: {
    validate(draft: PostDraft, target: PostTarget): Promise<ValidationIssue[]>;
    execute(target: PostTarget, media: ResolvedMedia[], cred: Credential): Promise<PublishResult>;
  };

  inbox: {
    listConversations(acct: Account, cred: Credential, cursor?: string): Promise<Page<RawConversation>>;
    listMessages(acct: Account, cred: Credential, conv: RawConversation, cursor?: string): Promise<Page<RawMessage>>;
    send(acct: Account, cred: Credential, conv: RawConversation,
         msg: OutboundMessage, idemKey: string): Promise<SentMessage>;
    typing?(acct: Account, cred: Credential, conv: RawConversation): Promise<void>;
    markRead?(acct: Account, cred: Credential, conv: RawConversation): Promise<number>;
    startConversation?(acct: Account, cred: Credential,
                       participant: Participant, template?: Template): Promise<RawConversation>;
  };

  webhook: {
    verify(raw: Buffer, headers: Headers, secret: string): boolean | 'challenge';
    parse(raw: Buffer, headers: Headers): NormalizedEvent[];
  };

  limits: { velocityPerHour: number; dailyCap?: number; cooldownMs?: number };
}

export interface PublishResult {
  status: 'published' | 'scheduled' | 'pending';
  platformPostRef?: string;
  platformUrl?: string;
  error?: { code: string; message: string };   // never throws for a leg failure
}
```

### Five rules the registry enforces

1. **No provider vocabulary escapes.** `parse()` returns our `NormalizedEvent`; `execute()` returns our `PublishResult`.
2. **Adapters are stateless.** All state is in `accounts`, `credentials`, `webhook_events`, `messages` — an instance can be replaced mid-flight.
3. **Every adapter ships recorded fixtures.** `parse()` tested against captured payloads, `execute()` against a stub. No test touches the network.
4. **Capabilities drive UI and validation**, never branches.
5. **Errors are translated at the boundary.** Adapters throw `PlatformLimitation`, `ProviderUnavailable`, `AuthExpired`, `ValidationFailed`. An adapter never knows an HTTP status code.

**An adapter cannot register without passing the shared suite.** That is the enforcement mechanism, not a guideline.

### The channels we ship

| | Telegram | Slack | WhatsApp |
|---|---|---|---|
| `connect.start` | `code` (BotFather token, validated by `getMe`) | `redirect` (OAuth v2) | `redirect` (Embedded Signup) |
| `features.typing` | ✓ | ✓ | ✓ |
| `features.readReceipts` | **✗** | ✓ | ✓ |
| `features.edit` | ✓ | ✗ | ✓ (coexistence) |
| `features.reactions` | ✓ | ✓ | ✓ |
| `canStartConversation` | ✓ | ✓ | template only |
| `replyWindowHours` | null | null | **24** |
| `publish` | text/media | channel message | templates + media |

**A fourth channel is deferred.** No bridge, no vendor. Its column stays out of the matrix rather than appearing as "coming soon".

---

## 7. Pipelines

### 7.1 Inbox — inbound

```
platform → POST /api/webhooks/{platform}
         → verify signature over raw bytes
         → insert webhook_events (PK = provider event id)
             ├─ conflict → 200 {duplicate:true}, no work
             └─ new → enqueue apply job → 200 within 150ms
         → worker: adapter.parse → upsert conversation, append message, bump unread
         → emit signed RelayEvent to Steward
```

**Why ack is separated from work:** platforms retry when we are slow. Acking in 150ms and applying afterwards is what stops a slow database becoming duplicate deliveries.

### 7.2 Inbox — outbound

```
POST /v1/conversations/{id}/messages  (Idempotency-Key)
  → tenant check (conversation belongs to this profile)
  → store placeholder row (status queued)
  → 201 accepted
  → worker: adapter.send(text, key)
  → reconcile placeholder with provider message id
  → provider webhook: sent / delivered / read → update status in place
```

**`201` means accepted, never delivered.** Delivery truth arrives only as an event.

### 7.3 Publishing

```
POST /v1/posts (Idempotency-Key)
  → tenant check → content fingerprint check (24h) → resolve media
  → one post header + N target legs
  → 201 with per-leg pending
  → each leg dispatched independently
  → post status derived: all ok → published · some → partial · none → failed
```

**One leg failing never rolls back another.** `partial` is a normal outcome.

**Velocity is applied at dispatch, not enqueue** — a leg past the hourly cap is held to `next_attempt_at`, so a bulk import degrades into a drip instead of being rejected as a client error.

### 7.4 Media

Presigned `PUT` to S3/MinIO → `publicUrl` → one upload reused across every target → temp lifetime 7 days → promoted to durable on first use → per-platform validation (size, aspect, duration) **before** dispatch so failures are actionable.

### 7.5 Analytics

Own store, never live reads for dashboards. Hot window hourly (30 days), long tail weekly (366 days), backfill at onboarding, followers daily. Every response carries `dataAsOf`, per-account `syncStatus`, `backfillPending`. Concurrency cap ~5; back off on `429`.

---

## 8. Idempotency — three layers

| Layer | Mechanism | Covers |
|---|---|---|
| 1 | `Idempotency-Key`, one UUID per **logical** action | A retried transport, a timeout, a crash |
| 2 | `X-Request-Id` + identical body within 24h | A retried request that regenerated its key |
| 3 | Content fingerprint **per account** within 24h → `409 { existingResourceId }` | A human double-tap |

Only `2xx` is stored; a `5xx` **releases** the key because the write may have happened. Replays carry `Idempotent-Replayed: true`.

The fingerprint guard is indexed per **account**, not per profile — the same text is legitimate for two different customers.

---

## 9. Failure semantics

The most important table in this document.

| Situation | Treat as | Action |
|---|---|---|
| Provider `2xx` on send/publish | **Accepted**, not delivered | Store intent, await lifecycle event |
| Provider `4xx validation` | Permanent | Do not retry; surface the message |
| Provider `4xx rate limit` | Transient | Honour `Retry-After`, retry the same item |
| Provider `4xx auth expired` | Permanent until reconnect | Mark `needs_reconnect`, stop that lane, notify |
| Provider `5xx` / timeout | **Ambiguous** | Reconcile by reading the resource, then decide |
| Duplicate content (`409`) | Success | Link to the existing resource |
| Duplicate idempotency key | Success | Replay the stored response |
| Consumer crash mid-apply | Retry | Upserts make the second attempt safe |
| Poison payload | Permanent | Dead-letter; never retry forever |

**Reconcile before retry.** A `5xx` does not mean the provider rejected it — it means we do not know. Read the thread or the post list first, then decide. **Retry with the same key, never a new one** — a new key after an ambiguous failure is the single action that double-sends to a customer.

| Class | Attempts | Backoff |
|---|---|---|
| Provider call | 3 | 1s → 5s → 30s, jitter |
| Outbound webhook | 7 | 10s → 24h, `429`/`503` shortening |
| Inbound apply | 5 | 5s → 10min |
| Analytics | 5 | align to reset window |

Every retry honours `Retry-After` over its own schedule. Ignoring it is how a client gets soft-banned.

---

## 10. API surface

Everything under `/api/v1`; a breaking change is `/api/v2` served alongside. Additive changes ship inside `v1`.

| Method | Path | Idempotent | Purpose |
|---|---|---|---|
| POST/GET | `/v1/profiles` | ✓ | Create/list a profile (`externalId` = customer id) |
| GET/PATCH/DELETE | `/v1/profiles/{id}` | — | Detail, rename/timezone/retention, delete (blocked while accounts active) |
| POST | `/v1/connections` | ✓ | Start connect: `platform`, `profileId` |
| GET | `/v1/connections/{id}` | — | Poll code flows |
| POST | `/v1/connections/{id}/complete` | ✓ | Finish selection |
| GET | `/v1/accounts?profileId=` | — | Accounts + capabilities + health |
| POST | `/v1/accounts/refresh` | — | Re-read directory; flag reconnects |
| DELETE | `/v1/accounts/{id}` | — | Disconnect + revoke |
| POST | `/v1/media/presign` | ✓ | Presigned upload |
| POST | `/v1/posts` | ✓ | Create/publish/queue/schedule/draft |
| GET | `/v1/posts` · `/v1/posts/{id}` | — | Post + per-target legs |
| POST | `/v1/posts/{id}/cancel` · `/v1/posts/sync` | ✓ | Cancel · reconcile |
| GET/POST | `/v1/queues` · `/v1/queues/{id}/slots` | — | Drip calendar |
| GET | `/v1/conversations?profileId=&cursor=` | — | Inbox list (`meta.failedAccounts`) |
| GET | `/v1/conversations/{id}/messages` | — | Thread, cursor paged |
| POST | `/v1/conversations/{id}/messages` | ✓ | Send |
| POST | `/v1/conversations/{id}/reads` · `/typing` | — | Read · typing |
| POST | `/v1/inbox/sync` | — | Backfill sweep |
| GET | `/v1/analytics/dashboard` · `/daily` · `/posts` · `/followers` | — | Metrics from our store |
| POST/GET/PATCH/DELETE | `/v1/webhooks` | — | Tenant endpoint registry |
| GET | `/v1/events` · POST `/v1/events/{id}/replay` | — | Delivery log, DLQ replay |
| POST/GET/DELETE | `/v1/api-keys` | — | Scoped keys |
| GET | `/v1/usage?groupBy=profile` | — | Per-profile spend |
| GET | `/v1/capabilities` | — | Capability matrix, used to render UI |
| POST | `/api/webhooks/{platform}` | — | **Ingress** — signature only, no bearer |

### Error envelope

```json
{ "error": { "code": "…", "type": "…", "message": "…", "details": {}, "requestId": "req_…" } }
```

`type` ∈ `validation` · `unauthorized` · `forbidden` · `not_found` · `conflict` · `platform_limitation` · `rate_limited` · `provider_unavailable` · `internal`.

- **`platform_limitation` exists on purpose.** It is the most common support ticket in this category, and the caller must render a specific message ("this channel does not support attachments") rather than a generic failure.
- **`502 provider_unavailable` is ambiguous.** The caller must reconcile before retrying with the same key. This is the one place a caller can double-send if they ignore the docs.

### Outbound event envelope

```json
{
  "eventId": "evt_01HZ…",
  "type": "conversation.message.created",
  "occurredAt": "2027-01-04T14:00:03Z",
  "tenant": { "profileId": "prf_…", "externalId": "cus_8f3a2" },
  "channel": { "platform": "whatsapp", "accountId": "acc_…" },
  "thread": { "id": "con_…", "participant": { "name": "Jane", "handle": "+1310…" } },
  "message": { "id": "msg_…", "direction": "inbound", "text": "Hi…", "status": "received" }
}
```

Stable vocabulary: `conversation.started` · `conversation.message.created` · `conversation.message.status_changed` · `conversation.message.deleted` · `post.scheduled` · `post.published` · `post.partial` · `post.failed` · `post.platform.published` · `post.platform.failed` · `account.connected` · `account.disconnected` · `account.needs_reconnect` · `analytics.synced`.

HMAC-SHA256 over the raw body + `X-Event-Id`. Retries 10s → 24h, 7 attempts, then DLQ with manual replay. `externalId` always present — that is what makes routing free for the consumer.

---

## 11. Security

### Assets, ranked by consequence

1. **Provider credentials** — leaked means anyone can send as our customer. Irreversible.
2. **Tenant data** — cross-company privacy breach.
3. **Access keys** — the same, via the front door.

### Roles (tenant-local)

| Role | May |
|---|---|
| `owner` | Billing, delete tenant, manage members, everything `admin` does |
| `admin` | Manage profiles, connect/disconnect, manage keys and webhooks |
| `agent` | Send, publish, read inbox — **cannot** connect accounts or touch credentials |
| `viewer` | Read-only |

**Connecting an account is an administrative act** — it grants the power to send as that customer, so an `agent` can never do it unaided.

### Credential vault

| Rule | Detail |
|---|---|
| Never in the main table | Secrets live only in `credentials.ciphertext` |
| Envelope encryption | Per-tenant data key from KMS, AES-256-GCM per credential |
| Per-credential nonce | Repeated nonce is itself an alert |
| Scoped access | Exactly one module selects `ciphertext`; nothing serialises the table |
| Rotation | Replace row, stamp `rotated_at`, bounded overlap |
| Deletion | Cascades with the account |

A refresh failure **flips health, never deletes** — deleting on the first failure is how a transient provider error becomes re-onboarding.

### Inbound authentication, per channel

| Channel | Scheme |
|---|---|
| Telegram | `X-Telegram-Bot-Api-Secret-Token` equality; reject when unset |
| Slack | `X-Slack-Signature` = `v0=` + HMAC-SHA256(`v0:{ts}:{body}`); reject stale >5min; answer `url_verification` **after** verification |
| WhatsApp | `X-Hub-Signature-256` over raw body; `GET` answers `hub.challenge` only with the right verify token |

Applied to all: **verify before parse** (over raw bytes) · constant-time compare after a length check · timestamp tolerance · **fail closed** when no secret is configured · body size cap before buffering · no `GET`-based state changes.

### The five leaks to test explicitly

| Leak | Expected |
|---|---|
| Read a neighbour's conversation by id | `404`, not `403` with a body |
| Send into a neighbour's conversation | `404`, no provider call made |
| Publish to another profile's account | `400` — validated against scope before dispatch |
| Scoped key against a profile outside `profile_ids` | `403 insufficient_permissions` |
| Tenant A's endpoint receiving tenant B's event | Blocked at fan-out, asserted by delivery log |

### SSRF

A tenant controls the URL we POST to. Validate **https only**, no localhost, no link-local, no private ranges — **at registration and again at delivery**, because a hostname can resolve differently later.

### What we do **not** claim

No RLS yet · no formal pen test yet · no end-to-end encryption of bodies (zero-retention mode is the answer to that need) · no escrow if the KMS path is lost · no claim that provider webhooks are unique (at-least-once is the contract; our dedupe is the guarantee).

**Default posture everywhere: fail closed.** Losing events is recoverable by backfill. Accepting a forged send is not.

---

## 12. Runtime, queues and schedules

### Non-functional targets

| Target | v0.1 | v1 |
|---|---|---|
| Ingress ack p95 | < 150ms | < 100ms |
| Send accepted p95 | < 800ms | < 500ms |
| Inbound event → visible in inbox | < 3s | < 2s |
| Publish dispatch lag after slot | < 30s | < 10s |
| Availability | 99.5% | 99.9% |
| Event loss | **zero** | **zero** |
| Cross-tenant leak | **zero** | **zero** |
| Duplicate customer-visible send | **zero** | **zero** |

**The three zeros are the only targets that are not negotiable.**

### Queues

One durable queue per class, because they fail differently.

| Queue | Retry | DLQ | Ordering |
|---|---|---|---|
| `events.apply` | 5, exponential | yes | Per account; sorted on provider timestamp, never arrival |
| `messages.send` | 3, then reconcile | yes | Per conversation |
| `posts.dispatch` | 5, honouring `Retry-After` | yes | Per account |
| `sync.backfill` | 3 | no | Per profile |
| `sync.analytics` | 5, honouring reset | no | Per profile |
| `fanout.deliver` | 7 over ~51h | yes | Per endpoint |
| `housekeeping` | 1 | no | None |

Rules for every queue: **idempotent consumers** (contractual, not aspirational) · **at-least-once, never at-most-once** · **a job carries ids, not payloads** (Postgres is durable, the queue is a pointer) · **retry with jitter**.

### Schedules

| Job | Cadence | Missed-run behaviour |
|---|---|---|
| `posts.dispatch` | 15s | Overdue <7 days publishes late; older fails with an actionable error |
| `sync.backfill` | 15min | Skip; no piling up |
| `sync.analytics` hot | hourly | Run once on recovery, resume cadence |
| `sync.analytics` tail | weekly | Run once on recovery |
| followers | daily | Idempotent upsert |
| account health | 10min | Run on recovery |
| prune payloads / expire keys / media sweep | daily / hourly / hourly | Idempotent |

**Catch-up policy is per job, not global.** A missed analytics run must not trigger twelve runs; a missed publish must trigger exactly one late attempt. Conflating them is how a recovery becomes a thundering herd.

**Clock discipline:** scheduling is stored in UTC with the profile's timezone resolved at creation. The resolved instant is stored, not the wall-clock expression — so DST cannot move or duplicate a post.

### Zero loss, honestly

1. Ingress persists the event **before** enqueueing.
2. Enqueue is transactional with the insert where supported; otherwise an unapplied-event sweep re-enqueues.
3. Backfill covers anything that never arrived.
4. A daily job compares applied events against domain rows and reports drift.

**Zero loss means zero loss of acknowledged events, with three independent recovery paths.** It does not mean the queue never loses a job.

### Observability

Signals before beta: ingress accepted/duplicate/rejected-signature · apply lag p50/p95/p99 · per-account last send and health · queue depth and oldest item · DLQ size · provider latency and `Retry-After` counts · dispatch lag · fanout success · business metrics per profile.

One trace per inbound event keyed by **provider event id** — the only identifier support needs. Logs carry ids, never bodies or credentials.

**Paged:** ingress error/signature spike · apply lag >60s · queue oldest >5min · **any per-tenant duplication** · fanout auto-disable. **Ticket:** analytics freshness · slowly growing DLQ · single-channel latency · storage trend · credential expiring in 7 days.

Duplication pages even though it should be impossible. **If the alarm has never fired, the alarm logic is untested.**

---

## 13. UI

Nine screens. If a tenth appears, something was smuggled in from Steward's product.

| Route | Purpose |
|---|---|
| `/login` | Auth |
| `/inbox` | The daily driver — three panes, merged channels |
| `/publish` | Composer with per-leg results |
| `/analytics` | Explicitly stale metrics |
| `/channels` | Connect, health, reconnect |
| `/customers` | Profiles, members, usage |
| `/events` | Delivery log, DLQ, replay |
| `/settings` | Keys, endpoints, retention |
| `/docs` | API reference and guides |

### The inbox

Three panes always — the channel list is a filter, not a destination. **Unread first, then recency.** One merged inbox: cross-channel triage *is* the product; tab-per-channel is the bug.

Three ways the inbox must never lie:

- **Never** optimistically mark `delivered` because the API returned `2xx`.
- **Never** retry a send with a new idempotency key — that is the one action that double-sends.
- **Never** render tenant text as markup.

### The composer is capability-driven

It renders from `GET /v1/capabilities` and **contains no channel name**.

| Flag | UI consequence |
|---|---|
| `features.typing` | Typing indicator sent on input |
| `features.readReceipts` | "Seen" not shown; explained once, not per message |
| `features.edit` | Edit affordance on own messages |
| `media.video` / `media.images` | Attachment buttons exist at all |
| `rules.replyWindowHours` | Countdown chip; expiry replaces the composer |
| `rules.requiresTemplate` | Template picker required, or hidden |
| `rules.canStartConversation` | "New conversation" exists or does not |

**This is the enforcement point.** A channel that cannot do something gets no branch — the flag is false and the control never renders.

### Publish

Account picker shows only active, `publish`-capable accounts. An account needing reconnect is **listed and disabled with its reason**, never hidden. `409 duplicate content` renders as *"already scheduled — open it"*, never as an error.

### Analytics

Every panel carries "data as of". `syncStatus: pending` renders a **spinner, never a zero** — a zero is an assertion, a spinner is honest. Attribution is a first-class toggle: "what I published" and "engagement I received" are different charts.

### Accessibility

Keyboard-first, visible focus, `aria-live` on new messages and status changes. `queued`, `failed` and `needs_reconnect` must be distinguishable **without colour** (icon + text). Reduced motion respected.

---

## 14. Docs

One source of truth: **zod schemas → OpenAPI 3.1 → both the rendered reference and runtime validation.** The docs cannot drift from the handlers.

Sections: Getting started · Concepts (tenancy) · Channel adapters · API reference · Flows · Errors · Operations.

Includes the capability matrix, per-channel webhook verification, and the error catalogue — `platform_limitation`, ambiguous `provider_unavailable`, `conflict`.

---

## 15. Phases

| Phase | Deliverable | Exit criteria |
|---|---|---|
| **P0 Foundation** | Workspaces; compose (Postgres/Redis/MinIO); core config (zod, fail at boot), DB client, tenancy + event tables, one durable queue; **dedicated ingress app**; one worker role; `/api/health` | A validly signed event stores exactly one row · replay stores none · bad signature is `400` with nothing stored · missing secret prevents boot · worker marks applied · poison payload dead-letters without stalling the queue |
| **P1 Tenancy + Telegram** | Profiles/accounts/credentials + vault; Telegram connect; refresh; health sweep; Auth.js + roles + scoped keys | Profile created idempotently · paste token → active with correct capabilities · revoking flips `needs_reconnect` · an `agent` cannot connect |
| **P2 Inbox** | Telegram parse/send/typing; apply pipeline; idempotent send; reconciliation; backfill; unread; inbox UI | Send → arrives → reply returns → correct thread · replay adds nothing · same key twice sends once |
| **P3 Publishing + media** | Presign lifecycle; four modes; three-layer idempotency; per-leg status; velocity at dispatch; publish UI | One leg failing → `partial` · identical content → `409` as success · 100-post import drips |
| **P4 Slack** | OAuth install, Events API challenge, DMs/mentions, channel publish | Appears in the same inbox with **zero** core changes |
| **P5 Analytics** | Sync workers, cache, dashboard/daily/posts/followers, freshness, UI | Dashboard from our DB only with `dataAsOf` · a `429` backs off and resumes the same page |
| **P6 WhatsApp** | Cloud API onboarding, templates, 24h window, status webhooks | Template opens a conversation · free-form reply blocked outside the window with an actionable error |
| **P7 Docs + hardening** | OpenAPI wired to routes, docs site, scoped keys, outbound events, DLQ + replay, RLS, runbooks, drills | Every route documented from the same schema the handler validates · a poison event dead-letters and replays cleanly |
| **P8 Parity** | Retire the POC, reconcile row counts | Demo script passes on the new stack |

**Order rationale:** P0–P2 prove the loop with one channel. P3 adds the other product line. Breadth waits until the contract is proven twice, which is when adding a channel becomes cheap.

**Deliberately not in P0:** any adapter, any inbox or publishing table, any UI beyond a health page. The backbone is proven before a single provider is wired.

---

## 16. Decisions

### Settled

**D1 — Fourth channel: deferred.** Three channels only. No bridge, no vendor. The seam stays swappable. The capability matrix lists it as **not supported**, never "coming soon".

**D2 — Ingress: dedicated process.** Its own deployable from P0, own concurrency budget, no shared middleware. One more thing to deploy, accepted because the ack budget is the one target whose breach is silent until providers start retrying.

**Fixed earlier:** shared tables with `tenant_id`/`profile_id` · Postgres as sole source of truth, Redis disposable · event log written before interpretation · analytics in-cluster, split later · `zero_retention` as a write-path property · per-profile metering from day one · message bodies indefinite · raw payloads 30 days · application-level tenant isolation for v1.

### Recommendations, not yet ratified — none blocks P0

| # | Item | Recommendation |
|---|---|---|
| D3 | Redis HA | Managed Redis with failover before beta |
| D4 | Retention override enforcement | Leave the column inert until a customer asks — a pruning job for an unused feature is how history gets silently deleted by a bug |
| D5 | Row-level security | In P7, before GA; before P2 there is nothing to protect |
| D6 | Pen test | After beta, before GA |
| D7 | Analytics store split | Name the trigger now: analytics p95 above the API's own budget, or metrics volume above 10× operational |
| D8 | Preview envs per PR | Skip; staging plus fixtures covers it |

---

## 17. Deliberate non-goals

- No rented integration layer. We own the adapters.
- No breadth chase: three channels proven before any more.
- No channel we cannot support appearing as "coming soon" — the matrix says no.
- No ads, commerce, telephony, email or CRM. Each is a product line.
- No Steward product UI. Steward owns its shell.
- No multi-region, no Kubernetes, no self-managed Postgres at launch.
- No zero-knowledge encryption. Zero-retention mode is the answer.
- No RLS claim until RLS ships.
- No real-time analytics claim anywhere.

---

## 18. Verification

### What the plan protects, ranked

The order in which we would accept a regression.

| Rank | Guarantee |
|---|---|
| 1 | A customer-visible send is never duplicated |
| 2 | No cross-tenant read or send |
| 3 | A provider credential never leaves the vault |
| 4 | Acknowledged events are never lost |
| 5 | Webhooks are authentic before parse |
| 6 | Status shown is status true |
| 7 | Publishing is per-leg independent |
| 8 | Analytics never blocks the product |
| 9 | Adding a channel is days, not weeks |

### Test levels

| Level | What |
|---|---|
| Unit | Signature verification per channel (valid, wrong, truncated, replayed, stale) · idempotency helper · post-status derivation · capability gating · vault round-trip |
| Fixtures | One captured payload per provider event → `parse` → `apply` → assert rows. No network |
| Contract | The same suite against every adapter: connect, send, publish, verify, parse |
| Integration | Compose services + worker; POST a signed event to ingress; assert row + applied job |
| Idempotency | Same key twice → one resource · same content twice → `409 existingResourceId` · `5xx` releases the key |
| Isolation | Every cross-tenant route returns `404`/`400`/`403`, table-driven |
| Failure injection | Timeouts · `5xx` · `429` with `Retry-After` · malformed signatures · duplicate events · stale Slack timestamps |
| Refusal | Missing secret prevents boot · unregistered adapter cannot resolve · SSRF hostile URLs rejected twice |
| E2E | Tunnel → register webhook → send/receive → publish to two accounts → dashboard |

```powershell
docker compose up -d
npm run db:migrate
npm run dev:web      # plus dev:ingress, dev:worker
npm test
npm run build
```

### Config

```ini
DATABASE_URL=postgres://postgres:postgres@localhost:5432/steward_relay
REDIS_URL=redis://localhost:6379
S3_ENDPOINT=http://localhost:9000
S3_BUCKET=steward-relay
S3_ACCESS_KEY=...
S3_SECRET_KEY=...
CREDENTIAL_ENCRYPTION_KEY=<32-byte base64>
PUBLIC_BASE_URL=https://relay.steward.ai
APP_URL=http://localhost:3000
AUTH_SECRET=...
TELEGRAM_WEBHOOK_SECRET=<random>
SLACK_SIGNING_SECRET=...
WHATSAPP_APP_SECRET=...
WHATSAPP_VERIFY_TOKEN=...
WORKER_CONCURRENCY=5
ANALYTICS_CONCURRENCY=5
```

Validated by zod at import so a missing secret fails at boot, not on the first webhook.

### Known ceilings, stated out loud

- A single Redis instance means a failover pauses queues. Acceptable for beta, documented, not a surprise.
- **Indefinite message retention is the real cost and privacy risk.** Per-tenant storage accounting is not a nice-to-have — it is how we notice a tenant whose retention override should exist.
- Provider cost per connected account is the dominant variable cost, so per-profile `usage_records` must exist from week one. If a customer's share cannot be read from our own tables, we cannot price the product.
- Deployment targets must include a long-running worker. **An all-serverless deployment is excluded** — it breaks the runtime model.
