export interface FacebookPeopleTag {
  id: string;
  name?: string;
  x?: number;
  y?: number;
  imageIndex?: number;
}

export interface FacebookTagValidationResult {
  ok: boolean;
  tags: FacebookPeopleTag[];
  placeId: string | null;
  error?: string;
}

export const FACEBOOK_MAX_TAGS = 10;
const FACEBOOK_ID_PATTERN = /^\d{5,25}$/;
const MAX_NAME_LENGTH = 80;

/** Extract a numeric Facebook user ID from a raw ID or a numeric profile URL. */
export function extractFacebookUserId(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (FACEBOOK_ID_PATTERN.test(value)) return value;

  try {
    const url = new URL(value.startsWith('http') ? value : `https://${value}`);
    if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
    const queryId = url.searchParams.get('id');
    if (queryId && FACEBOOK_ID_PATTERN.test(queryId)) return queryId;
    const segments = url.pathname.split('/').filter(Boolean);
    for (const segment of segments) {
      if (FACEBOOK_ID_PATTERN.test(segment)) return segment;
    }
  } catch {
    return null;
  }
  return null;
}

export function normalizeFacebookTags(input: unknown): {
  ok: boolean;
  tags: FacebookPeopleTag[];
  error?: string;
} {
  let raw: unknown = input;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return { ok: true, tags: [] };
    try {
      raw = JSON.parse(text);
    } catch {
      return { ok: false, tags: [], error: 'Tag people data is invalid. Remove tags and add them again.' };
    }
  }
  if (raw === undefined || raw === null) return { ok: true, tags: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, tags: [], error: 'Tag people must be a list of Facebook user IDs.' };
  }

  const tags: FacebookPeopleTag[] = [];
  const seen = new Set<string>();

  for (const entry of raw) {
    let id: string | null = null;
    let name: string | undefined;
    let x = 50;
    let y = 50;
    let imageIndex: number | undefined;

    if (typeof entry === 'string') {
      id = extractFacebookUserId(entry);
    } else if (entry && typeof entry === 'object') {
      const item = entry as Record<string, unknown>;
      id = extractFacebookUserId(String(item.id ?? item.tag ?? item.value ?? ''));
      if (item.name !== undefined && item.name !== null) {
        const value = String(item.name).trim();
        if (value.length > MAX_NAME_LENGTH) {
          return {
            ok: false,
            tags: [],
            error: `Tag name must be ${MAX_NAME_LENGTH} characters or fewer.`,
          };
        }
        if (value) name = value;
      }
      if (item.x !== undefined && item.x !== null && item.x !== '') {
        x = Number(item.x);
      }
      if (item.y !== undefined && item.y !== null && item.y !== '') {
        y = Number(item.y);
      }
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 100 || y < 0 || y > 100) {
        return {
          ok: false,
          tags: [],
          error: 'Tag position coordinates must be between 0 and 100.',
        };
      }
      if (item.imageIndex !== undefined && item.imageIndex !== null && item.imageIndex !== '') {
        imageIndex = Number(item.imageIndex);
        if (!Number.isInteger(imageIndex) || imageIndex < 0 || imageIndex > 9) {
          return { ok: false, tags: [], error: 'Tag image position is invalid.' };
        }
      }
    }

    if (!id) {
      return {
        ok: false,
        tags: [],
        error:
          'Enter a numeric Facebook user ID (or a profile URL containing the numeric ID). Usernames cannot be searched through Graph API.',
      };
    }
    if (seen.has(id)) continue;
    seen.add(id);
    tags.push({
      id,
      ...(name ? { name } : {}),
      x,
      y,
      ...(imageIndex !== undefined ? { imageIndex } : {}),
    });
    if (tags.length > FACEBOOK_MAX_TAGS) {
      return {
        ok: false,
        tags: [],
        error: `Facebook allows up to ${FACEBOOK_MAX_TAGS} tagged people per post in Relay.`,
      };
    }
  }

  return { ok: true, tags };
}

export function validateFacebookTagOptions(input: {
  tags?: unknown;
  placeId?: unknown;
  hasImages: boolean;
}): FacebookTagValidationResult {
  const normalized = normalizeFacebookTags(input.tags);
  if (!normalized.ok) {
    return { ok: false, tags: [], placeId: null, error: normalized.error };
  }

  const placeRaw = input.placeId === undefined || input.placeId === null ? '' : String(input.placeId).trim();
  let placeId: string | null = null;
  if (placeRaw) {
    if (!FACEBOOK_ID_PATTERN.test(placeRaw)) {
      return {
        ok: false,
        tags: [],
        placeId: null,
        error:
          'Enter a valid numeric Facebook Place / Location Page ID, or leave the location field blank.',
      };
    }
    placeId = placeRaw;
  }

  if (normalized.tags.length > 0 && !input.hasImages && !placeId) {
    return {
      ok: false,
      tags: [],
      placeId: null,
      error:
        'Facebook requires a Location / Place Page ID when tagging people in a text or link post. Add a Place ID or attach an image.',
    };
  }

  return { ok: true, tags: normalized.tags, placeId };
}
