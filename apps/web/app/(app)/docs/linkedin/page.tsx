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

export const metadata = { title: 'LinkedIn setup · Relay Docs' };

export default function LinkedInDocsPage() {
  return (
    <>
      <DocHeader kicker="Channels" title="LinkedIn">
        LinkedIn is a publishing channel, not a chat channel. The <Mono>w_member_social</Mono> scope
        publishes posts; it does not grant private messaging, so there is no inbox and no inbound
        webhook.
      </DocHeader>

      <Section title="Values you need">
        <Table
          columns={['Setting', 'Value / format', 'Notes']}
          rows={[
            ['Client ID / secret', 'From the LinkedIn app', 'Stored in Relay; the secret is sealed and never shown again.'],
            ['Redirect URI', <Mono>{'https://<public>/api/v1/connect/linkedin/callback'}</Mono>, 'HTTPS only, and character-for-character in the developer portal.'],
            ['Scopes', <Mono>openid profile w_member_social</Mono>, 'Identity plus publishing.'],
            ['Text limit', '3000 characters', 'Validated before a post is created.'],
            ['Image', 'one image · JPEG/PNG/GIF · up to 8 MB', 'Uploaded to Relay, then to LinkedIn before the post is created.'],
            ['Visibility', <><Mono>CONNECTIONS</Mono> or <Mono>PUBLIC</Mono></>, 'Per post; defaults to CONNECTIONS.'],
            ['Inbox', 'not supported', 'Messaging is not in these scopes.'],
          ]}
        />
      </Section>

      <Section title="Set it up">
        <Steps>
          <Step n={1} title="Create or open the LinkedIn app">
            Go to the LinkedIn Developer Portal and select your application.
          </Step>

          <Step n={2} title="Add the products">
            Under Products, make sure both <b>Share on LinkedIn</b> and{' '}
            <b>Sign In with LinkedIn using OpenID Connect</b> are added. Verify the scopes are{' '}
            <Mono>openid profile w_member_social</Mono>.
          </Step>

          <Step n={3} title="Register the redirect URL">
            Under Auth → Authorized redirect URLs, add the exact callback:{' '}
            <Mono>{'https://<public>/api/v1/connect/linkedin/callback'}</Mono>. The host must be the
            live HTTPS tunnel that reaches the <b>web app on :3000</b>.
          </Step>

          <Step n={4} title="Save the app in Relay">
            Open <Link href="/channels">Channels → LinkedIn</Link> and enter the Client ID, Client
            Secret, Redirect URI and scopes. Relay seals the secret and stores the rest.
          </Step>

          <Step n={5} title="Connect the member">
            Press <b>Connect LinkedIn</b>. Relay redirects to LinkedIn with a single-use state,
            exchanges the code server-side, fetches the member identity and stores the token.
          </Step>

          <Step n={6} title="Publish">
            Open <Link href="/publish">Publish</Link> and use the LinkedIn composer (textarea,
            Connections/Public audience, 3000-character counter, optional image). Or call{' '}
            <Mono>POST /api/v1/media</Mono> to upload an image, then{' '}
            <Mono>POST /api/v1/posts</Mono> with <Mono>mediaAssetIds</Mono> and a{' '}
            <Mono>visibility</Mono>.
          </Step>
        </Steps>
      </Section>

      <Callout tone="warn" title="Redirect mismatch is the most common failure.">
        LinkedIn rejects any redirect URI that is not an exact match, and it requires HTTPS. If you
        restart a quick tunnel, the hostname changes — update both the portal and Relay&apos;s stored
        redirect URI.
      </Callout>

      <Section title="Token lifecycle">
        <ul>
          <li>The access token is encrypted in the vault and never returned by the API.</li>
          <li>
            Relay computes expiry from the provider&apos;s <Mono>expires_in</Mono>. There is no
            refresh token in this flow, so when it expires you reconnect the account.
          </li>
          <li>Disconnecting deletes the stored credential; it does not revoke the grant at LinkedIn.</li>
        </ul>
      </Section>

      <Code title="Publish a text post over the API">{`curl -X POST http://localhost:3000/api/v1/posts \\
  -H "Authorization: Bearer sk_live_…" \\
  -H "Idempotency-Key: linkedin-test-001" \\
  -H "content-type: application/json" \\
  -d '{
    "profileId": "<profile-id>",
    "accountIds": ["<linkedin-account-id>"],
    "content": "Testing the Relay LinkedIn connector",
    "visibility": "CONNECTIONS"
  }'`}</Code>
    </>
  );
}
