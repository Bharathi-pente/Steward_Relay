'use client';

import { useRef, useState, useTransition, type ChangeEvent } from 'react';
import { publishMastodon, type PublishResult } from './actions';

export interface MastodonAccountOption {
  id: string;
  label: string;
  disabled: boolean;
  maxCharacters: number;
  maxMediaAttachments: number;
}

interface Preview {
  url: string;
  name: string;
  alt: string;
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_MEDIA_BYTES = 50 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif']);

function resultText(result: PublishResult): string {
  if (!result.ok) return result.message ?? 'Publish failed.';
  if (result.status === 'duplicate') return 'Already published. No duplicate was created.';
  if (result.status === 'replayed') return 'Already submitted.';
  if (result.status === 'scheduled') return 'Scheduled. Relay will publish it at the chosen time.';
  return 'Queued. The worker publishes the status to Mastodon and reports the result here.';
}

/**
 * Mastodon composer: visibility, content warning, images with alt text and
 * Relay-scheduled publishing. The worker uploads media and creates the status.
 */
export function MastodonPostCard({ accounts }: { accounts: MastodonAccountOption[] }) {
  const activeAccounts = accounts.filter((account) => !account.disabled);
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(activeAccounts.map((account) => account.id))
  );
  const [content, setContent] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'unlisted' | 'private'>('public');
  const [spoiler, setSpoiler] = useState('');
  const [sensitive, setSensitive] = useState(false);
  const [mode, setMode] = useState<'now' | 'time'>('now');
  const [previews, setPreviews] = useState<Preview[]>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  const [result, setResult] = useState<PublishResult | null>(null);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const selectedAccounts = activeAccounts.filter((account) => selected.has(account.id));
  const maxChars = selectedAccounts.length
    ? Math.min(...selectedAccounts.map((account) => account.maxCharacters))
    : 500;
  const maxImages = selectedAccounts.length
    ? Math.min(...selectedAccounts.map((account) => account.maxMediaAttachments))
    : 4;
  const charCount = [...content].length;
  const overLimit = charCount > maxChars;
  const spoilerOver = spoiler.length > 500;
  const canSubmit =
    selectedAccounts.length > 0 &&
    content.trim().length > 0 &&
    !overLimit &&
    !spoilerOver &&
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
    for (const item of items) URL.revokeObjectURL(item.url);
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

    const images = files.filter((file) => IMAGE_TYPES.has((file.type || '').toLowerCase()));
    if (images.length !== files.length) {
      rejectFiles('Mastodon image attachments must be JPEG, PNG or GIF.', input);
      return;
    }
    if (files.length > maxImages) {
      rejectFiles(
        `Selected accounts allow up to ${maxImages} image${maxImages === 1 ? '' : 's'} per post.`,
        input
      );
      return;
    }
    if (files.reduce((sum, file) => sum + file.size, 0) > MAX_TOTAL_MEDIA_BYTES) {
      rejectFiles('Attachments can total at most 50 MB for this POC.', input);
      return;
    }
    if (files.some((file) => file.size > MAX_IMAGE_BYTES)) {
      rejectFiles('Images must be 20 MB or smaller.', input);
      return;
    }

    revokePreviews(previews);
    setPreviews(
      images.map((file) => ({
        url: URL.createObjectURL(file),
        name: file.name,
        alt: '',
      }))
    );
  }

  function setAlt(index: number, value: string): void {
    setPreviews((previous) =>
      previous.map((item, itemIndex) => (itemIndex === index ? { ...item, alt: value } : item))
    );
  }

  function submit(formData: FormData): void {
    setResult(null);
    startTransition(async () => {
      const outcome = await publishMastodon(formData);
      setResult(outcome);
      if (outcome.ok) {
        formRef.current?.reset();
        setContent('');
        setVisibility('public');
        setSpoiler('');
        setSensitive(false);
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
        <section className="pub-card" aria-labelledby="pub-mastodon-title">
          <div className="pub-card-head">
            <span className="pub-eyebrow">Composer</span>
            <span className="pub-head-title" id="pub-mastodon-title">
              New Mastodon post
            </span>
            <div className="spacer" />
            <span className="chip info">Mastodon</span>
          </div>

          <form ref={formRef} action={submit}>
            <div className="pub-compose">
              <div className="pub-field">
                <span className="pub-field-label">Publish to</span>
                {activeAccounts.length === 0 ? (
                  <p className="pub-hint" style={{ margin: 0 }}>
                    No active Mastodon account. Connect one in Channels → Mastodon first.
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
                  <span className="pub-field-label">Post text</span>
                  <span className={`pub-count${overLimit ? ' over' : ''}`}>
                    {charCount} / {maxChars}
                  </span>
                </div>
                <textarea
                  className="pub-textarea"
                  name="content"
                  value={content}
                  onChange={(event) => setContent(event.currentTarget.value)}
                  placeholder="Write your Mastodon post…"
                  aria-label="Mastodon post text"
                  rows={5}
                  required
                />
              </div>

              <div className="pub-field" style={{ marginTop: 12 }}>
                <span className="pub-field-label">Who can see this?</span>
                <div className="pub-seg" role="group" aria-label="Mastodon visibility">
                  {(
                    [
                      ['public', 'Public'],
                      ['unlisted', 'Unlisted'],
                      ['private', 'Followers only'],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={visibility === value}
                      onClick={() => setVisibility(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <input type="hidden" name="visibility" value={visibility} />
                <span className="pub-hint">
                  Unlisted posts stay public but are not shown in public timelines. Direct posts
                  are not available in this composer.
                </span>
              </div>

              <div className="pub-field" style={{ marginTop: 12 }}>
                <span className="pub-field-label">Content warning</span>
                <input
                  className="field"
                  name="spoilerText"
                  value={spoiler}
                  onChange={(event) => setSpoiler(event.currentTarget.value)}
                  placeholder="Optional warning shown before the post text"
                  aria-label="Content warning"
                  maxLength={500}
                />
                <label
                  style={{ display: 'inline-flex', gap: 6, alignItems: 'center', marginTop: 8, fontSize: 12 }}
                >
                  <input
                    type="checkbox"
                    name="sensitive"
                    checked={sensitive}
                    onChange={(event) => setSensitive(event.currentTarget.checked)}
                  />
                  Mark media as sensitive
                </label>
              </div>

              <div className="pub-media" style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => fileRef.current?.click()}
                >
                  {previews.length > 0
                    ? previews.length > 1
                      ? `Change images (${previews.length})`
                      : 'Change image'
                    : maxImages > 1
                      ? 'Add images'
                      : 'Add image'}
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
                  JPEG, PNG or GIF, up to {maxImages} image{maxImages === 1 ? '' : 's'} and 20 MB
                  each. Alt text is sent with every image.
                </span>
                <input
                  ref={fileRef}
                  type="file"
                  name="image"
                  accept="image/jpeg,image/png,image/gif"
                  multiple={maxImages > 1}
                  onChange={onFileChange}
                  hidden
                />
              </div>

              {imageError ? <div className="feedback bad">{imageError}</div> : null}

              {previews.length > 0 ? (
                <div className="pub-previews">
                  {previews.map((item, index) => (
                    <div key={item.url} style={{ width: 132 }}>
                      <img
                        className="pub-preview"
                        src={item.url}
                        alt={`Selected image ${index + 1}: ${item.name}`}
                      />
                      <input
                        className="field"
                        name="mediaAlt"
                        value={item.alt}
                        onChange={(event) => setAlt(index, event.currentTarget.value)}
                        placeholder="Alt text"
                        aria-label={`Alt text for image ${index + 1}`}
                        maxLength={1500}
                        style={{ marginTop: 6, fontSize: 11 }}
                      />
                    </div>
                  ))}
                </div>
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
                      ? 'Schedule Mastodon post'
                      : 'Publish to Mastodon'}
                </button>
              </div>
            </div>
          </form>
        </section>
      </div>

      <aside className="pub-rail" aria-label="Mastodon publishing details">
        <section className="pub-panel">
          <div className="pub-panel-head">
            <span className="pub-panel-title">Mastodon post</span>
            <span className="chip neutral">
              {activeAccounts.length} account{activeAccounts.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="pub-panel-body pub-info-body">
            <div className="details-row">
              <span className="k">Format</span>
              <span className="v">Text + images</span>
            </div>
            <div className="details-row">
              <span className="k">Visibility</span>
              <span className="v">Public · Unlisted · Followers</span>
            </div>
            <div className="details-row">
              <span className="k">Scheduling</span>
              <span className="v">Relay scheduler</span>
            </div>
            <div className="details-row">
              <span className="k">Direct posts</span>
              <span className="v">Not in this composer</span>
            </div>
            <p className="pub-hint" style={{ margin: '10px 0 12px' }}>
              Limits and media attachment counts come from the connected instance. If an image is
              still processing, Relay reports a pending state instead of guessing.
            </p>
          </div>
        </section>
      </aside>
    </div>
  );
}
