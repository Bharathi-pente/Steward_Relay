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

export const metadata = { title: 'Blogger setup · Relay Docs' };

export default function BloggerDocsPage() {
  return (
    <>
      <DocHeader kicker="Channels" title="Blogger">
        Relay connects a Google account with Blogger API v3, lets you choose which Blogger blog to
        activate, and publishes title + HTML + labels articles from Publish → Blogger. Each
        selected blog is its own publishing target.
      </DocHeader>

      <Callout tone="info" title="What Blogger supports here">
        Publishing, scheduling through Relay, and labels are supported. Images are placed in the
        article HTML using public HTTPS URLs. Blogger&apos;s standard API does not expose a
        comment reply-write endpoint, so Relay does not offer comment replies.
      </Callout>

      <Section title="Google Cloud setup">
        <Steps>
          <Step n={1} title="Enable the API">
            Open Google Cloud Console → APIs &amp; Services → Library and enable{' '}
            <Mono>Blogger API v3</Mono> (<Mono>blogger.googleapis.com</Mono>).
          </Step>
          <Step n={2} title="Add the OAuth scope">
            In Google Auth Platform → Data Access, add{' '}
            <Mono>https://www.googleapis.com/auth/blogger</Mono>.
          </Step>
          <Step n={3} title="Create the OAuth client">
            Create a Web application OAuth client and add the redirect URI shown in{' '}
            <Mono>Channels → Blogger</Mono>:
            <Code>{'https://<your-web-host>/api/v1/connect/blogger/callback'}</Code>
            The hostname must match your Relay <Mono>APP_URL</Mono> exactly.
          </Step>
          <Step n={4} title="Add test users">
            While the OAuth app is in Testing mode, add the Google account that owns the Blogger
            blog as a test user.
          </Step>
        </Steps>
      </Section>

      <Section title="Connect in Relay">
        <Steps>
          <Step n={1} title="Save the Google app">
            Open <Mono>Channels → Blogger</Mono>, paste the Client ID and Client secret, keep the
            suggested redirect URI, and save. The secret is encrypted and never shown again.
          </Step>
          <Step n={2} title="Connect Google">
            Click <Mono>Connect Blogger</Mono>, approve the Blogger scope, and return to Relay.
          </Step>
          <Step n={3} title="Choose a blog">
            In the Blogger panel click <Mono>Choose blog</Mono>, then <Mono>Use this blog</Mono>.
            No blog is auto-selected. Use <Mono>Add another blog</Mono> to connect a second blog.
          </Step>
          <Step n={4} title="Publish">
            Open <Mono>Publish → Blogger</Mono>, enter a title, HTML content and optional labels,
            then publish now or schedule it with Relay&apos;s scheduler.
          </Step>
        </Steps>
      </Section>

      <Section title="Environment variables">
        <Table
          columns={['Variable', 'Value', 'Notes']}
          rows={[
            [<Mono>BLOGGER_CLIENT_ID</Mono>, 'Google client ID', 'Optional — Channels → Blogger configuration wins'],
            [<Mono>BLOGGER_CLIENT_SECRET</Mono>, 'Google client secret', 'Sealed in oauth_apps; never returned'],
            [<Mono>BLOGGER_REDIRECT_URI</Mono>, 'https://<web-host>/api/v1/connect/blogger/callback', 'HTTPS and exact match in Google Cloud'],
            [<Mono>BLOGGER_SCOPES</Mono>, 'https://www.googleapis.com/auth/blogger', 'Blogger publishing scope'],
          ]}
        />
      </Section>

      <Callout tone="warn" title="Testing-mode refresh tokens">
        Google OAuth apps in Testing mode may issue refresh tokens that expire after seven days.
        For production, complete Google OAuth verification/consent configuration and use a stable
        HTTPS domain instead of a temporary tunnel hostname.
      </Callout>
    </>
  );
}
