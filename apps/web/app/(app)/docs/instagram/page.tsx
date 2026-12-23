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

export const metadata = { title: 'Instagram setup · Relay Docs' };

export default function InstagramDocsPage() {
  return (
    <>
      <DocHeader kicker="Channels" title="Instagram">
        Relay connects Instagram professional (Business/Creator) accounts through the{' '}
        <b>Instagram API with Unified Login</b> (Facebook Login for Business) or standalone
        Instagram Login. Publish photos, carousels and Reels from Publish → Instagram, and receive
        comments and DMs through a dedicated webhook endpoint.
      </DocHeader>

      <Callout tone="info" title="Two login flows, one connector">
        <b>Unified Login</b> reuses your Meta App ID/Secret and a Facebook Login for Business{' '}
        Configuration ID. Meta returns a Business Integration System User access token (SUAT) and
        the Instagram accounts shared by the client business portfolio. Standalone{' '}
        <b>Instagram Login</b> (Instagram App ID/Secret + <Mono>instagram_business_*</Mono> scopes)
        remains supported by selecting it in Channels → Instagram.
      </Callout>

      <Section title="Unified Login setup (recommended)">
        <Steps>
          <Step n={1} title="Open the Instagram use case">
            In Meta for Developers, open your business app with the{' '}
            <b>Manage messaging &amp; content on Instagram</b> use case. The app must be owned by a
            business portfolio and use Facebook Login for Business.
          </Step>
          <Step n={2} title="Create a Facebook Login for Business configuration">
            Open <Mono>Facebook Login for Business → Configurations</Mono> and create a
            configuration with:
            <ul>
              <li>Login variation: <b>General</b></li>
              <li>Token type: <b>System-user access token (SUAT)</b>, expiration <b>Never</b></li>
              <li>Business asset: <b>Instagram account</b> only</li>
              <li>
                Permissions: <Mono>instagram_basic</Mono>, <Mono>instagram_content_publish</Mono>,{' '}
                <Mono>instagram_manage_comments</Mono>, <Mono>instagram_manage_messages</Mono>
              </li>
            </ul>
            Copy the <b>Configuration ID</b> and set the redirect URL:
            <Code>{'https://<your-web-host>/api/v1/connect/instagram/callback'}</Code>
          </Step>
          <Step n={3} title="Set the webhook">
            Under the Instagram API setup with Unified login, add your callback URL and verify
            token:
            <Code>{'https://<your-ingress-host>/api/webhooks/instagram'}</Code>
            The verify token must match <Mono>INSTAGRAM_WEBHOOK_VERIFY_TOKEN</Mono>. Subscribe to{' '}
            <Mono>comments</Mono> and <Mono>messages</Mono>.
          </Step>
          <Step n={4} title="Save in Relay">
            Open <Mono>Channels → Instagram → Change application</Mono>, select{' '}
            <Mono>Unified Login — Facebook Login for Business</Mono>, paste the Configuration ID,
            and save. The Meta App ID and App Secret are reused from your saved Facebook app when
            left blank (or enter them explicitly).
          </Step>
          <Step n={5} title="Connect and choose account(s)">
            Click <Mono>Connect Instagram</Mono> and complete Meta&apos;s login. A client can log in
            with Instagram or Facebook, choose the business portfolio and share one or more
            Instagram accounts. Relay discovers accounts with{' '}
            <Mono>/me/assigned_instagram_accounts</Mono>; choose each account to activate in the
            panel. Webhook subscription is attempted automatically and can be repaired with{' '}
            <Mono>Subscribe / repair webhooks</Mono>.
          </Step>
        </Steps>
      </Section>

      <Section title="How Unified Login requests work">
        <Table
          columns={['Step', 'Endpoint / behaviour']}
          rows={[
            [
              'Authorization',
              <span>
                Facebook Login for Business dialog with <Mono>client_id</Mono> (Meta App ID),{' '}
                <Mono>config_id</Mono>, <Mono>redirect_uri</Mono>, <Mono>response_type=code</Mono>.
                No legacy <Mono>instagram_business_*</Mono> scopes are sent in the URL.
              </span>,
            ],
            [
              'Code exchange',
              <span>
                <Mono>GET graph.facebook.com/v27.0/oauth/access_token</Mono> with Meta App ID, Meta
                App Secret and code. Returns a Business Integration System User access token.
              </span>,
            ],
            [
              'Business + accounts',
              <span>
                <Mono>/me?fields=client_business_id</Mono> then{' '}
                <Mono>/me/assigned_instagram_accounts?fields=id,username</Mono> (paginated).
              </span>,
            ],
            [
              'API host',
              <span>
                <Mono>graph.facebook.com</Mono> with the Instagram professional account ID in the
                path. The token covers every shared account.
              </span>,
            ],
            [
              'Webhooks',
              <span>
                <Mono>POST /{'<IG_ACCOUNT_ID>'}/subscribed_apps</Mono> with{' '}
                <Mono>subscribed_fields=comments,messages</Mono> and the SUAT.
              </span>,
            ],
            [
              'Token storage',
              <span>
                Encrypted in Relay credentials with the client business ID, Instagram account IDs
                and <Mono>config_id</Mono> stored alongside as non-secret metadata. Never sent to
                the browser or logs.
              </span>,
            ],
          ]}
        />
      </Section>

      <Section title="Standalone Instagram Login (alternative)">
        <p>
          If your app still uses Instagram Login, choose{' '}
          <Mono>Instagram Login — standalone</Mono> in the Instagram app settings and save the
          Instagram App ID/Secret. It uses <Mono>https://www.instagram.com/oauth/authorize</Mono> with{' '}
          <Mono>instagram_business_basic</Mono>, <Mono>instagram_business_content_publish</Mono>,{' '}
          <Mono>instagram_business_manage_comments</Mono> and{' '}
          <Mono>instagram_business_manage_messages</Mono>, exchanges at{' '}
          <Mono>api.instagram.com/oauth/access_token</Mono>, and calls{' '}
          <Mono>graph.instagram.com</Mono> with the long-lived Instagram User token.
        </p>
        <Callout tone="warn" title="Do not mix app credentials">
          Unified Login uses the <b>Meta App ID/Secret</b> from the app with Facebook Login for
          Business. Standalone Instagram Login uses the separate <b>Instagram App ID/Secret</b>.
          Mixing them causes errors such as &quot;Invalid platform app&quot;.
        </Callout>
      </Section>

      <Section title="Publishing limits">
        <Table
          columns={['Item', 'Limit / behaviour']}
          rows={[
            ['Images', 'JPEG only (convert PNG/GIF first). Up to 10 images, 8 MB each.'],
            ['Aspect ratio', 'Between 4:5 and 1.91:1. Keep all carousel images the same ratio.'],
            ['Carousel', 'One image is a feed photo; 2–10 images create a carousel container.'],
            [
              'Reels',
              'One MP4/MOV video per post, 50 MB POC cap in Relay, best at 9:16. Caption up to 2200 characters.',
            ],
            ['Caption', 'Up to 2200 characters. Media is required; text-only posts are rejected.'],
            [
              'Media URL',
              'Relay creates a short-lived signed HTTPS URL for Meta to fetch each image/video.',
            ],
            ['Processing', 'The worker polls Meta’s media container before calling media_publish.'],
          ]}
        />
      </Section>

      <Section title="Environment variables">
        <Table
          columns={['Variable', 'Purpose']}
          rows={[
            [
              <Mono>INSTAGRAM_APP_ID / INSTAGRAM_APP_SECRET</Mono>,
              'Meta App credentials for Unified Login (or Instagram App credentials for standalone); normally saved encrypted in Channels → Instagram',
            ],
            [
              <Mono>INSTAGRAM_LOGIN_MODE</Mono>,
              'unified (Facebook Login for Business) or instagram (standalone); normally set per app in Channels',
            ],
            [
              <Mono>INSTAGRAM_LOGIN_CONFIG_ID</Mono>,
              'Facebook Login for Business Configuration ID for Unified Login (non-secret env fallback)',
            ],
            [
              <Mono>INSTAGRAM_REDIRECT_URI</Mono>,
              'Exact OAuth callback; derived from APP_URL if omitted',
            ],
            [<Mono>INSTAGRAM_GRAPH_API_VERSION</Mono>, 'Pinned Graph API version (default v27.0)'],
            [
              <Mono>INSTAGRAM_SCOPES</Mono>,
              'Standalone Instagram Login scopes only; ignored by Unified Login',
            ],
            [
              <Mono>INSTAGRAM_WEBHOOK_VERIFY_TOKEN</Mono>,
              'Verify token for GET /api/webhooks/instagram',
            ],
            [
              <Mono>INSTAGRAM_MESSAGING_ENABLED / INSTAGRAM_COMMENTS_ENABLED</Mono>,
              'Set false to omit the corresponding scope/field/subscription',
            ],
            [
              <Mono>MEDIA_PUBLIC_SECRET</Mono>,
              'Optional HMAC key for signed public media URLs; falls back to a key derived from AUTH_SECRET',
            ],
          ]}
        />
      </Section>

      <Callout tone="warn" title="Current scope">
        Implemented: Unified Login + standalone Instagram Login, long-lived token exchange/refresh
        (standalone), encrypted token storage, assigned-account discovery and selection, webhook
        subscription/verification, single-photo and carousel publishing, Reels video publishing,
        Relay scheduling, DM inbox/replies (24-hour window), and public comment ingestion/replies.
        Stories and analytics are not implemented yet.
      </Callout>
    </>
  );
}
