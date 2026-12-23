import { describe, expect, it } from 'vitest';
import {
  extractFacebookUserId,
  normalizeFacebookTags,
  validateFacebookTagOptions,
} from './facebook-tags';

describe('facebook tag validation', () => {
  it('accepts numeric IDs and numeric profile URLs', () => {
    expect(extractFacebookUserId('123456789012345')).toBe('123456789012345');
    expect(extractFacebookUserId('https://www.facebook.com/123456789012345')).toBe(
      '123456789012345'
    );
    expect(extractFacebookUserId('https://www.facebook.com/profile.php?id=123456789012345')).toBe(
      '123456789012345'
    );
    expect(extractFacebookUserId('https://www.facebook.com/some.username')).toBeNull();
  });

  it('normalizes tags, defaults coordinates and removes duplicates', () => {
    const result = normalizeFacebookTags([
      { id: '123456789012345', name: 'Alice' },
      { id: '123456789012345', name: 'Duplicate' },
      '234567890123456',
    ]);
    expect(result.ok).toBe(true);
    expect(result.tags).toEqual([
      { id: '123456789012345', name: 'Alice', x: 50, y: 50 },
      { id: '234567890123456', x: 50, y: 50 },
    ]);
  });

  it('rejects usernames, invalid coordinates and more than 10 tags', () => {
    expect(normalizeFacebookTags([{ id: 'some.username' }]).ok).toBe(false);
    expect(normalizeFacebookTags([{ id: '123456789', x: 120 }]).ok).toBe(false);
    const eleven = Array.from({ length: 11 }, (_, index) => ({
      id: String(100000000000000 + index),
    }));
    expect(normalizeFacebookTags(eleven).ok).toBe(false);
  });

  it('requires a numeric Place ID for tags without images', () => {
    const missing = validateFacebookTagOptions({
      tags: [{ id: '123456789012345' }],
      hasImages: false,
      placeId: '',
    });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain('Place Page ID');

    const badPlace = validateFacebookTagOptions({
      tags: [{ id: '123456789012345' }],
      hasImages: false,
      placeId: 'not-a-place',
    });
    expect(badPlace.ok).toBe(false);

    const valid = validateFacebookTagOptions({
      tags: [{ id: '123456789012345' }],
      hasImages: false,
      placeId: '987654321012345',
    });
    expect(valid).toMatchObject({ ok: true, placeId: '987654321012345' });
  });

  it('allows photo tags without a Place ID and place alone', () => {
    expect(
      validateFacebookTagOptions({
        tags: [{ id: '123456789012345' }],
        hasImages: true,
        placeId: '',
      }).ok
    ).toBe(true);
    expect(validateFacebookTagOptions({ hasImages: false, placeId: '987654321012345' }).ok).toBe(
      true
    );
  });
});
