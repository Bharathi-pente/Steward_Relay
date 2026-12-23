'use client';

import { useEffect, useRef, useState, useTransition, type ChangeEvent } from 'react';
import { publishThreads, type PublishResult } from './actions';

export interface ThreadsAccountOption {
  id: string;
  label: string;
  username?: string | null;
  disabled: boolean;
}

interface Preview {
  url: string;
  name: string;
  kind: 'image' | 'video';
}

const MAX_MEDIA = 20;
const MAX_TEXT = 500;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;

function resultText(result: PublishResult): string {
  if (!result.ok) return result.message ?? 'Publish failed.';
  if (result.status === 'duplicate') return 'Already published. No duplicate was created.';
  if (result.status === 'replayed') return 'Already submitted.';
  if (result.status === 'scheduled') return 'Scheduled. Relay will publish it at the chosen time.';
  if (result.status === 'draft') return 'Saved as a draft.';
  return 'Queued. The worker publishes the Threads post and reports the result here.';
}

function classifyFile(file: File): 'image' | 'video' | null {
  const type = (file.type || '').toLowerCase();
  const name = file.name.toLowerCase();
  if (
    type === 'image/jpeg' ||
    type === 'image/jpg' ||
    type === 'image/png' ||
    (!type && /\.(jpe?g|png)$/.test(name))
  ) {
    return 'image';
  }
  if (
    type === 'video/mp4' ||
    type === 'video/quicktime' ||
    (!type && /\.(mp4|mov)$/.test(name))
  ) {
    return 'video';
  }
  return null;
}

export function ThreadsPostCard({ accounts }: { accounts: ThreadsAccountOption[] }) {
  const activeAccounts = accounts.filter((account) => !account.disabled);
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(activeAccounts.map((account) => account.id))
  );
  const [content, setContent] = useState('');
  const [mode, setMode] = useState<'now' | 'time' | 'draft'>('now');
  const [timezone, setTimezone] = useState('UTC');
  const [previews, setPreviews] = useState<Preview[]>([]);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [result, setResult] = useState<PublishResult | null>(null);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (detected) setTimezone(detected);
  }, []);

  const selectedAccounts = activeAccounts.filter((account) => selected.has(account.id));
  const textOver = [...content].length > MAX_TEXT;
  const hasVideo = previews.some((item) => item.kind === 'video');
  const isCarousel = previews.filter((item) => item.kind === 'image').length > 1;
  const canSubmit =
    selectedAccounts.length > 0 &&
    (content.trim().length > 0 || previews.length > 0) &&
    !textOver &&
    !pending;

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
    setMediaError(message);
    input.value = '';
    revokePreviews(previews);
    setPreviews([]);
  }

  function onFileChange(event: ChangeEvent<HTMLInputElement>): void {
    const input = event.currentTarget;
    const files = Array.from(input.files ?? []);
    setMediaError(null);
    if (files.length === 0) {
      removePreviews();
      return;
    }
    if (files.length > MAX_MEDIA) {
      rejectFiles(`Threads allows up to ${MAX_MEDIA} media items per post.`, input);
      return;
    }
    const kinds = files.map(classifyFile);
    if (kinds.some((kind) => !kind)) {
      rejectFiles('Threads accepts JPEG/PNG images or MP4/MOV video only (no PDFs).', input);
      return;
    }
    const videoCount = kinds.filter((kind) => kind === 'video').length;
    if (videoCount > 1) {
      rejectFiles('Threads supports one video per post in Relay.', input);
      return;
    }
    if (videoCount === 1 && files.length > 1) {
      rejectFiles(
        'Threads carousels support images only in Relay; attach one video by itself.',
        input
      );
      return;
    }
    if (files.reduce((sum, file) => sum + file.size, 0) > MAX_TOTAL_BYTES) {
      rejectFiles('Threads attachments can total at most 50 MB for this POC.', input);
      return;
    }
    if (
      kinds.some(
        (kind, index) => kind === 'image' && files[index]!.size > MAX_IMAGE_BYTES
      )
    ) {
      rejectFiles('Threads images must be 8 MB or smaller.', input);
      return;
    }
    if (
      kinds.some(
        (kind, index) => kind === 'video' && files[index]!.size > MAX_TOTAL_BYTES
      )
    ) {
      rejectFiles('Threads videos must be 50 MB or smaller for this POC.', input);
      return;
    }
    revokePreviews(previews);
    setPreviews(
      files.map((file, index) => ({
        url: URL.createObjectURL(file),
        name: file.name,
        kind: kinds[index] as 'image' | 'video',
      }))
    );
  }

  function submit(formData: FormData): void {
    setResult(null);
    startTransition(async () => {
      const outcome = await publishThreads(formData);
      setResult(outcome);
      if (outcome.ok) {
        formRef.current?.reset();
        setContent('');
        setMode('now');
        setMediaError(null);
        revokePreviews(previews);
        setPreviews([]);
        if (fileRef.current) fileRef.current.value = '';
        setSelected(new Set(activeAccounts.map((account) => account.id)));
      }
    });
  }

  const previewName = selectedAccounts[0]?.label ?? 'Your Threads profile';

  return (
    <div className="pub-shell">
      <div className="pub-main">
        <section className="pub-card" aria-labelledby="pub-threads-title">
          <div className="pub-card-head">
            <span className="pub-eyebrow">Composer</span>
            <span className="pub-head-title" id="pub-threads-title">
              New Threads post
            </span>
            <div className="spacer" />
            <span className="chip info">Threads</span>
          </div>

          <form ref={formRef} action={submit}>
            <div className="pub-compose">
              <div className="pub-field">
                <span className="pub-field-label">Publish to</span>
                {activeAccounts.length === 0 ? (
                  <p className="pub-hint" style={{ margin: 0 }}>
                    No active Threads profile. Save the Threads app and connect a profile in
                    Channels → Threads first.
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {activeAccounts.map((account) => (
                      <label
                        key={account.id}
                        className="chip neutral"
                        style={{
                          display: 'inline-flex',
                          gap: 6,
                          alignItems: 'center',
                          cursor: 'pointer',
                        }}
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
                  <span className="pub-field-label">Text</span>
                  <span className={`pub-count${textOver ? ' over' : ''}`}>
                    {[...content].length} / {MAX_TEXT}
                  </span>
                </div>
                <textarea
                  className="pub-textarea"
                  name="content"
                  value={content}
                  onChange={(event) => setContent(event.currentTarget.value)}
                  placeholder="Write your Threads post…"
                  aria-label="Threads post text"
                  rows={6}
                />
              </div>

              <div className="pub-media" style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => fileRef.current?.click()}
                >
                  {previews.length > 0
                    ? hasVideo
                      ? 'Change video'
                      : previews.length > 1
                        ? `Change images (${previews.length})`
                        : 'Change image'
                    : 'Add images or video'}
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
                  JPEG/PNG images (up to {MAX_MEDIA}; multiple images become a carousel) OR one
                  MP4/MOV video up to 50 MB. Attach either images or one video, not both.
                </span>
                <input
                  ref={fileRef}
                  type="file"
                  name="media"
                  accept="image/jpeg,image/png,video/mp4,video/quicktime,.jpg,.jpeg,.png,.mp4,.mov"
                  multiple
                  onChange={onFileChange}
                  hidden
                />
              </div>

              {mediaError ? (
                <div className="feedback bad" role="alert">
                  {mediaError}
                </div>
              ) : null}

              {previews.length > 0 ? (
                hasVideo ? (
                  <div className="pub-video-preview">
                    <video className="pub-video-player" src={previews[0]!.url} controls muted playsInline />
                    <div className="pub-video-meta">
                      <span className="pub-pdf-badge">VIDEO</span>
                      <span className="pub-pdf-name">{previews[0]!.name}</span>
                      <span className="pub-pdf-meta">Publishes as a single Threads video post</span>
                    </div>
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
                      browser) and stored as UTC.
                    </p>
                  </>
                ) : null}
              </div>

              {result ? (
                <div
                  className={`feedback ${result.ok ? 'ok' : 'bad'}`}
                  style={{ marginTop: 12 }}
                  role={result.ok ? 'status' : 'alert'}
                  aria-live="polite"
                >
                  {resultText(result)}
                </div>
              ) : null}

              <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
                <button className="btn primary" type="submit" disabled={!canSubmit}>
                  {pending
                    ? 'Working…'
                    : mode === 'time'
                      ? 'Schedule Threads post'
                      : mode === 'draft'
                        ? 'Save Threads draft'
                        : 'Publish to Threads'}
                </button>
              </div>
              <p className="pub-hint" style={{ marginTop: 8 }}>
                Threads posts are public. By publishing you confirm the text and media are ready to
                appear on your Threads profile.
              </p>
            </div>
          </form>
        </section>
      </div>

      <aside className="pub-rail" aria-label="Threads publishing details">
        <section className="pub-panel" aria-label="Threads post preview">
          <div className="pub-panel-head">
            <span className="pub-panel-title">Post preview</span>
            <span className="chip neutral">Threads</span>
          </div>
          <div className="pub-panel-body">
            <div className="fb-preview-card">
              <div className="fb-preview-head">
                <span
                  className="fb-preview-avatar"
                  style={{ background: '#111', color: '#fff' }}
                >
                  TH
                </span>
                <div>
                  <b>{previewName}</b>
                  <div className="fb-preview-meta">
                    Just now ·{' '}
                    {mode === 'time'
                      ? 'Scheduled'
                      : mode === 'draft'
                        ? 'Draft'
                        : 'Public'}
                  </div>
                </div>
              </div>
              <p className="fb-preview-text">
                {content.trim() || 'Your Threads text will appear here.'}
              </p>
              {previews.length > 0 ? (
                hasVideo ? (
                  <div className="fb-video-preview">
                    <video src={previews[0]!.url} controls muted playsInline />
                    <span className="fb-video-badge">Video</span>
                  </div>
                ) : (
                  <div className="fb-preview-images">
                    {previews.slice(0, 4).map((item) => (
                      <img key={item.url} src={item.url} alt="" />
                    ))}
                    {previews.length > 4 ? (
                      <span className="fb-preview-more">+{previews.length - 4}</span>
                    ) : null}
                    {isCarousel ? (
                      <span className="fb-preview-more">{previews.length} carousel</span>
                    ) : null}
                  </div>
                )
              ) : null}
            </div>
            <p className="pub-hint" style={{ margin: '10px 0 0' }}>
              Preview is an approximation; Threads renders media and line breaks slightly
              differently.
            </p>
          </div>
        </section>

        <section className="pub-panel">
          <div className="pub-panel-head">
            <span className="pub-panel-title">Threads profile post</span>
            <span className="chip neutral">
              {activeAccounts.length} profile{activeAccounts.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="pub-panel-body pub-info-body">
            <div className="details-row">
              <span className="k">Format</span>
              <span className="v">Text · Image · Video · Carousel</span>
            </div>
            <div className="details-row">
              <span className="k">Text limit</span>
              <span className="v">{MAX_TEXT} characters</span>
            </div>
            <div className="details-row">
              <span className="k">Media</span>
              <span className="v">JPEG/PNG · MP4/MOV · up to {MAX_MEDIA} items</span>
            </div>
            <div className="details-row">
              <span className="k">Carousel</span>
              <span className="v">2–{MAX_MEDIA} images in selected order</span>
            </div>
            <div className="details-row">
              <span className="k">Scheduling</span>
              <span className="v">Relay scheduler</span>
            </div>
            <p className="pub-hint" style={{ margin: '10px 0 12px' }}>
              Publishing uses Threads container checks and Meta-hosted public media URLs. Tokens stay
              encrypted on the server; a failed media check reports the exact reason in history.
            </p>
          </div>
        </section>
      </aside>
    </div>
  );
}
