import type { ReactNode } from 'react';
import { DocsNav } from './_components/docs-nav';

/**
 * Docs shell.
 *
 * The main sidebar owns navigation between product areas; this second nav owns
 * navigation between articles. It sits inside the authenticated `(app)` layout,
 * so no extra auth is needed here.
 */
export default function DocsLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <div className="topbar">
        <h2>Docs</h2>
        <span className="sub">Guides, setup and API reference</span>
      </div>

      <div className="page wide">
        <div className="docs-layout">
          <DocsNav />
          <article className="docs-article">{children}</article>
        </div>
      </div>
    </>
  );
}
