'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, useTransition, type ChangeEvent } from 'react';
import { publishPost, type PublishResult } from './actions';

interface TargetAccount {
  id: string;
  label: string;
  platform: string;
  status: string;
  disabled: boolean;
}

type Kind = 'message' | 'linkedin';

const PLATFORM_LABEL: Record<string, string> = {
  telegram: 'Telegram',
  slack: 'Slack',
  discord: 'Discord',
  linkedin: 'LinkedIn',
  bluesky: 'Bluesky',
  whatsapp: 'WhatsApp',
  imessage: 'iMessage',
};

const PLATFORM_MARK: Record<string, { label: string; background: string }> = {
  telegram: { label: 'TG', background: '#229ed9' },
  slack: { label: 'SL', background: '#4a154b' },
  discord: { label: 'DC', background: '#5865f2' },
  linkedin: { label: 'in', background: '#0a66c2' },
  bluesky: { label: 'BS', background: '#0085ff' },
  whatsapp: { label: 'WA', background: '#25d366' },
  imessage: { label: 'iM', background: '#10b981' },
};

const MODES = [
  { value: 'now', label: 'Publish now' },
  { value: 'queue', label: 'Next slot' },
  { value: 'time', label: 'Exact time' },
  { value: 'draft', label: 'Draft' },
] as const;

type ScheduleMode = (typeof MODES)[number]['value'];

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif']);

function platformLabel(platform: string): string {
  return PLATFORM_LABEL[platform] ?? platform;
}

function platformMark(platform: string): { label: string; background: string } {
  return (
    PLATFORM_MARK[platform] ?? {
      label: platform.slice(0, 2).toUpperCase(),
      background: '#475467',
    }
  );
}

function channelStatus(account: TargetAccount): { label: string; tone: string } {
  if (account.status === 'active') return { label: 'Active', tone: 'ok' };
  if (account.status === 'pending') return { label: 'Pick channel', tone: 'warn' };
  if (account.status === 'needs_reconnect') return { label: 'Reconnect', tone: 'warn' };
  return { label: account.status, tone: 'warn' };
}

function resultText(result: PublishResult): string {
  if (!result.ok) return result.message ?? 'Publish failed.';
  if (result.status === 'duplicate') return 'Already posted. No duplicate was created.';
  if (result.status === 'replayed') return 'Already submitted.';
  if (result.status === 'draft') return 'Saved as a draft.';
  if (result.status === 'scheduled') return 'Scheduled. It publishes at the chosen time.';
  return 'Queued. Each channel reports its own result.';
}

/**
 * Publishing workspace.
 *
 * The post-type toggle picks the composer: a normal message for Slack, Discord
 * and other channels, or a LinkedIn post with an audience, an image and the
 * 3000-character limit. The channel rail only lists targets for the active type.
 */
export function PublishForm({
  accounts,
  linkedinIds,
  excludedPlatforms = [],
}: {
  accounts: TargetAccount[];
  linkedinIds: string[];
  excludedPlatforms?: string[];
}) {
  const linkedinAccounts = accounts.filter((account) => linkedinIds.includes(account.id));
  const messageAccounts = accounts.filter((account) => !linkedinIds.includes(account.id));

  const [kind, setKind] = useState<Kind>('message');
  const modeAccounts = kind === 'linkedin' ? linkedinAccounts : messageAccounts;
  const selectable = modeAccounts.filter((account) => !account.disabled);

  const [mode, setMode] = useState<ScheduleMode>('now');
  const [content, setContent] = useState('');
  const [visibility, setVisibility] = useState<'CONNECTIONS' | 'PUBLIC'>('CONNECTIONS');
  const [result, setResult] = useState<PublishResult | null>(null);
  const [pending, startTransition] = useTransition();
  const [preview, setPreview] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const maxImageBytes = kind === 'linkedin' ? MAX_IMAGE_BYTES : 2 * 1024 * 1024;

  // Default to every selectable account in the active type: "send to all" is
  // one click, and switching type starts with that type's targets selected.
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(selectable.map((account) => account.id))
  );

  const count = selected.size;
  const blueskySelected = [...selected].some(
    (id) => accounts.find((account) => account.id === id)?.platform === 'bluesky'
  );
  // LinkedIn has its own composer; a normal message needs media only when
  // Bluesky is among the targets (Slack and Discord are text-only).
  const mediaEnabled = kind === 'linkedin' || (kind === 'message' && blueskySelected);
  const overLimit =
    (kind === 'linkedin' && content.length > 3000) ||
    (kind === 'message' && blueskySelected && content.length > 300);
  const canSubmit =
    count > 0 && (content.trim().length > 0 || Boolean(preview)) && !overLimit && !pending;

  // The LinkedIn image cannot ride along to a normal message, so leaving the
  // LinkedIn composer clears it.
  useEffect(() => {
    if (mediaEnabled || !preview) return;
    URL.revokeObjectURL(preview);
    setPreview(null);
    if (fileRef.current) fileRef.current.value = '';
  }, [mediaEnabled, preview]);

  function switchKind(next: Kind): void {
    if (next === kind) return;

    const nextAccounts = (next === 'linkedin' ? linkedinAccounts : messageAccounts).filter(
      (account) => !account.disabled
    );

    setKind(next);
    setSelected(new Set(nextAccounts.map((account) => account.id)));
    setResult(null);
    setImageError(null);
  }

  function toggle(id: string): void {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function selectAll(): void {
    setSelected(new Set(selectable.map((account) => account.id)));
  }

  function clearAll(): void {
    setSelected(new Set());
  }

  function chooseFile(): void {
    fileRef.current?.click();
  }

  function onFileChange(event: ChangeEvent<HTMLInputElement>): void {
    const file = event.currentTarget.files?.[0];
    setImageError(null);

    if (!file) {
      removeFile();
      return;
    }

    if (!IMAGE_TYPES.has((file.type || '').toLowerCase())) {
      setImageError('Attach a JPEG, PNG or GIF image.');
      event.currentTarget.value = '';
      removeFile();
      return;
    }
    if (file.size > maxImageBytes) {
      setImageError(
        `Images must be ${kind === 'linkedin' ? '8' : '2'} MB or smaller.`
      );
      event.currentTarget.value = '';
      removeFile();
      return;
    }

    if (preview) URL.revokeObjectURL(preview);
    setPreview(URL.createObjectURL(file));
  }

  function removeFile(): void {
    if (preview) URL.revokeObjectURL(preview);
    setPreview(null);
    if (fileRef.current) fileRef.current.value = '';
  }

  function submit(formData: FormData): void {
    setResult(null);
    startTransition(async () => {
      const outcome = await publishPost(formData);
      setResult(outcome);
      if (outcome.ok) {
        formRef.current?.reset();
        setContent('');
        setVisibility('CONNECTIONS');
        setImageError(null);
        if (preview) URL.revokeObjectURL(preview);
        setPreview(null);
      }
    });
  }

  const actionLabel = pending
    ? 'Working…'
    : mode === 'draft'
      ? 'Save draft'
      : mode === 'queue'
        ? 'Add to queue'
        : mode === 'time'
          ? 'Schedule post'
          : kind === 'linkedin'
            ? count > 1
              ? `Publish to ${count} LinkedIn accounts`
              : 'Publish to LinkedIn'
            : count > 0
              ? `Publish to ${count} channel${count === 1 ? '' : 's'}`
              : 'Publish';

  return (
    <form ref={formRef} action={submit}>
      <div className="pub-modebar">
        <div className="pub-seg lg" role="group" aria-label="Post type">
          <button
            type="button"
            aria-pressed={kind === 'message'}
            onClick={() => switchKind('message')}
          >
            Normal message
          </button>
          <button
            type="button"
            aria-pressed={kind === 'linkedin'}
            onClick={() => switchKind('linkedin')}
          >
            LinkedIn post
          </button>
        </div>
        <span className="pub-mode-hint">
          {kind === 'linkedin'
            ? 'Long-form post with an audience and an optional image.'
            : 'Short text message for Slack, Discord and other channels.'}
        </span>
      </div>

      <div className="pub-shell">
        <div className="pub-main">
          <section className="pub-card" aria-labelledby="pub-composer-title">
            <div className="pub-card-head">
              <span className="pub-eyebrow">Composer</span>
              <span className="pub-head-title" id="pub-composer-title">
                {kind === 'linkedin' ? 'New LinkedIn post' : 'New message'}
              </span>
              <div className="spacer" />
              {kind === 'linkedin' ? <span className="chip info">LinkedIn</span> : null}
            </div>

            <div className="pub-compose">
              <div className="pub-writing">
                <textarea
                  className="pub-textarea"
                  name="content"
                  value={content}
                  maxLength={kind === 'linkedin' ? 3000 : undefined}
                  onChange={(event) => setContent(event.currentTarget.value)}
                  placeholder={
                    kind === 'linkedin' ? 'Write your LinkedIn post…' : 'Write your message…'
                  }
                  aria-label="Post content"
                />
              </div>

              <div className="pub-meta">
                {kind === 'linkedin' ? (
                  <div className="pub-field">
                    <span className="pub-field-label">LinkedIn audience</span>
                    <div className="pub-seg" role="group" aria-label="LinkedIn audience">
                      {(['CONNECTIONS', 'PUBLIC'] as const).map((option) => (
                        <button
                          key={option}
                          type="button"
                          aria-pressed={visibility === option}
                          onClick={() => setVisibility(option)}
                        >
                          {option === 'CONNECTIONS' ? 'Connections' : 'Public'}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
                <input type="hidden" name="visibility" value={visibility} />
                <span className={`pub-count${overLimit ? ' over' : ''}`}>
                  {content.length}
                  {kind === 'linkedin'
                    ? ' / 3000'
                    : kind === 'message' && blueskySelected
                      ? ' / 300'
                      : ''}
                </span>
              </div>

              {mediaEnabled ? (
                <div className="pub-media">
                  <button type="button" className="btn sm" onClick={chooseFile}>
                    {preview ? 'Change image' : 'Add image'}
                  </button>
                  {preview ? (
                    <button type="button" className="btn ghost sm" onClick={removeFile}>
                      Remove
                    </button>
                  ) : null}
                  <span className="pub-hint">
                    {kind === 'linkedin'
                      ? 'JPEG, PNG or GIF, up to 8 MB. Published to LinkedIn.'
                      : 'JPEG, PNG or GIF, up to 2 MB. Published to Bluesky; other channels receive the text.'}
                  </span>
                  <input
                    ref={fileRef}
                    type="file"
                    name="image"
                    accept="image/jpeg,image/png,image/gif"
                    onChange={onFileChange}
                    hidden
                  />
                </div>
              ) : null}

              {imageError ? <div className="feedback bad">{imageError}</div> : null}
              {preview ? (
                <img className="pub-preview" src={preview} alt="Selected image preview" />
              ) : null}

              <div className="pub-schedule">
                <div className="pub-field">
                  <span className="pub-field-label">When</span>
                  <div className="pub-seg" role="group" aria-label="Publishing schedule">
                    {MODES.map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        aria-pressed={mode === option.value}
                        onClick={() => setMode(option.value)}
                      >
                        {option.label}
                      </button>
                    ))}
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
                        defaultValue="UTC"
                        aria-label="Timezone"
                        placeholder="Timezone"
                        required
                        style={{ maxWidth: 160 }}
                      />
                    </div>
                    <p className="pub-hint" style={{ margin: 0 }}>
                      Both a date and a timezone are required. The resolved instant is stored, so DST
                      cannot move it.
                    </p>
                  </>
                ) : null}
              </div>

              {overLimit && kind === 'message' && blueskySelected ? (
                <div className="feedback bad" style={{ marginTop: 12 }}>
                  Bluesky allows 300 characters. Shorten the post or deselect Bluesky.
                </div>
              ) : null}

              <p className="pub-actions-note">
                {count === 0
                  ? 'Select at least one channel to publish.'
                  : kind === 'linkedin'
                    ? 'Posts to LinkedIn with the audience you choose.'
                    : `${count} channel${count === 1 ? '' : 's'} selected. Each channel reports its own result.`}
              </p>
            </div>
          </section>
        </div>

        <aside className="pub-rail" aria-labelledby="pub-channels-title">
          <section className="pub-panel">
            <div className="pub-panel-head">
              <span className="pub-panel-title" id="pub-channels-title">
                {kind === 'linkedin' ? 'LinkedIn accounts' : 'Channels'}
              </span>
              <span className="chip neutral">
                {count}/{selectable.length}
              </span>
              <div className="spacer" />
              <button
                type="button"
                className="btn ghost sm"
                onClick={selectAll}
                disabled={selectable.length === 0}
              >
                All
              </button>
              <button type="button" className="btn ghost sm" onClick={clearAll} disabled={count === 0}>
                None
              </button>
            </div>

            <div className="pub-panel-body">
              {modeAccounts.length === 0 ? (
                <div className="pub-empty">
                  <b>{kind === 'linkedin' ? 'No LinkedIn account' : 'No message channels'}</b>
                  {kind === 'linkedin'
                    ? 'Connect a LinkedIn profile in Channels to publish a post.'
                    : excludedPlatforms.length > 0
                      ? `${excludedPlatforms.join(', ')} ${
                          excludedPlatforms.length === 1 ? 'is' : 'are'
                        } messaging-only and appear in Inbox.`
                      : 'Connect Slack, Discord or another channel to publish here.'}
                  <div style={{ marginTop: 10 }}>
                    <Link className="btn sm" href="/channels">
                      Open Channels
                    </Link>
                  </div>
                </div>
              ) : (
                modeAccounts.map((account) => {
                  const mark = platformMark(account.platform);
                  const status = channelStatus(account);
                  return (
                    <label
                      key={account.id}
                      className={`pub-target${account.disabled ? ' is-disabled' : ''}`}
                      data-selected={selected.has(account.id) ? 'true' : 'false'}
                    >
                      <input
                        type="checkbox"
                        name="accountIds"
                        value={account.id}
                        checked={selected.has(account.id)}
                        disabled={account.disabled}
                        onChange={() => toggle(account.id)}
                      />
                      <span
                        className="pub-mark"
                        style={{ background: mark.background }}
                        aria-hidden="true"
                      >
                        {mark.label}
                      </span>
                      <span className="pub-target-meta">
                        <b>{account.label}</b>
                        <span>{platformLabel(account.platform)}</span>
                      </span>
                      <span className={`pub-status ${status.tone}`}>{status.label}</span>
                    </label>
                  );
                })
              )}
            </div>

            <div className="pub-commit">
              <button className="btn primary" type="submit" disabled={!canSubmit}>
                {actionLabel}
              </button>
              <div className="pub-commit-note">
                {mode === 'draft'
                  ? 'Saved without publishing.'
                  : kind === 'linkedin'
                    ? 'Posts to LinkedIn only.'
                    : 'One post, one result per channel.'}
              </div>
              {result ? (
                <div className={`pub-result feedback ${result.ok ? 'ok' : 'bad'}`}>
                  {resultText(result)}
                  {result.existingPostId ? ` Existing post: ${result.existingPostId}.` : ''}
                </div>
              ) : null}
            </div>
          </section>

          <div className="pub-rail-foot">
            <Link href="/channels">Manage channels</Link>
          </div>
        </aside>
      </div>
    </form>
  );
}
