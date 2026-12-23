export const FACEBOOK_VIDEO_BYTES = 50 * 1024 * 1024;
export const FACEBOOK_VIDEO_TITLE_LIMIT = 255;

export type FacebookVideoType = 'video' | 'reel';

export interface FacebookVideoOptions {
  videoType: FacebookVideoType;
  title?: string;
  isAiGenerated?: boolean;
}

/** Normalize the browser MIME type, falling back to .mp4/.mov filenames. */
export function facebookVideoContentType(input: {
  type?: string | null;
  name?: string | null;
}): 'video/mp4' | 'video/quicktime' | null {
  const type = (input.type ?? '').toLowerCase().trim();
  if (type === 'video/mp4') return 'video/mp4';
  if (type === 'video/quicktime' || type === 'video/mov') return 'video/quicktime';
  const name = (input.name ?? '').toLowerCase().trim();
  if (name.endsWith('.mp4')) return 'video/mp4';
  if (name.endsWith('.mov')) return 'video/quicktime';
  return null;
}

export function validateFacebookVideoOptions(
  options: Record<string, unknown> | undefined
): { ok: boolean; error?: string; value: FacebookVideoOptions } {
  const fallback: FacebookVideoOptions = { videoType: 'video' };
  const rawType =
    options?.videoType === undefined || options?.videoType === null
      ? ''
      : String(options.videoType).trim().toLowerCase();
  const videoType = rawType || 'video';
  if (videoType !== 'video' && videoType !== 'reel') {
    return {
      ok: false,
      error: 'Choose Page video or Reel for Facebook video posts.',
      value: fallback,
    };
  }

  const title =
    options?.title === undefined || options?.title === null ? '' : String(options.title).trim();
  if ([...title].length > FACEBOOK_VIDEO_TITLE_LIMIT) {
    return {
      ok: false,
      error: `Facebook video titles must be ${FACEBOOK_VIDEO_TITLE_LIMIT} characters or fewer.`,
      value: fallback,
    };
  }

  if (
    options?.isAiGenerated !== undefined &&
    options?.isAiGenerated !== null &&
    typeof options.isAiGenerated !== 'boolean'
  ) {
    return {
      ok: false,
      error: 'The AI-generated option must be true or false.',
      value: fallback,
    };
  }

  return {
    ok: true,
    value: {
      videoType,
      ...(title ? { title } : {}),
      ...(options?.isAiGenerated === true ? { isAiGenerated: true } : {}),
    },
  };
}
