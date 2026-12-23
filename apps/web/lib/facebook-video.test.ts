import { describe, expect, it } from 'vitest';
import {
  FACEBOOK_VIDEO_TITLE_LIMIT,
  facebookVideoContentType,
  validateFacebookVideoOptions,
} from './facebook-video';

describe('facebook video helpers', () => {
  it('normalizes MP4 and MOV MIME types and extensions', () => {
    expect(facebookVideoContentType({ type: 'video/mp4' })).toBe('video/mp4');
    expect(facebookVideoContentType({ type: 'video/quicktime' })).toBe('video/quicktime');
    expect(facebookVideoContentType({ type: '', name: 'CLIP.MOV' })).toBe('video/quicktime');
    expect(facebookVideoContentType({ type: '', name: 'clip.mp4' })).toBe('video/mp4');
    expect(facebookVideoContentType({ type: 'video/webm', name: 'clip.webm' })).toBeNull();
    expect(facebookVideoContentType({ type: 'video/mp4', name: 'clip.webm' })).toBe('video/mp4');
  });

  it('defaults to Page video and validates title/type/AI flag', () => {
    expect(validateFacebookVideoOptions(undefined)).toEqual({
      ok: true,
      value: { videoType: 'video' },
    });
    expect(
      validateFacebookVideoOptions({
        videoType: 'reel',
        title: '  Launch reel  ',
        isAiGenerated: true,
      })
    ).toEqual({
      ok: true,
      value: { videoType: 'reel', title: 'Launch reel', isAiGenerated: true },
    });
    expect(validateFacebookVideoOptions({ videoType: 'story' }).ok).toBe(false);
    expect(
      validateFacebookVideoOptions({ title: 'x'.repeat(FACEBOOK_VIDEO_TITLE_LIMIT + 1) }).ok
    ).toBe(false);
    expect(validateFacebookVideoOptions({ isAiGenerated: 'yes' }).ok).toBe(false);
  });
});
