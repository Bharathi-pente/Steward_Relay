import type { ReactNode } from 'react';

/**
 * Small presentational helpers for the docs pages.
 *
 * Docs reuse the app's own design tokens and classes (`.note`, `.code`, `table`,
 * `.chip`) so they read as part of the product, not a bolted-on theme.
 */

const CALLOUT_CLASS: Record<string, string> = {
  info: 'note info',
  warn: 'note',
  ok: 'note ok',
};

export function DocHeader({
  kicker,
  title,
  children,
}: {
  kicker?: string;
  title: string;
  children?: ReactNode;
}) {
  return (
    <header className="docs-header">
      {kicker ? <div className="section-label">{kicker}</div> : null}
      <h1 className="docs-title">{title}</h1>
      {children ? <p className="docs-lead">{children}</p> : null}
    </header>
  );
}

export function Section({
  id,
  title,
  children,
}: {
  id?: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className="docs-section">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

export function SubHead({ children }: { children: ReactNode }) {
  return <h3>{children}</h3>;
}

export function Callout({
  tone = 'info',
  title,
  children,
}: {
  tone?: 'info' | 'warn' | 'ok';
  title?: string;
  children: ReactNode;
}) {
  return (
    <div className={CALLOUT_CLASS[tone]}>
      <span>
        {title ? <b>{title} </b> : null}
        {children}
      </span>
    </div>
  );
}

export function Steps({ children }: { children: ReactNode }) {
  return <ol className="docs-steps">{children}</ol>;
}

export function Step({
  n,
  title,
  children,
}: {
  n: number | string;
  title: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="docs-step">
      <span className="docs-step-no" aria-hidden="true">
        {n}
      </span>
      <div className="docs-step-body">
        <b>{title}</b>
        {children ? <div>{children}</div> : null}
      </div>
    </li>
  );
}

export function Code({
  children,
  title,
}: {
  children: ReactNode;
  title?: string;
}) {
  return (
    <figure className="docs-code">
      {title ? <figcaption>{title}</figcaption> : null}
      <pre className="code">{children}</pre>
    </figure>
  );
}

export function Table({
  columns,
  rows,
}: {
  columns: string[];
  rows: ReactNode[][];
}) {
  return (
    <div className="docs-table">
      <table>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column}>{column}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, cellIndex) => (
                <td key={cellIndex}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A path shown inline, e.g. an API route or environment variable. */
export function Mono({ children }: { children: ReactNode }) {
  return <span className="mono">{children}</span>;
}
