'use client';

import { useRef, useState, useTransition } from 'react';
import { publishBlogger, type PublishResult } from './actions';

export interface BloggerAccountOption {
  id: string;
  label: string;
  disabled: boolean;
  blogUrl?: string | null;
}

function resultText(result: PublishResult): string {
  if (!result.ok) return result.message ?? 'Publish failed.';
  if (result.status === 'duplicate') return 'Already published. No duplicate was created.';
  if (result.status === 'replayed') return 'Already submitted.';
  if (result.status === 'scheduled') return 'Scheduled. Relay will publish it at the chosen time.';
  return 'Queued. The worker publishes the article to Blogger and reports the result here.';
}

/**
 * Blogger article composer.
 *
 * Blogger needs a title, HTML content and labels, which do not belong in the
 * text-message composer. The article is queued; the worker posts to Blogger.
 */
export function BloggerPostCard({ accounts }: { accounts: BloggerAccountOption[] }) {
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [labels, setLabels] = useState('');
  const [mode, setMode] = useState<'now' | 'time'>('now');
  const [result, setResult] = useState<PublishResult | null>(null);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(accounts.filter((account) => !account.disabled).map((account) => account.id))
  );

  const activeCount = accounts.filter((account) => !account.disabled).length;
  const parsedLabels = labels
    .split(/[,\n]/)
    .map((label) => label.trim())
    .filter(Boolean);
  const labelChars = parsedLabels.join('').length;
  const canSubmit =
    selected.size > 0 && title.trim().length > 0 && content.trim().length > 0 && !pending;

  function toggle(id: string): void {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function submit(formData: FormData): void {
    setResult(null);
    startTransition(async () => {
      const outcome = await publishBlogger(formData);
      setResult(outcome);
      if (outcome.ok) {
        formRef.current?.reset();
        setTitle('');
        setContent('');
        setLabels('');
        setMode('now');
        setSelected(
          new Set(accounts.filter((account) => !account.disabled).map((account) => account.id))
        );
      }
    });
  }

  return (
    <div className="pub-shell">
      <div className="pub-main">
        <section className="pub-card" aria-labelledby="pub-blogger-title">
          <div className="pub-card-head">
            <span className="pub-eyebrow">Composer</span>
            <span className="pub-head-title" id="pub-blogger-title">
              New Blogger article
            </span>
            <div className="spacer" />
            <span className="chip info">Blogger</span>
          </div>

          <form ref={formRef} action={submit}>
            <div className="pub-compose">
              <div className="pub-field">
                <span className="pub-field-label">Publish to</span>
                {activeCount === 0 ? (
                  <p className="pub-hint" style={{ margin: 0 }}>
                    No active Blogger blog. Connect and select a blog in Channels → Blogger first.
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {accounts
                      .filter((account) => !account.disabled)
                      .map((account) => (
                        <label
                          key={account.id}
                          className="chip neutral"
                          style={{ display: 'inline-flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}
                        >
                          <input
                            type="checkbox"
                            checked={selected.has(account.id)}
                            onChange={() => toggle(account.id)}
                          />
                          {account.label}
                        </label>
                      ))}
                  </div>
                )}
                {[...selected].map((id) => (
                  <input key={id} type="hidden" name="accountIds" value={id} />
                ))}
              </div>

              <div className="pub-field" style={{ marginTop: 12 }}>
                <span className="pub-field-label">Title</span>
                <input
                  className="field"
                  name="bloggerTitle"
                  value={title}
                  onChange={(event) => setTitle(event.currentTarget.value)}
                  maxLength={200}
                  placeholder="Article title"
                  aria-label="Blogger article title"
                  required
                />
              </div>

              <div className="pub-writing" style={{ marginTop: 12 }}>
                <span className="pub-field-label">Content (HTML)</span>
                <textarea
                  className="pub-textarea"
                  name="content"
                  value={content}
                  onChange={(event) => setContent(event.currentTarget.value)}
                  placeholder={'<h2>Heading</h2>\n<p>Write your article…</p>\n<p><img src="https://…" alt=""></p>'}
                  aria-label="Blogger article content"
                  rows={10}
                  required
                />
              </div>

              <div className="pub-field" style={{ marginTop: 12 }}>
                <span className="pub-field-label">Labels</span>
                <input
                  className="field"
                  name="bloggerLabels"
                  value={labels}
                  onChange={(event) => setLabels(event.currentTarget.value)}
                  placeholder="Relay, Integration (comma or newline separated)"
                  aria-label="Blogger labels"
                />
                <span className="pub-hint">
                  Up to 20 labels. HTML is sanitized before publishing; images must use public HTTPS URLs.
                </span>
              </div>

              <div className="pub-schedule">
                <div className="pub-field">
                  <span className="pub-field-label">When</span>
                  <div className="pub-seg" role="group" aria-label="Publishing schedule">
                    <button
                      type="button"
                      aria-pressed={mode === 'now'}
                      onClick={() => setMode('now')}
                    >
                      Publish now
                    </button>
                    <button
                      type="button"
                      aria-pressed={mode === 'time'}
                      onClick={() => setMode('time')}
                    >
                      Schedule
                    </button>
                  </div>
                </div>
                <input type="hidden" name="mode" value={mode} />
                {mode === 'time' ? (
                  <div className="pub-time-row">
                    <input
                      className="field"
                      type="datetime-local"
                      name="scheduledFor"
                      aria-label="Publish date and time"
                      required
                    />
                    <input
                      className="field"
                      name="timezone"
                      defaultValue="UTC"
                      aria-label="Timezone"
                      placeholder="Timezone"
                      required
                      style={{ maxWidth: 160 }}
                    />
                  </div>
                ) : null}
              </div>

              {result ? (
                <div className={`feedback ${result.ok ? 'ok' : 'bad'}`} style={{ marginTop: 12 }}>
                  {resultText(result)}
                </div>
              ) : null}

              <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
                <button className="btn primary" type="submit" disabled={!canSubmit}>
                  {pending
                    ? 'Working…'
                    : mode === 'time'
                      ? 'Schedule article'
                      : 'Publish to Blogger'}
                </button>
              </div>
            </div>
          </form>
        </section>
      </div>

      <aside className="pub-rail" aria-label="Blogger publishing details">
        <section className="pub-panel">
          <div className="pub-panel-head">
            <span className="pub-panel-title">Blogger article</span>
            <span className="chip neutral">
              {activeCount} blog{activeCount === 1 ? '' : 's'}
            </span>
          </div>
          <div className="pub-panel-body pub-info-body">
            <div className="details-row">
              <span className="k">Format</span>
              <span className="v">Title + HTML + labels</span>
            </div>
            <div className="details-row">
              <span className="k">Images</span>
              <span className="v">Public HTTPS URL in HTML</span>
            </div>
            <div className="details-row">
              <span className="k">Scheduling</span>
              <span className="v">Relay scheduler</span>
            </div>
            <div className="details-row">
              <span className="k">Comments</span>
              <span className="v">API does not support replies</span>
            </div>
            <p className="pub-hint" style={{ margin: '10px 0 12px' }}>
              Blogger posts are sanitized before sending. Scripts, event handlers and unsafe links
              are removed.
            </p>
          </div>
        </section>
      </aside>
    </div>
  );
}
