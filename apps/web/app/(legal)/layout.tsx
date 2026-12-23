import Link from 'next/link';
import type { ReactNode } from 'react';

export default function LegalLayout({ children }: { children: ReactNode }) {
  return (
    <div className="legal-page">
      <header className="legal-header">
        <Link href="/login" className="legal-brand">
          <span className="brand-mark" aria-hidden="true">
            SR
          </span>
          <span>
            <span className="brand-name">Steward Relay</span>
            <span className="brand-sub">Multi-channel integration platform</span>
          </span>
        </Link>
        <nav className="legal-nav" aria-label="Legal">
          <Link href="/privacy">Privacy Policy</Link>
          <Link href="/terms">Terms of Service</Link>
          <Link href="/data-deletion">Data Deletion</Link>
        </nav>
      </header>

      <main className="legal-card">{children}</main>

      <footer className="legal-footer">
        <span>© 2026 Steward Relay</span>
        <span className="legal-footer-links">
          <Link href="/privacy">Privacy</Link>
          <Link href="/terms">Terms</Link>
          <Link href="/data-deletion">Data deletion</Link>
        </span>
      </footer>
    </div>
  );
}
