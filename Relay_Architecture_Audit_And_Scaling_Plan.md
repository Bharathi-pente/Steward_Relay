# Steward Relay — Architecture Audit & Scaling Plan

**Date:** 16 December 2026  
**Scope:** `C:\projects\steward_relay` (web, ingress, worker, core, adapters, database, tests, docs, deployment)  
**Purpose:** Assess production readiness, identify strengths and weaknesses, and provide a prioritized plan to reach high engineering standards and scalable operation.

> This is an audit and implementation plan. No application code was changed as part of this review.

---

## 1. Executive Summary

Relay has a strong POC foundation: a clear `web` / `ingress` / `worker` split, a shared `core` and `adapters` layer, encrypted credentials, webhook signature verification, an outbox pattern and broad channel coverage.

It is **not yet production-grade**. The highest-priority risks are:

1. **Tenant-isolation and authorization gaps** — unscoped account disconnect, unsafe account upsert conflict handling, missing role enforcement on UI actions, API-key privilege escalation and a webhook-registration bypass.
2. **Durability/correctness gaps** — non-transactional event ingestion, incomplete dead-letter replay, missing partition maintenance and non-wired retention/cleanup jobs.
3. **Scaling bottlenecks** — media bytes stored in Postgres, a single worker process running every poller/sweep, in-memory cursors and N+1 UI queries.
4. **Production-readiness gaps** — no CI, no app-level tests, no app Dockerfiles, shallow health checks, no metrics/tracing/alerting, and no backup/restore runbook.
5. **Maintainability debt** — platform-specific knowledge is hardcoded across many files, OAuth callbacks/actions are duplicated, and validation logic drifts between UI actions and API routes.

**Recommended approach:** fix security and durability blockers first, then move media and worker workloads to a scalable design, then refactor duplicated platform/OAuth/validation code, then complete frontend accessibility and release operations.

---

## 2. Scorecard

| Area | Rating | Summary |
|---|---|---|
| Architecture foundations | Strong | Clean service split, adapter registry/capability contract, shared core/adapters |
| Security / tenant isolation | Needs urgent work | Cross-tenant object access paths, missing write-role checks, API key escalation, plaintext webhook secrets |
| Reliability / queues | Medium | Good dedupe/outbox/retry concepts, but event transaction gap and incomplete replay/retention |
| Scalability | Weak | Postgres media blobs, single worker process, in-memory cursors, N+1 queries |
| Frontend / UX | Medium | Good visual system and docs; accessibility, error/loading states and duplication gaps |
| Testing / CI | Weak | Good adapter/core unit tests; no CI, no app tests, DB tests silently skip without a DB |
| Deployment / observability | Weak | No app Dockerfiles, shallow health checks, no metrics/tracing/alerting, no backup plan |
| Maintainability | Medium | Platform hardcoding and duplicated OAuth/validation/send paths increase drift risk |

---

## 3. Where Relay Is Strong (Preserve These)

### 3.1 Architecture and boundaries
- Clear runtime separation:
  - `apps/web` — UI + public API + OAuth callbacks
  - `apps/ingress` — provider webhook receiver
  - `apps/worker` — queue consumers + polling loops
  - `packages/core` — services, DB, security, publishing, inbox, jobs
  - `packages/adapters` — provider-specific implementations behind a common contract
- Adapter registry with capability metadata (`packages/adapters/src/registry.ts`, `builtin.ts`, `types.ts`).
- Explicit channel registration; unregistered platforms fail closed.

### 3.2 Security fundamentals already done well
- AES-256-GCM credential vault with per-seal nonces and auth tags (`packages/core/src/security/vault.ts`).
- AAD contexts for Telegram, iMessage and tenant OAuth app secrets.
- Passwords use scrypt with unique salts and constant-time verification (`packages/core/src/security/passwords.ts`).
- Sessions are opaque DB-backed UUIDs; tenant/role are re-read per request (`apps/web/lib/session.ts`).
- API keys are random 32-byte secrets, stored only as SHA-256 hashes, with tenant-scoped listing/revocation.
- Webhook signature verification uses raw bodies, constant-time comparison and fail-closed secrets (`apps/ingress/src/index.ts`, `packages/core/src/security/hmac.ts`).
- OAuth state is random, stored hashed, single-use, expiry-checked and bound to an HttpOnly cookie (all provider callbacks).
- Mastodon instance validation is the strongest SSRF control in the repo (`packages/adapters/src/mastodon/http.ts`): HTTPS-only, blocks IP literals/private ranges, DNS validation, redirects disabled.
- Blogger HTML sanitization uses an explicit tag/attribute allowlist (`packages/adapters/src/blogger/index.ts`).

### 3.3 Reliability patterns
- Ingress is designed to verify → persist → enqueue → return 2xx.
- Event dedupe via `webhook_event_ids`; atomic claims use `FOR UPDATE SKIP LOCKED`.
- Outbound webhook deliveries are persisted with payloads; retries use backoff; dead-letter tables exist.
- Worker has a periodic sweep to re-enqueue missed work after Redis/crash interruptions.
- Publishing models one post header with independent channel legs; partial failures are represented honestly.

### 3.4 Tests and documentation
- Adapter tests cover all implemented connectors and run offline with fixtures/mocks.
- Core has tests for vault, HMAC, scope, outbox/fanout, Telegram/iMessage and destination pause.
- In-app docs are detailed and channel-specific (Getting Started, API, environment, troubleshooting, channel guides).

---

## 4. Where Relay Is Weak (Prioritized Findings)

### P0 — Security and correctness blockers

#### 4.1 Unscoped account disconnect / cross-tenant IDOR
- `markDisconnected(accountId)` in `packages/core/src/services/accounts.ts` takes only an account id and deletes its credential.
- It is called after only a session check or platform check in:
  - `apps/web/app/api/v1/accounts/[id]/route.ts`
  - `apps/web/app/(app)/channels/{discord,slack,youtube,linkedin,blogger,mastodon}-actions.ts`
- Some callers do load the account with `getAccount(scope, id)` first, but the core mutation itself is still unscoped.

**Required change:**
- Make disconnect a scoped operation: `disconnectAccount(scope, accountId)` or `markDisconnected(scope, accountId)`.
- Enforce `tenant_id` and profile ownership in both the credential deletion and account update.
- Every route/action must load the account via a scoped service before mutation.

#### 4.2 `upsertAccount` can move another tenant's account
- `accounts` has global `UNIQUE (platform, platform_account_ref)`.
- `upsertAccount()` `ON CONFLICT` updates `profile_id`, `tenant_id`, `status`, `capabilities` from the incoming row and then overwrites the credential.
- If two tenants connect the same provider reference (or a collision occurs on values like `<teamId>:unselected`), one tenant can effectively take over another tenant's account row.

**Required change:**
- Scope account uniqueness by tenant/profile (e.g. unique `(tenant_id, platform, platform_account_ref)`) or reject conflicts when the existing row belongs to a different tenant/profile.
- Never overwrite `tenant_id`/`profile_id` in a conflict update.
- Return a clear conflict error instead of hijacking ownership.

#### 4.3 Role enforcement is effectively absent on UI actions
- `canWrite(role)` exists in `packages/core/src/security/auth.ts`, but is not used.
- Almost every server action calls only `requireSession()`, so a `viewer` can:
  - publish/send messages,
  - connect/disconnect channels,
  - save/remove OAuth app credentials,
  - replay dead letters.
- Only token management currently checks `canManageTokens`.

**Required change:**
- Add `requireWriter()` / `assertWrite(session)` (role !== `viewer`) and apply it to every mutating server action.
- Keep read-only pages/actions accessible to viewers.
- Review the role/scope matrix (`owner`, `admin`, `agent`, `viewer`) and enforce it consistently in UI and API.

#### 4.4 API key privilege escalation and missing input validation
- `POST /api/v1/api-keys` (`apps/web/app/api/v1/api-keys/route.ts`) only requires group `accounts` + write. It does not require owner/admin and does not restrict a new key to the caller's own scope.
- `assertCanManageTokens` exists but is unused.
- `createApiKey` does not strictly validate `permission`, `profileIds` ownership, `disabledGroups`, `expiresInDays` or name length.
- A profile-scoped key can potentially mint a tenant-wide write key.

**Required change:**
- Require owner/admin authorization for key creation and revocation.
- Ensure a created key's permissions are a subset of the caller's permissions.
- Validate request bodies with a schema (zod is already used in core config).
- Verify `profileIds` belong to the tenant and validate `disabledGroups` against the known resource groups.

#### 4.5 Connections API trusts caller-provided profile/attempt ids
- `apps/web/app/api/v1/connections/route.ts`:
  - `POST` accepts `profileId` without verifying it belongs to the tenant/profile scope.
  - `PATCH` accepts `attemptId`, `platform`, `profileId` without verifying attempt ownership, platform match or expiry.
  - `PATCH` stores only `{ token, accountRef, expiresAt }`, dropping `refreshToken` and `extra` (breaks refresh for YouTube/Mastodon-style flows).
- The scoped `getConnectAttempt(scope, attemptId)` already exists but is not used here.

**Required change:**
- Validate `profileId` with `assertProfile(scope, profileId)` and enforce profile restrictions.
- Load and verify the attempt through a scoped helper; verify platform and expiry.
- Persist the full credential, including refresh token and metadata.

#### 4.6 `/api/v1/usage` bypasses webhook registration protections
- `POST /api/v1/usage/route.ts` calls `registerEndpoint` directly.
- It does not run `isDeliverableUrl` SSRF validation and does not enforce the minimum 32-character secret used by `/api/v1/webhooks`.

**Required change:**
- Remove webhook registration from `/usage` (preferred) or route it through the same validated service used by `/api/v1/webhooks`.
- Align permission groups between GET and POST or split into separate routes.

#### 4.7 Outbound webhook secrets and SSRF controls are weak
- `packages/core/src/services/outbound.ts` stores signing secrets as plaintext bytes in `webhook_endpoints.secret_ciphertext`.
- `isDeliverableUrl` is syntax-only: it does not resolve DNS, does not cover all IPv6/private ranges, and delivery may follow redirects.

**Required change:**
- Encrypt webhook secrets with the existing vault and migrate existing rows.
- Validate delivery URLs with DNS resolution, private/reserved IP blocking, redirects disabled, timeouts and response-size limits.
- Revalidate at delivery time to reduce DNS-rebinding risk.

#### 4.8 Event ingestion is not atomic
- `packages/core/src/services/event-store.ts`:
  - Inserts into `webhook_event_ids`.
  - Then inserts into `webhook_events`.
  - No transaction wraps both.
- If the second insert fails (e.g. missing partition or DB error), the provider retry is classified as a duplicate and the event is lost permanently.

**Required change:**
- Wrap both inserts in a single database transaction.
- Add a regression test proving the dedupe row is rolled back if the event insert fails.

#### 4.9 Login / API / OAuth rate limiting is absent
- No login throttling, backoff or lockout.
- No rate limiting on API key creation, OAuth callbacks, upload URLs or webhook endpoints.
- `requestId()` uses `Math.random()`.

**Required change:**
- Add rate limiting/backoff at ingress and auth boundaries.
- Use `crypto.randomUUID()` for request IDs.
- Consider MFA/session management and password change flow for production.

---

### P1 — Durability, retention and scaling

#### 5.1 Dead-letter replay loses non-webhook work
- `claimForReplay()` in `packages/core/src/services/dead-letters.ts` selects all dead-letter kinds, marks them replayed, then only releases matching `webhook_events` rows.
- Post and outbound dead letters are marked replayed without actually being re-queued.

**Required change:**
- Replay by kind:
  - `webhook` → reset `webhook_events` row.
  - `post` → reset post target leg and enqueue dispatch.
  - `outbound` → reset delivery row and enqueue fan-out delivery.
- Mark the dead letter replayed only after the matching row is updated.
- Tests for each kind.

#### 5.2 Retention/cleanup jobs are not wired
- Worker housekeeping only prunes raw webhook payloads (`apps/worker/src/index.ts`).
- Defined but unused cleanup helpers:
  - `pruneExpired()` in `packages/core/src/services/media.ts` (marks assets deleted; does not delete bytes).
  - `pruneDeadLetters()` in `packages/core/src/services/dead-letters.ts`.
  - idempotency `prune()`.
  - No cleanup for expired sessions, open connection attempts or old `webhook_event_ids`.
- Tenant retention fields (`message_retention_days`, `zero_retention`) are stored but not enforced.
- `audit_log` table exists but nothing writes to it.

**Required change:**
- Add a real housekeeping job that deletes expired media bytes, sessions, attempts, idempotency keys, dead letters and old event ids.
- Enforce per-tenant retention and zero-retention policy.
- Write audit events for admin/token/connection/publish/delete operations.

#### 5.3 `webhook_events` partition lifecycle is missing
- `0001_tenancy_and_events.sql` creates monthly partitions only for the migration month plus two future months.
- No scheduled job creates future partitions or drops old ones.
- After roughly three months, event inserts will fail with “no partition found”; old partitions grow forever.

**Required change:**
- Add a partition maintenance job that pre-creates future monthly partitions and detaches/drops expired partitions according to retention.
- Run it under a leader lock or DB advisory lock.

#### 5.4 Worker schedules are in-memory and single-process
- `apps/worker/src/index.ts` uses bare `setInterval` for:
  - event sweep, WhatsApp sweep, housekeeping, Telegram/Slack/Discord/Bluesky polling, YouTube processing polling, and more.
- Problems:
  - missed runs during downtime are not caught up,
  - multiple worker replicas duplicate all polls/sweeps,
  - in-memory cursors reset on restart and are not shared,
  - one worker process runs all queues with no role separation.
- The sweep re-enqueues pending legs every 5 seconds with `{ retry: true }`, creating a new job id per sweep and risking queue churn/amplification.

**Required change:**
- Use durable BullMQ repeatable jobs or DB leases/advisory locks for scheduled work.
- Split worker roles/queues with configurable concurrency per queue (`events.apply`, `posts.dispatch`, `fanout.deliver`, `sync.*`, `housekeeping`, polling).
- Persist poller cursors in Postgres.
- Remove job-ID amplification in the sweep.

#### 5.5 Media storage does not scale
- Images/videos/PDFs are stored in Postgres (`media_blobs`) via `packages/core/src/services/media.ts`.
- Caps are 20 MB images, 50 MB video/PDF; worker loads full bytes into memory.
- MinIO/S3 is present in Docker Compose, config and docs, but media is not stored there.

**Required change:**
- Move media bytes to S3/MinIO; keep metadata/links in Postgres.
- Stream uploads/downloads; enforce per-tenant/media quotas and object lifecycle rules.
- Delete objects when assets are pruned/deleted.
- Keep a short-lived signed URL or authenticated media route design that works for provider publishing.

#### 5.6 Migration and database safety
- `packages/core/src/db/migrate.ts` lacks:
  - PostgreSQL advisory lock (concurrent deploy race),
  - checksum verification for applied migrations,
  - lock timeouts and backup/precondition checks.
- `0006_user_sessions.sql` contains an unconditional `DROP TABLE IF EXISTS sessions`.
- DB pool max is hardcoded to 10 in `packages/core/src/db/client.ts`.
- `packages/core/src/db/schema.ts` covers only a small subset of tables; most schema lives only in raw migrations.

**Required change:**
- Harden migration runner and CI with migration-from-zero test.
- Remove or environment-guard destructive migration statements.
- Make DB pool size configurable per process/replica.
- Establish expand/contract migration rules for zero-downtime changes.

---

### P2 — Architecture and maintainability

#### 6.1 Platform knowledge is duplicated across the app
Adding or changing a channel touches many files:
- `packages/adapters/src/builtin.ts`
- `apps/web/app/(app)/channels/page.tsx`
- `apps/web/app/(app)/channels/channels-board.tsx`
- channel panel component
- OAuth callback route
- channel actions
- `apps/web/app/(app)/publish/page.tsx`
- `publish-tabs.tsx`
- composer component
- docs nav + docs page

Other duplication:
- 6 near-identical OAuth callback routes under `apps/web/app/api/v1/connect/*/callback/route.ts`.
- Repeated OAuth app save/remove + connect state/cookie blocks across channel action files.
- `PLATFORM_LABEL` / `PLATFORM_MARK` maps repeated in `publish/page.tsx`, `publish-form.tsx`, `channels-board.tsx`.
- `resultText()` duplicated in multiple composer components.
- Slack/Discord default scopes live in UI/action code.

**Required change:**
- Introduce a **channel metadata registry** (label, mark/color, docs path, composer type, redirect path, tile copy).
- Extract a shared OAuth callback helper and a channel OAuth-app action factory.
- Render Channels tiles, Publish tabs, docs nav and platform labels from metadata + adapter capabilities.
- Aim for adding a channel to require only adapter + registry metadata + optional custom composer.

#### 6.2 Validation drifts between UI server actions and API
- Publish rules are duplicated in:
  - `apps/web/app/(app)/publish/actions.ts` (`submitPost` and composer actions),
  - `apps/web/app/api/v1/posts/route.ts`.
- Coverage differs between them (e.g. API does not enforce all YouTube playlist/tag/localization rules or Mastodon per-instance character limits).
- Constants like media byte caps are repeated in multiple client/server files.

**Required change:**
- Create one `validatePostInput` service in core/adapters driven by capabilities and option schemas.
- Call it from UI actions, API routes and (shared exported constants) client pre-checks.
- Move provider-specific option schemas out of the web layer.

#### 6.3 Duplicate send path and API contract inconsistencies
- `apps/web/app/(app)/inbox/actions.ts` reimplements `lib/send-message.ts` and currently skips `emitOutboundEvent` on success/failure; WhatsApp branches are duplicated.
- Inbox action idempotency keys use `Date.now()` per click, so double-sends are not deduped.
- API contract issues:
  - `GET /api/v1/conversations` returns `{ data, meta }` while `handler` wraps again → double `data`.
  - Duplicate post behavior: comment/UI treat duplicates as success with link; API returns 409 conflict; idempotency replay returns 201.
  - Error codes/types drift (`INVALID_INPUT` vs `validation`; `platform_limitation` collapses to `forbidden`; `not_implemented` maps to internal).
  - `POST /api/v1/usage` duplicate webhook route bypasses validation.
  - `PATCH /api/v1/conversations/{id}/messages` clears local unread while UI mark-read also calls provider.

**Required change:**
- Make `sendConversationMessage` the single outbound send path for UI and API.
- Normalize envelope, error codes and types in `api-handler.ts` and docs; pick one duplicate-post contract.
- Replace ad-hoc `Object.assign(new Error(...))` validation with shared helpers/zod; guard `request.json()` parse errors as 400.

#### 6.4 Raw SQL in UI pages and N+1 queries
- `apps/web/app/(app)/events/page.tsx` has multiple raw SQL union queries; `settings/page.tsx` queries DB directly.
- `apps/web/app/(app)/channels/page.tsx` awaits per-account queries sequentially (destinations, contacts, templates).
- `events` lists are hard-limited without cursor pagination.

**Required change:**
- Move DB reads into core services (`listEventFeed`, `getTenantSettings`, batched channel overview).
- Use cursor pagination and batched queries (`Promise.all` / joins).
- Add indexes for hot list/order queries.

---

### P3 — Frontend, accessibility and UX gaps

#### 7.1 Missing resilience and accessibility basics
- No `error.tsx` or `not-found.tsx` boundaries; only one generic loading skeleton.
- Login fields lack real `<label>` elements and `aria-describedby`; login has no throttling.
- Async result/feedback regions lack `role="status"`/`aria-live` and buttons lack `aria-busy`.
- Channel modal has `aria-modal` but no focus trap and does not restore focus on close; backdrop is a clickable `div`.
- Inbox mobile view hides the conversation list with no alternative navigation.
- Inbox “Search conversations” is a non-interactive styled `<div>`.
- `.pub-actions` is used by the YouTube composer but has no CSS rule.
- Publish tabs default to LinkedIn regardless of connected accounts, render all panels eagerly, and do not persist active tab in URL.
- Inline hex colors break dark mode in places; token aliases are duplicated.

**Required change:**
- Add error/not-found boundaries and section-level loading states.
- Accessibility pass: labels, live regions, focus trap/restore, keyboard targets, mobile inbox navigation, real search or remove fake control.
- Lazy-render or server-render active Publish tab; choose sensible default tab; persist tab in URL.
- Split `globals.css` by domain and move component colors to tokens.

#### 7.2 Multi-profile session behavior
- `apps/web/lib/session.ts` selects the first profile with `LIMIT 1` and no ordering; UI never selects a profile, while API requires `profileId`.
- Multi-profile tenants will resolve to an arbitrary profile.

**Required change:**
- Add explicit profile selection (cookie/session selector) or enforce single-profile tenants with a clear error; align UI with API contract.

---

### P4 — Testing, CI, deployment and operations

#### 8.1 Testing and CI
- No `.github/workflows` or other CI configuration.
- No ESLint/Prettier/Biome or `lint` script; no coverage thresholds.
- No tests under `apps/web`, `apps/ingress`, `apps/worker`.
- Core DB-backed tests silently pass if Postgres is unavailable (`if (!ready) return`), risking green CI with zero assertions.
- `scripts/e2e.ts` depends on pre-existing tenant IDs, sleeps for worker timing and does not clean up; `scripts/verify-auth.ts` hardcodes credentials.
- `apps/discord-gateway` is not in workspaces and lacks typecheck/test scripts.

**Required change:**
- Add CI pipeline: install → typecheck → lint → unit/integration tests with ephemeral Postgres/Redis → migration-from-zero → build → Docker build → E2E smoke.
- Make DB tests fail/skip explicitly and isolate test DB/Redis; add coverage thresholds.
- Add route/action, worker, ingress and replay tests.
- Make E2E scripts self-contained and deterministic.

#### 8.2 Deployment and runtime
- No Dockerfiles for web/ingress/worker/gateway; compose only runs Postgres/Redis/MinIO.
- Workspace packages export TypeScript source; worker/ingress production start runs compiled `dist` importing workspace packages — production build/start needs verification/bundling.
- Compose uses default credentials and publishes DB/Redis/MinIO ports to `0.0.0.0`; no app services, restart policies, resource limits or TLS.
- Quick Cloudflare tunnels are dev-only and change hostnames on restart; production needs a stable domain/reverse proxy/TLS.

**Required change:**
- Add Dockerfiles + app services + migration one-shot job + healthchecks.
- Compile or bundle shared packages for production and verify `npm run build` + `start` end to end.
- Bind dev DB/Redis to localhost; use secrets management for production; pin image versions.
- Move production OAuth/webhooks to a stable HTTPS domain.

#### 8.3 Observability, health and backup
- Logging is mostly `console.*` strings; ingress/Slack proxy write files with `appendFileSync` inside app directories.
- No structured logs, request/event correlation, metrics, tracing or error tracking.
- Web health checks only Postgres; ingress health is static; worker has no health/readiness endpoint.
- `queueHealth()` exists but is unused.
- No backup/restore automation, PITR or DR runbook.

**Required change:**
- Adopt structured JSON logs to stdout with request/tenant/account/event IDs and redaction.
- Add `/health/live` and `/health/ready` for web, ingress and worker (DB, Redis, queue/worker heartbeat, required config).
- Expose metrics for ingress accepts/duplicates/rejects, queue depth/oldest, apply lag, DLQ open count, dispatch/fanout outcomes, polling lag and auth failures; add alerts.
- Remove `appendFileSync` file logging.
- Add Postgres backups/PITR and a tested restore drill; document RPO/RTO.

#### 8.4 Documentation drift
- README/docs claim features not fully implemented (S3/MinIO media, analytics sync jobs, partition housekeeping, idempotency layer 2, current connector status).
- `docs/api` endpoint/error tables differ from actual routes and codes.
- Missing YouTube docs page/nav entry; how-relay-works diagrams omit newest channels.
- Environment variables are read raw in adapters without schema validation; `.env.example` misses some documented variables.

**Required change:**
- Reconcile docs with implementation after each hardening phase.
- Centralize all env reads in `packages/core/src/config.ts`/typed config modules and sync `.env.example`.
- Add operations runbooks: deployment, CI, migrations, backup/restore, DLQ replay, retention/GDPR, scaling, incident response, secret rotation.

---

## 9. Prioritized Implementation Plan

### Phase 0 — Security & correctness (do first)

**Goal:** close cross-tenant and authorization holes and fix event durability.

1. Scope account disconnect/mutations:
   - Update `packages/core/src/services/accounts.ts` (`markDisconnected`, `upsertAccount`).
   - Update `apps/web/app/api/v1/accounts/[id]/route.ts` and all `apps/web/app/(app)/channels/*-actions.ts`.
2. Fix account ownership on conflict in `upsertAccount`.
3. Add write-role enforcement helper and apply to every mutating server action.
4. Lock down API key creation:
   - `apps/web/app/api/v1/api-keys/route.ts`
   - `packages/core/src/security/api-keys.ts`
   - Enforce admin/owner + scope subset + zod validation.
5. Fix connections API:
   - `apps/web/app/api/v1/connections/route.ts`
   - Scope `profileId`/`attemptId`; preserve full credentials.
6. Remove/secure `/api/v1/usage` webhook registration:
   - `apps/web/app/api/v1/usage/route.ts`
7. Encrypt webhook signing secrets and strengthen outbound SSRF checks:
   - `packages/core/src/services/outbound.ts`
   - shared safe-fetch/DNS validation helper.
8. Make `ingestEvent` transactional:
   - `packages/core/src/services/event-store.ts`
   - add rollback regression test.
9. Add rate limiting on login, OAuth start/callback, API key creation and API ingress; replace `Math.random()` request IDs with `crypto.randomUUID()`.

**Exit criteria:** no cross-tenant disconnect/connect/key escalation; viewer cannot mutate; webhook secret encrypted; event dedupe/insert atomic; tests cover each fix.

### Phase 1 — Durability, retention and scaling

1. DLQ replay by kind (`packages/core/src/services/dead-letters.ts`).
2. Real housekeeping job:
   - media bytes deletion, expired sessions/attempts, idempotency keys, dead letters, old event ids, tenant retention.
3. `webhook_events` partition maintenance job (future partitions + drop/detach old).
4. Move media bytes from `media_blobs` to S3/MinIO with lifecycle/deletion and streaming.
5. Split worker into role-specific workers/queues with durable repeatable jobs/locks; move polling cursors to DB; fix sweep job churn.
6. Harden migration runner (advisory lock, checksums, timeouts, destructive migration guard) and make DB pool size configurable.
7. Add Postgres backup/restore + PITR runbook and test restore.
8. Add health/readiness endpoints, structured logs and baseline metrics/alerts.

**Exit criteria:** worker replicas do not duplicate work; events never lost on transaction/partition failure; media storage scales beyond Postgres memory; retention jobs run automatically; restore drill documented.

### Phase 2 — Architecture and API contracts

1. Channel metadata registry + capability-driven Channels/Publish/docs rendering.
2. Shared OAuth callback helper and channel action factory; remove copy-pasted callback/action/panel code.
3. Central `validatePostInput` using adapter capability/option schemas; call from UI actions, API and client defaults.
4. Unify outbound send path (`inbox/actions.ts` → `lib/send-message.ts`); remove duplicate WhatsApp branches and fix idempotency keys.
5. Normalize API envelope, error codes/types and duplicate-post contract; update `/docs/api`.
6. Move raw SQL out of pages into core services; batch channel queries; add pagination/cursors.
7. Fix multi-profile session selection semantics.
8. Add missing tests for these refactors and route contract tests.

**Exit criteria:** adding a channel touches adapter + metadata registry + optional composer; no validation/contract drift between UI and API; all list endpoints paginated.

### Phase 3 — Frontend, accessibility and UX

1. Add `error.tsx`, `not-found.tsx`, section-level loading skeletons.
2. Accessibility pass: labels, `aria-live` feedback, focus trap/restore in channel modal, `aria-busy` pending buttons, mobile inbox navigation, real search or remove fake search.
3. Publish tabs: default to an available channel, persist active tab in URL, avoid eagerly hydrating hidden panels.
4. Split CSS into domain files; remove raw hex colors/dark-theme breaks; add missing `.pub-actions` rule.
5. Extract shared UI helpers (`Feedback`, `ResultMessage`, `PlatformMark`, `RelativeTime`).
6. Ensure composer scheduling/draft parity or document differences per composer.

**Exit criteria:** keyboard/screen-reader walkthrough passes for core flows; mobile inbox usable; no unstyled referenced classes; dark theme consistent.

### Phase 4 — CI, deployment and production release

1. Add CI workflow with typecheck, lint, tests against ephemeral services, migration-from-zero, build, Docker builds, E2E smoke.
2. Add Dockerfiles + compose/deployment services for web, ingress, worker, gateway, migration job, with healthchecks/restart policies/resource limits.
3. Verify production build/start for shared workspace packages.
4. Replace quick tunnels with stable domain/TLS/reverse proxy for production.
5. Add structured logging, metrics/tracing, alerts and on-call runbooks.
6. Reconcile README/docs; add operations docs and missing channel docs.
7. Run load/soak tests, tenant-isolation security tests and DR restore drill.

**Exit criteria:** one-command reproducible deploy; CI green from clean checkout; alerts for queue/DLQ/apply lag; documented backup/restore and incident procedures; production OAuth/webhook URLs on stable domain.

---

## 10. Key Files by Workstream

| Workstream | Primary files |
|---|---|
| Tenant isolation & roles | `packages/core/src/services/accounts.ts`, `packages/core/src/security/auth.ts`, `apps/web/lib/session.ts`, all `apps/web/app/(app)/channels/*-actions.ts`, `apps/web/app/api/v1/accounts/[id]/route.ts` |
| API auth/keys/connections | `apps/web/app/api/v1/api-keys/route.ts`, `apps/web/app/api/v1/connections/route.ts`, `apps/web/app/api/v1/usage/route.ts`, `packages/core/src/security/api-keys.ts`, `apps/web/lib/api-handler.ts` |
| Webhook security & delivery | `packages/core/src/services/outbound.ts`, `packages/core/src/security/hmac.ts`, `apps/ingress/src/index.ts`, `apps/web/app/api/webhooks/slack/route.ts` |
| Event durability/partitions | `packages/core/src/services/event-store.ts`, `packages/core/src/services/dead-letters.ts`, `apps/worker/src/index.ts`, `packages/core/src/db/migrations/0001_tenancy_and_events.sql` |
| Media/scaling | `packages/core/src/services/media.ts`, `packages/core/src/jobs/queue.ts`, `apps/worker/src/index.ts`, `packages/core/src/db/client.ts` |
| Migrations | `packages/core/src/db/migrate.ts`, `packages/core/src/db/migrations/*.sql`, `packages/core/src/db/schema.ts` |
| Architecture/refactor | `packages/adapters/src/builtin.ts`, `apps/web/app/(app)/channels/{page,channels-board,*panel,*actions}.tsx/.ts`, `apps/web/app/(app)/publish/{page,publish-tabs,*post,publish-form}.tsx`, `apps/web/app/(app)/publish/actions.ts`, `apps/web/app/api/v1/posts/route.ts` |
| Frontend/UX | `apps/web/app/globals.css`, `apps/web/app/(app)/**`, `apps/web/app/(app)/inbox/page.tsx`, `apps/web/app/(app)/events/page.tsx`, `apps/web/app/(app)/settings/page.tsx` |
| CI/deploy/ops | `package.json`, `docker-compose.yml`, new Dockerfiles/workflows, `scripts/{e2e,verify-auth,seed-demo,tunnel.mjs}`, `.env.example`, `README.md`, `SETUP.md`, docs pages |

---

## 11. Recommended Immediate Next Step

Start with **Phase 0** before adding any new channel or customer. The most urgent patch set is:

1. Scoped `markDisconnected` + ownership checks everywhere.
2. Tenant-safe `upsertAccount` conflict handling.
3. `requireWriter` on all mutating server actions.
4. Owner/admin + scope-subset checks for API key creation.
5. Scope validation in `/api/v1/connections`.
6. Remove `/api/v1/usage` webhook registration bypass.
7. Transactional `ingestEvent`.
8. Encrypt outbound webhook secrets and add DNS-aware SSRF checks.

These are small, high-impact changes relative to the risk they remove and should be completed and regression-tested before media/worker scaling work begins.
