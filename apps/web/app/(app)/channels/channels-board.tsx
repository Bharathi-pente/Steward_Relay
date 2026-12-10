'use client';

import { useEffect, useState, type CSSProperties } from 'react';
import { TelegramPanel, type ConnectionView } from './telegram-panel';
import { ImessagePanel, type ImessageConnectionView } from './imessage-panel';
import { LinkedInPanel, type LinkedInAccountView } from './linkedin-panel';

/**
 * Channels board.
 *
 * Each channel is one tile — brand mark, name, a one-line overview and the few
 * numbers that matter. Clicking a tile opens the full panel in a dialog, so the
 * detail markup is never duplicated: the tile is only a summary of it.
 */

type ChannelKey = 'telegram' | 'imessage' | 'linkedin';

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
};

export function ChannelsBoard({
  telegram,
  imessage,
  linkedin,
  linkedinApp,
  suggestedRedirect,
}: {
  telegram: ConnectionView[];
  imessage: ImessageConnectionView[];
  linkedin: LinkedInAccountView[];
  linkedinApp: { configured: boolean; clientId?: string; redirectUri?: string };
  suggestedRedirect: string;
}) {
  const [open, setOpen] = useState<ChannelKey | null>(null);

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

  const panels: Record<ChannelKey, { name: string; subtitle: string; status: Tone }> = {
    telegram: { name: 'Telegram', subtitle: 'Bots & group chats', status: tgStatus },
    imessage: { name: 'iMessage', subtitle: 'LoopMessage sandbox', status: imStatus },
    linkedin: { name: 'LinkedIn', subtitle: 'Publishing only', status: liStatus },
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
                {open === 'telegram' ? 'TG' : open === 'imessage' ? 'iM' : 'in'}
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
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
