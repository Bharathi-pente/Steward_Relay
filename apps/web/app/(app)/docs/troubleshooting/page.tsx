import Link from 'next/link';
import {
  Callout,
  Code,
  DocHeader,
  Mono,
  Section,
  Table,
} from '../_components/docs-ui';

export const metadata = { title: 'Troubleshooting · Relay Docs' };

export default function TroubleshootingDocsPage() {
  return (
    <>
      <DocHeader kicker="Reference" title="Troubleshooting">
        Most &quot;messages are not arriving&quot; problems are one of four things: a dead tunnel, a
        wrong webhook URL, a secret mismatch, or a worker that is not running. Work through them in
        that order.
      </DocHeader>

      <Section title="First, check the health of each process">
        <Table
          columns={['Check', 'Expected', 'If not']}
          rows={[
            [<Mono>{'GET http://localhost:3000/api/health'}</Mono>, <Mono>{'200 {"service":"web"}'}</Mono>, 'Start dev:web'],
            [<Mono>GET http://localhost:4000/health</Mono>, <Mono>{'200 {"service":"ingress"}'}</Mono>, 'Start dev:ingress'],
            ['Worker logs', 'queue consumer lines', 'Start dev:worker; check REDIS_URL'],
            ['Tunnel <Mono>/ready</Mono>', '200', 'Tunnel is down — restart cloudflared'],
          ]}
        />
      </Section>

      <Section title="iMessage is not in the Inbox">
        <p>
          Open <Link href="/events">Events → iMessage webhooks</Link>. That list is the first place to
          look, because it separates &quot;the provider never called&quot; from &quot;it called and we
          could not use it&quot;.
        </p>
        <Table
          columns={['What you see', 'Meaning', 'Fix']}
          rows={[
            ['No rows at all', 'LoopMessage never reached the ingress', 'Wrong URL, dead tunnel, or ingress not running'],
            ['403 responses in LoopMessage', 'Webhook header secret mismatch', 'Use the same secret in Relay and LoopMessage'],
            ['404 responses in LoopMessage', 'Wrong path or connection id', 'Copy the URL from the Channels card, unchanged'],
            ['Row stored, no Inbox message', 'Worker not applying events', 'Start dev:worker; confirm Redis is reachable'],
          ]}
        />
        <Callout tone="warn" title="Use the :4000 URL for iMessage.">
          The iMessage webhook is served by the ingress, not the web app. A URL pointing at :3000
          returns 404. The card shows the exact connection-specific URL.
        </Callout>
      </Section>

      <Section title="Telegram is not receiving">
        <ul>
          <li>
            The webhook must be enabled on the connection, with a reachable{' '}
            <Mono>PUBLIC_BASE_URL</Mono>. Without it, the worker uses long polling via{' '}
            <Mono>getUpdates</Mono>.
          </li>
          <li>
            A wrong <Mono>X-Telegram-Bot-Api-Secret-Token</Mono> is rejected with 400; nothing is
            stored. Re-register the webhook after changing the secret.
          </li>
          <li>
            For a channel, confirm the bot is an admin and that the destination is enabled.
          </li>
        </ul>
      </Section>

      <Section title="LinkedIn connect fails">
        <Table
          columns={['Symptom', 'Cause', 'Fix']}
          rows={[
            ['LinkedIn says redirect_uri does not match', 'Portal and Relay differ', 'Make both exactly the callback URL, including https and path'],
            ['Consent succeeds, back to Relay with error', 'Callback host dead or state mismatch', 'Use a live tunnel to :3000; retry from the same browser'],
            ['"app not configured"', 'No client id/secret saved', 'Channels → LinkedIn → save the application first'],
            ['Post refused (403)', 'Missing product or scope', 'Add Share on LinkedIn + OpenID Connect; check scopes'],
          ]}
        />
      </Section>

      <Section title="Slack is not reaching the Inbox">
        <ul>
          <li>
            Relay also <b>polls</b> the connected channel every few seconds, so the Events API is
            optional. If polling shows nothing, confirm the bot is in the channel and has{' '}
            <Mono>channels:history</Mono>.
          </li>
          <li>
            Selecting a channel failing with <Mono>missing_scope</Mono>: add the named scope in
            Slack → OAuth &amp; Permissions and reinstall. Public channels need{' '}
            <Mono>channels:read</Mono>; private channels also need <Mono>groups:read</Mono>.
          </li>
          <li>
            If you use the Events API, the Request URL must be verified and the app signing secret
            must equal <Mono>SLACK_SIGNING_SECRET</Mono>.
          </li>
        </ul>
      </Section>

      <Section title="Discord is not reaching the Inbox">
        <ul>
          <li>
            Human messages arrive with <b>empty content</b>: enable the <b>Message Content</b>
            privileged intent (Discord → Bot) and send a new message.
          </li>
          <li>
            Nothing arrives at all: the bot needs View Channel + Read Message History, and must be
            able to see the selected channel.
          </li>
          <li>
            Replies from the Inbox target the channel id, so a <Mono>channel_not_found</Mono> error
            would indicate the conversation was created without a channel ref.
          </li>
        </ul>
      </Section>

      <Section title="A tunnel was restarted">
        <p>
          Quick-tunnel hostnames change on every restart. Relay follows <Mono>.public-url</Mono>{' '}
          automatically, but two things do not: the provider dashboard and the LinkedIn portal.
        </p>
        <Code>{`# restart the ingress tunnel (webhooks)
npm run tunnel:ingress

# restart the web tunnel (LinkedIn OAuth)
cloudflared tunnel --url http://localhost:3000`}</Code>
        <Callout tone="warn" title="After a restart:">
          Re-paste the new webhook URL into LoopMessage (and the header secret). Re-paste the new
          callback into the LinkedIn portal and Relay&apos;s LinkedIn settings.
        </Callout>
      </Section>

      <Section title="Accepted, but nothing appears">
        <p>
          Ingress only records and enqueues; the worker applies. If <Mono>POST</Mono> returns 201 but
          the Inbox stays empty, the worker is not running or Redis is unreachable. Start{' '}
          <Mono>npm run dev:worker</Mono> and check its logs. A 5xx on a send is ambiguous by design —
          reconcile before retrying with the same idempotency key.
        </p>
      </Section>

      <Section title="Still stuck">
        <ul>
          <li>
            Check <Link href="/events">Events</Link> across all tabs: outbound deliveries, inbound
            messages, iMessage webhooks, ingress events, dead letters.
          </li>
          <li>
            Confirm the account is <b>active</b> on <Link href="/channels">Channels</Link>; a
            needs-reconnect account is listed and disabled with a reason.
          </li>
          <li>
            Re-read the channel&apos;s values: <Link href="/docs/telegram">Telegram</Link>,{' '}
            <Link href="/docs/imessage">iMessage</Link>, <Link href="/docs/linkedin">LinkedIn</Link>.
          </li>
        </ul>
      </Section>
    </>
  );
}
