'use client';

import { useEffect, useState, type CSSProperties } from 'react';
import { TelegramPanel, type ConnectionView } from './telegram-panel';
import { ImessagePanel, type ImessageConnectionView } from './imessage-panel';
import { LinkedInPanel, type LinkedInAccountView } from './linkedin-panel';
import { SlackPanel, type SlackAccountView, type SlackAppView } from './slack-panel';
import { DiscordPanel, type DiscordAccountView, type DiscordAppView } from './discord-panel';
import { BlueskyPanel, type BlueskyAccountView } from './bluesky-panel';
import {
  YoutubePanel,
  type YoutubeAccountView,
  type YoutubeAppView,
} from './youtube-panel';
import { LinePanel, type LineAccountView } from './line-panel';
import { WhatsAppPanel, type WhatsAppAccountView } from './whatsapp-panel';
import {
  BloggerPanel,
  type BloggerAccountView,
  type BloggerAppView,
} from './blogger-panel';
import { MastodonPanel, type MastodonAccountView } from './mastodon-panel';
import {
  FacebookPanel,
  type FacebookAccountView,
  type FacebookAppView,
} from './facebook-panel';
import {
  InstagramPanel,
  type InstagramAccountView,
  type InstagramAppView,
} from './instagram-panel';
import {
  ThreadsPanel,
  type ThreadsAccountView,
  type ThreadsAppView,
} from './threads-panel';

/**
 * Channels board.
 *
 * Each channel is one tile — brand mark, name, a one-line overview and the few
 * numbers that matter. Clicking a tile opens the full panel in a dialog, so the
 * detail markup is never duplicated: the tile is only a summary of it.
 */

type ChannelKey =
  | 'telegram'
  | 'imessage'
  | 'linkedin'
  | 'slack'
  | 'discord'
  | 'bluesky'
  | 'youtube'
  | 'blogger'
  | 'mastodon'
  | 'facebook'
  | 'instagram'
  | 'threads'
  | 'line'
  | 'whatsapp';

interface Tone {
  label: string;
  tone: 'ok' | 'warn' | 'neutral' | 'info';
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function Tile({
  mark,
  markStyle,
  name,
  subtitle,
  status,
  description,
  stats,
  onOpen,
}: {
  mark: string;
  markStyle: CSSProperties;
  name: string;
  subtitle: string;
  status: Tone;
  description: string;
  stats: Array<[string, string]>;
  onOpen: () => void;
}) {
  return (
    <button type="button" className="channel-tile" onClick={onOpen}>
      <span className="channel-tile-head">
        <span className="channel-tile-mark" style={markStyle} aria-hidden="true">
          {mark}
        </span>
        <span style={{ minWidth: 0, flex: 1 }}>
          <span className="channel-tile-title">
            {name}
            <span className={`chip ${status.tone}`}>{status.label}</span>
          </span>
          <span className="channel-tile-sub">{subtitle}</span>
        </span>
      </span>

      <span className="channel-tile-body">
        <span className="channel-tile-desc">{description}</span>
        <span className="channel-tile-stats">
          {stats.map(([label, value]) => (
            <span className="channel-tile-stat" key={label}>
              <span className="k">{label}</span>
              <span className="v">{value}</span>
            </span>
          ))}
        </span>
      </span>

      <span className="channel-tile-foot">
        View details
        <span className="arrow" aria-hidden="true">
          →
        </span>
      </span>
    </button>
  );
}

const MARKS: Record<ChannelKey, CSSProperties> = {
  telegram: { background: 'linear-gradient(135deg, #2aabee, #229ed9)' },
  imessage: { background: 'linear-gradient(135deg, #34d399, #10b981)' },
  linkedin: { background: 'linear-gradient(135deg, #0a66c2, #0077b5)' },
  slack: { background: 'linear-gradient(135deg, #611f69, #4a154b)' },
  discord: { background: 'linear-gradient(135deg, #5865f2, #4752c4)' },
  bluesky: { background: 'linear-gradient(135deg, #2f9bff, #0085ff)' },
  youtube: { background: 'linear-gradient(135deg, #ff3333, #cc0000)' },
  blogger: { background: 'linear-gradient(135deg, #f57c00, #e65100)' },
  mastodon: { background: 'linear-gradient(135deg, #6364ff, #563acc)' },
  facebook: { background: 'linear-gradient(135deg, #1877f2, #0b5fce)' },
  instagram: {
    background: 'linear-gradient(135deg, #f58529, #dd2a7b 55%, #8134af)',
  },
  threads: { background: 'linear-gradient(135deg, #111111, #3a3a3a)' },
  line: { background: 'linear-gradient(135deg, #06c755, #06a34a)' },
  whatsapp: { background: 'linear-gradient(135deg, #25d366, #128c7e)' },
};

const MARK_LABEL: Record<ChannelKey, string> = {
  telegram: 'TG',
  imessage: 'iM',
  linkedin: 'in',
  slack: 'SL',
  discord: 'DC',
  bluesky: 'BS',
  youtube: 'YT',
  blogger: 'BG',
  mastodon: 'MA',
  facebook: 'FB',
  instagram: 'IG',
  threads: 'TH',
  line: 'LN',
  whatsapp: 'WA',
};

export function ChannelsBoard({
  telegram,
  imessage,
  linkedin,
  linkedinApp,
  suggestedRedirect,
  slack,
  slackApp,
  slackRedirect,
  slackEventsUrl,
  discord,
  discordApp,
  discordRedirect,
  bluesky,
  youtube,
  youtubeApp,
  youtubeRedirect,
  blogger,
  bloggerApp,
  bloggerRedirect,
  mastodon,
  facebook,
  facebookApp,
  facebookRedirect,
  instagram,
  instagramApp,
  instagramRedirect,
  instagramWebhookUrl,
  threads,
  threadsApp,
  threadsRedirect,
  initialOpen,
  line,
  whatsapp,
  whatsappConfigured,
  whatsappWebhookUrl,
}: {
  telegram: ConnectionView[];
  imessage: ImessageConnectionView[];
  linkedin: LinkedInAccountView[];
  linkedinApp: { configured: boolean; clientId?: string; redirectUri?: string };
  suggestedRedirect: string;
  slack: SlackAccountView[];
  slackApp: SlackAppView;
  slackRedirect: string;
  slackEventsUrl: string;
  discord: DiscordAccountView[];
  discordApp: DiscordAppView;
  discordRedirect: string;
  bluesky: BlueskyAccountView[];
  youtube: YoutubeAccountView[];
  youtubeApp: YoutubeAppView;
  youtubeRedirect: string;
  blogger: BloggerAccountView[];
  bloggerApp: BloggerAppView;
  bloggerRedirect: string;
  mastodon: MastodonAccountView[];
  facebook: FacebookAccountView[];
  facebookApp: FacebookAppView;
  facebookRedirect: string;
  instagram: InstagramAccountView[];
  instagramApp: InstagramAppView;
  instagramRedirect: string;
  instagramWebhookUrl: string;
  threads: ThreadsAccountView[];
  threadsApp: ThreadsAppView;
  threadsRedirect: string;
  initialOpen?: ChannelKey | null;
  line: LineAccountView[];
  whatsapp: WhatsAppAccountView[];
  whatsappConfigured: boolean;
  whatsappWebhookUrl: string;
}) {
  const [open, setOpen] = useState<ChannelKey | null>(initialOpen ?? null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(null);
    };
    document.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [open]);

  const tgLive = telegram.filter((connection) => connection.status === 'CONNECTED');
  const tgChats = tgLive.reduce(
    (sum, connection) => sum + connection.destinations.filter((chat) => chat.enabled).length,
    0
  );
  const tgWebhookLive = tgLive.some((connection) => connection.webhookStatus === 'ACTIVE');
  const tgStatus: Tone =
    tgLive.length > 0
      ? { label: 'connected', tone: 'ok' }
      : telegram.length > 0
        ? { label: 'needs attention', tone: 'warn' }
        : { label: 'not connected', tone: 'neutral' };

  const imLive = imessage.filter((connection) => connection.status === 'CONNECTED');
  const imContacts = imLive.reduce(
    (sum, connection) => sum + connection.contacts.filter((contact) => contact.enabled).length,
    0
  );
  const imStatus: Tone =
    imLive.length > 0
      ? { label: 'connected', tone: 'ok' }
      : imessage.length > 0
        ? { label: 'needs attention', tone: 'warn' }
        : { label: 'not connected', tone: 'neutral' };

  const liActive = linkedin.filter((account) => account.status === 'active').length;
  const liStatus: Tone =
    liActive > 0
      ? { label: 'connected', tone: 'ok' }
      : linkedin.length > 0
        ? { label: 'needs reconnect', tone: 'warn' }
        : linkedinApp.configured
          ? { label: 'ready to connect', tone: 'info' }
          : { label: 'app not configured', tone: 'warn' };

  const slActive = slack.filter((account) => account.status === 'active').length;
  const slStatus: Tone =
    slActive > 0
      ? { label: 'connected', tone: 'ok' }
      : slack.length > 0
        ? { label: 'select a channel', tone: 'warn' }
        : slackApp.configured
          ? { label: 'ready to connect', tone: 'info' }
          : { label: 'app not configured', tone: 'warn' };

  const dcActive = discord.filter((account) => account.status === 'active').length;
  const dcStatus: Tone =
    dcActive > 0
      ? { label: 'connected', tone: 'ok' }
      : discord.length > 0
        ? { label: 'select a channel', tone: 'warn' }
        : discordApp.configured
          ? { label: 'ready to install', tone: 'info' }
          : { label: 'app not configured', tone: 'warn' };

  const bsActive = bluesky.filter((account) => account.status === 'active').length;
  const bsStatus: Tone =
    bsActive > 0
      ? { label: 'connected', tone: 'ok' }
      : bluesky.length > 0
        ? { label: 'needs reconnect', tone: 'warn' }
        : { label: 'ready to connect', tone: 'info' };

  const ytActive = youtube.filter((account) => account.status === 'active').length;
  const ytStatus: Tone =
    ytActive > 0
      ? { label: 'connected', tone: 'ok' }
      : youtube.length > 0
        ? { label: 'needs reconnect', tone: 'warn' }
        : youtubeApp.configured
          ? { label: 'ready to connect', tone: 'info' }
          : { label: 'app not configured', tone: 'warn' };

  const bgActive = blogger.filter((account) => account.status === 'active' && !account.pending).length;
  const bgPending = blogger.some((account) => account.pending);
  const bgStatus: Tone =
    bgActive > 0
      ? { label: 'connected', tone: 'ok' }
      : blogger.length > 0
        ? { label: 'choose a blog', tone: 'warn' }
        : bloggerApp.configured
          ? { label: 'ready to connect', tone: 'info' }
          : { label: 'app not configured', tone: 'warn' };

  const maActive = mastodon.filter((account) => account.status === 'active').length;
  const maStatus: Tone =
    maActive > 0
      ? { label: 'connected', tone: 'ok' }
      : mastodon.length > 0
        ? { label: 'needs reconnect', tone: 'warn' }
        : { label: 'ready to connect', tone: 'info' };

  const fbActive = facebook.filter(
    (account) => account.status === 'active' && !account.pending
  ).length;
  const fbPending = facebook.some((account) => account.pending);
  const fbStatus: Tone =
    fbActive > 0
      ? { label: 'connected', tone: 'ok' }
      : facebook.length > 0
        ? { label: 'choose a Page', tone: 'warn' }
        : facebookApp.configured
          ? { label: 'ready to connect', tone: 'info' }
          : { label: 'app not configured', tone: 'warn' };

  const igActive = instagram.filter(
    (account) => account.status === 'active' && !account.pending
  ).length;
  const igPending = instagram.some((account) => account.pending);
  const igStatus: Tone =
    igActive > 0
      ? { label: 'connected', tone: 'ok' }
      : igPending
        ? { label: 'choose an account', tone: 'warn' }
        : instagram.length > 0
          ? { label: 'needs reconnect', tone: 'warn' }
          : instagramApp.configured
            ? { label: 'ready to connect', tone: 'info' }
            : { label: 'app not configured', tone: 'warn' };

  const thActive = threads.filter((account) => account.status === 'active').length;
  const thStatus: Tone =
    thActive > 0
      ? { label: 'connected', tone: 'ok' }
      : threads.length > 0
        ? { label: 'needs reconnect', tone: 'warn' }
        : threadsApp.configured
          ? { label: 'ready to connect', tone: 'info' }
          : { label: 'app not configured', tone: 'warn' };

  const lineActive = line.filter((account) => account.status === 'active').length;
  const lineVerified = line.filter((account) => account.webhookVerifiedAt).length;
  const lineStatus: Tone =
    lineActive > 0
      ? { label: 'connected', tone: 'ok' }
      : line.length > 0
        ? { label: 'needs reconnect', tone: 'warn' }
        : { label: 'ready to connect', tone: 'info' };

  const waActive = whatsapp.filter((account) => account.status === 'active').length;
  const waWebhook = whatsapp.filter((account) => account.lastWebhookAt).length;
  const waStatus: Tone =
    waActive > 0
      ? { label: 'connected', tone: 'ok' }
      : whatsapp.length > 0
        ? { label: 'needs reconnect', tone: 'warn' }
        : whatsappConfigured
          ? { label: 'ready to connect', tone: 'info' }
          : { label: 'not configured', tone: 'warn' };

  const panels: Record<ChannelKey, { name: string; subtitle: string; status: Tone }> = {
    telegram: { name: 'Telegram', subtitle: 'Bots & group chats', status: tgStatus },
    imessage: { name: 'iMessage', subtitle: 'LoopMessage sandbox', status: imStatus },
    linkedin: { name: 'LinkedIn', subtitle: 'Publishing only', status: liStatus },
    slack: { name: 'Slack', subtitle: 'Channel publishing', status: slStatus },
    discord: { name: 'Discord', subtitle: 'Channel publishing', status: dcStatus },
    bluesky: { name: 'Bluesky', subtitle: 'Publishing & DMs', status: bsStatus },
    youtube: { name: 'YouTube', subtitle: 'Video publishing', status: ytStatus },
    blogger: { name: 'Blogger', subtitle: 'Article publishing', status: bgStatus },
    mastodon: { name: 'Mastodon', subtitle: 'Instance publishing', status: maStatus },
    facebook: { name: 'Facebook', subtitle: 'Page publishing', status: fbStatus },
    instagram: {
      name: 'Instagram',
      subtitle: 'Professional accounts · publishing',
      status: igStatus,
    },
    threads: { name: 'Threads', subtitle: 'Profile publishing', status: thStatus },
    line: { name: 'LINE', subtitle: 'Messaging API · text only', status: lineStatus },
    whatsapp: {
      name: 'WhatsApp',
      subtitle: 'Business Cloud API · inbox only',
      status: waStatus,
    },
  };

  return (
    <>
      <div className="channel-board">
        <Tile
          mark="TG"
          markStyle={MARKS.telegram}
          name="Telegram"
          subtitle="Bots & group chats"
          status={tgStatus}
          description={
            tgLive.length > 0
              ? `Relaying to ${plural(tgChats, 'chat')} across ${plural(tgLive.length, 'bot')}.`
              : telegram.length > 0
                ? 'A bot needs reconnecting before it can send or receive.'
                : 'Connect a Telegram bot to run two-way conversations.'
          }
          stats={[
            ['Connections', `${tgLive.length} / ${telegram.length}`],
            ['Active chats', String(tgChats)],
            ['Webhook', tgWebhookLive ? 'live' : 'off'],
          ]}
          onOpen={() => setOpen('telegram')}
        />

        <Tile
          mark="iM"
          markStyle={MARKS.imessage}
          name="iMessage"
          subtitle="LoopMessage sandbox"
          status={imStatus}
          description={
            imLive.length > 0
              ? `${plural(imContacts, 'contact')} reachable; replies inside a 24h window.`
              : imessage.length > 0
                ? 'Reconnect with the LoopMessage API key to restore it.'
                : 'Connect LoopMessage to text over the iMessage sandbox.'
          }
          stats={[
            ['Connections', `${imLive.length} / ${imessage.length}`],
            ['Active contacts', String(imContacts)],
            ['Delivery', 'LoopMessage'],
          ]}
          onOpen={() => setOpen('imessage')}
        />

        <Tile
          mark="in"
          markStyle={MARKS.linkedin}
          name="LinkedIn"
          subtitle="Publishing only"
          status={liStatus}
          description={
            liActive > 0
              ? 'Publishing to your LinkedIn member profile.'
              : linkedin.length > 0
                ? 'Reconnect the stored LinkedIn token in this panel.'
                : 'Connect a LinkedIn profile to publish text posts.'
          }
          stats={[
            ['Accounts', String(linkedin.length)],
            ['Publishing', liActive > 0 ? 'enabled' : '—'],
            ['App', linkedinApp.configured ? 'configured' : 'not configured'],
          ]}
          onOpen={() => setOpen('linkedin')}
        />

        <Tile
          mark="SL"
          markStyle={MARKS.slack}
          name="Slack"
          subtitle="Channel publishing"
          status={slStatus}
          description={
            slActive > 0
              ? `Publishing to ${plural(slActive, 'Slack channel')}.`
              : slack.length > 0
                ? 'Select a channel to activate the workspace.'
                : 'Connect a Slack workspace to publish to a channel.'
          }
          stats={[
            ['Accounts', String(slack.length)],
            ['Active', String(slActive)],
            ['App', slackApp.configured ? 'configured' : 'not configured'],
          ]}
          onOpen={() => setOpen('slack')}
        />

        <Tile
          mark="DC"
          markStyle={MARKS.discord}
          name="Discord"
          subtitle="Channel publishing"
          status={dcStatus}
          description={
            dcActive > 0
              ? `Publishing to ${plural(dcActive, 'Discord channel')}.`
              : discord.length > 0
                ? 'Select a channel to activate the server.'
                : 'Install the Relay bot to publish to a channel.'
          }
          stats={[
            ['Accounts', String(discord.length)],
            ['Active', String(dcActive)],
            ['App', discordApp.configured ? 'configured' : 'not configured'],
          ]}
          onOpen={() => setOpen('discord')}
        />

        <Tile
          mark="BS"
          markStyle={MARKS.bluesky}
          name="Bluesky"
          subtitle="Publishing & DMs"
          status={bsStatus}
          description={
            bsActive > 0
              ? 'Publishing posts and syncing Bluesky chats.'
              : bluesky.length > 0
                ? 'Reconnect with a fresh app password to restore it.'
                : 'Connect with an app password to publish and read DMs.'
          }
          stats={[
            ['Accounts', String(bluesky.length)],
            ['Active', String(bsActive)],
            ['Mode', 'App password'],
          ]}
          onOpen={() => setOpen('bluesky')}
        />

        <Tile
          mark="YT"
          markStyle={MARKS.youtube}
          name="YouTube"
          subtitle="Video publishing"
          status={ytStatus}
          description={
            ytActive > 0
              ? 'Channel connected. Upload videos from Publish.'
              : youtube.length > 0
                ? 'Reconnect the Google account to restore the channel.'
                : 'Connect a Google account and bind its YouTube channel.'
          }
          stats={[
            ['Channels', String(youtube.length)],
            ['Active', String(ytActive)],
            ['App', youtubeApp.configured ? 'configured' : 'not configured'],
          ]}
          onOpen={() => setOpen('youtube')}
        />

        <Tile
          mark="BG"
          markStyle={MARKS.blogger}
          name="Blogger"
          subtitle="Article publishing"
          status={bgStatus}
          description={
            bgPending
              ? 'Google connected. Choose which blog to activate in this panel.'
              : bgActive > 0
                ? `Publishing to ${plural(bgActive, 'Blogger blog')}.`
                : blogger.length > 0
                  ? 'Reconnect the Google account to restore Blogger.'
                  : 'Connect a Google account and choose a Blogger blog.'
          }
          stats={[
            ['Blogs', String(bgActive)],
            ['Active', String(bgActive)],
            ['App', bloggerApp.configured ? 'configured' : 'not configured'],
          ]}
          onOpen={() => setOpen('blogger')}
        />

        <Tile
          mark="MA"
          markStyle={MARKS.mastodon}
          name="Mastodon"
          subtitle="Instance publishing"
          status={maStatus}
          description={
            maActive > 0
              ? `Publishing to ${plural(maActive, 'Mastodon account')}.`
              : mastodon.length > 0
                ? 'Reconnect the Mastodon account to restore publishing.'
                : 'Connect a Mastodon account by entering its instance domain.'
          }
          stats={[
            ['Accounts', String(mastodon.length)],
            ['Active', String(maActive)],
            ['Mode', 'OAuth'],
          ]}
          onOpen={() => setOpen('mastodon')}
        />

        <Tile
          mark="FB"
          markStyle={MARKS.facebook}
          name="Facebook"
          subtitle="Page publishing"
          status={fbStatus}
          description={
            fbPending
              ? 'Facebook connected. Choose which Page(s) to activate in this panel.'
              : fbActive > 0
                ? `Publishing to ${plural(fbActive, 'Facebook Page')}.`
                : facebook.length > 0
                  ? 'Reconnect the Facebook account to restore Page publishing.'
                  : 'Connect a Meta app and choose an authorised Facebook Page.'
          }
          stats={[
            ['Pages', String(fbActive)],
            ['Active', String(fbActive)],
            ['App', facebookApp.configured ? 'configured' : 'not configured'],
          ]}
          onOpen={() => setOpen('facebook')}
        />

        <Tile
          mark="IG"
          markStyle={MARKS.instagram}
          name="Instagram"
          subtitle="Professional accounts · publishing"
          status={igStatus}
          description={
            igActive > 0
              ? `Publishing photos, Reels and carousels to ${plural(igActive, 'Instagram account')}.`
              : igPending
                ? 'Meta login completed. Choose which Instagram account(s) to activate in this panel.'
                : instagram.length > 0
                  ? 'Reconnect the Instagram professional account to restore publishing.'
                  : instagramApp.configured
                    ? 'Connect an Instagram professional account through Meta login.'
                    : 'Add your Instagram app credentials in this panel.'
          }
          stats={[
            ['Accounts', String(igActive)],
            ['Active', String(igActive)],
            ['App', instagramApp.configured ? 'configured' : 'not configured'],
          ]}
          onOpen={() => setOpen('instagram')}
        />

        <Tile
          mark="TH"
          markStyle={MARKS.threads}
          name="Threads"
          subtitle="Profile publishing"
          status={thStatus}
          description={
            thActive > 0
              ? `Publishing text, images, video and carousels to ${plural(thActive, 'Threads profile')}.`
              : threads.length > 0
                ? 'Reconnect the Threads profile to restore publishing.'
                : threadsApp.configured
                  ? 'Connect a Threads profile through Meta OAuth.'
                  : 'Add your Threads App ID and App Secret in this panel.'
          }
          stats={[
            ['Profiles', String(thActive)],
            ['Active', String(thActive)],
            ['App', threadsApp.configured ? 'configured' : 'not configured'],
          ]}
          onOpen={() => setOpen('threads')}
        />

        <Tile
          mark="LN"
          markStyle={MARKS.line}
          name="LINE"
          subtitle="Messaging API · text only"
          status={lineStatus}
          description={
            lineActive > 0
              ? lineVerified > 0
                ? 'LINE webhook verified. Text messages sync to Inbox.'
                : 'LINE connected. Paste the webhook URL into LINE and click Verify.'
              : line.length > 0
                ? 'Reconnect the LINE channel to restore messaging.'
                : 'Connect a LINE Official Account with its Channel credentials.'
          }
          stats={[
            ['Connections', `${lineActive} / ${line.length}`],
            ['Webhook', lineVerified > 0 ? 'verified' : lineActive > 0 ? 'awaiting' : '—'],
            ['Mode', 'Text only'],
          ]}
          onOpen={() => setOpen('line')}
        />

        <Tile
          mark="WA"
          markStyle={MARKS.whatsapp}
          name="WhatsApp"
          subtitle="Business Cloud API · inbox only"
          status={waStatus}
          description={
            waActive > 0
              ? `Relaying WhatsApp conversations. ${waWebhook} of ${waActive} account${waActive === 1 ? '' : 's'} have received a signed webhook.`
              : whatsapp.length > 0
                ? 'Reconnect or validate the Meta access token to restore it.'
                : whatsappConfigured
                  ? 'Connect a WhatsApp Business sender with WABA, Phone Number ID and token.'
                  : 'Not configured — add Meta app credentials to .env.'
          }
          stats={[
            ['Accounts', String(whatsapp.length)],
            ['Active', String(waActive)],
            ['Webhook', waWebhook > 0 ? 'verified' : waActive > 0 ? 'awaiting' : '—'],
          ]}
          onOpen={() => setOpen('whatsapp')}
        />
      </div>

      {open ? (
        <div
          className="channel-modal-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpen(null);
          }}
        >
          <div
            className="channel-modal"
            role="dialog"
            aria-modal="true"
            aria-label={panels[open].name}
          >
            <div className="channel-modal-head">
              <span className="channel-tile-mark" style={MARKS[open]} aria-hidden="true">
                {MARK_LABEL[open]}
              </span>
              <div>
                <div className="channel-modal-title">{panels[open].name}</div>
                <div className="channel-modal-sub">{panels[open].subtitle}</div>
              </div>
              <span className={`chip ${panels[open].status.tone}`}>{panels[open].status.label}</span>
              <button
                type="button"
                className="channel-modal-close"
                aria-label="Close details"
                onClick={() => setOpen(null)}
                autoFocus
              >
                ✕
              </button>
            </div>

            <div className="channel-modal-body">
              {open === 'telegram' ? <TelegramPanel connections={telegram} /> : null}
              {open === 'imessage' ? <ImessagePanel connections={imessage} /> : null}
              {open === 'linkedin' ? (
                <LinkedInPanel
                  accounts={linkedin}
                  app={linkedinApp}
                  suggestedRedirect={suggestedRedirect}
                />
              ) : null}
              {open === 'slack' ? (
                <SlackPanel
                  accounts={slack}
                  app={slackApp}
                  suggestedRedirect={slackRedirect}
                  eventsUrl={slackEventsUrl}
                />
              ) : null}
              {open === 'discord' ? (
                <DiscordPanel
                  accounts={discord}
                  app={discordApp}
                  suggestedRedirect={discordRedirect}
                />
              ) : null}
              {open === 'bluesky' ? <BlueskyPanel accounts={bluesky} /> : null}
              {open === 'youtube' ? (
                <YoutubePanel
                  accounts={youtube}
                  app={youtubeApp}
                  suggestedRedirect={youtubeRedirect}
                />
              ) : null}
              {open === 'blogger' ? (
                <BloggerPanel
                  accounts={blogger}
                  app={bloggerApp}
                  suggestedRedirect={bloggerRedirect}
                />
              ) : null}
              {open === 'mastodon' ? <MastodonPanel accounts={mastodon} /> : null}
              {open === 'facebook' ? (
                <FacebookPanel
                  accounts={facebook}
                  app={facebookApp}
                  suggestedRedirect={facebookRedirect}
                />
              ) : null}
              {open === 'instagram' ? (
                <InstagramPanel
                  accounts={instagram}
                  app={instagramApp}
                  suggestedRedirect={instagramRedirect}
                  webhookUrl={instagramWebhookUrl}
                />
              ) : null}
              {open === 'threads' ? (
                <ThreadsPanel
                  accounts={threads}
                  app={threadsApp}
                  suggestedRedirect={threadsRedirect}
                />
              ) : null}
              {open === 'line' ? <LinePanel accounts={line} /> : null}
              {open === 'whatsapp' ? (
                <WhatsAppPanel
                  accounts={whatsapp}
                  configured={whatsappConfigured}
                  webhookUrl={whatsappWebhookUrl}
                />
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
