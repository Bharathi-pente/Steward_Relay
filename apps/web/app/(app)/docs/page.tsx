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
} from './_components/docs-ui';

export const metadata = { title: 'Getting started · Relay Docs' };

export default function GettingStartedPage() {
  return (
    <>
      <DocHeader kicker="Overview" title="Getting started">
        Relay is the only process that talks to a messaging or publishing platform. This page
        takes a local checkout from zero to a first message in the Inbox.
      </DocHeader>

      <Section title="Prerequisites">
        <ul>
          <li>Node.js 22 or newer, and npm.</li>
          <li>
            Docker — Postgres, Redis and MinIO are defined in <Mono>docker-compose.yml</Mono>.
          </li>
          <li>
            <Mono>cloudflared</Mono> when a provider needs an HTTPS URL to call.
          </li>
        </ul>
      </Section>

      <Section title="Run it locally">
        <Steps>
          <Step n={1} title="Configure the environment">
            <p>
              Copy <Mono>.env.example</Mono> to <Mono>.env</Mono> and fill the secrets. Config is
              zod-validated at import, so a missing or malformed value stops the process at boot
              rather than failing on the first webhook.
            </p>
            <Code title=".env (minimum)">{`DATABASE_URL=postgres://postgres:postgres@localhost:5432/steward_relay
REDIS_URL=redis://localhost:6379
CREDENTIAL_ENCRYPTION_KEY=<32-byte base64>
AUTH_SECRET=<random string>
APP_URL=http://localhost:3000
PUBLIC_BASE_URL=https://your-tunnel.example.com`}</Code>
          </Step>

          <Step n={2} title="Start infrastructure">
            <Code>{`docker compose up -d`}</Code>
            <p>This brings up Postgres, Redis and MinIO (S3-compatible media storage).</p>
          </Step>

          <Step n={3} title="Install and migrate">
            <Code>{`npm install
npm run db:migrate`}</Code>
          </Step>

          <Step n={4} title="Start the three processes">
            <p>Each in its own terminal:</p>
            <Code>{`npm run dev:web      # UI + /api/v1  → :3000
npm run dev:ingress  # provider webhooks → :4000
npm run dev:worker   # queues, apply, dispatch, delivery`}</Code>
          </Step>

          <Step n={5} title="Create the first user">
            <Code>{`npm run user:create`}</Code>
            <p>The command creates a user in a tenant and prints the credentials you sign in with.</p>
          </Step>

          <Step n={6} title="Sign in and mint a token">
            <p>
              Open <Mono>http://localhost:3000</Mono>, sign in, then open <b>Developer tokens</b> and
              create a token. The plaintext <Mono>sk_live_…</Mono> is shown once — copy it. It
              authenticates API calls, not the browser.
            </p>
          </Step>

          <Step n={7} title="Create a profile and connect a channel">
            <p>
              A profile is one end customer (<Mono>externalId</Mono> = your customer id). Create one
              with the API or seed demo data, then connect a channel and send a message.
            </p>
            <Code title="Create a profile">{`curl -X POST http://localhost:3000/api/v1/profiles \\
  -H "Authorization: Bearer sk_live_…" \\
  -H "content-type: application/json" \\
  -d '{"externalId":"cus_demo_001","name":"Acme Corp"}'`}</Code>
            <p>
              Or run <Mono>npm run seed:demo</Mono> to create a demo tenant and profile, then use{' '}
              <b>Channels</b> in the UI.
            </p>
          </Step>
        </Steps>
      </Section>

      <Section title="Ports and URLs">
        <Table
          columns={['Service', 'Address', 'Notes']}
          rows={[
            ['Web (UI + API)', 'http://localhost:3000', 'Next.js app; LinkedIn OAuth callback lives here'],
            ['Ingress', 'http://localhost:4000', 'Provider webhooks — verify, insert, enqueue, 2xx'],
            ['Postgres', 'localhost:5432', 'Source of truth'],
            ['Redis', 'localhost:6379', 'Queues (BullMQ)'],
            ['MinIO (S3)', 'http://localhost:9000', 'Media storage'],
          ]}
        />
      </Section>

      <Section title="Give providers a public URL">
        <p>
          Providers must reach Relay over HTTPS. <Mono>PUBLIC_BASE_URL</Mono> is the base they call;
          Relay also reads <Mono>.public-url</Mono> on every use, and{' '}
          <Mono>npm run tunnel:ingress</Mono> writes the current quick-tunnel hostname there.
        </p>
        <Code title="Two tunnels, two jobs">{`# webhooks (Telegram / iMessage / LINE / WhatsApp) → ingress :4000
npm run tunnel:ingress

# LinkedIn OAuth callback → web app :3000
cloudflared tunnel --url http://localhost:3000`}</Code>
        <Callout tone="warn" title="A quick tunnel changes hostname on restart.">
          Repaste the new URL wherever it is stored: the provider dashboard (LoopMessage, Telegram,
          LINE) and the LinkedIn app redirect URI. Relay picks up <Mono>.public-url</Mono> automatically.
        </Callout>
      </Section>

      <Section title="Connect a channel">
        <ul>
          <li>
            <Link href="/docs/telegram">Telegram</Link> — two-way messaging with your own bot.
          </li>
          <li>
            <Link href="/docs/imessage">iMessage</Link> — LoopMessage sandbox, text only.
          </li>
          <li>
            <Link href="/docs/line">LINE</Link> — Official Account Messaging API, text-only inbox.
          </li>
          <li>
            <Link href="/docs/whatsapp">WhatsApp</Link> — Meta Business Cloud API, live inbox and
            templates.
          </li>
          <li>
            <Link href="/docs/linkedin">LinkedIn</Link> — publishing only.
          </li>
          <li>
            <Link href="/docs/instagram">Instagram</Link> — professional account photo/carousel
            publishing, public comments and DMs.
          </li>
        </ul>
      </Section>

      <Section title="Where to look next">
        <ul>
          <li>
            <Link href="/docs/how-relay-works">How Relay works</Link> — the pipelines and the
            guarantees behind them.
          </li>
          <li>
            <Link href="/docs/api">API reference</Link> — every endpoint, value and error code.
          </li>
          <li>
            <Link href="/docs/troubleshooting">Troubleshooting</Link> — when a message does not
            arrive.
          </li>
        </ul>
      </Section>
    </>
  );
}
