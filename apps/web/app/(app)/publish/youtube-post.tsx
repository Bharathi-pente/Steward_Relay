'use client';

import Link from 'next/link';
import { useRef, useState, useTransition, type ChangeEvent } from 'react';
import { publishYouTube, type PublishResult } from './actions';

export interface YoutubeAccountOption {
  id: string;
  label: string;
  disabled: boolean;
}

const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const VIDEO_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/webm']);

function resultText(result: PublishResult): string {
  if (!result.ok) return result.message ?? 'Upload failed.';
  if (result.status === 'duplicate') return 'Already uploaded. No duplicate was created.';
  if (result.status === 'replayed') return 'Already submitted.';
  return 'Queued. The worker uploads the video to YouTube; processing is reported separately.';
}

/**
 * YouTube video composer.
 *
 * Separate from the text composer because YouTube requires a video, a title and
 * platform options. The upload happens in the worker, not in this request.
 */
export function YoutubePostCard({ accounts }: { accounts: YoutubeAccountOption[] }) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [privacyStatus, setPrivacyStatus] = useState('private');
  const [categoryId, setCategoryId] = useState('28');
  const [madeForKids, setMadeForKids] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileSize, setFileSize] = useState(0);
  const [fileError, setFileError] = useState<string | null>(null);
  const [result, setResult] = useState<PublishResult | null>(null);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const active = accounts.filter((account) => !account.disabled);
  const canSubmit =
    active.length > 0 && title.trim().length > 0 && Boolean(fileName) && !pending;

  function chooseFile(): void {
    fileRef.current?.click();
  }

  function removeFile(): void {
    setFileName(null);
    setFileSize(0);
    if (fileRef.current) fileRef.current.value = '';
  }

  function onFileChange(event: ChangeEvent<HTMLInputElement>): void {
    const file = event.currentTarget.files?.[0];
    setFileError(null);

    if (!file) {
      removeFile();
      return;
    }
    if (!VIDEO_TYPES.has((file.type || '').toLowerCase())) {
      setFileError('Attach an MP4, MOV or WebM video.');
      event.currentTarget.value = '';
      removeFile();
      return;
    }
    if (file.size > MAX_VIDEO_BYTES) {
      setFileError('Videos must be 50 MB or smaller for this POC.');
      event.currentTarget.value = '';
      removeFile();
      return;
    }

    setFileName(file.name);
    setFileSize(file.size);
  }

  function submit(formData: FormData): void {
    setResult(null);
    startTransition(async () => {
      const outcome = await publishYouTube(formData);
      setResult(outcome);
      if (outcome.ok) {
        formRef.current?.reset();
        setTitle('');
        setDescription('');
        setPrivacyStatus('private');
        setCategoryId('28');
        setMadeForKids(false);
        removeFile();
      }
    });
  }

  if (accounts.length === 0) {
    return (
      <section className="pub-card" style={{ marginBottom: 24 }}>
        <div className="pub-card-head">
          <span className="pub-eyebrow">YouTube</span>
          <span className="pub-head-title">Upload video</span>
        </div>
        <div className="pub-empty">
          <b>No YouTube channel connected</b>
          Connect a Google account in Channels, then upload videos from here.
          <div style={{ marginTop: 10 }}>
            <Link className="btn sm" href="/channels">
              Open Channels
            </Link>
          </div>
        </div>
      </section>
    );
  }

  return (
    <form ref={formRef} action={submit} style={{ marginBottom: 24 }}>
      <section className="pub-card">
        <div className="pub-card-head">
          <span className="pub-eyebrow">YouTube</span>
          <span className="pub-head-title">Upload video</span>
          <div className="spacer" />
          <span className={`chip ${active.length > 0 ? 'ok' : 'warn'}`}>
            {active.length > 0
              ? `${active.length} channel${active.length === 1 ? '' : 's'}`
              : 'needs reconnect'}
          </span>
        </div>

        <div className="pub-compose">
          {active.length === 0 ? (
            <div className="note" style={{ marginBottom: 12 }}>
              <span style={{ flex: 1 }}>
                The connected YouTube channel needs reconnecting before it can upload.
              </span>
              <Link className="btn sm" href="/channels">
                Reconnect
              </Link>
            </div>
          ) : null}

          <div className="pub-field" style={{ marginBottom: 12 }}>
            <span className="pub-field-label">Title</span>
            <input
              className="field"
              name="youtubeTitle"
              value={title}
              maxLength={100}
              onChange={(event) => setTitle(event.currentTarget.value)}
              placeholder="Video title"
            />
            <span className={`pub-count${title.length > 100 ? ' over' : ''}`}>
              {title.length} / 100
            </span>
          </div>

          <div className="pub-field">
            <span className="pub-field-label">Description</span>
            <textarea
              className="field"
              name="content"
              value={description}
              maxLength={5000}
              onChange={(event) => setDescription(event.currentTarget.value)}
              placeholder="Describe the video (optional)"
              style={{ minHeight: 110 }}
            />
            <span className="pub-count">{description.length} / 5000</span>
          </div>

          <div className="pub-media" style={{ marginTop: 12 }}>
            <button type="button" className="btn sm" onClick={chooseFile}>
              {fileName ? 'Change video' : 'Choose video'}
            </button>
            {fileName ? (
              <button type="button" className="btn ghost sm" onClick={removeFile}>
                Remove
              </button>
            ) : null}
            <span className="pub-hint">
              {fileName
                ? `${fileName} · ${(fileSize / (1024 * 1024)).toFixed(1)} MB`
                : 'MP4, MOV or WebM · up to 50 MB (POC limit)'}
            </span>
            <input
              ref={fileRef}
              type="file"
              name="video"
              accept="video/mp4,video/quicktime,video/webm"
              onChange={onFileChange}
              hidden
            />
          </div>

          {fileError ? <div className="feedback bad">{fileError}</div> : null}

          <div className="pub-meta" style={{ marginTop: 14 }}>
            <div className="pub-field">
              <span className="pub-field-label">Privacy</span>
              <select
                className="field"
                name="privacyStatus"
                value={privacyStatus}
                onChange={(event) => setPrivacyStatus(event.currentTarget.value)}
                style={{ width: 160 }}
              >
                <option value="private">Private</option>
                <option value="unlisted">Unlisted</option>
                <option value="public">Public</option>
              </select>
            </div>

            <div className="pub-field">
              <span className="pub-field-label">Category</span>
              <input
                className="field mono"
                name="categoryId"
                value={categoryId}
                onChange={(event) => setCategoryId(event.currentTarget.value)}
                style={{ width: 120 }}
                aria-label="YouTube category id"
              />
            </div>

            <label className="row" style={{ gap: 8, fontSize: 13 }}>
              <input
                type="checkbox"
                name="madeForKids"
                checked={madeForKids}
                onChange={(event) => setMadeForKids(event.currentTarget.checked)}
              />
              Made for kids
            </label>
          </div>

          {active.map((account) => (
            <input key={account.id} type="hidden" name="accountIds" value={account.id} />
          ))}

          <p className="pub-actions-note">
            Upload acceptance and processing are separate. Private is the safe default for the POC.
          </p>
        </div>

        <div className="pub-actions">
          <button className="btn primary" type="submit" disabled={!canSubmit}>
            {pending ? 'Uploading…' : 'Upload to YouTube'}
          </button>
          <span className="pub-hint">
            Uploads through the worker in 8 MiB resumable chunks.
          </span>
        </div>

        {result ? (
          <div className={`pub-result feedback ${result.ok ? 'ok' : 'bad'}`} style={{ padding: '0 22px 16px' }}>
            {resultText(result)}
            {result.existingPostId ? ` Existing post: ${result.existingPostId}.` : ''}
          </div>
        ) : null}
      </section>
    </form>
  );
}
