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

export const metadata = { title: 'LINE setup · Relay Docs' };

export default function LineDocsPage() {
  return (
    <>
      <DocHeader kicker="Channels" title="LINE">
        LINE connects an Official Account through the Messaging API. It is a text-only, inbox-only
        channel: signed webhooks bring user messages into Relay, and replies go out through the LINE
        push API. LINE is not a Publish target in this version.
      </DocHeader>

      <Callout tone="info" title="LINE lives in Inbox, not Publish.">
        Official Accounts do not have a social feed post. Read and answer LINE conversations in{' '}
        <Link href="/inbox">Inbox</Link>; use <Link href="/publish">Publish</Link> for the publishing
        channels.
      </Callout>

      <Section title="Values you need">
        <Table
          columns={['Setting', 'Value / format', 'Notes']}
          rows={[
            [
              'Channel ID',
              'Numeric channel id',
              'LINE Developers Console → Basic settings (e.g. 2013188773).',
            ],
            [
              'Channel secret',
              '32-character secret',
              'Basic settings → Channel secret. Stored sealed; never shown again. Regenerating it in LINE requires reconnecting in Relay.',
            ],
            [
              'Channel access token',
              'Long-lived token',
              'Messaging API → Channel access token (long-lived). Validated with /v2/bot/info before saving.',
            ],
            [
              'Bot user ID',
              <Mono>U…</Mono>,
              'Resolved from /v2/bot/info and used to verify the webhook destination.',
            ],
            [
              'Webhook URL',
              <Mono>{'https://<public>/api/webhooks/line/<accountId>'}</Mono>,
              'Shown on the LINE card after connecting. Uses the ingress (:4000), not the web app.',
            ],
            ['Text limit', '5000 characters', 'Text-only MVP.'],
            [
              'Inbox',
              'webhook-driven',
              'Signed LINE webhook; no polling and no history backfill.',
            ],
          ]}
        />
      </Section>

      <Section title="Set it up">
        <Steps>
          <Step n={1} title="Prepare the LINE channel">
            In LINE Developers Console, enable the Messaging API for the Official Account, then
            issue a long-lived Channel access token under Messaging API. Copy the Channel ID and
            Channel secret from Basic settings.
          </Step>

          <Step n={2} title="Connect in Relay">
            Open <Link href="/channels">Channels → LINE</Link>, enter the Channel ID, Channel
            secret and Channel access token, and press <b>Connect LINE</b>. Relay validates the
            token with <Mono>/v2/bot/info</Mono> and seals the credential.
          </Step>

          <Step n={3} title="Copy the webhook URL">
            The LINE card shows the exact webhook URL for this connection, including Relay&apos;s
            account id. Copy it; it is the only URL LINE should call.
          </Step>

          <Step n={4} title="Paste and verify in LINE">
            In LINE Developers Console → <b>Messaging API → Webhook URL</b>, paste the URL, click{' '}
            <b>Update</b>, then <b>Verify</b>, and enable <b>Use webhook</b>. A signed empty-event
            Verify request returns 200; the LINE card then shows <b>webhook verified</b>.
          </Step>

          <Step n={5} title="Add the account and send a test">
            Add the Official Account as a friend from a personal LINE account, disable conflicting
            greeting/auto-reply messages, then send a text message. It appears in{' '}
            <Link href="/inbox">Inbox</Link> with platform <Mono>line</Mono>.
          </Step>

          <Step n={6} title="Reply from the Inbox">
            The composer sends through <Mono>POST /v2/bot/message/push</Mono> with a stable{' '}
            <Mono>X-Line-Retry-Key</Mono>. LINE acceptance is not the same as delivery or read
            confirmation.
          </Step>
        </Steps>
      </Section>

      <Section title="Webhook behavior">
        <ul>
          <li>
            Relay verifies <Mono>x-line-signature</Mono> — HMAC-SHA256 over the exact raw body,
            base64 encoded — before parsing. An invalid signature returns 403 and stores nothing.
          </li>
          <li>
            Real events must have a <Mono>destination</Mono> equal to the connected bot&apos;s user
            ID. Empty-event Verify requests only need a valid signature.
          </li>
          <li>
            Events are deduped by account + <Mono>webhookEventId</Mono>. A redelivery returns 200
            without creating a second message.
          </li>
          <li>
            This version handles direct <b>text</b> messages only. Group/room messages, media,
            follow/unfollow, unsend and standby events are ignored for now.
          </li>
          <li>
            New inbound messages also emit <Mono>message.received</Mono> to registered outbound
            webhooks.
          </li>
        </ul>
      </Section>

      <Section title="If Verify returns 403">
        <Callout tone="warn" title="The stored Channel secret does not match LINE.">
          LINE signs Verify with the channel&apos;s current Channel secret. A 403 usually means the
          secret was regenerated in LINE after the account was connected.
        </Callout>
        <Steps>
          <Step n={1} title="Copy the current secret">
            LINE Developers Console → <b>Basic settings → Channel secret</b>.
          </Step>
          <Step n={2} title="Reconnect LINE in Relay">
            Open <b>Channels → LINE</b>, expand <b>Reconnect or connect another LINE channel</b>,
            enter the Channel ID, current Channel secret and access token, then press{' '}
            <b>Connect LINE</b>.
          </Step>
          <Step n={3} title="Verify again">
            Return to LINE → Messaging API → Webhook URL and click <b>Verify</b>.
          </Step>
        </Steps>
      </Section>

      <Section title="Troubleshooting">
        <Table
          columns={['What you see', 'Meaning', 'Fix']}
          rows={[
            [
              'Verify returns 403',
              'Stored Channel secret does not match LINE',
              'Reconnect LINE in Channels with the current Basic settings secret',
            ],
            [
              'Verify returns 404',
              'Wrong webhook URL or account id',
              'Copy the exact URL from the LINE card, unchanged',
            ],
            [
              'Verify returns 525 / 530',
              'Ingress tunnel is down',
              'Restart the cloudflared ingress tunnel and paste the new URL from the card',
            ],
            [
              '“LINE is unreachable: fetch failed”',
              'Host DNS resolves api.line.me to an unreachable IP',
              'Set LINE_DNS_SERVERS=8.8.8.8,1.1.1.1 and restart web/worker, or fix host DNS',
            ],
            [
              'Verify returns 200, no Inbox thread',
              'Use webhook is off, the user is not a friend, or no new message',
              'Enable Use webhook, add the Official Account as a friend, and send a new text',
            ],
          ]}
        />
      </Section>

      <Section title="Optional DNS override">
        <p>
          If an ISP or router resolves <Mono>api.line.me</Mono> to an unreachable edge IP, set{' '}
          <Mono>LINE_DNS_SERVERS</Mono> to comma-separated public resolvers. Only LINE API hostnames
          use them; all other requests keep the normal system resolver.
        </p>
        <Code title=".env">{`LINE_DNS_SERVERS=8.8.8.8,1.1.1.1`}</Code>
      </Section>

      <Section title="Current limits">
        <ul>
          <li>Text messages only; no image, video, audio or file send/receive.</li>
          <li>Direct user conversations only; group and room support is a later phase.</li>
          <li>Push sends require the user to have added the Official Account as a friend.</li>
          <li>No Publish target and no conversation history backfill.</li>
          <li>
            Rotating the Channel secret in LINE breaks the stored copy until you reconnect in
            Channels — Relay never displays stored secrets.
          </li>
        </ul>
      </Section>
    </>
  );
}
