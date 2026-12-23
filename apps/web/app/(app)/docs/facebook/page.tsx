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

      <Section title="Tag people and location">
        <p className="hint">
          Publish → Facebook accepts up to 10 people tags per post. Graph API requires numeric
          Facebook user IDs (or profile URLs containing the numeric ID); personal usernames cannot
          be searched or resolved by the API. Tagged users may have Tag Review enabled and must
          confirm the tag before it appears.
        </p>
        <Table
          columns={['Post type', 'How tags are sent']}
          rows={[
            [
              'Text or link post',
              'Sent as feed tags with a comma-separated user ID list. Meta requires a numeric Location / Place Page ID whenever tags are used without photos.',
            ],
            [
              'Single image / multi-image / PDF carousel',
              'Photo tags are attached to the first image using tag_uid and x/y percentage positions (default 50/50). Tags stay in Relay post options for scheduled posts.',
            ],
          ]}
        />
        <p className="hint">
          Meta may reject a tag (for example an ID that is not allowed for the call, Tag Review,
          or permission limits). Relay still publishes the post without the tag and shows a
          &ldquo;tag skipped&rdquo; warning with Meta&rsquo;s reason in Publish history. Use valid numeric IDs
          that are allowed for your Page; names cannot be looked up.
        </p>
        <p className="hint">
          For text/link posts without a photo, Meta requires a numeric Location / Place Page ID
          before feed tags can be sent; otherwise attach a photo or PDF (photo tags) or remove the
          tags. Tagging is subject to Meta permissions and app review. Tags cannot be edited after
          publishing through Graph API; delete and repost to change tags.
        </p>
      </Section>

      <Section title="Video and Reels">
        <p className="hint">
          Attach one MP4/MOV video (50 MB POC cap) in Publish → Facebook and choose Page video or
          Reel. Video posts cannot be mixed with images, PDFs, links, people tags or a location.
          Scheduling and drafts are handled by Relay&rsquo;s scheduler.
        </p>
        <Table
          columns={['Type', 'How it publishes']}
          rows={[
            [
              'Page video',
              'Uploads to the Page feed with the optional title and description. Landscape or vertical video is allowed.',
            ],
            [
              'Reel',
              'Uploaded through Meta\'s Reels API, waited on until processed, then published. Recommended 9:16 vertical (minimum 540×960), 3–90 seconds, 24–60 fps. Meta limits API-published Reels to 30 per Page per 24 hours.',
            ],
          ]}
        />
        <p className="hint">
          Optional title and an AI-generated disclosure (Reels) are available in the composer. The
          same pages_show_list, pages_read_engagement and pages_manage_posts permissions are used;
          external users need those permissions approved through Meta App Review.
        </p>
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
            [<Mono>FACEBOOK_MESSAGING_ENABLED / FACEBOOK_COMMENTS_ENABLED</Mono>, 'Set true to add Messenger/comment scopes and features; video and Reels use the standard publishing permissions'],
          ]}
        />
      </Section>

      <Callout tone="warn" title="Current scope">
        Implemented: OAuth, Page selection, text/link posts, single and multi-image publishing,
        PDF-to-multi-image carousel rendering, Page videos and Reels, people tags with fail-open
        warnings, live post preview, local drafts and timezone-aware Relay scheduling. Page
        webhooks support Messenger Inbox, comments and comment replies; webhook repair and comment
        sync are available in Channels → Facebook. Page tokens are long-lived but can be revoked
        at any time; reconnect the Page if Meta rejects the token.
      </Callout>
    </>
  );
}
