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

      <Section title="LINE is not in the Inbox">
        <p>
          Open <Link href="/events">Events</Link> and check for LINE webhook rows. LINE messages only
          enter Inbox after a signed webhook is stored and the worker applies it.
        </p>
        <Table
          columns={['Symptom', 'Cause', 'Fix']}
          rows={[
            [
              'Verify in LINE returns 403',
              'Stored Channel secret does not match LINE',
              'Copy the current Channel secret from LINE → Basic settings and reconnect LINE in Channels, then click Verify again',
            ],
            [
              'Verify returns 404',
              'Wrong webhook URL or account id',
              'Copy the exact URL from the LINE card in Channels',
            ],
            [
              'Verify returns 525 / 530',
              'Ingress tunnel is down',
              'Restart the cloudflared ingress tunnel and repaste the URL from the card',
            ],
            [
              '“LINE is unreachable: fetch failed”',
              'Host DNS resolves api.line.me to an unreachable IP',
              'Set LINE_DNS_SERVERS=8.8.8.8,1.1.1.1 and restart web/worker, or fix host DNS',
            ],
            [
              'Verify 200, no Inbox message',
              'Use webhook is off, the user has not added the Official Account as a friend, or no new text was sent',
              'Enable Use webhook in LINE, add the Official Account as a friend, and send a new text message',
            ],
          ]}
        />
        <Callout tone="warn" title="Updating the Channel secret in LINE requires reconnecting in Relay.">
          Relay signs nothing with the Channel secret; it verifies LINE&apos;s webhook signature with
          the stored copy. After rotating the secret in LINE, reconnect the LINE channel in Channels
          with the new secret, then Verify again.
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

      <Section title="WhatsApp is not connecting or receiving">
        <Table
          columns={['Symptom', 'Cause', 'Fix']}
          rows={[
            [
              'Callback verification fails 403',
              'Meta Verify token differs from WHATSAPP_VERIFY_TOKEN',
              'Paste the exact server value with no spaces; restart ingress after changing .env',
            ],
            [
              'Signed POST returns 403',
              'WHATSAPP_APP_SECRET is not the real Meta App Secret',
              'Copy Meta App Dashboard → App settings → Basic → App Secret into .env and restart ingress',
            ],
            [
              '“WhatsApp is not configured”',
              'WHATSAPP_ENABLED / WHATSAPP_APP_ID / secret missing',
              'Set all three and WHATSAPP_GRAPH_API_VERSION, then restart web and worker',
            ],
            [
              'Connect says phone not found under WABA',
              'Wrong WABA/Phone Number ID or token lacks asset access',
              'Check Meta API Setup values and system-user asset permissions',
            ],
            [
              'Verify 200 but no production messages',
              'Meta app unpublished or WABA not subscribed',
              'Press Subscribe WABA; use test recipients until app is published/approved',
            ],
            [
              'Customer window closed',
              'More than 24h since last customer message',
              'Send an APPROVED template after syncing templates',
            ],
            [
              'No Inbox thread after template/test',
              'Use webhook disabled, no inbound reply, or worker stopped',
              'Enable Use webhook, send a new reply from the test recipient, check Events and dev:worker',
            ],
          ]}
        />
        <Callout tone="warn" title="App-level Verify is not account-level readiness.">
          A working GET handshake proves only the verify token and tunnel. Credentials validation,
          WABA subscription, inbound webhook and outbound test are tracked separately in the
          Channels → WhatsApp diagnostics; unpublished Meta apps receive only dashboard test
          webhooks.
        </Callout>
      </Section>

      <Section title="A tunnel was restarted">
        <p>
          Quick-tunnel hostnames change on every restart. Relay follows <Mono>.public-url</Mono>{' '}
          automatically, but the provider dashboards and OAuth portals do not.
        </p>
        <Code>{`# restart the ingress tunnel (webhooks)
npm run tunnel:ingress

# restart the web tunnel (LinkedIn OAuth)
cloudflared tunnel --url http://localhost:3000`}</Code>
        <Callout tone="warn" title="After a restart:">
          Re-paste the new webhook URL into LoopMessage (and the header secret), Telegram, and LINE
          (copy the new URL from the LINE card). Re-paste the new callback into the LinkedIn portal
          and Relay&apos;s LinkedIn settings.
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
            <Link href="/docs/imessage">iMessage</Link>, <Link href="/docs/line">LINE</Link>,{' '}
            <Link href="/docs/linkedin">LinkedIn</Link>.
          </li>
        </ul>
      </Section>
    </>
  );
}
