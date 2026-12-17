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

export const metadata = { title: 'Facebook setup · Relay Docs' };

export default function FacebookDocsPage() {
  return (
    <>
      <DocHeader kicker="Channels" title="Facebook">
        Relay connects authorised Facebook Pages through Meta OAuth and publishes text, link, single
        image and multi-image posts from Publish → Facebook. Only Pages are supported; personal
        timelines are not.
      </DocHeader>

      <Callout tone="info" title="Additive connector">
        Facebook uses its own OAuth callback and adapter. It does not change or reuse the WhatsApp
        webhook route, verify token or credential storage.
      </Callout>

      <Section title="Meta setup">
        <Steps>
          <Step n={1} title="Create or open the Meta app">
            In Meta for Developers, open the app and add Facebook Login (or Facebook Login for
            Business) plus the Pages API use case.
          </Step>
          <Step n={2} title="Set the OAuth redirect URI">
            Add this exact Valid OAuth Redirect URI in Facebook Login settings. The hostname must
            match Relay <Mono>APP_URL</Mono>:
            <Code>{'https://<your-web-host>/api/v1/connect/facebook/callback'}</Code>
          </Step>
          <Step n={3} title="Permissions">
            For Page publishing, request <Mono>pages_show_list</Mono>,{' '}
            <Mono>pages_read_engagement</Mono> and <Mono>pages_manage_posts</Mono>. Add only the
            permissions needed for enabled features. External customers generally require App
            Review / Advanced Access.
          </Step>
          <Step n={4} title="Test Page">
            Have a Facebook Page where your test user has a Page role that can create content
            (for example CREATE_CONTENT).
          </Step>
        </Steps>
      </Section>

      <Section title="Connect in Relay">
        <Steps>
          <Step n={1} title="Save the Meta app">
            Open <Mono>Channels → Facebook</Mono>, paste the App ID, App Secret and suggested
            redirect URI, then save. The secret is encrypted and never shown again.
          </Step>
          <Step n={2} title="Connect Facebook">
            Click <Mono>Connect Facebook Page</Mono> and approve the Meta consent screen with the
            Facebook user that manages the Page.
          </Step>
          <Step n={3} title="Choose Page(s)">
            Back in Channels → Facebook click <Mono>Choose Page</Mono> and select each Page to
            activate. Nothing is auto-selected. Each selected Page becomes its own publishing
            target.
          </Step>
          <Step n={4} title="Publish">
            Open <Mono>Publish → Facebook</Mono>, write a message, optionally add a link or images,
            then publish now or schedule with Relay&apos;s scheduler.
          </Step>
        </Steps>
      </Section>

      <Section title="Environment variables">
        <Table
          columns={['Variable', 'Purpose']}
          rows={[
            [<Mono>FACEBOOK_APP_ID / FACEBOOK_APP_SECRET</Mono>, 'Meta app credentials; encrypted when saved in Channels'],
            [<Mono>FACEBOOK_REDIRECT_URI</Mono>, 'Exact OAuth callback; derived from APP_URL if omitted'],
            [<Mono>FACEBOOK_GRAPH_API_VERSION</Mono>, 'Pinned Graph API version (default v27.0)'],
            [<Mono>FACEBOOK_LOGIN_MODE / FACEBOOK_LOGIN_CONFIG_ID</Mono>, 'standard or business login configuration'],
            [<Mono>FACEBOOK_SCOPES</Mono>, 'Comma/space-separated scopes for standard login'],
            [<Mono>FACEBOOK_VIDEO_ENABLED / MESSAGING_ENABLED / COMMENTS_ENABLED</Mono>, 'Reserved feature flags; keep false until those phases are enabled'],
          ]}
        />
      </Section>

      <Callout tone="warn" title="Current scope">
        Implemented: OAuth, Page selection, text/link posts, single and multi-image publishing,
        PDF-to-multi-image carousel rendering, live post preview, local drafts and timezone-aware
        Relay scheduling. Video publishing, Page webhooks, Messenger inbox and comments are later
        phases. Page tokens are long-lived but can be revoked at any time; reconnect the Page if
        Meta rejects the token.
      </Callout>
    </>
  );
}
