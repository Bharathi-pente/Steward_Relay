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

export const metadata = { title: 'Bluesky setup · Relay Docs' };

export default function BlueskyDocsPage() {
  return (
    <>
      <DocHeader kicker="Channels" title="Bluesky">
        Bluesky is a publishing and direct-message channel over the AT Protocol. V1 connects with an
        app password: Relay opens a session, seals the access and refresh tokens, and never stores
        the password itself.
      </DocHeader>

      <Section title="Values you need">
        <Table
          columns={['Setting', 'Value / format', 'Notes']}
          rows={[
            ['Handle', <Mono>name.bsky.social</Mono>, 'The account handle, not the email address.'],
            [
              'App password',
              'xxxx-xxxx-xxxx-xxxx',
              'Created at bsky.app → Settings → App passwords. Never use the account password.',
            ],
            ['Direct messages', 'optional', 'Enable DM access on the app password if Relay should read and send chats.'],
            ['Identity', <Mono>did:plc:…</Mono>, 'The DID is the stable account identity; the handle can change.'],
            ['Text limit', '300 graphemes', 'Validated before the post is created.'],
            ['Images', 'up to 4 · JPEG/PNG/GIF · 2 MB each', 'Uploaded as AT Protocol blobs; the returned blob is used verbatim.'],
            ['Inbox', 'polled, not pushed', 'Bluesky has no private-DM webhook, so Relay polls the chat service.'],
          ]}
        />
      </Section>

      <Section title="Set it up">
        <Steps>
          <Step n={1} title="Create the app password">
            Sign in at <Mono>bsky.app</Mono>, open <b>Settings → App passwords</b>, create one named
            Relay, and enable direct-message access if messaging is needed. Copy it immediately;
            Bluesky shows it once.
          </Step>

          <Step n={2} title="Connect in Relay">
            Open <Link href="/channels">Channels → Bluesky</Link>, paste the handle and app password,
            and choose whether to enable DM sync. Relay resolves the account&apos;s PDS, opens a
            session and seals the tokens.
          </Step>

          <Step n={3} title="Publish">
            Open <Link href="/publish">Publish</Link>, choose <b>Normal message</b>, keep Bluesky
            selected and write up to 300 characters. Attach one image if needed. Or call{' '}
            <Mono>POST /api/v1/posts</Mono> with the Bluesky account id.
          </Step>

          <Step n={4} title="Chat">
            When DM sync is enabled, Bluesky conversations appear in <Link href="/inbox">Inbox</Link>{' '}
            on the worker&apos;s polling interval. Replies are sent to the same conversation id.
          </Step>
        </Steps>
      </Section>

      <Callout tone="warn" title="Use an app password, not the account password.">
        Relay only needs the app password to open the session. It is discarded immediately; only the
        sealed access and refresh JWTs are kept. Revoke the app password in Bluesky to cut Relay off
        at the provider.
      </Callout>

      <Section title="Token lifecycle">
        <ul>
          <li>The access JWT and refresh JWT are encrypted in the same credential vault as other channels.</li>
          <li>
            The DM worker refreshes once on an expiry error and stores the replacement tokens
            atomically. The card also has a manual <b>Refresh session</b> action.
          </li>
          <li>
            Disconnecting calls the provider&apos;s session deletion when possible, then deletes the
            local credential and stops polling.
          </li>
          <li>
            The PDS origin is resolved from the account&apos;s DID document and restricted to a safe
            public HTTPS origin; it is not accepted as arbitrary user input.
          </li>
        </ul>
      </Section>

      <Code title="Publish a text post over the API">{`curl -X POST http://localhost:3000/api/v1/posts \\
  -H "Authorization: Bearer sk_live_…" \\
  -H "Idempotency-Key: bluesky-test-001" \\
  -H "content-type: application/json" \\
  -d '{
    "profileId": "<profile-id>",
    "accountIds": ["<bluesky-account-id>"],
    "content": "Hello from Relay"
  }'`}</Code>

      <Section title="Current limits">
        <ul>
          <li>Plain text only for links and hashtags; rich-text facets are a later phase.</li>
          <li>Video, carousels, scheduling per platform and AT Protocol OAuth are not in V1.</li>
          <li>Outbound DM echoes are not re-ingested; only provider-originated messages enter Inbox.</li>
        </ul>
      </Section>
    </>
  );
}
