'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';

/**
 * The application shell.
 *
 * A fixed, collapsible sidebar with grouped navigation — the shape used by
 * Linear, Cursor and Stripe. It owns three pieces of client state that must not
 * round-trip to the server: collapse, the mobile drawer, and the theme.
 *
 * Everything financial, auth or data related stays in the server layout; this
 * component only renders chrome and passes children straight through.
 */

interface NavEntry {
  href: string;
  label: string;
  icon: string;
  badge?: number;
}

interface NavGroup {
  title: string;
  items: NavEntry[];
}

/**
 * Icon set.
 *
 * Each value is the full geometry for one 24×24 glyph, drawn with a single
 * stroke weight so the sidebar reads as one family. Several sub-paths per icon
 * are joined with spaces — valid for a single `path`.
 */
const ICONS: Record<string, string> = {
  inbox:
    'M22 12h-6l-2 3h-4l-2-3H2 ' +
    'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z',
  publish: 'm22 2-7 20-4-9-9-4Z M22 2 11 13',
  analytics: 'M3 3v16a2 2 0 0 0 2 2h16 M7 15v-3 M12 15V7 M17 15v-6',
  channels:
    'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71 ' +
    'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  events: 'M22 12h-4l-3 9L9 3l-3 9H2',
  tokens:
    'M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777z ' +
    'm0 0L15.5 7.5 m0 0 3 3L22 7l-3-3 m-3.5 3.5L19 4',
  settings:
    'M4 21v-7 M4 10V3 M12 21v-9 M12 8V3 M20 21v-5 M20 12V3 ' +
    'M1 14h6 M9 8h6 M17 16h6',
  menu: 'M4 6h16 M4 12h16 M4 18h16',
  collapse: 'm15 18-6-6 6-6',
  expand: 'm9 18 6-6-6-6',
  sun:
    'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z M12 1v2 M12 21v2 ' +
    'M4.22 4.22l1.42 1.42 M18.36 18.36l1.42 1.42 M1 12h2 M21 12h2 ' +
    'M4.22 19.78l1.42-1.42 M18.36 5.64l1.42-1.42',
  moon: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4 m7 14 5-5-5-5 M21 12H9',
  docs:
    'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z ' +
    'M14 2v6h6 M8 13h8 M8 17h6',
  flow: 'M4 7h10 M10 3l4 4-4 4 M20 17H10 M14 13l-4 4 4 4',
  comments:
    'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z ' +
    'M8 9h8 M8 13h5',
};

function Icon({ name, className }: { name: string; className?: string }) {
  return (
    <svg
      className={className ?? 'nav-icon'}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={ICONS[name] ?? ICONS.inbox} />
    </svg>
  );
}

export interface ShellUser {
  email: string;
  role: string;
  name: string;
}

export function AppShell({
  workspace,
  user,
  channelCount,
  initialTheme,
  children,
}: {
  workspace: string;
  user: ShellUser;
  channelCount: number;
  initialTheme: 'light' | 'dark';
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  // Seeded from the server so the toggle label is right on the first paint.
  const [theme, setTheme] = useState<'light' | 'dark'>(initialTheme);

  // Restore the collapse preference after mount so server markup stays stable.
  useEffect(() => {
    setCollapsed(window.localStorage.getItem('relay-sidebar') === 'collapsed');
  }, []);

  // Close the drawer whenever the route changes.
  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  function toggleCollapsed() {
    const next = !collapsed;
    setCollapsed(next);
    window.localStorage.setItem('relay-sidebar', next ? 'collapsed' : 'expanded');
  }

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    document.documentElement.dataset.theme = next;
    document.cookie = `relay-theme=${next}; path=/; max-age=31536000; samesite=lax`;
  }

  const groups: NavGroup[] = [
    {
      title: 'Operate',
      items: [
        { href: '/inbox', label: 'Inbox', icon: 'inbox' },
        { href: '/inbox/comments', label: 'Comments', icon: 'comments' },
        { href: '/publish', label: 'Publish', icon: 'publish' },
        { href: '/analytics', label: 'Analytics', icon: 'analytics' },
      ],
    },
    {
      title: 'Channels',
      items: [
        { href: '/channels', label: 'Channels', icon: 'channels', badge: channelCount },
        { href: '/events', label: 'Events', icon: 'events' },
      ],
    },
    {
      title: 'Developer',
      items: [
        { href: '/tokens', label: 'Tokens', icon: 'tokens' },
        { href: '/settings', label: 'Settings', icon: 'settings' },
      ],
    },
    {
      title: 'Resources',
      items: [
        { href: '/docs', label: 'Docs', icon: 'docs' },
        { href: '/docs/how-relay-works', label: 'How it works', icon: 'flow' },
      ],
    },
  ];

  // The longest matching route wins, so /docs/how-relay-works highlights only
  // that item rather than both it and /docs.
  const activeHref = groups
    .flatMap((group) => group.items)
    .map((item) => item.href)
    .filter((href) => pathname === href || pathname.startsWith(`${href}/`))
    .sort((a, b) => b.length - a.length)[0];
  const isActive = (href: string) => href === activeHref;
  const initials = user.name
    ? user.name.split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? '').join('')
    : user.email.slice(0, 2).toUpperCase();

  return (
    <div className="shell" data-collapsed={collapsed}>
      {mobileOpen ? (
        <div className="sidebar-backdrop" onClick={() => setMobileOpen(false)} aria-hidden="true" />
      ) : null}

      <aside className="sidebar" data-open={mobileOpen}>
        <div className="sidebar-head">
          <div className="ws-mark" aria-hidden="true">
            SR
          </div>
          <div className="ws-meta">
            <div className="ws-name">Steward Relay</div>
            <div className="ws-sub">{workspace}</div>
          </div>
          <button
            className="icon-btn"
            onClick={toggleCollapsed}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            <Icon name={collapsed ? 'expand' : 'collapse'} />
          </button>
        </div>

        <nav className="sidebar-nav" aria-label="Primary">
          {groups.map((group) => (
            <div className="nav-group" key={group.title}>
              <div className="nav-group-label">{group.title}</div>
              {group.items.map((item) => (
                <Link
                  key={item.href}
                  href={item.href}
                  className="nav-item"
                  data-active={isActive(item.href)}
                  aria-current={isActive(item.href) ? 'page' : undefined}
                  title={collapsed ? item.label : undefined}
                >
                  <Icon name={item.icon} />
                  <span className="nav-label">{item.label}</span>
                  {item.badge ? <span className="nav-badge">{item.badge}</span> : null}
                </Link>
              ))}
            </div>
          ))}
        </nav>

        <div className="sidebar-foot">
          <button className="nav-item" onClick={toggleTheme} aria-label="Toggle theme">
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
            <span className="nav-label">{theme === 'dark' ? 'Light mode' : 'Dark mode'}</span>
          </button>

          <div className="user-chip" title={user.email}>
            <div className="avatar">{initials}</div>
            <div className="user-meta">
              <div className="user-name">{user.name || user.email}</div>
              <div className="user-role">{user.role}</div>
            </div>
          </div>

          <form method="post" action="/api/auth/logout" className="sidebar-signout">
            <button className="btn ghost sm" type="submit" style={{ width: '100%' }}>
              <Icon name="logout" className="nav-icon" />
              Sign out
            </button>
          </form>
        </div>
      </aside>

      <div className="content">
        <div className="mobile-bar">
          <button
            className="icon-btn"
            onClick={() => setMobileOpen(true)}
            aria-label="Open navigation"
          >
            <Icon name="menu" />
          </button>
          <span className="ws-name">Steward Relay</span>
        </div>
        {children}
      </div>
    </div>
  );
}
