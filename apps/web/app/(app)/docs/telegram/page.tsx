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

export const metadata = { title: 'Telegram setup · Relay Docs' };

export default function TelegramDocsPage() {
  return (
    <>
      <DocHeader kicker="Channels" title="Telegram">
        Two-way messaging through your own bot. Relay validates the bot token with Telegram before
        storing it, encrypts it, and never returns it again.
      </DocHeader>

      <Callout tone="info" title="What this channel can do.">
        Typing indicators and edits are supported. Telegram does <b>not</b> expose read receipts, so
        Relay never claims &quot;Seen&quot;. A connection can start conversations.
      </Callout>

      <Section title="Values you need">
        <Table
          columns={['Setting', 'Value / format', 'Notes']}
          rows={[
            ['Bot token', <Mono>123456789:AAH…</Mono>, 'From @BotFather; validated with getMe before it is stored.'],
            ['Inbound webhook', <Mono>{'/api/webhooks/telegram/<connectionId>'}</Mono>, 'Served by the ingress on :4000.'],
            ['Webhook secret', <Mono>TELEGRAM_WEBHOOK_SECRET</Mono>, 'Sent as X-Telegram-Bot-Api-Secret-Token; must match verify-side value.'],
            ['Pull fallback', <Mono>getUpdates</Mono>, 'The worker polls when no public webhook is registered.'],
            ['Read receipts', 'not exposed', 'A platform limit, not a bug.'],
          ]}
        />
      </Section>

      <Section title="Set it up">
        <Steps>
          <Step n={1} title="Create a bot">
            In Telegram, message <Mono>@BotFather</Mono>, run <Mono>/newbot</Mono>, choose a name and
            a username, then copy the token it prints.
          </Step>

          <Step n={2} title="Connect it in Relay">
            Open <Link href="/channels">Channels → Telegram</Link>, paste the token (and an optional
            label), then press <b>Validate &amp; connect</b>. Relay calls <Mono>getMe</Mono>, seals the
            token and creates the account.
          </Step>

          <Step n={3} title="Connect a chat">
            Send a message to the bot from the account that should receive updates. Relay discovers
            the chat and lists it as a destination. For a channel, add the bot and use{' '}
            <b>Advanced → Enter a chat id</b> with the <Mono>@channel</Mono> or numeric id.
          </Step>

          <Step n={4} title="Enable the webhook">
            Press <b>Enable webhook</b> on the connection. This needs a reachable public URL —{' '}
            <Mono>PUBLIC_BASE_URL</Mono> or the value written to <Mono>.public-url</Mono>. Without a
            public URL, the worker falls back to long polling.
          </Step>

          <Step n={5} title="Send a test">
            Press <b>Send test</b> on the first enabled chat. Then reply from Telegram: the message
            should appear in <Link href="/inbox">Inbox</Link>.
          </Step>

          <Step n={6} title="Confirm inbound">
            Open <Link href="/events">Events</Link> → <b>Inbound messages</b>. A missing row means the
            webhook never reached the ingress (wrong host, dead tunnel, wrong secret).
          </Step>
        </Steps>
      </Section>

      <Section title="Disconnecting">
        <p>
          Disconnecting stops Relay sending and sets the account to <Mono>disconnected</Mono>. It does
          not delete the connection or its chats: Telegram reserves the bot id, so reconnecting with
          a token for the same bot restores it. Chats stay paused until you re-enable them.
        </p>
      </Section>

      <Code title="Connect a bot over the API">{`curl -X POST http://localhost:3000/api/v1/telegram/connections \\
  -H "Authorization: Bearer sk_live_…" \\
  -H "content-type: application/json" \\
  -d '{"botToken":"123456789:AAH…","displayName":"Support bot"}'`}</Code>

      <Callout tone="warn" title="A dead tunnel looks like silence.">
        If the webhook URL points at a hostname that no longer resolves, Telegram retries and gives
        up. Check the tunnel, then re-register the webhook. See{' '}
        <Link href="/docs/troubleshooting">Troubleshooting</Link>.
      </Callout>
    </>
  );
}
