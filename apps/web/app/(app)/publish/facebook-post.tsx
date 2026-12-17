'use client';

import { useEffect, useRef, useState, useTransition, type ChangeEvent } from 'react';
import { publishFacebook, type PublishResult } from './actions';

export interface FacebookAccountOption {
  id: string;
  label: string;
  disabled: boolean;
}

interface Preview {
  url: string;
  name: string;
  kind: 'image' | 'pdf';
}

const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_MEDIA_BYTES = 50 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png']);
const MESSAGE_LIMIT = 63206;

function resultText(result: PublishResult): string {
  if (!result.ok) return result.message ?? 'Publish failed.';
  if (result.status === 'duplicate') return 'Already published. No duplicate was created.';
  if (result.status === 'replayed') return 'Already submitted.';
  if (result.status === 'draft') return 'Saved as a draft.';
  if (result.status === 'scheduled') return 'Scheduled. Relay will publish it at the chosen time.';
  return 'Queued. The worker publishes the Page post and reports the result here.';
}

function validLink(value: string): boolean {
  if (!value.trim()) return true;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Facebook Page composer: message, optional link, images, publish now or
 * schedule through Relay. The worker posts to the selected Page.
 */
export function FacebookPostCard({ accounts }: { accounts: FacebookAccountOption[] }) {
  const activeAccounts = accounts.filter((account) => !account.disabled);
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(activeAccounts.map((account) => account.id))
  );
  const [content, setContent] = useState('');
  const [link, setLink] = useState('');
  const [mode, setMode] = useState<'now' | 'time' | 'draft'>('now');
  const [timezone, setTimezone] = useState('UTC');
  const [previews, setPreviews] = useState<Preview[]>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  const [result, setResult] = useState<PublishResult | null>(null);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (detected) setTimezone(detected);
  }, []);

  const selectedAccounts = activeAccounts.filter((account) => selected.has(account.id));
  const messageOver = content.length > MESSAGE_LIMIT;
  const linkOk = validLink(link);
  const linkWithImages = Boolean(link.trim()) && previews.length > 0;
  const canSubmit =
    selectedAccounts.length > 0 &&
    (content.trim().length > 0 || previews.length > 0) &&
    !messageOver &&
    linkOk &&
    !linkWithImages &&
    !pending;
  const previewPageLabel = selectedAccounts[0]?.label ?? 'Your Facebook Page';
  let previewLinkDomain = '';
  if (linkOk && link.trim()) {
    try {
      previewLinkDomain = new URL(link.trim()).hostname;
    } catch {
      previewLinkDomain = '';
    }
  }

  function toggle(id: string): void {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function revokePreviews(items: Preview[]): void {
    for (const item of items) {
      if (item.url) URL.revokeObjectURL(item.url);
    }
  }

  function removePreviews(clearInput = false): void {
    revokePreviews(previews);
    setPreviews([]);
    if (clearInput && fileRef.current) fileRef.current.value = '';
  }

  function rejectFiles(message: string, input: HTMLInputElement): void {
    setImageError(message);
    input.value = '';
    revokePreviews(previews);
    setPreviews([]);
  }

  function onFileChange(event: ChangeEvent<HTMLInputElement>): void {
    const input = event.currentTarget;
    const files = Array.from(input.files ?? []);
    setImageError(null);

    if (files.length === 0) {
      removePreviews();
      return;
    }
    const pdfs = files.filter(
      (file) =>
        (file.type || '').toLowerCase() === 'application/pdf' ||
        file.name.toLowerCase().endsWith('.pdf')
    );
    if (pdfs.length > 0) {
      if (files.length > 1) {
        rejectFiles('Attach either one PDF or images, not both.', input);
        return;
      }
      if (pdfs[0]!.size > MAX_PDF_BYTES) {
        rejectFiles('Facebook PDFs must be 20 MB or smaller.', input);
        return;
      }
      revokePreviews(previews);
      setPreviews([{ url: '', name: pdfs[0]!.name, kind: 'pdf' }]);
      return;
    }

    const images = files.filter((file) => IMAGE_TYPES.has((file.type || '').toLowerCase()));
    if (images.length !== files.length) {
      rejectFiles('Facebook image attachments must be JPEG or PNG.', input);
      return;
    }
    if (files.length > MAX_IMAGES) {
      rejectFiles(`Facebook supports up to ${MAX_IMAGES} images per post in Relay.`, input);
      return;
    }
    if (files.reduce((sum, file) => sum + file.size, 0) > MAX_TOTAL_MEDIA_BYTES) {
      rejectFiles('Attachments can total at most 50 MB for this POC.', input);
      return;
    }
    if (files.some((file) => file.size > MAX_IMAGE_BYTES)) {
      rejectFiles('Facebook images must be 10 MB or smaller.', input);
      return;
    }

    revokePreviews(previews);
    setPreviews(
      images.map((file) => ({
        url: URL.createObjectURL(file),
        name: file.name,
        kind: 'image' as const,
      }))
    );
  }

  function submit(formData: FormData): void {
    setResult(null);
    startTransition(async () => {
      const outcome = await publishFacebook(formData);
      setResult(outcome);
      if (outcome.ok) {
        formRef.current?.reset();
        setContent('');
        setLink('');
        setMode('now');
        setImageError(null);
        revokePreviews(previews);
        setPreviews([]);
        setSelected(new Set(activeAccounts.map((account) => account.id)));
      }
    });
  }

  return (
    <div className="pub-shell">
      <div className="pub-main">
        <section className="pub-card" aria-labelledby="pub-facebook-title">
          <div className="pub-card-head">
            <span className="pub-eyebrow">Composer</span>
            <span className="pub-head-title" id="pub-facebook-title">
              New Facebook Page post
            </span>
            <div className="spacer" />
            <span className="chip info">Facebook</span>
          </div>

          <form ref={formRef} action={submit}>
            <div className="pub-compose">
              <div className="pub-field">
                <span className="pub-field-label">Publish to</span>
                {activeAccounts.length === 0 ? (
                  <p className="pub-hint" style={{ margin: 0 }}>
                    No active Facebook Page. Connect a Meta app and select a Page in Channels →
                    Facebook first.
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {activeAccounts.map((account) => (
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

              <div className="pub-writing" style={{ marginTop: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                  <span className="pub-field-label">Message</span>
                  <span className={`pub-count${messageOver ? ' over' : ''}`}>
                    {content.length} / {MESSAGE_LIMIT}
                  </span>
                </div>
                <textarea
                  className="pub-textarea"
                  name="content"
                  value={content}
                  onChange={(event) => setContent(event.currentTarget.value)}
                  placeholder="Write your Facebook Page post…"
                  aria-label="Facebook Page post message"
                  rows={6}
                />
              </div>

              <div className="pub-field" style={{ marginTop: 12 }}>
                <span className="pub-field-label">Link (optional)</span>
                <input
                  className="field"
                  name="link"
                  type="url"
                  value={link}
                  onChange={(event) => setLink(event.currentTarget.value)}
                  placeholder="https://example.com/article"
                  aria-label="Facebook link URL"
                />
                <span className="pub-hint">
                  Link posts cannot include image attachments. Leave blank for text or image posts.
                </span>
              </div>

              <div className="pub-media" style={{ marginTop: 12 }}>
                <button type="button" className="btn sm" onClick={() => fileRef.current?.click()}>
                  {previews.length > 0
                    ? previews[0]!.kind === 'pdf'
                      ? 'Change PDF'
                      : previews.length > 1
                        ? `Change images (${previews.length})`
                        : 'Change image'
                    : 'Add images or PDF'}
                </button>
                {previews.length > 0 ? (
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={() => removePreviews(true)}
                  >
                    Remove
                  </button>
                ) : null}
                <span className="pub-hint">
                  JPEG/PNG images (up to {MAX_IMAGES}, 10 MB each) or one PDF up to 20 MB and 10
                  pages. A PDF is converted into page images and published as a multi-photo post.
                </span>
                <input
                  ref={fileRef}
                  type="file"
                  name="image"
                  accept="image/jpeg,image/png,application/pdf,.pdf"
                  multiple
                  onChange={onFileChange}
                  hidden
                />
              </div>

              {imageError ? <div className="feedback bad">{imageError}</div> : null}
              {!linkOk ? (
                <div className="feedback bad">Enter a valid http or https link.</div>
              ) : null}
              {linkWithImages ? (
                <div className="feedback bad">
                  Remove the link or the attachment — Facebook link posts cannot include images or
                  a PDF carousel.
                </div>
              ) : null}

              {previews.length > 0 ? (
                previews[0]!.kind === 'pdf' ? (
                  <div className="pub-pdf-preview">
                    <span className="pub-pdf-badge">PDF</span>
                    <span className="pub-pdf-name">{previews[0]!.name}</span>
                    <span className="pub-pdf-meta">Converted to up to 10 page images</span>
                  </div>
                ) : (
                  <div className="pub-previews">
                    {previews.map((item, index) => (
                      <img
                        key={item.url}
                        className="pub-preview"
                        src={item.url}
                        alt={`Selected image ${index + 1}: ${item.name}`}
                      />
                    ))}
                  </div>
                )
              ) : null}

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
                    <button
                      type="button"
                      aria-pressed={mode === 'draft'}
                      onClick={() => setMode('draft')}
                    >
                      Save draft
                    </button>
                  </div>
                </div>
                <input type="hidden" name="mode" value={mode} />
                {mode === 'time' ? (
                  <>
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
                        value={timezone}
                        onChange={(event) => setTimezone(event.currentTarget.value)}
                        aria-label="Timezone"
                        placeholder="Asia/Kolkata"
                        required
                        style={{ maxWidth: 190 }}
                      />
                    </div>
                    <p className="pub-hint" style={{ margin: 0 }}>
                      The date/time is interpreted in this IANA timezone (auto-detected from your
                      browser) and stored as UTC. Example: Asia/Kolkata, UTC, Europe/London.
                    </p>
                  </>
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
                      ? 'Schedule Facebook post'
                      : mode === 'draft'
                        ? 'Save Facebook draft'
                        : 'Publish to Facebook'}
                </button>
              </div>
            </div>
          </form>
        </section>
      </div>

      <aside className="pub-rail" aria-label="Facebook publishing details">
        <section className="pub-panel" aria-label="Facebook post preview">
          <div className="pub-panel-head">
            <span className="pub-panel-title">Post preview</span>
            <span className="chip neutral">Facebook</span>
          </div>
          <div className="pub-panel-body">
            <div className="fb-preview-card">
              <div className="fb-preview-head">
                <span className="fb-preview-avatar">FB</span>
                <div>
                  <b>{previewPageLabel}</b>
                  <div className="fb-preview-meta">
                    Just now · {mode === 'time' ? 'Scheduled' : mode === 'draft' ? 'Draft' : 'Public'}
                  </div>
                </div>
              </div>

              <p className="fb-preview-text">
                {content.trim() ||
                  (previews.length > 0 || link.trim()
                    ? 'Add a message to go with this post.'
                    : 'Your post message will appear here.')}
              </p>

              {linkOk && link.trim() && previews.length === 0 ? (
                <div className="fb-preview-link">
                  <span className="fb-preview-domain">{previewLinkDomain || 'Link'}</span>
                  <span className="fb-preview-url">{link.trim()}</span>
                </div>
              ) : null}

              {previews.length > 0 ? (
                previews[0]!.kind === 'pdf' ? (
                  <div className="fb-preview-pdf">PDF → page images carousel</div>
                ) : (
                  <div className="fb-preview-images">
                    {previews.slice(0, 4).map((item) => (
                      <img key={item.url} src={item.url} alt="" />
                    ))}
                    {previews.length > 4 ? (
                      <span className="fb-preview-more">
                        +{previews.length - 4}
                      </span>
                    ) : null}
                  </div>
                )
              ) : null}
            </div>
            <p className="pub-hint" style={{ margin: '10px 0 0' }}>
              Preview is an approximation; Facebook renders line breaks, links and multi-photo
              layouts slightly differently.
            </p>
          </div>
        </section>

        <section className="pub-panel">
          <div className="pub-panel-head">
            <span className="pub-panel-title">Facebook Page post</span>
            <span className="chip neutral">
              {activeAccounts.length} Page{activeAccounts.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="pub-panel-body pub-info-body">
            <div className="details-row">
              <span className="k">Format</span>
              <span className="v">Text · Link · 1–10 images</span>
            </div>
            <div className="details-row">
              <span className="k">Destination</span>
              <span className="v">Authorised Facebook Page only</span>
            </div>
            <div className="details-row">
              <span className="k">Scheduling</span>
              <span className="v">Relay scheduler</span>
            </div>
            <div className="details-row">
              <span className="k">Video / Messenger</span>
              <span className="v">Not enabled yet</span>
            </div>
            <p className="pub-hint" style={{ margin: '10px 0 12px' }}>
              Page tokens stay encrypted on the server. Meta may take a moment to process media; a
              timeout is reported for reconciliation instead of creating duplicates.
            </p>
          </div>
        </section>
      </aside>
    </div>
  );
}
