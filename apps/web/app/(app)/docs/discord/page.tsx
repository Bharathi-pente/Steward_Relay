import Link from 'next/link';
import {
  Callout,
  DocHeader,
  Mono,
  Section,
  Step,
  Steps,
  Table,
} from '../_components/docs-ui';

export const metadata = { title: 'Discord setup · Relay Docs' };

export default function DiscordDocsPage() {
  return (
    <>
      <DocHeader kicker="Channels" title="Discord">
        Relay uses one operator-owned Discord bot. Installing it into a server and picking a channel
        gives you a publishing target and an Inbox conversation for that channel.
      </DocHeader>

      <Callout tone="info" title="The bot token lives in Channels → Discord.">
        It is sealed and stored with the app, so you can change it in the UI without editing{' '}
        <Mono>.env</Mono> or restarting. <Mono>DISCORD_BOT_TOKEN</Mono> remains a fallback for
        centrally configured deployments.
      </Callout>

      <Section title="Values you need">
        <Table
          columns={['Setting', 'Value', 'Notes']}
          rows={[
            ['Client ID / secret', 'From the Discord app', 'Saved in Channels → Discord; the secret is sealed.'],
            ['Bot token', 'Discord → Bot → Reset Token', 'Pasted in Channels → Discord → Bot token; applied to existing accounts.'],
            ['Redirect URI', <Mono>{'https://<public>/api/v1/connect/discord/callback'}</Mono>, 'Add it under OAuth2 → Redirects.'],
            ['Permissions', 'View Channels · Send Messages · Read Message History · Embed Links · Attach Files', 'Requested by the install link.'],
            ['Account ref', <Mono>{'<guildId>:<channelId>'}</Mono>, 'One account per selected channel.'],
          ]}
        />
      </Section>

      <Section title="Set it up">
        <Steps>
          <Step n={1} title="Create the application and bot">
            In the Discord Developer Portal, create an app. Copy the Client ID and Client Secret from
            OAuth2, and the bot token from Bot → Reset Token.
          </Step>
          <Step n={2} title="Enable Message Content intent">
            Bot → Privileged Gateway Intents → enable <b>Message Content</b> and save. Without it,
            Discord returns empty text for human messages, so the Inbox stays empty.
          </Step>
          <Step n={3} title="Save the credentials in Relay">
            Channels → Discord → enter Client ID, Client Secret, Redirect URI → Save application.
            Then paste the <b>bot token</b> and press <b>Save token</b>.
          </Step>
          <Step n={4} title="Install and pick a channel">
            Click <b>Install Discord bot</b>, approve the server install, then choose a text channel.
          </Step>
          <Step n={5} title="Publish">
            Use <Link href="/publish">Publish</Link>: the Discord channel appears in Connected
            channels.
          </Step>
        </Steps>
      </Section>

      <Section title="Inbound: Discord → Inbox">
        <p>
          Relay polls the connected channel&apos;s messages over the bot REST API every few seconds
          and stores new human messages in the Inbox. No Gateway or public webhook is required.
          Conversations are named after the channel (e.g. <Mono>#socialmedia</Mono>).
        </p>
        <p>
          Bot messages (including Relay&apos;s own posts) are skipped, so a post never loops back as
          an inbound message.
        </p>
        <Callout tone="warn" title="Nothing arriving?">
          If messages show empty content, the <b>Message Content</b> intent is off. If nothing at
          all arrives, confirm the bot has View Channel + Read Message History and can see the
          channel. Replies from the Inbox post back to the channel id.
        </Callout>
      </Section>
    </>
  );
}
