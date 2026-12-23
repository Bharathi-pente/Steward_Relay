'use client';

import { useEffect, useRef, useState, useTransition, type ChangeEvent } from 'react';
import {
  extractFacebookUserId,
  FACEBOOK_MAX_TAGS,
  validateFacebookTagOptions,
  type FacebookPeopleTag,
} from '@/lib/facebook-tags';
import {
  FACEBOOK_VIDEO_BYTES,
  FACEBOOK_VIDEO_TITLE_LIMIT,
  facebookVideoContentType,
} from '@/lib/facebook-video';
import { publishFacebook, type PublishResult } from './actions';

export interface FacebookAccountOption {
  id: string;
  label: string;
  disabled: boolean;
}

interface Preview {
  url: string;
  name: string;
  kind: 'image' | 'pdf' | 'video';
}

interface VideoMeta {
  duration?: number;
  width?: number;
  height?: number;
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
  const [videoType, setVideoType] = useState<'video' | 'reel'>('video');
  const [videoTitle, setVideoTitle] = useState('');
  const [videoAiGenerated, setVideoAiGenerated] = useState(false);
  const [videoMeta, setVideoMeta] = useState<VideoMeta | null>(null);
  const [tags, setTags] = useState<FacebookPeopleTag[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [tagName, setTagName] = useState('');
  const [tagX, setTagX] = useState('50');
  const [tagY, setTagY] = useState('50');
  const [tagError, setTagError] = useState<string | null>(null);
  const [placeId, setPlaceId] = useState('');
  const [result, setResult] = useState<PublishResult | null>(null);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (detected) setTimezone(detected);
  }, []);

  const selectedAccounts = activeAccounts.filter((account) => selected.has(account.id));
  const messageOver = content.length > MESSAGE_LIMIT;
  const linkOk = validLink(link);
  const isVideo = previews[0]?.kind === 'video';
  const linkWithMedia = Boolean(link.trim()) && previews.length > 0;
  const tagValidation = validateFacebookTagOptions({
    tags: isVideo ? [] : tags,
    placeId: isVideo ? '' : placeId,
    hasImages: previews.length > 0 && !isVideo,
  });
  const reelWarning = (() => {
    if (!isVideo || videoType !== 'reel' || !videoMeta) return null;
    if (
      videoMeta.duration !== undefined &&
      Number.isFinite(videoMeta.duration) &&
      (videoMeta.duration < 3 || videoMeta.duration > 90)
    ) {
      return `Reels must be between 3 and 90 seconds long (this video is ${Math.round(videoMeta.duration)}s). Meta may reject it.`;
    }
    if (videoMeta.width && videoMeta.height) {
      const ratio = videoMeta.width / videoMeta.height;
      if (ratio < 0.5 || ratio > 0.62) {
        return 'Reels are designed for 9:16 vertical video (for example 1080×1920). Meta may reject this aspect ratio.';
      }
    }
    return null;
  })();
  const canSubmit =
    selectedAccounts.length > 0 &&
    (content.trim().length > 0 || previews.length > 0) &&
    !messageOver &&
    linkOk &&
    !linkWithMedia &&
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
    setVideoMeta(null);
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
      if (videoRef.current) videoRef.current.value = '';
      revokePreviews(previews);
      setPreviews([{ url: '', name: pdfs[0]!.name, kind: 'pdf' }]);
      setVideoMeta(null);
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

    if (videoRef.current) videoRef.current.value = '';
    revokePreviews(previews);
    setVideoMeta(null);
    setPreviews(
      images.map((file) => ({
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
    if (input.files && input.files.length > 1) {
      rejectFiles('Attach one MP4 or MOV video per Facebook post.', input);
      return;
    }
    if (!facebookVideoContentType({ type: file.type, name: file.name })) {
      rejectFiles('Facebook accepts MP4 or MOV videos only.', input);
      return;
    }
    if (file.size > FACEBOOK_VIDEO_BYTES) {
      rejectFiles('Facebook videos must be 50 MB or smaller for this POC.', input);
      return;
    }
    if (fileRef.current) fileRef.current.value = '';
    revokePreviews(previews);
    setVideoMeta(null);
    setPreviews([
      { url: URL.createObjectURL(file), name: file.name, kind: 'video' as const },
    ]);
  }

  function addTag(): void {
    setTagError(null);
    const id = extractFacebookUserId(tagInput);
    if (!id) {
      setTagError(
        'Enter a numeric Facebook user ID or a profile URL containing the numeric ID. Usernames cannot be searched through Graph API.'
      );
      return;
    }
    if (tags.some((tag) => tag.id === id)) {
      setTagError('That person is already tagged in this post.');
      return;
    }
    if (tags.length >= FACEBOOK_MAX_TAGS) {
      setTagError(`Facebook allows up to ${FACEBOOK_MAX_TAGS} tagged people per post.`);
      return;
    }
    const x = Number(tagX);
    const y = Number(tagY);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 100 || y < 0 || y > 100) {
      setTagError('Tag position X and Y must be between 0 and 100.');
      return;
    }
    const name = tagName.trim();
    setTags((previous) => [
      ...previous,
      {
        id,
        ...(name ? { name } : {}),
        x,
        y,
        imageIndex: 0,
      },
    ]);
    setTagInput('');
    setTagName('');
    setTagX('50');
    setTagY('50');
  }

  function removeTag(id: string): void {
    setTags((previous) => previous.filter((tag) => tag.id !== id));
    setTagError(null);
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
        setVideoType('video');
        setVideoTitle('');
        setVideoAiGenerated(false);
        setVideoMeta(null);
        setTags([]);
        setPlaceId('');
        setTagInput('');
        setTagName('');
        setTagX('50');
        setTagY('50');
        setTagError(null);
        if (fileRef.current) fileRef.current.value = '';
        if (videoRef.current) videoRef.current.value = '';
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
                  Link posts cannot include image, PDF or video attachments. Leave blank for text,
                  image or video posts.
                </span>
              </div>

              <div className="pub-media" style={{ marginTop: 12 }}>
                <button type="button" className="btn sm" onClick={() => fileRef.current?.click()}>
                  {previews.length > 0
                    ? previews[0]!.kind === 'pdf'
                      ? 'Change PDF'
                      : previews[0]!.kind === 'video'
                        ? 'Add images or PDF instead'
                        : previews.length > 1
                          ? `Change images (${previews.length})`
                          : 'Change image'
                    : 'Add images or PDF'}
                </button>
                <button type="button" className="btn sm" onClick={() => videoRef.current?.click()}>
                  {isVideo ? 'Change video' : 'Add video'}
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
                  pages — or one MP4/MOV video up to 50 MB for a Page video or Reel. Attach either
                  one video OR images/PDF, not both.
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
              {!linkOk ? (
                <div className="feedback bad">Enter a valid http or https link.</div>
              ) : null}
              {linkWithMedia ? (
                <div className="feedback bad">
                  Remove the link or the attachment — Facebook link posts cannot include images,
                  PDFs or video.
                </div>
              ) : null}

              {previews.length > 0 ? (
                previews[0]!.kind === 'pdf' ? (
                  <div className="pub-pdf-preview">
                    <span className="pub-pdf-badge">PDF</span>
                    <span className="pub-pdf-name">{previews[0]!.name}</span>
                    <span className="pub-pdf-meta">Converted to up to 10 page images</span>
                  </div>
                ) : previews[0]!.kind === 'video' ? (
                  <div className="pub-video-preview">
                    <video
                      className="pub-video-player"
                      src={previews[0]!.url}
                      controls
                      muted
                      playsInline
                      onLoadedMetadata={(event) => {
                        const element = event.currentTarget;
                        setVideoMeta({
                          duration: Number.isFinite(element.duration) ? element.duration : undefined,
                          width: element.videoWidth || undefined,
                          height: element.videoHeight || undefined,
                        });
                      }}
                    />
                    <div className="pub-video-meta">
                      <span className="pub-pdf-badge">{videoType === 'reel' ? 'REEL' : 'VIDEO'}</span>
                      <span className="pub-pdf-name">{previews[0]!.name}</span>
                      <span className="pub-pdf-meta">
                        MP4/MOV · publishes as{' '}
                        {videoType === 'reel' ? 'a Facebook Reel' : 'a Facebook Page video'}
                      </span>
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

              {isVideo ? (
                <div className="pub-field" style={{ marginTop: 14 }}>
                  <span className="pub-field-label">Video format</span>
                  <div className="pub-seg" role="group" aria-label="Facebook video format">
                    <button
                      type="button"
                      aria-pressed={videoType === 'video'}
                      onClick={() => setVideoType('video')}
                    >
                      Page video
                    </button>
                    <button
                      type="button"
                      aria-pressed={videoType === 'reel'}
                      onClick={() => setVideoType('reel')}
                    >
                      Reel
                    </button>
                  </div>
                  <input type="hidden" name="facebookVideoType" value={videoType} />
                  <div className="pub-field" style={{ marginTop: 10 }}>
                    <span className="pub-field-label">Video title (optional)</span>
                    <input
                      className="field"
                      name="facebookVideoTitle"
                      value={videoTitle}
                      onChange={(event) => setVideoTitle(event.currentTarget.value)}
                      placeholder="Optional title for the video or Reel"
                      aria-label="Facebook video title"
                      maxLength={FACEBOOK_VIDEO_TITLE_LIMIT}
                    />
                  </div>
                  {videoType === 'reel' ? (
                    <label
                      className="chip neutral"
                      style={{
                        display: 'inline-flex',
                        gap: 6,
                        alignItems: 'center',
                        cursor: 'pointer',
                        marginTop: 10,
                      }}
                    >
                      <input
                        type="checkbox"
                        name="facebookAiGenerated"
                        checked={videoAiGenerated}
                        onChange={(event) => setVideoAiGenerated(event.currentTarget.checked)}
                      />
                      AI-generated video
                    </label>
                  ) : null}
                  <span className="pub-hint">
                    MP4 or MOV, 50 MB POC cap. Page video publishes to the Page feed (landscape or
                    portrait). Reels should be 9:16 vertical, 3–90 seconds, 24–60 fps; Meta limits
                    API-published Reels to 30 per 24 hours. People tags and Location are not
                    available on video posts.
                  </span>
                  {reelWarning ? (
                    <div className="feedback bad" role="alert">
                      {reelWarning}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {!isVideo ? (
                <>
              <div className="pub-field" style={{ marginTop: 14 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                  <span className="pub-field-label">Tag people (optional)</span>
                  <span className="pub-hint" style={{ margin: 0 }}>
                    {tags.length} / {FACEBOOK_MAX_TAGS}
                  </span>
                </div>
                <div className="fb-tag-add">
                  <input
                    className="field mono"
                    value={tagInput}
                    onChange={(event) => setTagInput(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        addTag();
                      }
                    }}
                    placeholder="Numeric Facebook user ID or profile URL"
                    aria-label="Facebook user ID or profile URL to tag"
                    spellCheck={false}
                  />
                  <input
                    className="field"
                    value={tagName}
                    onChange={(event) => setTagName(event.currentTarget.value)}
                    placeholder="Display name (optional)"
                    aria-label="Tag display name"
                    maxLength={80}
                  />
                  {previews.length > 0 ? (
                    <div className="fb-tag-coords">
                      <input
                        className="field"
                        inputMode="decimal"
                        value={tagX}
                        onChange={(event) => setTagX(event.currentTarget.value)}
                        placeholder="X %"
                        aria-label="Tag horizontal position percentage"
                      />
                      <input
                        className="field"
                        inputMode="decimal"
                        value={tagY}
                        onChange={(event) => setTagY(event.currentTarget.value)}
                        placeholder="Y %"
                        aria-label="Tag vertical position percentage"
                      />
                    </div>
                  ) : null}
                  <button type="button" className="btn sm" onClick={addTag}>
                    Add person
                  </button>
                </div>
                {tags.length > 0 ? (
                  <div className="fb-tag-list">
                    {tags.map((tag) => (
                      <span className="fb-tag-chip" key={tag.id}>
                        <b>{tag.name ?? tag.id}</b>
                        {tag.name ? <span className="mono">{tag.id}</span> : null}
                        {previews.length > 0 ? (
                          <span className="fb-tag-position">
                            {tag.x ?? 50}% · {tag.y ?? 50}%
                          </span>
                        ) : null}
                        <button
                          type="button"
                          className="fb-tag-remove"
                          aria-label={`Remove tag for ${tag.name ?? tag.id}`}
                          onClick={() => removeTag(tag.id)}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}
                {tagError ? (
                  <div className="feedback bad" role="alert" aria-live="polite">
                    {tagError}
                  </div>
                ) : null}
                {tags.length > 0 && previews.length === 0 && !placeId.trim() ? (
                  <div className="feedback bad fb-tag-requirement" role="alert" aria-live="polite">
                    <span>
                      People tags on text/link posts need a numeric Location / Place Page ID. Attach
                      a photo or PDF, add a Place ID, or remove the tags to publish without them.
                    </span>
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => {
                        setTags([]);
                        setTagError(null);
                      }}
                    >
                      Remove tags
                    </button>
                  </div>
                ) : null}
                <span className="pub-hint">
                  Graph API needs numeric Facebook user IDs; names cannot be searched or resolved
                  automatically. Tagged people may need to confirm under Tag Review. If Meta rejects
                  a tag, the post still publishes without that tag and Publish history shows a
                  warning. Photo tags are attempted on the first image; a text/link post with tags
                  also needs a Location / Place ID.
                </span>
              </div>

              <div className="pub-field" style={{ marginTop: 12 }}>
                <span className="pub-field-label">
                  Location / Place ID{' '}
                  {tags.length > 0 && previews.length === 0 ? '(required for tags)' : '(optional)'}
                </span>
                <input
                  className="field mono"
                  name="placeId"
                  value={placeId}
                  onChange={(event) => setPlaceId(event.currentTarget.value)}
                  placeholder="Numeric Facebook Place / Location Page ID"
                  aria-label="Facebook Place or Location Page ID"
                  spellCheck={false}
                />
                <span className="pub-hint">
                  Optional location Page ID for the post. Meta requires it when people are tagged
                  in a post without photos.
                </span>
              </div>

              <input
                type="hidden"
                name="facebookTags"
                value={
                  tags.length
                    ? JSON.stringify(
                        tags.map((tag) => ({
                          id: tag.id,
                          ...(tag.name ? { name: tag.name } : {}),
                          x: tag.x ?? 50,
                          y: tag.y ?? 50,
                          imageIndex: tag.imageIndex ?? 0,
                        }))
                      )
                    : ''
                }
              />
              {!tagValidation.ok ? (
                <div className="feedback bad">{tagValidation.error}</div>
              ) : null}
                </>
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
                      ? isVideo
                        ? videoType === 'reel'
                          ? 'Schedule Facebook Reel'
                          : 'Schedule Facebook video'
                        : 'Schedule Facebook post'
                      : mode === 'draft'
                        ? 'Save Facebook draft'
                        : isVideo
                          ? videoType === 'reel'
                            ? 'Publish Facebook Reel'
                            : 'Publish Facebook video'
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
                    ? isVideo
                      ? 'Add a description to go with this video.'
                      : 'Add a message to go with this post.'
                    : 'Your post message will appear here.')}
              </p>

              {linkOk && link.trim() && previews.length === 0 ? (
                <div className="fb-preview-link">
                  <span className="fb-preview-domain">{previewLinkDomain || 'Link'}</span>
                  <span className="fb-preview-url">{link.trim()}</span>
                </div>
              ) : null}

              {previews.length > 0 ? (
                isVideo ? (
                  <div className={`fb-video-preview${videoType === 'reel' ? ' reel' : ''}`}>
                    <video
                      src={previews[0]!.url}
                      controls
                      muted
                      playsInline
                      onLoadedMetadata={(event) => {
                        const element = event.currentTarget;
                        setVideoMeta({
                          duration: Number.isFinite(element.duration) ? element.duration : undefined,
                          width: element.videoWidth || undefined,
                          height: element.videoHeight || undefined,
                        });
                      }}
                    />
                    <span className="fb-video-badge">
                      {videoType === 'reel' ? 'Reel' : 'Video post'}
                    </span>
                  </div>
                ) : previews[0]!.kind === 'pdf' ? (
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

              {isVideo && videoTitle.trim() ? (
                <div className="fb-preview-video-title">{videoTitle.trim()}</div>
              ) : null}

              {!isVideo && tags.length > 0 ? (
                <div className="fb-preview-tags">
                  <span className="fb-preview-tags-label">Tagged</span>
                  {tags.map((tag) => (
                    <span className="fb-preview-tag" key={tag.id}>
                      {tag.name ?? tag.id}
                    </span>
                  ))}
                </div>
              ) : null}
              {!isVideo && placeId.trim() ? (
                <div className="fb-preview-place">Location / Place ID {placeId.trim()}</div>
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
              <span className="v">Text · Link · Images · PDF · Video/Reel</span>
            </div>
            <div className="details-row">
              <span className="k">Video</span>
              <span className="v">MP4/MOV · 50 MB POC cap</span>
            </div>
            <div className="details-row">
              <span className="k">Reels</span>
              <span className="v">9:16 · 3–90s · 30 per 24h</span>
            </div>
            <div className="details-row">
              <span className="k">Tag people</span>
              <span className="v">Up to {FACEBOOK_MAX_TAGS} numeric user IDs</span>
            </div>
            <div className="details-row">
              <span className="k">Location</span>
              <span className="v">Place ID required for text/link tags</span>
            </div>
            <div className="details-row">
              <span className="k">Destination</span>
              <span className="v">Authorised Facebook Page only</span>
            </div>
            <div className="details-row">
              <span className="k">Scheduling</span>
              <span className="v">Relay scheduler</span>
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
