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

export const metadata = { title: 'WhatsApp setup · Relay Docs' };

export default function WhatsAppDocsPage() {
  return (
    <>
      <DocHeader kicker="Channels" title="WhatsApp">
        WhatsApp connects a Meta WhatsApp Business Cloud API sender. It is a live inbox channel:
        signed webhooks bring customer messages and delivery statuses into Relay, and replies are
        queued through the worker and sent through Meta Graph API. It is not a Publish target.
      </DocHeader>

      <Callout tone="info" title="Live-only connector.">
        Relay validates real Meta credentials before saving an account. There is no mock runtime or
        fake connected state. Without Meta configuration the WhatsApp UI stays disabled.
      </Callout>

      <Section title="Environment values">
        <Table
          columns={['Variable', 'Value', 'Notes']}
          rows={[
            [<Mono>WHATSAPP_ENABLED</Mono>, 'true / false', 'Rollout gate; false keeps WhatsApp disabled.'],
            [<Mono>WHATSAPP_APP_ID</Mono>, 'Meta app id', 'Required for connecting accounts.'],
            [<Mono>WHATSAPP_GRAPH_API_VERSION</Mono>, 'v27.0', 'Pinned Graph version; never unversioned.'],
            [<Mono>WHATSAPP_APP_SECRET</Mono>, 'Meta App Secret', 'Verifies POST webhook signatures. Keep in the secret store, never Git.'],
            [<Mono>WHATSAPP_VERIFY_TOKEN</Mono>, 'high-entropy token', 'Must exactly match Meta’s webhook Verify token.'],
            [<Mono>WHATSAPP_WEBHOOK</Mono>, <Mono>{'/api/webhooks/whatsapp'}</Mono>, 'Served by ingress (:4000), not the web app.'],
          ]}
        />
      </Section>

      <Section title="Account values">
        <Table
          columns={['Setting', 'Value', 'Notes']}
          rows={[
            ['Display label', 'optional text', 'User-facing name shown in Channels.'],
            ['WABA ID', 'numeric Meta id', 'WhatsApp Business Account ID.'],
            ['Phone Number ID', 'numeric Meta id', 'Meta phone-number id, not the phone number itself.'],
            ['Access token', 'secret', 'Validated with Graph; sealed and never shown again. Use a system-user token for production.'],
            ['24-hour window', '24 hours', 'Free-form replies only within 24h of the last customer message; otherwise an approved template is required.'],
            ['Templates', 'Meta statuses', 'Sync from Meta; only APPROVED templates can be sent.'],
          ]}
        />
      </Section>

      <Section title="Set it up">
        <Steps>
          <Step n={1} title="Configure Relay environment">
            Put the real Meta App ID, App Secret, verify token and pinned Graph version in the secret
            config, set <Mono>WHATSAPP_ENABLED=true</Mono>, and restart web, ingress and worker.
            <Code>{`WHATSAPP_ENABLED=true
WHATSAPP_APP_ID=<meta-app-id>
WHATSAPP_GRAPH_API_VERSION=v27.0
WHATSAPP_APP_SECRET=<meta-app-secret>
WHATSAPP_VERIFY_TOKEN=<verify-token>`}</Code>
          </Step>

          <Step n={2} title="Configure Meta webhook">
            In Meta App Dashboard → WhatsApp → Configuration, set Callback URL to
            <Mono>{'https://<public-ingress>/api/webhooks/whatsapp'}</Mono> and Verify token to the
            exact server value. Click Verify and subscribe to <b>messages</b>. The GET handshake
            must return HTTP 200 and the raw challenge text.
          </Step>

          <Step n={3} title="Connect the sender">
            Open <Link href="/channels">Channels → WhatsApp</Link>, enter label, WABA ID, Phone
            Number ID and access token, and press <b>Save &amp; Validate</b>. Relay checks the phone
            belongs to that WABA via Graph before saving.
          </Step>

          <Step n={4} title="Subscribe the WABA">
            Press <b>Subscribe WABA</b> in the card. Meta confirms the subscribed app; GET callback
            verification alone is not proof that production events will arrive.
          </Step>

          <Step n={5} title="Sync templates and test">
            Press <b>Sync templates</b> to fetch real Meta approval states. Send an approved template
            to a consented test recipient first, then have the recipient reply. Inbound messages and
            statuses appear in <Link href="/inbox">Inbox</Link> and Events.
          </Step>

          <Step n={6} title="Publish the Meta app">
            Meta unpublished apps only receive dashboard test webhooks. Complete App Review,
            business verification, recipient allowlisting, phone registration and billing as
            applicable before expecting production delivery.
          </Step>
        </Steps>
      </Section>

      <Section title="Messaging behavior">
        <ul>
          <li>Inbox sends are queued durably, not called synchronously from the UI or API.</li>
          <li>Free-form text is allowed only inside the 24-hour customer service window and is rechecked by the worker before dispatch.</li>
          <li>Outside the window only approved templates are allowed; Relay checks the synced template status is <Mono>APPROVED</Mono>.</li>
          <li>Provider 2xx means accepted with a real <Mono>wamid</Mono>, not delivered or read.</li>
          <li>Timeout or lost provider response marks the job <Mono>outcome_unknown</Mono>; Relay never blindly resends.</li>
          <li>Status webhooks are stored as history and projected monotonically; read is never downgraded to delivered or sent.</li>
          <li>Unknown statuses are preserved without inventing a meaning.</li>
        </ul>
      </Section>

      <Section title="Troubleshooting">
        <Table
          columns={['Symptom', 'Cause', 'Fix']}
          rows={[
            ['Callback verification fails 403', 'Verify token differs from Relay', 'Use the exact WHATSAPP_VERIFY_TOKEN value, no spaces; check ingress is running'],
            ['Callback 404 / 525 / 530', 'Wrong URL, wrong port or dead tunnel', 'Use https://<current-public-ingress>/api/webhooks/whatsapp'],
            ['Signed POST returns 403', 'WHATSAPP_APP_SECRET is wrong', 'Replace with the real Meta App Secret and restart ingress'],
            ['“WhatsApp is not configured”', 'WHATSAPP_ENABLED/APP_ID/SECRET missing', 'Fill .env and restart web + worker'],
            ['Connect says phone not found under WABA', 'Wrong IDs or token lacks asset access', 'Check WABA ID, Phone Number ID and token permissions in Meta'],
            ['No Inbox message after reply', 'Use webhook off, app unpublished, or WABA not subscribed', 'Enable webhook, subscribe WABA, use a test recipient while unpublished'],
            ['Send blocked: customer_window_closed', 'More than 24h since last customer message', 'Send an APPROVED template synced from Meta'],
            ['Template not approved', 'Template status is not APPROVED in Relay', 'Sync templates in Channels → WhatsApp'],
          ]}
        />
      </Section>

      <Section title="Current boundaries">
        <ul>
          <li>Messaging only; WhatsApp is not a social Publish target.</li>
          <li>Direct customer conversations; group/community/calls and status publishing are out of scope.</li>
          <li>No historical chat backfill; Relay stores only messages received or sent through it.</li>
          <li>Media metadata is captured and outbound API accepts Meta media IDs/HTTPS links; binary inbound download/scan and composer attachment UI remain follow-up hardening.</li>
        </ul>
      </Section>
    </>
  );
}
