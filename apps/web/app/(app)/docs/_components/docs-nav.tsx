'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

interface DocLink {
  href: string;
  label: string;
}

const GROUPS: Array<{ title: string; items: DocLink[] }> = [
  {
    title: 'Overview',
    items: [
      { href: '/docs', label: 'Getting started' },
      { href: '/docs/how-relay-works', label: 'How Relay works' },
    ],
  },
  {
    title: 'Channels',
    items: [
      { href: '/docs/telegram', label: 'Telegram' },
      { href: '/docs/imessage', label: 'iMessage' },
      { href: '/docs/linkedin', label: 'LinkedIn' },
      { href: '/docs/blogger', label: 'Blogger' },
      { href: '/docs/mastodon', label: 'Mastodon' },
      { href: '/docs/facebook', label: 'Facebook' },
      { href: '/docs/instagram', label: 'Instagram' },
      { href: '/docs/threads', label: 'Threads' },
      { href: '/docs/slack', label: 'Slack' },
      { href: '/docs/discord', label: 'Discord' },
      { href: '/docs/bluesky', label: 'Bluesky' },
      { href: '/docs/line', label: 'LINE' },
      { href: '/docs/whatsapp', label: 'WhatsApp' },
    ],
  },
  {
    title: 'Reference',
    items: [
      { href: '/docs/api', label: 'API reference' },
      { href: '/docs/environment', label: 'Environment & values' },
      { href: '/docs/troubleshooting', label: 'Troubleshooting' },
    ],
  },
];

export function DocsNav() {
  const pathname = usePathname();

  return (
    <nav className="docs-nav" aria-label="Documentation">
      {GROUPS.map((group) => (
        <div className="docs-nav-group" key={group.title}>
          <div className="docs-nav-label">{group.title}</div>
          {group.items.map((item) => {
            const active = pathname === item.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                data-active={active}
                aria-current={active ? 'page' : undefined}
              >
                {item.label}
              </Link>
            );
          })}
        </div>
      ))}
    </nav>
  );
}
