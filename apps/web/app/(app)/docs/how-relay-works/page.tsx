import Link from 'next/link';
import {
  Callout,
  Code,
  DocHeader,
  Mono,
  Section,
  Step,
  Steps,
  SubHead,
  Table,
} from '../_components/docs-ui';
import { Flow } from '../_components/flow';

export const metadata = { title: 'How Relay works · Relay Docs' };

export default function HowRelayWorksPage() {
  return (
    <>
      <DocHeader kicker="Overview" title="How Relay works">
        Relay sends by API call and receives by webhook; it is the only thing that ever talks to a
        platform in either direction. These are the processes, the pipelines and the guarantees
        that shape the rest of the docs.
      </DocHeader>

      <Section title="Three processes, one core">
        <Table
          columns={['Process', 'Owns', 'Scale lever']}
          rows={[
            ['Web', 'UI, /api/v1, docs. Writes intent and small reads only.', 'Replicas behind a load balancer'],
            ['Ingress', 'Verify → insert → enqueue → 2xx. Nothing else.', 'Replicas; stateless'],
            ['Worker', 'Event apply, send, post dispatch, webhook delivery, backfill, Telegram pull.', 'Queue depth'],
          ]}
        />
        <p>
          Web, ingress and worker import the same <Mono>packages/core</Mono> and the same adapters,
          so there is one implementation of each guarantee.
        </p>
      </Section>

      <Section title="The tenancy spine">
        <Code>{`tenant (billing + access boundary)
  └── profile      one per end customer; externalId = your customer id
        └── account      one connected channel identity (bot, number, member)
              └── conversation
                    └── message`}</Code>
        <p>
          An inbound event carries <Mono>externalId</Mono>, so routing to the right profile needs no
          lookup. Conversations and messages are account-scoped; every inbox write resolves the
          account first.
        </p>
      </Section>

      <Section title="Inbound: a message arrives">
        <Steps>
          <Step n={1} title="Ingress verifies the raw bytes">
            The provider posts to <Mono>{'/api/webhooks/{provider}'}</Mono>. The signature or secret
            is checked before the body is parsed, and the check fails closed when no secret is
            configured.
          </Step>
          <Step n={2} title="The event is stored and deduped">
            A row is written keyed on the provider event id. A duplicate is acknowledged but never
            applied twice. A bad signature is rejected and nothing is stored.
          </Step>
          <Step n={3} title="Ingress acknowledges immediately">
            The row is durable before the queue sees it, so Relay answers 2xx inside the provider
            budget. A Redis wipe cannot lose an acknowledged event — the worker sweeps for it.
          </Step>
          <Step n={4} title="A worker applies it">
            The adapter parses the payload into Relay&apos;s own vocabulary, then upserts the
            conversation, appends the message and bumps unread. Consumers get a signed event.
          </Step>
        </Steps>
      </Section>

      <Section title="Direct providers: pull fallbacks">
        <p>
          Some channels cannot push ordinary messages to us without extra setup: Slack needs a
          verified Events URL, and Discord has no inbound HTTP webhook for chat. The worker
          therefore polls those channels — Slack via <Mono>conversations.history</Mono>, Discord via
          the channel messages endpoint — and feeds new non-bot messages through the same ingest →
          apply pipeline as webhooks.
        </p>
        <p>
          This is a fallback, not a second path: dedupe is on the provider message id, so a webhook
          and a poll for the same message apply once.
        </p>
      </Section>

      <Section title="Outbound: you send a reply">
        <p>
          A send is <Mono>{'POST /api/v1/conversations/{id}/messages'}</Mono> with an{' '}
          <Mono>Idempotency-Key</Mono>. Relay validates ownership, writes a placeholder row and
          returns <b>201 accepted</b>. The platform call happens through the adapter; delivery
          truth (sent, delivered, read, failed) arrives later as an event.
        </p>
        <Callout tone="warn" title="201 means accepted, never delivered.">
          Never render &quot;delivered&quot; because the API returned 2xx, and never retry with a new
          idempotency key after an ambiguous failure — that is the one action that double-sends.
        </Callout>
      </Section>

      <Section title="Publishing">
        <p>
          A post is a header plus one independent leg per selected account. Each leg is dispatched
          separately; one failing never rolls back another. The post status is derived, not written:
          all legs ok → <b>published</b>, some → <b>partial</b>, none → <b>failed</b>.
        </p>
        <p>
          Published from <Link href="/publish">Publish</Link> or via{' '}
          <Mono>POST /api/v1/posts</Mono>. LinkedIn accepts text and an audience; the adapter ignores
          fields it does not support.
        </p>
      </Section>

      <Section title="Idempotency and failure">
        <Table
          columns={['Layer', 'Mechanism', 'Covers']}
          rows={[
            ['1', 'Idempotency-Key, one per logical action', 'A retried transport, a timeout, a crash'],
            ['2', 'X-Request-Id plus an identical body within 24h', 'A retried request that regenerated its key'],
            ['3', 'Content fingerprint per account within 24h', 'A human double-tap (reported as conflict with the existing id)'],
          ]}
        />
        <Table
          columns={['Situation', 'Treat as', 'Action']}
          rows={[
            ['Provider 2xx on send/publish', 'Accepted, not delivered', 'Store intent; await a lifecycle event'],
            ['Provider 4xx validation', 'Permanent', 'Do not retry; show the message'],
            ['Provider 4xx rate limit', 'Transient', 'Honour Retry-After; retry the same item'],
            ['Provider 4xx auth expired', 'Permanent until reconnect', 'Mark needs_reconnect; stop that lane'],
            ['Provider 5xx or timeout', 'Ambiguous', 'Reconcile by reading the resource, then decide'],
            ['Duplicate content or key', 'Success', 'Link to the existing resource / replay the response'],
          ]}
        />
      </Section>

      <Section title="Security posture">
        <ul>
          <li>Provider credentials live only in the encrypted vault; nothing serialises them.</li>
          <li>Webhooks are verified over raw bytes before parse.</li>
          <li>Every query is tenant- and profile-scoped; an out-of-scope id returns 404.</li>
          <li>Outbound webhook URLs are SSRF-checked at registration and again at delivery.</li>
        </ul>
        <p>
          Read the full API surface in the <Link href="/docs/api">API reference</Link>.
        </p>
      </Section>

      <Section title="Flow diagrams">
        <SubHead>Whole application</SubHead>
        <Flow
          rows={[
            {
              label: 'Inbound — platform → Relay → you',
              items: [
                { title: 'Channels', sub: 'Telegram · Slack · Discord · iMessage · LINE · WhatsApp', tone: 'primary' },
                { title: 'Ingress / poll', sub: 'verify · dedupe · 2xx', tone: 'primary' },
                { title: 'webhook_events', sub: 'Postgres + Redis queue' },
                { title: 'Worker apply', sub: 'parse → upsert' },
                { title: 'Inbox + webhooks', sub: '/inbox · signed events', tone: 'ok' },
              ],
            },
            {
              label: 'Outbound — you → Relay → platform',
              items: [
                { title: 'Your app / UI', sub: 'token or session' },
                { title: '/api/v1', sub: 'validate · idempotency', tone: 'primary' },
                { title: 'posts + targets', sub: 'post header + legs' },
                { title: 'Worker dispatch', sub: 'media · velocity' },
                { title: 'Adapter → platform', sub: 'send / publish', tone: 'ok' },
              ],
            },
            {
              label: 'Storage',
              connectors: false,
              items: [
                { title: 'Postgres', sub: 'source of truth' },
                { title: 'Redis', sub: 'queues (BullMQ)' },
                { title: 'S3 / MinIO', sub: 'media bytes' },
              ],
            },
          ]}
          caption="Relay is the only process that talks to a platform in either direction. A 2xx means accepted, not delivered; delivery truth arrives as an event."
        />

        <SubHead>Telegram</SubHead>
        <Flow
          rows={[
            {
              label: 'Connect',
              items: [
                { title: '@BotFather', sub: 'bot token', tone: 'primary' },
                { title: 'Channels → Telegram', sub: 'validate getMe' },
                { title: 'account + vault', sub: 'sealed token' },
                { title: 'chat destination', sub: 'enable chat' },
                { title: 'webhook / pull', sub: 'setWebhook or getUpdates' },
              ],
            },
            {
              label: 'Publish',
              items: [
                { title: 'Publish / API', sub: 'post + leg' },
                { title: 'Worker dispatch', sub: 'first enabled chat' },
                { title: 'Bot API', sub: 'sendMessage', tone: 'ok' },
                { title: 'Telegram chat', sub: 'members' },
              ],
            },
            {
              label: 'Inbound',
              items: [
                { title: 'Telegram', sub: 'webhook / getUpdates', tone: 'primary' },
                { title: 'Ingress', sub: 'verify secret' },
                { title: 'webhook_events', sub: 'dedupe by update id' },
                { title: 'Worker apply', sub: 'parse update' },
                { title: 'Inbox', sub: 'conversation', tone: 'ok' },
              ],
            },
            {
              label: 'Reply',
              items: [
                { title: 'Inbox composer', sub: 'session' },
                { title: 'Adapter send', sub: 'sendMessage' },
                { title: 'Telegram chat', sub: 'queued → sent', tone: 'ok' },
              ],
            },
          ]}
          caption="Telegram is two-way. The webhook and the polling fallback feed the same pipeline; only one path is active per connection."
        />

        <SubHead>iMessage</SubHead>
        <Flow
          rows={[
            {
              label: 'Connect',
              items: [
                { title: 'LoopMessage', sub: 'org API key', tone: 'primary' },
                { title: 'Channels → iMessage', sub: 'key + webhook secret' },
                { title: 'account + vault', sub: 'sealed key' },
              ],
            },
            {
              label: 'Inbound',
              items: [
                { title: 'Contact', sub: 'iMessage', tone: 'primary' },
                { title: 'LoopMessage', sub: 'sandbox' },
                { title: 'Ingress', sub: '/imessage/:id · secret' },
                { title: 'Worker apply', sub: 'parse + upsert' },
                { title: 'Inbox', sub: 'conversation', tone: 'ok' },
              ],
            },
            {
              label: 'Reply',
              items: [
                { title: 'Inbox composer', sub: 'inside 24h window' },
                { title: 'Adapter send', sub: 'LoopMessage API' },
                { title: 'Contact', sub: 'iMessage', tone: 'ok' },
              ],
            },
          ]}
          caption="iMessage is the LoopMessage sandbox: inbox only, text only, five contacts, and free-form replies inside a 24-hour window."
        />

        <SubHead>LINE</SubHead>
        <Flow
          rows={[
            {
              label: 'Connect',
              items: [
                { title: 'LINE Developers', sub: 'channel id · secret · token', tone: 'primary' },
                { title: 'Channels → LINE', sub: 'validate /v2/bot/info' },
                { title: 'account + vault', sub: 'sealed secret + token' },
                { title: 'Copy webhook URL', sub: '/api/webhooks/line/:id' },
              ],
            },
            {
              label: 'Inbound',
              items: [
                { title: 'LINE user', sub: 'text message', tone: 'primary' },
                { title: 'LINE Platform', sub: 'signed webhook' },
                { title: 'Ingress', sub: 'raw HMAC-SHA256' },
                { title: 'webhook_events', sub: 'dedupe by event id' },
                { title: 'Worker apply', sub: 'parse + upsert' },
                { title: 'Inbox + event', sub: 'message.received', tone: 'ok' },
              ],
            },
            {
              label: 'Reply',
              items: [
                { title: 'Inbox composer', sub: 'session' },
                { title: 'Adapter send', sub: 'LINE push API · retry key' },
                { title: 'LINE user', sub: 'accepted, not read', tone: 'ok' },
              ],
            },
          ]}
          caption="LINE is messaging-only: direct text messages arrive over a signed webhook and replies use the push API. It has no Publish target in this version."
        />

        <SubHead>WhatsApp</SubHead>
        <Flow
          rows={[
            {
              label: 'Connect',
              items: [
                { title: 'Meta Developer', sub: 'WABA · phone · token', tone: 'primary' },
                { title: 'Channels → WhatsApp', sub: 'Graph validate assets' },
                { title: 'account + vault', sub: 'sealed token' },
                { title: 'Subscribe WABA', sub: 'subscribed_apps' },
              ],
            },
            {
              label: 'Inbound',
              items: [
                { title: 'WhatsApp user', sub: 'message / status', tone: 'primary' },
                { title: 'Meta webhook', sub: 'X-Hub-Signature-256' },
                { title: 'Ingress', sub: 'raw verify · per-event' },
                { title: 'webhook_events', sub: 'dedupe by wamid/status' },
                { title: 'Worker apply', sub: 'window · status history' },
                { title: 'Inbox + events', sub: 'message.received', tone: 'ok' },
              ],
            },
            {
              label: 'Send',
              items: [
                { title: 'Inbox / API', sub: '24h window · templates' },
                { title: 'WhatsApp job', sub: 'queued · idempotent' },
                { title: 'Worker', sub: 'recheck · Graph messages' },
                { title: 'wamid + status', sub: 'accepted, not delivered', tone: 'ok' },
              ],
            },
          ]}
          caption="WhatsApp is a live inbox connector: raw-signed webhooks, durable send jobs, 24-hour window enforcement, approved templates, and monotonic status history."
        />

        <SubHead>Slack</SubHead>
        <Flow
          rows={[
            {
              label: 'Connect',
              items: [
                { title: 'Slack app', sub: 'client id + secret', tone: 'primary' },
                { title: 'Channels → Slack', sub: 'OAuth install' },
                { title: 'pick channel', sub: 'team:channel' },
                { title: 'account + vault', sub: 'sealed bot token' },
              ],
            },
            {
              label: 'Publish',
              items: [
                { title: 'Publish / API', sub: 'post + leg' },
                { title: 'Worker dispatch', sub: 'channel id' },
                { title: 'Slack Web API', sub: 'chat.postMessage', tone: 'ok' },
                { title: 'Slack channel', sub: 'members' },
              ],
            },
            {
              label: 'Inbound',
              items: [
                { title: 'Slack channel', sub: 'human message', tone: 'primary' },
                { title: 'Events / poll', sub: 'message.channels or 5s poll' },
                { title: 'Ingress or worker', sub: 'verify · dedupe' },
                { title: 'Worker apply', sub: 'parse + upsert' },
                { title: 'Inbox', sub: 'conversation', tone: 'ok' },
              ],
            },
            {
              label: 'Reply',
              items: [
                { title: 'Inbox composer', sub: 'session' },
                { title: 'Adapter send', sub: 'chat.postMessage' },
                { title: 'Slack channel', sub: 'posted', tone: 'ok' },
              ],
            },
          ]}
          caption="Slack works with polling alone (channels:history). The Events API is optional and, when configured, feeds the same pipeline with dedupe."
        />

        <SubHead>Discord</SubHead>
        <Flow
          rows={[
            {
              label: 'Connect',
              items: [
                { title: 'Discord app', sub: 'client + bot token', tone: 'primary' },
                { title: 'Channels → Discord', sub: 'app + Bot token field' },
                { title: 'OAuth install', sub: 'guild consent' },
                { title: 'pick channel', sub: 'guild:channel' },
                { title: 'account + vault', sub: 'sealed bot token' },
              ],
            },
            {
              label: 'Publish',
              items: [
                { title: 'Publish / API', sub: 'post + leg' },
                { title: 'Worker dispatch', sub: 'channel id' },
                { title: 'Discord REST', sub: 'POST /messages', tone: 'ok' },
                { title: 'Discord channel', sub: 'members' },
              ],
            },
            {
              label: 'Inbound',
              items: [
                { title: 'Discord channel', sub: 'human message', tone: 'primary' },
                { title: 'Worker poll', sub: 'GET /messages · 5s' },
                { title: 'webhook_events', sub: 'dedupe by message id' },
                { title: 'Worker apply', sub: 'parse + upsert' },
                { title: 'Inbox', sub: 'conversation', tone: 'ok' },
              ],
            },
            {
              label: 'Reply',
              items: [
                { title: 'Inbox composer', sub: 'session' },
                { title: 'Adapter send', sub: 'REST /messages' },
                { title: 'Discord channel', sub: 'posted', tone: 'ok' },
              ],
            },
          ]}
          caption="Discord requires the Message Content intent to read human text. Relay polls the channel over REST, so no Gateway connection is needed."
        />

        <SubHead>LinkedIn</SubHead>
        <Flow
          rows={[
            {
              label: 'Connect',
              items: [
                { title: 'LinkedIn app', sub: 'client id + secret', tone: 'primary' },
                { title: 'Channels → LinkedIn', sub: 'redirect + scopes' },
                { title: 'OAuth consent', sub: 'w_member_social' },
                { title: 'account + vault', sub: 'sealed member token' },
              ],
            },
            {
              label: 'Publish',
              items: [
                { title: 'Publish / API', sub: 'text + optional image' },
                { title: 'Worker dispatch', sub: 'member urn' },
                { title: 'LinkedIn assets', sub: 'register + upload' },
                { title: 'ugcPosts', sub: 'shareMediaCategory', tone: 'ok' },
              ],
            },
          ]}
          caption="LinkedIn is publishing only — there is no inbox. Images are registered, uploaded, then referenced by the post."
        />
      </Section>
    </>
  );
}
