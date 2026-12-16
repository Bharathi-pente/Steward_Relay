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
const TAG_CHAR_LIMIT = 500;
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const YOUTUBE_CATEGORIES: Array<[string, string]> = [
  ['1', 'Film & Animation'],
  ['2', 'Autos & Vehicles'],
  ['10', 'Music'],
  ['15', 'Pets & Animals'],
  ['17', 'Sports'],
  ['19', 'Travel & Events'],
  ['20', 'Gaming'],
  ['22', 'People & Blogs'],
  ['23', 'Comedy'],
  ['24', 'Entertainment'],
  ['25', 'News & Politics'],
  ['26', 'Howto & Style'],
  ['27', 'Education'],
  ['28', 'Science & Technology'],
  ['29', 'Nonprofits & Activism'],
];

function tagList(value: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of value.split(/[,\n]/)) {
    const tag = part.trim().replace(/^#+/, '').trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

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
  const [tagsInput, setTagsInput] = useState('');
  const [playlistMode, setPlaylistMode] = useState<'none' | 'new' | 'existing'>('none');
  const [playlistTitle, setPlaylistTitle] = useState('');
  const [playlistPrivacyStatus, setPlaylistPrivacyStatus] = useState('private');
  const [playlistId, setPlaylistId] = useState('');
  const [paidPromotion, setPaidPromotion] = useState(false);
  const [containsSyntheticMedia, setContainsSyntheticMedia] = useState(false);
  const [publishAtLocal, setPublishAtLocal] = useState('');
  const [license, setLicense] = useState('youtube');
  const [embeddable, setEmbeddable] = useState('true');
  const [publicStatsViewable, setPublicStatsViewable] = useState('true');
  const [defaultLanguage, setDefaultLanguage] = useState('');
  const [defaultAudioLanguage, setDefaultAudioLanguage] = useState('');
  const [localizationLanguage, setLocalizationLanguage] = useState('');
  const [localizedTitle, setLocalizedTitle] = useState('');
  const [localizedDescription, setLocalizedDescription] = useState('');
  const [thumbnailName, setThumbnailName] = useState<string | null>(null);
  const [thumbnailError, setThumbnailError] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileSize, setFileSize] = useState(0);
  const [fileError, setFileError] = useState<string | null>(null);
  const [result, setResult] = useState<PublishResult | null>(null);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const thumbnailRef = useRef<HTMLInputElement>(null);

  const active = accounts.filter((account) => !account.disabled);
  const parsedTags = tagList(tagsInput);
  const tagChars = parsedTags.reduce((sum, tag) => sum + tag.length, 0);
  const tagsOver = tagChars > TAG_CHAR_LIMIT;
  const playlistReady =
    playlistMode === 'none' ||
    (playlistMode === 'new' && playlistTitle.trim().length <= 150) ||
    (playlistMode === 'existing' && PLAYLIST_ID_RE.test(playlistId.trim()));
  const canSubmit =
    active.length > 0 &&
    title.trim().length > 0 &&
    Boolean(fileName) &&
    !tagsOver &&
    playlistReady &&
    !pending;

  const publishAtIso = (() => {
    if (!publishAtLocal) return '';
    const parsed = new Date(publishAtLocal);
    return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString();
  })();

  function chooseFile(): void {
    fileRef.current?.click();
  }

  function chooseThumbnail(): void {
    thumbnailRef.current?.click();
  }

  function removeThumbnail(): void {
    setThumbnailName(null);
    setThumbnailError(null);
    if (thumbnailRef.current) thumbnailRef.current.value = '';
  }

  function onThumbnailChange(event: ChangeEvent<HTMLInputElement>): void {
    const file = event.currentTarget.files?.[0];
    setThumbnailError(null);
    if (!file) {
      removeThumbnail();
      return;
    }
    if (!['image/jpeg', 'image/png'].includes((file.type || '').toLowerCase())) {
      setThumbnailError('Thumbnail must be JPEG or PNG.');
      event.currentTarget.value = '';
      removeThumbnail();
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setThumbnailError('YouTube thumbnails must be 2 MB or smaller.');
      event.currentTarget.value = '';
      removeThumbnail();
      return;
    }
    setThumbnailName(file.name);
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
        setTagsInput('');
        setPlaylistMode('none');
        setPlaylistTitle('');
        setPlaylistPrivacyStatus('private');
        setPlaylistId('');
        setPaidPromotion(false);
        setContainsSyntheticMedia(false);
        setPublishAtLocal('');
        setLicense('youtube');
        setEmbeddable('true');
        setPublicStatsViewable('true');
        setDefaultLanguage('');
        setDefaultAudioLanguage('');
        setLocalizationLanguage('');
        setLocalizedTitle('');
        setLocalizedDescription('');
        removeThumbnail();
        removeFile();
      }
    });
  }

  if (accounts.length === 0) {
    return (
      <section className="pub-card">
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
    <form ref={formRef} action={submit}>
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

          <div className="pub-field" style={{ marginTop: 12 }}>
            <span className="pub-field-label">Tags</span>
            <input
              className="field"
              name="youtubeTags"
              value={tagsInput}
              onChange={(event) => setTagsInput(event.currentTarget.value)}
              placeholder="relay, api, tutorial (comma separated)"
            />
            <span className={`pub-count${tagsOver ? ' over' : ''}`}>
              {tagChars} / {TAG_CHAR_LIMIT}
              {parsedTags.length > 0
                ? ` · ${parsedTags.length} tag${parsedTags.length === 1 ? '' : 's'}`
                : ''}
            </span>
            {tagsOver ? (
              <div className="feedback bad">Tags can total at most {TAG_CHAR_LIMIT} characters.</div>
            ) : null}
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

          <div className="pub-media" style={{ marginTop: 10 }}>
            <button type="button" className="btn sm" onClick={chooseThumbnail}>
              {thumbnailName ? 'Change thumbnail' : 'Choose thumbnail (optional)'}
            </button>
            {thumbnailName ? (
              <button type="button" className="btn ghost sm" onClick={removeThumbnail}>
                Remove
              </button>
            ) : null}
            <span className="pub-hint">
              {thumbnailName ?? 'Custom thumbnail · JPEG/PNG · up to 2 MB'}
            </span>
            <input
              ref={thumbnailRef}
              type="file"
              name="thumbnail"
              accept="image/jpeg,image/png"
              onChange={onThumbnailChange}
              hidden
            />
          </div>
          {thumbnailError ? <div className="feedback bad">{thumbnailError}</div> : null}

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
              <select
                className="field"
                name="categoryId"
                value={categoryId}
                onChange={(event) => setCategoryId(event.currentTarget.value)}
                style={{ width: 220 }}
                aria-label="YouTube category"
              >
                {YOUTUBE_CATEGORIES.map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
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

          <div className="pub-meta" style={{ marginTop: 12 }}>
            <label className="row" style={{ gap: 8, fontSize: 13 }}>
              <input
                type="checkbox"
                name="paidPromotion"
                checked={paidPromotion}
                onChange={(event) => setPaidPromotion(event.currentTarget.checked)}
              />
              Includes paid promotion / paid product placement
            </label>
            <label className="row" style={{ gap: 8, fontSize: 13 }}>
              <input
                type="checkbox"
                name="containsSyntheticMedia"
                checked={containsSyntheticMedia}
                onChange={(event) => setContainsSyntheticMedia(event.currentTarget.checked)}
              />
              Contains realistic altered or synthetic (AI) content
            </label>
          </div>

          <div className="pub-field" style={{ marginTop: 14 }}>
            <span className="pub-field-label">Schedule publish (optional)</span>
            <input
              className="field"
              type="datetime-local"
              value={publishAtLocal}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setPublishAtLocal(value);
                if (value) setPrivacyStatus('private');
              }}
              style={{ width: 260 }}
            />
            <input type="hidden" name="publishAt" value={publishAtIso} />
            <span className="pub-hint">
              Scheduled videos stay private until YouTube publishes them at this browser-local time.
            </span>
          </div>

          <details className="advanced" style={{ marginTop: 14 }}>
            <summary>Advanced settings: license, embedding, language, localization</summary>
            <div className="pub-meta" style={{ marginTop: 10 }}>
              <div className="pub-field">
                <span className="pub-field-label">License</span>
                <select
                  className="field"
                  name="license"
                  value={license}
                  onChange={(event) => setLicense(event.currentTarget.value)}
                  style={{ width: 190 }}
                >
                  <option value="youtube">Standard YouTube</option>
                  <option value="creativeCommon">Creative Commons</option>
                </select>
              </div>
              <div className="pub-field">
                <span className="pub-field-label">Embeddable</span>
                <select
                  className="field"
                  name="embeddable"
                  value={embeddable}
                  onChange={(event) => setEmbeddable(event.currentTarget.value)}
                  style={{ width: 130 }}
                >
                  <option value="true">Yes</option>
                  <option value="false">No</option>
                </select>
              </div>
              <div className="pub-field">
                <span className="pub-field-label">Public stats</span>
                <select
                  className="field"
                  name="publicStatsViewable"
                  value={publicStatsViewable}
                  onChange={(event) => setPublicStatsViewable(event.currentTarget.value)}
                  style={{ width: 130 }}
                >
                  <option value="true">Visible</option>
                  <option value="false">Hidden</option>
                </select>
              </div>
            </div>

            <div className="pub-meta" style={{ marginTop: 10 }}>
              <div className="pub-field">
                <span className="pub-field-label">Default language</span>
                <input
                  className="field mono"
                  name="defaultLanguage"
                  value={defaultLanguage}
                  onChange={(event) => setDefaultLanguage(event.currentTarget.value)}
                  placeholder="en"
                  style={{ width: 110 }}
                />
              </div>
              <div className="pub-field">
                <span className="pub-field-label">Audio language</span>
                <input
                  className="field mono"
                  name="defaultAudioLanguage"
                  value={defaultAudioLanguage}
                  onChange={(event) => setDefaultAudioLanguage(event.currentTarget.value)}
                  placeholder="en"
                  style={{ width: 110 }}
                />
              </div>
            </div>

            <div className="pub-meta" style={{ marginTop: 10 }}>
              <div className="pub-field">
                <span className="pub-field-label">Localization language</span>
                <input
                  className="field mono"
                  name="localizationLanguage"
                  value={localizationLanguage}
                  onChange={(event) => setLocalizationLanguage(event.currentTarget.value)}
                  placeholder="hi or en-US"
                  style={{ width: 130 }}
                />
              </div>
              <div className="pub-field" style={{ flex: 1, minWidth: 220 }}>
                <span className="pub-field-label">Localized title</span>
                <input
                  className="field"
                  name="localizedTitle"
                  value={localizedTitle}
                  maxLength={100}
                  onChange={(event) => setLocalizedTitle(event.currentTarget.value)}
                  placeholder="Translated title (optional)"
                />
              </div>
            </div>
            <div className="pub-field" style={{ marginTop: 10 }}>
              <span className="pub-field-label">Localized description</span>
              <textarea
                className="field"
                name="localizedDescription"
                value={localizedDescription}
                maxLength={5000}
                onChange={(event) => setLocalizedDescription(event.currentTarget.value)}
                placeholder="Translated description (optional)"
                style={{ minHeight: 70 }}
              />
            </div>
          </details>

          <div
            className="pub-field"
            style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--border)' }}
          >
            <span className="pub-field-label">Playlist (optional)</span>
            <select
              className="field"
              name="playlistMode"
              value={playlistMode}
              onChange={(event) =>
                setPlaylistMode(event.currentTarget.value as 'none' | 'new' | 'existing')
              }
              style={{ width: 240 }}
              aria-label="YouTube playlist option"
            >
              <option value="none">No playlist</option>
              <option value="new">Create a new playlist</option>
              <option value="existing">Add to an existing playlist</option>
            </select>

            {playlistMode === 'new' ? (
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 10 }}>
                <div className="pub-field" style={{ flex: 1, minWidth: 220 }}>
                  <span className="pub-field-label">Playlist title</span>
                  <input
                    className="field"
                    name="playlistTitle"
                    value={playlistTitle}
                    maxLength={150}
                    onChange={(event) => setPlaylistTitle(event.currentTarget.value)}
                    placeholder={title || 'Playlist title (defaults to video title)'}
                  />
                  <span className={`pub-count${playlistTitle.length > 150 ? ' over' : ''}`}>
                    {playlistTitle.length} / 150
                  </span>
                </div>
                <div className="pub-field">
                  <span className="pub-field-label">Playlist privacy</span>
                  <select
                    className="field"
                    name="playlistPrivacyStatus"
                    value={playlistPrivacyStatus}
                    onChange={(event) => setPlaylistPrivacyStatus(event.currentTarget.value)}
                    style={{ width: 150 }}
                  >
                    <option value="private">Private</option>
                    <option value="unlisted">Unlisted</option>
                    <option value="public">Public</option>
                  </select>
                </div>
              </div>
            ) : null}

            {playlistMode === 'existing' ? (
              <div className="pub-field" style={{ marginTop: 10 }}>
                <span className="pub-field-label">Playlist ID</span>
                <input
                  className="field mono"
                  name="playlistId"
                  value={playlistId}
                  onChange={(event) => setPlaylistId(event.currentTarget.value)}
                  placeholder="PL… (YouTube playlist ID)"
                  spellCheck={false}
                />
                {playlistId.trim() && !PLAYLIST_ID_RE.test(playlistId.trim()) ? (
                  <div className="feedback bad">Enter a valid YouTube playlist ID.</div>
                ) : null}
              </div>
            ) : null}

            {playlistMode !== 'none' ? (
              <p className="pub-hint" style={{ marginTop: 6 }}>
                Adding to a playlist requires the <b>youtube.force-ssl</b> permission on the connected
                channel. If it is missing, reconnect YouTube in Channels and grant the playlist scope.
              </p>
            ) : null}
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
