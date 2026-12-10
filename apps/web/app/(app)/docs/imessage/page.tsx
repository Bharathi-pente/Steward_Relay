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

export const metadata = { title: 'iMessage setup · Relay Docs' };

export default function ImessageDocsPage() {
  return (
    <>
      <DocHeader kicker="Channels" title="iMessage">
        iMessage runs on LoopMessage&apos;s sandbox: text only, a five-contact limit, and free-form
        replies only inside a 24-hour window. Relay holds the API key and the webhook secret; neither
        is ever shown again.
      </DocHeader>

      <Callout tone="info" title="The contact must go first.">
        The sandbox cannot start a conversation. A reply is only allowed within 24 hours of the
        contact&apos;s last message, so the first inbound message is what opens the thread.
      </Callout>

      <Section title="Values you need">
        <Table
          columns={['Setting', 'Value / format', 'Notes']}
          rows={[
            ['LoopMessage API key', 'Organisation API key', 'Entered in Relay, sealed, never returned.'],
            ['Webhook secret', 'At least 32 characters', 'The same value goes in Relay and in LoopMessage.'],
            ['Webhook URL', <Mono>{'https://<public>/api/webhooks/imessage/<connectionId>'}</Mono>, 'Shown on the Channels card; uses the ingress (:4000).'],
            ['Webhook header', <Mono>Authorization: &lt;secret&gt;</Mono>, 'LoopMessage sends this on every call; Relay compares a hash.'],
            ['Limits', '5 contacts · 24h window · text only', 'Sandbox constraints.'],
          ]}
        />
      </Section>

      <Section title="Set it up">
        <Steps>
          <Step n={1} title="Get the LoopMessage API key">
            From your LoopMessage organisation settings, copy the API key Relay will use to send.
          </Step>

          <Step n={2} title="Choose the webhook secret">
            Generate one value of at least 32 characters. You will paste it twice: into Relay and as
            the <b>Sandbox Webhook Header</b> in LoopMessage. If they differ, Relay answers 403 and
            stores nothing.
          </Step>

          <Step n={3} title="Connect in Relay">
            Open <Link href="/channels">Channels → iMessage</Link>, enter a label, the API key and the
            webhook secret, then press <b>Connect iMessage</b>.
          </Step>

          <Step n={4} title="Copy the webhook URL">
            The iMessage card shows the exact webhook URL for this connection — including the
            connection id. Copy it; it is the only value LoopMessage should call.
          </Step>

          <Step n={5} title="Set LoopMessage webhook settings">
            In LoopMessage → Sandbox, set <b>Webhook URL</b> to the copied URL and{' '}
            <b>Sandbox Webhook Header</b> to the same secret. Save.
          </Step>

          <Step n={6} title="Add and pair a contact">
            Add a contact by phone number or Apple ID under the iMessage card. The contact sends the
            join message from the registered identity; the first inbound message creates the thread.
          </Step>

          <Step n={7} title="Send a test">
            Press <b>Send test</b> to the first enabled contact, then reply from the device. Confirm
            delivery in <Link href="/events">Events → iMessage webhooks</Link>.
          </Step>
        </Steps>
      </Section>

      <Section title="What the events mean">
        <Table
          columns={['You see', 'Means', 'Fix']}
          rows={[
            ['No rows in iMessage webhooks', 'LoopMessage never reached the ingress', 'Wrong URL, dead tunnel, or ingress not running'],
            ['HTTP 403 in LoopMessage', 'Header secret does not match', 'Set the same secret in both places'],
            ['HTTP 404 in LoopMessage', 'Wrong path or connection id', 'Use the URL copied from the card, unchanged'],
            ['Row stored but no message in Inbox', 'Worker not applying', 'Start dev:worker and check Redis'],
          ]}
        />
      </Section>

      <Code title="The webhook shape">{`POST https://<public>/api/webhooks/imessage/<connectionId>
Authorization: <the same webhook secret>
Content-Type: application/json`}</Code>

      <Callout tone="warn" title="Use the ingress URL, not the web URL.">
        The iMessage webhook is served by the ingress process on port 4000. The web app on 3000 is for
        the UI and the LinkedIn OAuth callback — pointing LoopMessage at it returns 404.
      </Callout>
    </>
  );
}
