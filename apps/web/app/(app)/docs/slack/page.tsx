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

export const metadata = { title: 'Slack setup · Relay Docs' };

export default function SlackDocsPage() {
  return (
    <>
      <DocHeader kicker="Channels" title="Slack">
        Relay installs its own Slack app into your workspace, lets you pick a channel, and then
        publishes to and reads that channel. One account is one channel.
      </DocHeader>

      <Callout tone="info" title="Publishing and inbound, without a public webhook.">
        Messages can arrive two ways: the Slack Events API (if you configure it) or Relay&apos;s
        built-in polling fallback, which reads the channel every few seconds with the bot token.
        Polling needs only <Mono>channels:history</Mono>, so the Inbox works even if the Events URL
        is not set up.
      </Callout>

      <Section title="Values you need">
        <Table
          columns={['Setting', 'Value', 'Notes']}
          rows={[
            ['Client ID / secret', 'From the Slack app', 'Saved in Channels → Slack; the secret is sealed.'],
            ['Redirect URI', <Mono>{'https://<public>/api/v1/connect/slack/callback'}</Mono>, 'HTTPS, exact match in Slack → OAuth & Permissions → Redirect URLs.'],
            ['Signing secret', <Mono>SLACK_SIGNING_SECRET</Mono>, 'Only needed for the Events API; must match Slack Basic Information.'],
            [
              'Bot scopes',
              <Mono>chat:write, files:write, channels:read, channels:history, app_mentions:read, im:history, im:write, users:read</Mono>,
              'Add these in Slack → OAuth & Permissions → Bot Token Scopes. files:write is required for image posts; reconnect Slack after adding it.',
            ],
            ['Events URL', <Mono>{'<public>/api/webhooks/slack'}</Mono>, 'Ingress URL; the web origin also proxies to the ingress.'],
            ['Account ref', <Mono>{'<teamId>:<channelId>'}</Mono>, 'One account per selected channel.'],
          ]}
        />
      </Section>

      <Section title="Set it up">
        <Steps>
          <Step n={1} title="Create the Slack app">
            At api.slack.com/apps, create an app. Copy the Client ID, Client Secret and Signing
            Secret from Basic Information → App Credentials.
          </Step>
          <Step n={2} title="Add scopes and the redirect URL">
            Add the bot scopes above, and add the redirect URL exactly as shown.
          </Step>
          <Step n={3} title="Save the app in Relay">
            Channels → Slack → enter Client ID, Client Secret, Redirect URI and scopes → Save
            application.
          </Step>
          <Step n={4} title="Connect and pick a channel">
            Click <b>Connect Slack</b>, approve the consent, then choose a channel in the Slack card.
            Until a channel is picked the account is <Mono>pending</Mono>.
          </Step>
          <Step n={5} title="Invite the bot">
            In Slack, invite the app to the channel (<Mono>/invite @YourApp</Mono>). The bot must be a
            member to read and post.
          </Step>
          <Step n={6} title="Publish">
            Use <Link href="/publish">Publish</Link>: the Slack channel appears in Connected channels.
          </Step>
        </Steps>
      </Section>

      <Section title="Inbound: Slack → Inbox">
        <p>
          Relay polls the connected channel&apos;s history every few seconds and stores new
          non-bot messages in the Inbox. The conversation is named after the channel (e.g.{' '}
          <Mono>#social</Mono>), not the sender.
        </p>
        <p>
          If you also want Slack to push events, set the <b>Events Request URL</b> from the Slack
          card, subscribe to <Mono>message.channels</Mono> and <Mono>app_mention</Mono>, and set{' '}
          <Mono>SLACK_SIGNING_SECRET</Mono>. Duplicates are deduped either way.
        </p>
        <Callout tone="warn" title="Nothing arriving?">
          Check that the bot is in the channel and that <Mono>channels:history</Mono> was granted.
          A plain channel message needs that scope; private channels also need <Mono>groups:read</Mono>{' '}
          and <Mono>message.channels</Mono>.
        </Callout>
      </Section>

      <Code title="Reply from the Inbox">{`channel = <selected channel id>
text    = your reply
Relay posts chat.postMessage to the channel id.`}</Code>
    </>
  );
}
