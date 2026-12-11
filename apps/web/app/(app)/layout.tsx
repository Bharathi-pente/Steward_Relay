import { cookies } from 'next/headers';
import { listAccounts } from '@relay/core';
import { requireSession } from '@/lib/session';
import { AppShell } from './shell';

export const dynamic = 'force-dynamic';

/**
 * The authenticated shell.
 *
 * It resolves the session before rendering anything, so an unauthenticated
 * visitor is redirected to /login rather than seeing an empty frame. The only
 * data it fetches is the connected-channel count for the sidebar badge.
 */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await requireSession();
  const store = await cookies();
  const theme = store.get('relay-theme')?.value === 'dark' ? 'dark' : 'light';

  // Every connected channel has an account row, including Telegram and
  // iMessage. Counting provider connections as well double-counted those and
  // ignored Slack, Discord and LinkedIn entirely.
  const accounts = session.profileId
    ? await listAccounts(session.scope, session.profileId)
    : [];

  const channelCount = accounts.filter((account) => account.status === 'active').length;

  return (
    <AppShell
      workspace={session.profileName ?? 'Workspace'}
      user={{
        email: session.user.email,
        role: session.role,
        name: session.profileName ?? '',
      }}
      channelCount={channelCount}
      initialTheme={theme}
    >
      {children}
    </AppShell>
  );
}
