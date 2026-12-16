import Link from 'next/link';
import {
  Callout,
  Code,
  DocHeader,
  Mono,
  Section,
  Table,
} from '../_components/docs-ui';

export const metadata = { title: 'Environment & values · Relay Docs' };

export default function EnvironmentDocsPage() {
  return (
    <>
      <DocHeader kicker="Reference" title="Environment & values">
        Configuration is read once at import and validated with zod. A missing or malformed value
        stops the process at boot — it never fails silently on the first webhook.
      </DocHeader>

      <Section title="Variables">
        <Table
          columns={['Variable', 'Example', 'Used by', 'Notes']}
          rows={[
            [<Mono>DATABASE_URL</Mono>, 'postgres://postgres:postgres@localhost:5432/steward_relay', 'all', 'Postgres — the source of truth'],
            [<Mono>REDIS_URL</Mono>, 'redis://localhost:6379', 'web, worker', 'Queues; disposable, Postgres is durable'],
            [<Mono>S3_ENDPOINT</Mono>, 'http://localhost:9000', 'web, worker', 'MinIO locally'],
            [<Mono>S3_BUCKET</Mono>, 'steward-relay', 'web, worker', 'Media bucket'],
            [<Mono>S3_ACCESS_KEY</Mono>, 'relay', 'web, worker', 'Media credentials'],
            [<Mono>S3_SECRET_KEY</Mono>, 'relaysecret', 'web, worker', 'Media credentials'],
            [<Mono>CREDENTIAL_ENCRYPTION_KEY</Mono>, '32-byte base64', 'all', 'Rotating it without re-encrypting loses stored credentials'],
            [<Mono>PUBLIC_BASE_URL</Mono>, 'https://relay.example.com', 'web', <>Base URL providers call; <Mono>.public-url</Mono> overrides it per call</>],
            [<Mono>PUBLIC_BASE_URL_FILE</Mono>, '.public-url', 'web', 'Optional path override for the tunnel hostname file'],
            [<Mono>APP_URL</Mono>, 'http://localhost:3000', 'web', 'Browser redirect target, e.g. the OAuth callback'],
            [<Mono>AUTH_SECRET</Mono>, 'random string', 'web', 'Session signing'],
            [<Mono>TELEGRAM_WEBHOOK_SECRET</Mono>, 'random string', 'ingress', 'Default Telegram secret token'],
            [<Mono>SLACK_SIGNING_SECRET</Mono>, 'random string', 'ingress', 'Slack request signing'],
            [<Mono>WHATSAPP_ENABLED</Mono>, 'true / false', 'web, ingress, worker', 'Rollout gate; false keeps WhatsApp disabled'],
            [<Mono>WHATSAPP_APP_ID</Mono>, 'Meta app id', 'web, worker', 'Required to connect WhatsApp accounts'],
            [<Mono>WHATSAPP_GRAPH_API_VERSION</Mono>, 'v27.0', 'web, worker', 'Pinned Graph API version; must match metered Meta app'],
            [<Mono>WHATSAPP_APP_SECRET</Mono>, 'Meta App Secret', 'ingress', 'Verifies X-Hub-Signature-256 POST webhooks'],
            [<Mono>WHATSAPP_VERIFY_TOKEN</Mono>, 'random string', 'ingress', 'Meta hub.verify_token — must match dashboard exactly'],
            [<Mono>LINKEDIN_CLIENT_ID</Mono>, 'app client id', 'web', 'Optional — the UI configuration wins'],
            [<Mono>LINKEDIN_CLIENT_SECRET</Mono>, 'app client secret', 'web', 'Sealed; never returned'],
            [<Mono>LINKEDIN_REDIRECT_URI</Mono>, 'https://…/api/v1/connect/linkedin/callback', 'web', 'HTTPS; must match the portal exactly'],
            [<Mono>LINKEDIN_SCOPES</Mono>, 'openid profile w_member_social', 'web', 'Identity plus publishing'],
            [<Mono>SLACK_CLIENT_ID</Mono>, 'app client id', 'web', 'Optional — Channels → Slack configuration wins'],
            [<Mono>SLACK_CLIENT_SECRET</Mono>, 'app client secret', 'web', 'Sealed; never returned'],
            [<Mono>SLACK_REDIRECT_URI</Mono>, 'https://…/api/v1/connect/slack/callback', 'web', 'HTTPS; exact match in Slack'],
            [<Mono>SLACK_SCOPES</Mono>, 'chat:write,files:write,channels:read,channels:history,…', 'web', 'Bot scopes requested at install (files:write enables image uploads)'],
            [<Mono>DISCORD_CLIENT_ID</Mono>, 'app client id', 'web', 'Optional — Channels → Discord configuration wins'],
            [<Mono>DISCORD_CLIENT_SECRET</Mono>, 'app client secret', 'web', 'Sealed; never returned'],
            [<Mono>DISCORD_REDIRECT_URI</Mono>, 'https://…/api/v1/connect/discord/callback', 'web', 'Must match the Discord portal'],
            [<Mono>DISCORD_BOT_TOKEN</Mono>, 'operator bot token', 'web, worker', 'Set in Channels → Discord (sealed); env is a fallback'],
            [<Mono>WORKER_CONCURRENCY</Mono>, '5', 'worker', 'Queue consumer concurrency'],
            [<Mono>ANALYTICS_CONCURRENCY</Mono>, '5', 'worker', 'Analytics sync concurrency'],
            [<Mono>INGRESS_PORT</Mono>, '4000', 'ingress', 'Webhook listener port'],
            [<Mono>LINE_DNS_SERVERS</Mono>, '8.8.8.8,1.1.1.1', 'web, worker', 'Optional — resolve LINE api.line.me through these DNS servers when the host resolver returns an unreachable IP'],
          ]}
        />
      </Section>

      <Section title="How the public URL is resolved">
        <p>
          Provider-facing URLs come from <Mono>publicBaseUrl()</Mono>, resolved per call. A quick
          tunnel&apos;s hostname changes on restart, so reading a file is what lets Relay follow it
          without a restart: the tunnel supervisor writes <Mono>.public-url</Mono>, and the static{' '}
          <Mono>PUBLIC_BASE_URL</Mono> is the fallback when no file exists.
        </p>
        <Code>{`# priority
1. .public-url (if it exists and is a valid URL)
2. PUBLIC_BASE_URL

# written by
npm run tunnel:ingress   # tunnels the ingress on :4000`}</Code>
        <Callout tone="warn" title="Two consumers, two tunnels.">
          Webhooks (Telegram, iMessage, LINE, WhatsApp) need the <b>ingress on :4000</b>.
          LinkedIn&apos;s OAuth callback needs the <b>web app on :3000</b>. Do not point a provider
          at the wrong one.
        </Callout>
      </Section>

      <Section title="Where to change these">
        <ul>
          <li>
            Local: copy <Mono>.env.example</Mono> to <Mono>.env</Mono>. Never commit secrets.
          </li>
          <li>
            LinkedIn app credentials can be entered in <Link href="/channels">Channels → LinkedIn</Link>{' '}
            instead of the environment; the tenant&apos;s values win.
          </li>
          <li>
            Channel secrets (Telegram, iMessage, LINE, WhatsApp) are set when connecting the channel,
            not only in <Mono>.env</Mono>.
          </li>
          <li>
            LINE API calls use <Mono>LINE_DNS_SERVERS</Mono> only when it is set; they then resolve{' '}
            <Mono>api.line.me</Mono> through those public resolvers, while all other hosts keep the
            system resolver.
          </li>
          <li>
            Slack and Discord apps are configured in <Link href="/channels">Channels</Link>. The
            Discord bot token can be changed there too — no <Mono>.env</Mono> edit or restart.
          </li>
        </ul>
      </Section>
    </>
  );
}
