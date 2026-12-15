import {
  getOAuthApp,
  imessageWebhookUrl,
  listAccounts,
  listDestinations,
  listImessageConnections,
  listImessageContacts,
  listTelegramConnections,
  lineWebhookUrl,
  publicBaseUrl,
} from '@relay/core';
import { requireSession } from '@/lib/session';
import type { ConnectionView } from './telegram-panel';
import type { ImessageConnectionView } from './imessage-panel';
import type { LinkedInAccountView } from './linkedin-panel';
import type { BlueskyAccountView } from './bluesky-panel';
import type { YoutubeAccountView } from './youtube-panel';
import type { LineAccountView } from './line-panel';
import { ChannelsBoard } from './channels-board';

export const dynamic = 'force-dynamic';

/**
 * Channels — the single place where channels live.
 *
 * Every connection is listed, including disconnected ones. A bot id is globally
 * unique and stays reserved after a disconnect, so hiding a broken connection
 * makes it impossible to reconnect: the connect form answers "already
 * registered" with nothing to act on.
 */
export default async function ChannelsPage({
  searchParams,
}: {
  searchParams: Promise<{
    linkedin?: string;
    slack?: string;
    discord?: string;
    youtube?: string;
    reason?: string;
    accountId?: string;
  }>;
}) {
  const session = await requireSession();
  const { linkedin, slack, discord, youtube, reason } = await searchParams;

  // Disconnected rows must be listed too: their bot id stays reserved, so this
  // page is the only place a reconnect can be offered.
  const connections = await listTelegramConnections(session.scope, {
    includeDisconnected: true,
  });

  // Healthy connections first, then anything needing attention.
  const ordered = [...connections].sort((a, b) => {
    const rank = (status: string) => (status === 'CONNECTED' ? 0 : 1);
    return rank(a.status) - rank(b.status);
  });

  const channels: ConnectionView[] = await Promise.all(
    ordered.map(async (connection) => {
      const destinations =
        connection.status === 'CONNECTED'
          ? await listDestinations(session.scope, connection.id)
          : [];
      return {
        id: connection.id,
        botUsername: connection.botUsername,
        botName: connection.botName,
        displayName: connection.displayName,
        status: connection.status,
        webhookStatus: connection.webhookStatus,
        lastValidatedAt: connection.lastValidatedAt,
        destinations: destinations.map((destination) => ({
          id: destination.id,
          chatId: destination.chatId,
          chatType: destination.chatType,
          title: destination.title,
          enabled: destination.enabled,
        })),
      };
    })
  );

  const live = channels.filter((channel) => channel.status === 'CONNECTED');
  const chats = live.reduce(
    (sum, channel) => sum + channel.destinations.filter((chat) => chat.enabled).length,
    0
  );
  const broken = channels.length - live.length;

  // iMessage is a separate family: an API key and contacts, not a bot and chats.
  const imessageConnections = await listImessageConnections(session.scope, {
    includeDisconnected: true,
  });

  const imessage: ImessageConnectionView[] = await Promise.all(
    imessageConnections.map(async (connection) => {
      const contacts =
        connection.status === 'CONNECTED'
          ? await listImessageContacts(session.scope, connection.id)
          : [];
      return {
        id: connection.id,
        displayName: connection.displayName,
        status: connection.status,
        webhookStatus: connection.webhookStatus,
        lastValidatedAt: connection.lastValidatedAt,
        lastError: connection.lastError,
        webhookUrl: imessageWebhookUrl(connection.id),
        contacts: contacts.map((contact) => ({
          id: contact.id,
          contact: contact.contact,
          displayName: contact.displayName,
          enabled: contact.enabled,
        })),
      };
    })
  );

  const imessageLive = imessage.filter((connection) => connection.status === 'CONNECTED');
  const imessageContacts = imessageLive.reduce(
    (sum, connection) => sum + connection.contacts.filter((contact) => contact.enabled).length,
    0
  );

  // LinkedIn is a publishing channel: it appears here to connect and disconnect,
  // and on Publish because its adapter advertises `publish: true`.
  const accounts = session.profileId
    ? await listAccounts(session.scope, session.profileId)
    : [];

  const linkedinAccounts: LinkedInAccountView[] = accounts
    .filter((account) => account.platform === 'linkedin')
    .map((account) => ({
      id: account.id,
      displayName: account.displayName,
      status: account.status,
      needsReconnect: account.needsReconnect,
    }));

  const linkedinApp = await getOAuthApp(session.scope.tenantId, 'linkedin');

  // The UI is the primary place to configure this; environment variables remain
  // a fallback for centrally configured deployments.
  const linkedinConfigured =
    Boolean(linkedinApp) ||
    Boolean(
      process.env.LINKEDIN_CLIENT_ID &&
        process.env.LINKEDIN_CLIENT_SECRET &&
        process.env.LINKEDIN_REDIRECT_URI
    );

  // Slack and Discord are publishing channels too. One account per selected
  // destination, created pending by the OAuth callback and activated by the
  // channel picker.
  const slackAccounts = accounts
    .filter((account) => account.platform === 'slack')
    .map((account) => ({
      id: account.id,
      displayName: account.displayName,
      status: account.status,
      platformAccountRef: account.platformAccountRef,
    }));

  const discordAccounts = accounts
    .filter((account) => account.platform === 'discord')
    .map((account) => ({
      id: account.id,
      displayName: account.displayName,
      status: account.status,
      platformAccountRef: account.platformAccountRef,
    }));

  const blueskyAccounts: BlueskyAccountView[] = accounts
    .filter((account) => account.platform === 'bluesky')
    .map((account) => ({
      id: account.id,
      displayName: account.displayName,
      username: account.username,
      status: account.status,
      did: account.platformAccountRef,
      messaging: Boolean(
        (account.capabilities as { inbox?: boolean } | undefined)?.inbox
      ),
    }));

  const youtubeAccounts: YoutubeAccountView[] = accounts
    .filter((account) => account.platform === 'youtube')
    .map((account) => ({
      id: account.id,
      displayName: account.displayName,
      status: account.status,
      channelId: account.platformAccountRef,
      needsReconnect: account.needsReconnect,
    }));

  const lineAccounts: LineAccountView[] = accounts
    .filter((account) => account.platform === 'line')
    .map((account) => ({
      id: account.id,
      displayName: account.displayName,
      username: account.username,
      status: account.status,
      needsReconnect: account.needsReconnect,
      webhookUrl: lineWebhookUrl(account.id),
      webhookVerifiedAt: account.webhookVerifiedAt,
    }));

  const [slackApp, discordApp, youtubeApp] = await Promise.all([
    getOAuthApp(session.scope.tenantId, 'slack'),
    getOAuthApp(session.scope.tenantId, 'discord'),
    getOAuthApp(session.scope.tenantId, 'youtube'),
  ]);

  const slackConfigured =
    Boolean(slackApp) ||
    Boolean(
      process.env.SLACK_CLIENT_ID &&
        process.env.SLACK_CLIENT_SECRET &&
        process.env.SLACK_REDIRECT_URI
    );

  const discordConfigured =
    Boolean(discordApp) ||
    Boolean(
      process.env.DISCORD_CLIENT_ID &&
        process.env.DISCORD_CLIENT_SECRET &&
        process.env.DISCORD_REDIRECT_URI &&
        process.env.DISCORD_BOT_TOKEN
    );

  const youtubeConfigured =
    Boolean(youtubeApp) ||
    Boolean(
      process.env.YOUTUBE_CLIENT_ID &&
        process.env.YOUTUBE_CLIENT_SECRET &&
        process.env.YOUTUBE_REDIRECT_URI
    );

  const appUrl = process.env.APP_URL ?? '';
  const baseUrl = appUrl.replace(/\/$/, '');
  const suggestedRedirect = appUrl.startsWith('https://')
    ? `${baseUrl}/api/v1/connect/linkedin/callback`
    : '';
  const slackRedirect = appUrl.startsWith('https://')
    ? `${baseUrl}/api/v1/connect/slack/callback`
    : '';
  const discordRedirect = appUrl.startsWith('https://')
    ? `${baseUrl}/api/v1/connect/discord/callback`
    : '';
  const youtubeRedirect = appUrl.startsWith('https://')
    ? `${baseUrl}/api/v1/connect/youtube/callback`
    : '';

  // Slack events are received by the ingress, not the web app.
  const slackEventsUrl = `${publicBaseUrl()}/api/webhooks/slack`;

  return (
    <div className="page">
      <div className="topbar">
        <h2>Channels</h2>
        <span className="sub">
          {live.length === 0 &&
          imessageLive.length === 0 &&
          linkedinAccounts.length === 0 &&
          slackAccounts.length === 0 &&
          discordAccounts.length === 0 &&
          blueskyAccounts.length === 0 &&
          youtubeAccounts.length === 0 &&
          lineAccounts.length === 0
            ? 'Nothing connected yet'
            : [
                live.length > 0
                  ? `Telegram ${live.length} · ${chats} active chat${chats === 1 ? '' : 's'}`
                  : null,
                imessageLive.length > 0
                  ? `iMessage ${imessageLive.length} · ${imessageContacts} active contact${imessageContacts === 1 ? '' : 's'}`
                  : null,
                linkedinAccounts.length > 0
                  ? `LinkedIn ${linkedinAccounts.length} publishing`
                  : null,
                slackAccounts.length > 0 ? `Slack ${slackAccounts.length}` : null,
                discordAccounts.length > 0 ? `Discord ${discordAccounts.length}` : null,
                blueskyAccounts.length > 0 ? `Bluesky ${blueskyAccounts.length}` : null,
                youtubeAccounts.length > 0 ? `YouTube ${youtubeAccounts.length}` : null,
                lineAccounts.length > 0 ? `LINE ${lineAccounts.length}` : null,
              ]
                .filter(Boolean)
                .join(' · ')}
          {broken > 0 ? ` · ${broken} needing attention` : ''}
        </span>
      </div>

      <p className="lede">
        Relay holds every credential, and only what is connected appears here. Your code sees a
        destination, never a provider token.
      </p>

      {linkedin === 'error' ? (
        <div className="note" style={{ marginBottom: 'var(--s4)' }}>
          <span>
            LinkedIn connection failed ({reason ?? 'unknown'}). Nothing was saved — you can try
            again.
          </span>
        </div>
      ) : null}

      {linkedin === 'connected' ? (
        <div className="note ok" style={{ marginBottom: 'var(--s4)' }}>
          <span>LinkedIn connected. It is now available as a publishing target.</span>
        </div>
      ) : null}

      {slack === 'pick' ? (
        <div className="note info" style={{ marginBottom: 'var(--s4)' }}>
          <span>Slack installed. Select a channel in the Slack card to activate it.</span>
        </div>
      ) : null}
      {slack === 'error' ? (
        <div className="note" style={{ marginBottom: 'var(--s4)' }}>
          <span>Slack connection failed ({reason ?? 'unknown'}). Nothing was saved.</span>
        </div>
      ) : null}

      {discord === 'pick' ? (
        <div className="note info" style={{ marginBottom: 'var(--s4)' }}>
          <span>Discord installed. Select a channel in the Discord card to activate it.</span>
        </div>
      ) : null}
      {discord === 'error' ? (
        <div className="note" style={{ marginBottom: 'var(--s4)' }}>
          <span>Discord connection failed ({reason ?? 'unknown'}). Nothing was saved.</span>
        </div>
      ) : null}

      {youtube === 'connected' ? (
        <div className="note ok" style={{ marginBottom: 'var(--s4)' }}>
          <span>YouTube connected. You can upload videos from Publish.</span>
        </div>
      ) : null}
      {youtube === 'error' ? (
        <div className="note" style={{ marginBottom: 'var(--s4)' }}>
          <span>
            YouTube connection failed ({reason ?? 'unknown'}). Nothing was saved — check the Google
            OAuth client and test-user access.
          </span>
        </div>
      ) : null}

      <ChannelsBoard
        telegram={channels}
        imessage={imessage}
        linkedin={linkedinAccounts}
        linkedinApp={{
          configured: linkedinConfigured,
          clientId: linkedinApp?.clientId,
          redirectUri: linkedinApp?.redirectUri,
        }}
        suggestedRedirect={suggestedRedirect}
        slack={slackAccounts}
        slackApp={{
          configured: slackConfigured,
          clientId: slackApp?.clientId,
          redirectUri: slackApp?.redirectUri,
        }}
        slackRedirect={slackRedirect}
        slackEventsUrl={slackEventsUrl}
        discord={discordAccounts}
        discordApp={{
          configured: discordConfigured,
          clientId: discordApp?.clientId,
          redirectUri: discordApp?.redirectUri,
          hasBotToken: discordApp?.hasBotToken ?? Boolean(process.env.DISCORD_BOT_TOKEN),
        }}
        discordRedirect={discordRedirect}
        bluesky={blueskyAccounts}
        youtube={youtubeAccounts}
        youtubeApp={{
          configured: youtubeConfigured,
          clientId: youtubeApp?.clientId,
          redirectUri: youtubeApp?.redirectUri,
        }}
        youtubeRedirect={youtubeRedirect}
        line={lineAccounts}
      />
    </div>
  );
}
