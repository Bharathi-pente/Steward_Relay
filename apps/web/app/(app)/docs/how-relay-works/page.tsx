import Link from 'next/link';
import {
  Callout,
  Code,
  DocHeader,
  Mono,
  Section,
  Step,
  Steps,
  Table,
} from '../_components/docs-ui';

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
    </>
  );
}
