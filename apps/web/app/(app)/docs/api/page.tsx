import Link from 'next/link';
import {
  Callout,
  Code,
  DocHeader,
  Mono,
  Section,
  SubHead,
  Table,
} from '../_components/docs-ui';

export const metadata = { title: 'API reference · Relay Docs' };

export default function ApiDocsPage() {
  return (
    <>
      <DocHeader kicker="Reference" title="API reference">
        Every endpoint lives under <Mono>/api/v1</Mono>. A call authenticates with a developer
        token, never with the browser session. Provider webhooks are a separate surface served by the
        ingress.
      </DocHeader>

      <Section title="Base URL and authentication">
        <p>
          Use the web app&apos;s host. Mint a token on <Link href="/tokens">Developer tokens</Link> —
          the plaintext is shown once and stored hashed.
        </p>
        <Code>{`Authorization: Bearer sk_live_…
Content-Type: application/json
Idempotency-Key: <uuid>        # sends and posts`}</Code>
        <Table
          columns={['Concern', 'Value']}
          rows={[
            ['Token scope', 'tenant or selected profiles'],
            ['Permission', 'read or write'],
            ['Idempotency', 'Only 2xx responses are stored; a 5xx releases the key'],
            ['Response envelope', <Mono>{'{"data": …}'}</Mono>],
          ]}
        />
      </Section>

      <Section title="Error envelope">
        <Code>{`{
  "error": {
    "code": "validation",
    "type": "validation",
    "message": "profileId and accountIds are required.",
    "details": {},
    "requestId": "req_ab12cd34"
  }
}`}</Code>
        <Table
          columns={['type', 'Meaning']}
          rows={[
            ['validation', 'The request is malformed or missing a field'],
            ['unauthorized', 'Missing, invalid, revoked or expired token'],
            ['forbidden', 'The token does not cover this group or write'],
            ['not_found', 'Unknown id, or one outside the caller scope'],
            ['conflict', 'Duplicate content or an existing resource'],
            ['platform_limitation', 'The channel does not support this action'],
            ['rate_limited', 'Provider or Relay limit; honour Retry-After'],
            ['provider_unavailable', 'Ambiguous — reconcile before retrying'],
            ['internal', 'Unexpected Relay error'],
          ]}
        />
      </Section>

      <Section title="Endpoints">
        <Table
          columns={['Method', 'Path', 'Purpose']}
          rows={[
            ['POST', <Mono>/api/v1/profiles</Mono>, 'Create a profile by externalId (idempotent)'],
            ['GET', <Mono>{'/api/v1/profiles?externalId='}</Mono>, 'Look up one profile; without the query, list profiles'],
            ['GET / PATCH / DELETE', <Mono>{'/api/v1/profiles/{id}'}</Mono>, 'Profile detail, update, delete'],
            ['POST', <Mono>/api/v1/connections</Mono>, 'Start a connect flow (profileId, platform)'],
            ['PATCH', <Mono>/api/v1/connections</Mono>, 'Complete a code flow (attemptId, platform, profileId, payload)'],
            ['GET', <Mono>{'/api/v1/accounts?profileId='}</Mono>, 'Accounts with capabilities and health'],
            ['POST', <Mono>/api/v1/accounts</Mono>, 'Re-read the provider directory (profileId, accountIds)'],
            ['DELETE', <Mono>{'/api/v1/accounts/{id}'}</Mono>, 'Disconnect and destroy the stored credential'],
            ['GET', <Mono>{'/api/v1/conversations?profileId='}</Mono>, 'Inbox list'],
            ['GET', <Mono>{'/api/v1/conversations/{id}/messages'}</Mono>, 'Thread for a conversation'],
            ['POST', <Mono>{'/api/v1/conversations/{id}/messages'}</Mono>, 'Send a message { text }'],
            ['PATCH', <Mono>{'/api/v1/conversations/{id}/messages'}</Mono>, 'Clear unread'],
            ['POST', <Mono>/api/v1/posts</Mono>, 'Publish, schedule, queue or draft (profileId, accountIds, content, mode, mediaAssetIds)'],
            ['POST', <Mono>/api/v1/media</Mono>, 'Upload one image (multipart file) → media asset id'],
            ['GET', <Mono>{'/api/v1/posts?profileId='}</Mono>, 'List posts, or one with ?id='],
            ['GET', <Mono>/api/v1/events</Mono>, 'Dead letters and the open count'],
            ['POST', <Mono>/api/v1/events</Mono>, 'Replay dead letters { limit }'],
            ['GET / POST / DELETE', <Mono>/api/v1/webhooks</Mono>, 'Outbound endpoint registry'],
            ['GET / POST / DELETE', <Mono>/api/v1/api-keys</Mono>, 'Developer tokens'],
            ['GET', <Mono>/api/v1/usage</Mono>, 'Per-profile usage'],
            ['GET', <Mono>{'/api/v1/analytics?profileId=&view=dashboard|daily|followers'}</Mono>, 'Cached metrics with dataAsOf'],
            ['GET', <Mono>/api/v1/capabilities</Mono>, 'Capability matrix the UI renders from'],
            ['POST / GET', <Mono>/api/v1/telegram/connections</Mono>, 'Connect or list Telegram bots'],
          ]}
        />
      </Section>

      <Section title="Ingress webhooks (provider → Relay)">
        <p>
          These are called by the platform, not by you. They verify the raw body before parsing, and
          they are never authenticated with a bearer token.
        </p>
        <Table
          columns={['Method', 'Path', 'Authentication']}
          rows={[
            ['POST', <Mono>/api/webhooks/telegram</Mono>, 'X-Telegram-Bot-Api-Secret-Token'],
            ['POST', <Mono>{'/api/webhooks/telegram/{connectionId}'}</Mono>, 'Per-connection secret token'],
            ['POST', <Mono>{'/api/webhooks/imessage/{connectionId}'}</Mono>, 'Authorization header equals the webhook secret'],
            ['POST', <Mono>/api/webhooks/slack</Mono>, 'X-Slack-Signature'],
            ['POST', <Mono>{'/api/webhooks/line/{connectionId}'}</Mono>, 'X-Line-Signature (HMAC-SHA256 over the raw body)'],
            ['GET / POST', <Mono>/api/webhooks/whatsapp</Mono>, 'hub.verify_token / X-Hub-Signature-256'],
          ]}
        />
        <Callout tone="info" title="Verify before parse.">
          The ingress reads the raw bytes, checks the signature or secret, then parses. A payload that
          fails verification is rejected with 400 and never stored.
        </Callout>
      </Section>

      <Section title="Examples">
        <SubHead>Create a profile</SubHead>
        <Code>{`curl -X POST http://localhost:3000/api/v1/profiles \\
  -H "Authorization: Bearer sk_live_…" \\
  -H "content-type: application/json" \\
  -d '{"externalId":"cus_demo_001","name":"Acme Corp","timezone":"UTC"}'`}</Code>

        <SubHead>List accounts</SubHead>
        <Code>{`curl "http://localhost:3000/api/v1/accounts?profileId=<profile-id>" \\
  -H "Authorization: Bearer sk_live_…"`}</Code>

        <SubHead>Send a message</SubHead>
        <Code>{`curl -X POST http://localhost:3000/api/v1/conversations/<conversation-id>/messages \\
  -H "Authorization: Bearer sk_live_…" \\
  -H "Idempotency-Key: 6f1c2a9e-…" \\
  -H "content-type: application/json" \\
  -d '{"text":"Thanks — I will confirm shortly."}'`}</Code>

        <SubHead>Publish a post</SubHead>
        <Code>{`curl -X POST http://localhost:3000/api/v1/posts \\
  -H "Authorization: Bearer sk_live_…" \\
  -H "Idempotency-Key: post-001" \\
  -H "content-type: application/json" \\
  -d '{
    "profileId":"<profile-id>",
    "accountIds":["<account-id>"],
    "content":"Big news on Friday.",
    "mode":"now",
    "visibility":"PUBLIC"
  }'`}</Code>
      </Section>

      <Section title="Outbound events">
        <p>
          Register an endpoint under <Mono>/api/v1/webhooks</Mono>. Relay POSTs a signed envelope and
          retries with backoff; events carry the profile&apos;s <Mono>externalId</Mono> so routing needs
          no lookup.
        </p>
        <Code>{`{
  "eventId": "evt_01HZ…",
  "type": "conversation.message.created",
  "occurredAt": "2026-01-04T14:00:03Z",
  "tenant": { "profileId": "prf_…", "externalId": "cus_8f3a2" },
  "channel": { "platform": "imessage", "accountId": "acc_…" },
  "message": { "id": "msg_…", "direction": "inbound", "text": "Hi…", "status": "received" }
}`}</Code>
        <p>
          Signature is HMAC-SHA256 over the raw body, sent with <Mono>X-Event-Id</Mono>. The secret
          must be at least 32 characters; endpoints are SSRF-checked (https, no localhost or private
          ranges).
        </p>
      </Section>
    </>
  );
}
