'use client';

import { useState, type KeyboardEvent, type ReactNode } from 'react';

export type PublishTab =
  | 'linkedin'
  | 'youtube'
  | 'blogger'
  | 'mastodon'
  | 'facebook'
  | 'instagram'
  | 'threads'
  | 'channels';

const TABS: Array<{ id: PublishTab; label: string }> = [
  { id: 'linkedin', label: 'LinkedIn' },
  { id: 'youtube', label: 'YouTube' },
  { id: 'blogger', label: 'Blogger' },
  { id: 'mastodon', label: 'Mastodon' },
  { id: 'facebook', label: 'Facebook' },
  { id: 'instagram', label: 'Instagram' },
  { id: 'threads', label: 'Threads' },
  { id: 'channels', label: 'Channels' },
];

export function PublishTabs({
  counts,
  linkedin,
  youtube,
  blogger,
  mastodon,
  facebook,
  instagram,
  threads,
  channels,
}: {
  counts: Record<PublishTab, number>;
  linkedin: ReactNode;
  youtube: ReactNode;
  blogger: ReactNode;
  mastodon: ReactNode;
  facebook: ReactNode;
  instagram: ReactNode;
  threads: ReactNode;
  channels: ReactNode;
}) {
  const [active, setActive] = useState<PublishTab>('linkedin');

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const nextIndex = (index + delta + TABS.length) % TABS.length;
    const next = TABS[nextIndex]!;
    setActive(next.id);
    requestAnimationFrame(() => {
      document.getElementById(`pub-tab-${next.id}`)?.focus();
    });
  }

  return (
    <>
      <div className="pub-tabs" role="tablist" aria-label="Publishing workspace">
        {TABS.map((tab, index) => {
          const selected = active === tab.id;
          return (
            <button
              key={tab.id}
              id={`pub-tab-${tab.id}`}
              type="button"
              role="tab"
              className="pub-tab"
              aria-selected={selected}
              aria-controls={`pub-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setActive(tab.id)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              {tab.label}
              <span className="pub-tab-count">{counts[tab.id] ?? 0}</span>
            </button>
          );
        })}
      </div>

      <div
        id="pub-panel-linkedin"
        role="tabpanel"
        aria-labelledby="pub-tab-linkedin"
        className="pub-tab-panel"
        hidden={active !== 'linkedin'}
      >
        {linkedin}
      </div>
      <div
        id="pub-panel-youtube"
        role="tabpanel"
        aria-labelledby="pub-tab-youtube"
        className="pub-tab-panel"
        hidden={active !== 'youtube'}
      >
        {youtube}
      </div>
      <div
        id="pub-panel-blogger"
        role="tabpanel"
        aria-labelledby="pub-tab-blogger"
        className="pub-tab-panel"
        hidden={active !== 'blogger'}
      >
        {blogger}
      </div>
      <div
        id="pub-panel-mastodon"
        role="tabpanel"
        aria-labelledby="pub-tab-mastodon"
        className="pub-tab-panel"
        hidden={active !== 'mastodon'}
      >
        {mastodon}
      </div>
      <div
        id="pub-panel-facebook"
        role="tabpanel"
        aria-labelledby="pub-tab-facebook"
        className="pub-tab-panel"
        hidden={active !== 'facebook'}
      >
        {facebook}
      </div>
      <div
        id="pub-panel-instagram"
        role="tabpanel"
        aria-labelledby="pub-tab-instagram"
        className="pub-tab-panel"
        hidden={active !== 'instagram'}
      >
        {instagram}
      </div>
      <div
        id="pub-panel-threads"
        role="tabpanel"
        aria-labelledby="pub-tab-threads"
        className="pub-tab-panel"
        hidden={active !== 'threads'}
      >
        {threads}
      </div>
      <div
        id="pub-panel-channels"
        role="tabpanel"
        aria-labelledby="pub-tab-channels"
        className="pub-tab-panel"
        hidden={active !== 'channels'}
      >
        {channels}
      </div>
    </>
  );
}
