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

export const metadata = { title: 'Threads setup · Relay Docs' };

export default function ThreadsDocsPage() {
  return (
    <>
      <DocHeader kicker="Channels" title="Threads">
        Relay connects a Threads profile through Meta Threads OAuth and publishes text, images,
        single video and image carousels from Publish → Threads. Public replies can be synced and
        answered from Comments when enabled.
      </DocHeader>

      <Callout tone="info" title="Separate credentials">
        Threads uses its own Threads App ID and Threads App Secret from the Meta app&rsquo;s{' '}
        <Mono>Access the Threads API</Mono> use case. Facebook or Instagram app credentials cannot
        substitute. No Facebook Page picker is involved.
      </Callout>

      <Section title="Meta setup">
        <Steps>
          <Step n={1} title="Open the Threads use case">
            In Meta for Developers → your app → Use cases → <Mono>Access the Threads API</Mono> →
            Customize, copy the Threads App ID and Threads App Secret.
          </Step>
          <Step n={2} title="Add a Threads tester">
            Add the intended Threads profile as a Threads Tester under App roles, accept the invite
            from that profile, and generate a tester token in the Threads use case settings. Verify{' '}
            <Mono>GET /v1.0/me?fields=id,username</Mono> in Postman before connecting.
          </Step>
          <Step n={3} title="Register the callback URL">
            In Threads → Customize → Settings → Redirect callback URLs, add this exact HTTPS URL
            (use your current public Relay host):
            <Code>{'<APP_URL>/api/v1/connect/threads/callback'}</Code>
            It must match the redirect URI saved in Channels → Threads exactly, including path and
            no trailing slash.
          </Step>
          <Step n={4} title="Permissions">
            Initial publishing uses <Mono>threads_basic</Mono> and{' '}
            <Mono>threads_content_publish</Mono>. Public replies additionally use{' '}
            <Mono>threads_read_replies</Mono> when replies are enabled. External users require the
            Meta use-case access checks / App Review required for your app.
          </Step>
          <Step n={5} title="Connect in Relay">
            Save the Threads app in Channels → Threads, click Connect Threads, authorize the
            profile, and confirm it appears once with a connected status.
          </Step>
        </Steps>
      </Section>

      <Section title="Publishing">
        <Table
          columns={['Post type', 'How Relay publishes it']}
          rows={[
            [
              'Text',
              'Up to 500 characters. A TEXT container is created, checked for FINISHED status, then published.',
            ],
            [
              'Image / Video',
              'One JPEG/PNG image (up to 8 MB) or one MP4/MOV video (up to 50 MB POC cap) using a short-lived signed HTTPS media URL.',
            ],
            [
              'Carousel',
              '2–20 images in the selected order. Each child is created and checked before the parent carousel is published.',
            ],
          ]}
        />
        <p className="hint">
          Scheduling and drafts are handled by Relay&rsquo;s scheduler. The worker stores container
          and post progress in <Mono>threads_publish_state</Mono> so retries resume or reconcile
          instead of duplicating a post. Media is validated before dispatch; provider errors appear
          in Publish history.
        </p>
        <p className="hint">
          Video inside a carousel is not enabled in Relay; attach one video by itself. Long-lived
          Threads tokens typically last 60 days and are refreshed through Meta&rsquo;s refresh
          endpoint.
        </p>
      </Section>

      <Section title="Public replies">
        <p className="hint">
          Set <Mono>THREADS_REPLIES_ENABLED=true</Mono>, add{' '}
          <Mono>threads_read_replies</Mono> to the Threads app scopes, reconnect the profile, and
          restart the worker. Relay polls replies on recently published Threads posts and shows them
          under <Mono>Comments → Threads</Mono>. Replies are public and separate from Messenger;
          private Messages are not part of this connector.
        </p>
        <p className="hint">
          Use <Mono>Sync replies</Mono> in Comments → Threads or wait for the worker poll every 60
          seconds. Replying creates a TEXT container with <Mono>reply_to_id</Mono> and publishes it
          through the same check → publish flow.
        </p>
      </Section>

      <Section title="Environment variables">
        <Table
          columns={['Variable', 'Purpose']}
          rows={[
            [
              <Mono key="id">THREADS_APP_ID / THREADS_APP_SECRET</Mono>,
              'Optional env fallback; normally saved encrypted in Channels → Threads.',
            ],
            [
              <Mono key="redirect">THREADS_REDIRECT_URI</Mono>,
              'Exact OAuth callback; defaults to APP_URL + /api/v1/connect/threads/callback.',
            ],
            [
              <Mono key="origin">THREADS_AUTH_URL / THREADS_GRAPH_ORIGIN / THREADS_API_VERSION</Mono>,
              'Defaults: https://www.threads.com/oauth/authorize, https://graph.threads.net, v1.0.',
            ],
            [
              <Mono key="scopes">THREADS_SCOPES</Mono>,
              'Comma-separated OAuth scopes; default threads_basic,threads_content_publish.',
            ],
            [
              <Mono key="replies">THREADS_REPLIES_ENABLED</Mono>,
              'Set true to enable the public-replies poller and UI.',
            ],
          ]}
        />
      </Section>

      <Callout tone="warn" title="Tunnel URLs">
        Cloudflare quick-tunnel hostnames change. Whenever the Relay web host changes, update the
        Threads redirect URI in Meta and in Channels → Threads; use a stable production URL before
        Meta review.
      </Callout>
    </>
  );
}
