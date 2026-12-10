import { cookies } from 'next/headers';
import { listImessageConnections, listTelegramConnections } from '@relay/core';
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

  const [telegram, imessage] = await Promise.all([
    listTelegramConnections(session.scope),
    listImessageConnections(session.scope),
  ]);

  const channelCount =
    telegram.filter((connection) => connection.status === 'CONNECTED').length +
    imessage.filter((connection) => connection.status === 'CONNECTED').length;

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
