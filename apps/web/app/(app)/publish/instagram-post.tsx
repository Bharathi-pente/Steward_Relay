'use client';

import { useEffect, useRef, useState, useTransition, type ChangeEvent } from 'react';
import { publishInstagram, type PublishResult } from './actions';

export interface InstagramAccountOption {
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

const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_MEDIA_BYTES = 50 * 1024 * 1024;
const CAPTION_LIMIT = 2200;

function resultText(result: PublishResult): string {
  if (!result.ok) return result.message ?? 'Publish failed.';
  if (result.status === 'duplicate') return 'Already published. No duplicate was created.';
  if (result.status === 'replayed') return 'Already submitted.';
  if (result.status === 'scheduled') return 'Scheduled. Relay will publish it at the chosen time.';
  return 'Queued. The worker publishes the Instagram post and reports the result here.';
}

function isJpeg(file: File): boolean {
  const type = (file.type || '').toLowerCase();
  if (type) return type === 'image/jpeg' || type === 'image/jpg';
  return /\.jpe?g$/i.test(file.name);
}

/**
 * Instagram composer: caption + 1–10 JPEG images (one photo or carousel).
 * Publishing goes through the worker so Meta can fetch short-lived signed media URLs.
 */
export function InstagramPostCard({ accounts }: { accounts: InstagramAccountOption[] }) {
  const activeAccounts = accounts.filter((account) => !account.disabled);
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(activeAccounts.map((account) => account.id))
  );
  const [content, setContent] = useState('');
  const [mode, setMode] = useState<'now' | 'time'>('now');
  const [timezone, setTimezone] = useState('UTC');
  const [previews, setPreviews] = useState<Preview[]>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  const [result, setResult] = useState<PublishResult | null>(null);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLInputElement>(null);

  const isVideo = previews[0]?.kind === 'video';
  const imageCount = isVideo ? 0 : previews.length;

  useEffect(() => {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (detected) setTimezone(detected);
  }, []);

  const selectedAccounts = activeAccounts.filter((account) => selected.has(account.id));
  const captionOver = content.length > CAPTION_LIMIT;
  const canSubmit =
    selectedAccounts.length > 0 &&
    previews.length > 0 &&
    !captionOver &&
    !pending &&
    (mode === 'now' || Boolean(timezone.trim()));

  const previewAccount = selectedAccounts[0];
  const previewName =
    previewAccount?.label ?? 'Your Instagram account';
  const previewHandle = previewAccount?.username
    ? `@${previewAccount.username}`
    : previewAccount?.label ?? 'Instagram';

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
    if (clearInput) {
      if (fileRef.current) fileRef.current.value = '';
      if (videoRef.current) videoRef.current.value = '';
    }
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
    if (files.length > MAX_IMAGES) {
      rejectFiles(`Instagram supports up to ${MAX_IMAGES} images per post.`, input);
      return;
    }
    if (files.some((file) => !isJpeg(file))) {
      rejectFiles('Instagram accepts JPEG images only.', input);
      return;
    }
    if (files.some((file) => file.size > MAX_IMAGE_BYTES)) {
      rejectFiles('Instagram images must be 8 MB or smaller.', input);
      return;
    }
    if (files.reduce((sum, file) => sum + file.size, 0) > MAX_TOTAL_MEDIA_BYTES) {
      rejectFiles('Attachments can total at most 50 MB for this POC.', input);
      return;
    }
    if (videoRef.current) videoRef.current.value = '';
    revokePreviews(previews);
    setPreviews(
      files.map((file) => ({
        url: URL.createObjectURL(file),
        name: file.name,
        kind: 'image' as const,
      }))
    );
  }

  function onVideoChange(event: ChangeEvent<HTMLInputElement>): void {
    const input = event.currentTarget;
    const file = input.files?.[0];
    setImageError(null);
    if (!file) {
      removePreviews();
      return;
    }
    const type = (file.type || '').toLowerCase();
    if (type !== 'video/mp4' && type !== 'video/quicktime') {
      rejectFiles('Instagram Reels accept MP4 or MOV video only.', input);
      return;
    }
    if (file.size > MAX_VIDEO_BYTES) {
      rejectFiles('Instagram Reels videos must be 50 MB or smaller for this POC.', input);
      return;
    }
    if (fileRef.current) fileRef.current.value = '';
    revokePreviews(previews);
    setPreviews([
      { url: URL.createObjectURL(file), name: file.name, kind: 'video' as const },
    ]);
  }

  function submit(formData: FormData): void {
    setResult(null);
    startTransition(async () => {
      const outcome = await publishInstagram(formData);
      setResult(outcome);
      if (outcome.ok) {
        formRef.current?.reset();
        setContent('');
        setMode('now');
        setImageError(null);
        revokePreviews(previews);
        setPreviews([]);
        if (fileRef.current) fileRef.current.value = '';
        if (videoRef.current) videoRef.current.value = '';
        setSelected(new Set(activeAccounts.map((account) => account.id)));
      }
    });
  }

  return (
    <div className="pub-shell">
      <div className="pub-main">
        <section className="pub-card" aria-labelledby="pub-instagram-title">
          <div className="pub-card-head">
            <span className="pub-eyebrow">Composer</span>
            <span className="pub-head-title" id="pub-instagram-title">
              New Instagram post
            </span>
            <div className="spacer" />
            <span className="chip info">Instagram</span>
          </div>

          <form ref={formRef} action={submit}>
            <div className="pub-compose">
              <div className="pub-field">
                <span className="pub-field-label">Publish to</span>
                {activeAccounts.length === 0 ? (
                  <p className="pub-hint" style={{ margin: 0 }}>
                    No active Instagram account. Save the Instagram app and connect an account in
                    Channels → Instagram first.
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
                  <span className="pub-field-label">Caption</span>
                  <span className={`pub-count${captionOver ? ' over' : ''}`}>
                    {content.length} / {CAPTION_LIMIT}
                  </span>
                </div>
                <textarea
                  className="pub-textarea"
                  name="content"
                  value={content}
                  onChange={(event) => setContent(event.currentTarget.value)}
                  placeholder="Write a caption or Reel description with hashtags and @mentions…"
                  aria-label="Instagram caption"
                  rows={6}
                />
              </div>

              <div className="pub-media" style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => fileRef.current?.click()}
                >
                  {isVideo
                    ? 'Add images instead'
                    : imageCount > 0
                      ? imageCount > 1
                        ? `Change images (${imageCount})`
                        : 'Change image'
                      : 'Add images'}
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => videoRef.current?.click()}
                >
                  {isVideo ? 'Change Reel video' : 'Add Reel video'}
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
                  Feed: JPEG only, up to {MAX_IMAGES} images, 8 MB each (one photo or a carousel).
                  Reels: one MP4/MOV video up to 50 MB for this POC, best at 9:16. Attach either
                  images or one Reel, not both.
                </span>
                <input
                  ref={fileRef}
                  type="file"
                  name="image"
                  accept="image/jpeg,.jpg,.jpeg"
                  multiple
                  onChange={onFileChange}
                  hidden
                />
                <input
                  ref={videoRef}
                  type="file"
                  name="video"
                  accept="video/mp4,video/quicktime,.mp4,.mov"
                  onChange={onVideoChange}
                  hidden
                />
              </div>

              {imageError ? <div className="feedback bad">{imageError}</div> : null}

              {previews.length > 0 ? (
                isVideo ? (
                  <div className="pub-pdf-preview">
                    <span className="pub-pdf-badge">REEL</span>
                    <span className="pub-pdf-name">{previews[0]!.name}</span>
                    <span className="pub-pdf-meta">MP4/MOV · publishes as an Instagram Reel</span>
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
                      ? isVideo
                        ? 'Schedule Reel'
                        : 'Schedule Instagram post'
                      : isVideo
                        ? 'Publish Reel'
                        : 'Publish to Instagram'}
                </button>
              </div>
            </div>
          </form>
        </section>
      </div>

      <aside className="pub-rail" aria-label="Instagram publishing details">
        <section className="pub-panel" aria-label="Instagram post preview">
          <div className="pub-panel-head">
            <span className="pub-panel-title">Post preview</span>
            <span className="chip neutral">Instagram</span>
          </div>
          <div className="pub-panel-body">
            <div className="ig-preview-card">
              <div className="ig-preview-head">
                <span className="ig-preview-avatar" aria-hidden="true">
                  IG
                </span>
                <div>
                  <b>{previewHandle}</b>
                  <div className="fb-preview-meta">
                    {previewName} ·{' '}
                    {mode === 'time' ? 'Scheduled' : isVideo ? 'Reel' : 'Feed post'}
                  </div>
                </div>
              </div>

              {previews.length > 0 ? (
                isVideo ? (
                  <div className="ig-preview-media">
                    <video src={previews[0]!.url} controls muted playsInline />
                    <span className="ig-preview-carousel">Reel</span>
                  </div>
                ) : (
                  <div className="ig-preview-media">
                    <img src={previews[0]!.url} alt="" />
                    {previews.length > 1 ? (
                      <span className="ig-preview-carousel">
                        1 / {previews.length} · Carousel
                      </span>
                    ) : null}
                  </div>
                )
              ) : (
                <div className="ig-preview-placeholder">
                  Add JPEG images or one Reel video
                </div>
              )}

              <p className="fb-preview-text">
                {content.trim() || 'Your caption will appear here.'}
              </p>

              <div className="ig-preview-actions" aria-hidden="true">
                <span>♡</span>
                <span>◯</span>
                <span>⌲</span>
              </div>
            </div>
            <p className="pub-hint" style={{ margin: '10px 0 0' }}>
              Preview is an approximation; Instagram crops and renders carousel aspect ratios
              slightly differently. Keep images between 4:5 and 1.91:1.
            </p>
          </div>
        </section>

        <section className="pub-panel">
          <div className="pub-panel-head">
            <span className="pub-panel-title">Instagram post</span>
            <span className="chip neutral">
              {activeAccounts.length} account{activeAccounts.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="pub-panel-body pub-info-body">
            <div className="details-row">
              <span className="k">Format</span>
              <span className="v">1 photo · 2–10 carousel · 1 Reel video</span>
            </div>
            <div className="details-row">
              <span className="k">Images</span>
              <span className="v">JPEG · 8 MB each · 4:5–1.91:1</span>
            </div>
            <div className="details-row">
              <span className="k">Reels</span>
              <span className="v">MP4/MOV · 50 MB POC cap · 9:16</span>
            </div>
            <div className="details-row">
              <span className="k">Caption</span>
              <span className="v">Up to {CAPTION_LIMIT} characters</span>
            </div>
            <div className="details-row">
              <span className="k">Media delivery</span>
              <span className="v">Signed HTTPS URLs</span>
            </div>
            <div className="details-row">
              <span className="k">Scheduling</span>
              <span className="v">Relay scheduler</span>
            </div>
            <p className="pub-hint" style={{ margin: '10px 0 12px' }}>
              Instagram fetches media from Relay using a short-lived signed URL. The worker polls
              Meta&apos;s media container until it is ready before publishing.
            </p>
          </div>
        </section>
      </aside>
    </div>
  );
}
