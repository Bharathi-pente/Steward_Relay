import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import './globals.css';

export const metadata: Metadata = {
  title: 'Steward Relay',
  description: 'Multi-channel integration platform',
};

/**
 * Root layout.
 *
 * The theme is read from a cookie on the server, so the correct palette is in
 * the first byte of HTML — no flash of the wrong theme while a script runs.
 */
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const store = await cookies();
  const theme = store.get('relay-theme')?.value === 'dark' ? 'dark' : 'light';

  return (
    <html lang="en" data-theme={theme}>
      <body>{children}</body>
    </html>
  );
}
