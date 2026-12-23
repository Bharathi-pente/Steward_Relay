import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, row, rows } from '../db/client';
import { config } from '../config';
import type { Scope } from './scope';
import { NotFoundError } from './profiles';

/**
 * Media metadata. Bytes live in the object store; this row is the promotion
 * state machine: temp for 7 days, durable once a post references it.
 *
 * One upload is reused across every target, so a video goes to four platforms
 * with one transfer.
 *
 * The POC keeps the bytes in `media_blobs` (Postgres) rather than S3: no extra
 * service to run, and the worker can pass them straight to an adapter. The
 * adapter contract takes bytes, not a URL, so this is the simplest honest
 * implementation. `storage_key`/`public_url` already anticipate the S3 move.
 */

const TEMP_TTL_DAYS = 7;

/**
 * Global image upload cap. Platforms enforce tighter limits in their adapters
 * (LinkedIn 8 MB, Bluesky 2 MB, Telegram/Discord 10 MB, Slack 20 MB).
 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_CONTENT_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif']);

/**
 * YouTube video cap for the POC. The bytes live in Postgres with images; this
 * is deliberately small and is the first thing to move to object storage.
 */
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const VIDEO_CONTENT_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/webm']);

/** LinkedIn PDF document carousel: 50 MB POC cap (LinkedIn allows up to 100 MB / 300 pages). */
export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
const DOCUMENT_CONTENT_TYPES = new Set(['application/pdf']);

export interface MediaAsset {
  id: string;
  tenantId: string;
  kind: 'image' | 'video' | 'gif' | 'document';
  contentType: string;
  bytes: number;
  publicUrl: string | null;
  storageKey: string;
  status: 'temp' | 'durable' | 'deleted';
}

/** A media row resolved for the worker: metadata plus the bytes to upload. */
export interface PostMediaAsset {
  assetId: string;
  kind: MediaAsset['kind'];
  contentType: string;
  bytes: Buffer;
  publicUrl: string | null;
}

export function isSupportedImage(contentType: string): boolean {
  return IMAGE_CONTENT_TYPES.has(contentType.toLowerCase());
}

export function isSupportedVideo(contentType: string): boolean {
  return VIDEO_CONTENT_TYPES.has(contentType.toLowerCase());
}

export function isSupportedDocument(contentType: string): boolean {
  return DOCUMENT_CONTENT_TYPES.has(contentType.toLowerCase());
}

export function kindFromContentType(contentType: string): MediaAsset['kind'] {
  const value = contentType.toLowerCase();
  if (value === 'image/gif') return 'gif';
  if (value.startsWith('image/')) return 'image';
  if (value.startsWith('video/')) return 'video';
  return 'document';
}

function invalid(message: string): Error {
  return Object.assign(new Error(message), { status: 400, code: 'validation' });
}

export async function recordUpload(input: {
  tenantId: string;
  profileId?: string | null;
  filename: string;
  contentType: string;
  bytes: number;
  checksum: string;
  storageKey: string;
  publicUrl: string;
}): Promise<MediaAsset> {
  const kind = kindFromContentType(input.contentType);

  const result = await db.execute(sql`
    INSERT INTO media_assets
      (tenant_id, profile_id, kind, content_type, bytes, checksum, storage_key,
       public_url, status, expires_at)
    VALUES (${input.tenantId}, ${input.profileId ?? null}, ${kind}, ${input.contentType},
            ${input.bytes}, ${input.checksum}, ${input.storageKey}, ${input.publicUrl},
            'temp', now() + interval '${sql.raw(String(TEMP_TTL_DAYS))} days')
    RETURNING id, tenant_id, kind, content_type, bytes, public_url, storage_key, status
  `);

  return toAsset(row<Record<string, unknown>>(result));
}

/**
 * Store an uploaded image and its bytes. Validates type and size here so both
 * the UI and the API share one rule.
 */
export async function storeUpload(input: {
  tenantId: string;
  profileId?: string | null;
  filename: string;
  contentType: string;
  bytes: Buffer;
}): Promise<MediaAsset> {
  const contentType = input.contentType.toLowerCase();
  if (!IMAGE_CONTENT_TYPES.has(contentType)) {
    throw invalid('Only JPEG, PNG or GIF images are supported.');
  }
  if (input.bytes.length === 0) {
    throw invalid('The file is empty.');
  }
  if (input.bytes.length > MAX_IMAGE_BYTES) {
    throw invalid('Images must be 20 MB or smaller.');
  }

  const asset = await recordUpload({
    tenantId: input.tenantId,
    profileId: input.profileId ?? null,
    filename: input.filename,
    contentType,
    bytes: input.bytes.length,
    checksum: checksum(input.bytes),
    storageKey: 'db:pending',
    publicUrl: '',
  });

  const storageKey = `db:${asset.id}`;
  const publicUrl = `/api/media/${asset.id}`;

  await db.execute(sql`
    INSERT INTO media_blobs (asset_id, data) VALUES (${asset.id}, ${input.bytes})
    ON CONFLICT (asset_id) DO UPDATE SET data = EXCLUDED.data
  `);
  await db.execute(sql`
    UPDATE media_assets SET storage_key = ${storageKey}, public_url = ${publicUrl}
    WHERE id = ${asset.id}
  `);

  return { ...asset, storageKey, publicUrl };
}

/**
 * Store a video for the YouTube publisher. The 50 MB POC cap keeps Postgres and
 * worker memory bounded; the adapter still streams it to YouTube in 8 MiB
 * resumable chunks.
 */
export async function storeVideoUpload(input: {
  tenantId: string;
  profileId?: string | null;
  filename: string;
  contentType: string;
  bytes: Buffer;
}): Promise<MediaAsset> {
  const contentType = input.contentType.toLowerCase();
  if (!VIDEO_CONTENT_TYPES.has(contentType)) {
    throw invalid('Only MP4, MOV or WebM videos are supported.');
  }
  if (input.bytes.length === 0) {
    throw invalid('The video is empty.');
  }
  if (input.bytes.length > MAX_VIDEO_BYTES) {
    throw invalid('Videos must be 50 MB or smaller for this POC.');
  }

  const asset = await recordUpload({
    tenantId: input.tenantId,
    profileId: input.profileId ?? null,
    filename: input.filename,
    contentType,
    bytes: input.bytes.length,
    checksum: checksum(input.bytes),
    storageKey: 'db:pending',
    publicUrl: '',
  });

  const storageKey = `db:${asset.id}`;
  const publicUrl = `/api/media/${asset.id}`;

  await db.execute(sql`
    INSERT INTO media_blobs (asset_id, data) VALUES (${asset.id}, ${input.bytes})
    ON CONFLICT (asset_id) DO UPDATE SET data = EXCLUDED.data
  `);
  await db.execute(sql`
    UPDATE media_assets SET storage_key = ${storageKey}, public_url = ${publicUrl}
    WHERE id = ${asset.id}
  `);

  return { ...asset, storageKey, publicUrl };
}

/** Store a LinkedIn PDF document carousel in the same media storage. */
export async function storeDocumentUpload(input: {
  tenantId: string;
  profileId?: string | null;
  filename: string;
  contentType: string;
  bytes: Buffer;
}): Promise<MediaAsset> {
  const contentType = input.contentType.toLowerCase();
  if (!DOCUMENT_CONTENT_TYPES.has(contentType)) {
    throw invalid('Only PDF documents are supported for LinkedIn carousels.');
  }
  if (input.bytes.length === 0) throw invalid('The PDF is empty.');
  if (input.bytes.length > MAX_DOCUMENT_BYTES) {
    throw invalid('PDF carousels must be 50 MB or smaller for this POC.');
  }

  const asset = await recordUpload({
    tenantId: input.tenantId,
    profileId: input.profileId ?? null,
    filename: input.filename,
    contentType,
    bytes: input.bytes.length,
    checksum: checksum(input.bytes),
    storageKey: 'db:pending',
    publicUrl: '',
  });

  const storageKey = `db:${asset.id}`;
  const publicUrl = `/api/media/${asset.id}`;
  await db.execute(sql`
    INSERT INTO media_blobs (asset_id, data) VALUES (${asset.id}, ${input.bytes})
    ON CONFLICT (asset_id) DO UPDATE SET data = EXCLUDED.data
  `);
  await db.execute(sql`
    UPDATE media_assets SET storage_key = ${storageKey}, public_url = ${publicUrl}
    WHERE id = ${asset.id}
  `);

  return { ...asset, storageKey, publicUrl };
}

/** Derive the media URL signing key; explicit env wins, AUTH_SECRET fallback. */
function mediaPublicSecret(): string {
  const explicit = config.MEDIA_PUBLIC_SECRET?.trim();
  if (explicit) return explicit;
  return crypto
    .createHmac('sha256', config.AUTH_SECRET)
    .update('relay-media-public-v1')
    .digest('hex');
}

/** Create a short-lived signed URL for providers that fetch media server-side. */
export function signedMediaPublicUrl(assetId: string, ttlSeconds = 900): string {
  const expires = Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSeconds));
  const signature = crypto
    .createHmac('sha256', mediaPublicSecret())
    .update(`${assetId}.${expires}`)
    .digest('hex');
  const base = config.APP_URL.replace(/\/+$/, '');
  return `${base}/api/media/public/${encodeURIComponent(assetId)}?expires=${expires}&signature=${signature}`;
}

/** Constant-time verification of a signed public media URL. */
export function verifyMediaPublicSignature(
  assetId: string,
  expiresRaw: string | null | undefined,
  signature: string | null | undefined
): boolean {
  if (!expiresRaw || !signature || !/^\d+$/.test(expiresRaw)) return false;
  const expires = Number(expiresRaw);
  if (!Number.isFinite(expires) || expires < Math.floor(Date.now() / 1000)) return false;
  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = crypto
    .createHmac('sha256', mediaPublicSecret())
    .update(`${assetId}.${expires}`)
    .digest();
  const provided = Buffer.from(signature, 'hex');
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

/** Read bytes for a signed public media request (no tenant session involved). */
export async function readPublicAsset(
  assetId: string
): Promise<{ bytes: Buffer; contentType: string } | null> {
  const result = await db.execute(sql`
    SELECT ma.content_type, mb.data
    FROM media_assets ma
    JOIN media_blobs mb ON mb.asset_id = ma.id
    WHERE ma.id = ${assetId} AND ma.status <> 'deleted'
    LIMIT 1
  `);
  const found = rows<{ content_type: string; data: Buffer }>(result)[0];
  if (!found || !found.data) return null;
  return { bytes: Buffer.from(found.data), contentType: found.content_type };
}

export async function readAssetBytes(assetId: string): Promise<Buffer | null> {
  const result = await db.execute(sql`
    SELECT data FROM media_blobs WHERE asset_id = ${assetId} LIMIT 1
  `);
  const found = rows<{ data: Buffer }>(result)[0];
  return found ? Buffer.from(found.data) : null;
}

function toAsset(r: Record<string, unknown>): MediaAsset {
  return {
    id: String(r.id),
    tenantId: String(r.tenant_id),
    kind: r.kind as MediaAsset['kind'],
    contentType: String(r.content_type),
    bytes: Number(r.bytes),
    publicUrl: (r.public_url as string | null) ?? null,
    storageKey: String(r.storage_key),
    status: r.status as MediaAsset['status'],
  };
}

export async function getAsset(scope: Scope, assetId: string): Promise<MediaAsset> {
  const result = await db.execute(sql`
    SELECT id, tenant_id, kind, content_type, bytes, public_url, storage_key, status
    FROM media_assets
    WHERE id = ${assetId} AND tenant_id = ${scope.tenantId}
    LIMIT 1
  `);

  const found = row<Record<string, unknown>>(result);
  if (!found) throw new NotFoundError('Media asset not found.');
  return toAsset(found);
}

/** Every id must belong to the tenant; a missing one fails before any insert. */
export async function assertMediaOwned(scope: Scope, assetIds: string[]): Promise<void> {
  for (const id of assetIds) {
    await getAsset(scope, id);
  }
}

/**
 * Durability only for media actually posted. Done in the transaction that
 * creates the post.
 */
export async function promoteAsset(scope: Scope, assetId: string): Promise<void> {
  await db.execute(sql`
    UPDATE media_assets
    SET status = 'durable', promoted_at = now(), expires_at = NULL
    WHERE id = ${assetId} AND tenant_id = ${scope.tenantId} AND status = 'temp'
  `);
}

export async function promoteAssets(scope: Scope, assetIds: string[]): Promise<void> {
  for (const id of assetIds) {
    await promoteAsset(scope, id);
  }
}

/** The worker's read: the image bytes for a post, in order. */
export async function listPostMedia(postId: string): Promise<PostMediaAsset[]> {
  const result = await db.execute(sql`
    SELECT pm.asset_id, ma.kind, ma.content_type, ma.public_url, mb.data
    FROM post_media pm
    JOIN media_assets ma ON ma.id = pm.asset_id
    LEFT JOIN media_blobs mb ON mb.asset_id = pm.asset_id
    WHERE pm.post_id = ${postId}
    ORDER BY pm.position
  `);

  return rows<{
    asset_id: string;
    kind: MediaAsset['kind'];
    content_type: string;
    public_url: string | null;
    data: Buffer | null;
  }>(result).map((r) => ({
    assetId: r.asset_id,
    kind: r.kind,
    contentType: r.content_type,
    publicUrl: r.public_url,
    bytes: r.data ? Buffer.from(r.data) : Buffer.alloc(0),
  }));
}

/** The prune job's only read. */
export async function pruneExpired(limit = 100): Promise<number> {
  const result = await db.execute(sql`
    UPDATE media_assets
    SET status = 'deleted'
    WHERE status = 'temp' AND expires_at IS NOT NULL AND expires_at <= now()
    RETURNING id
  `);
  return rows<unknown>(result).length;
}

export function checksum(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export async function listMedia(scope: Scope, limit = 50): Promise<MediaAsset[]> {
  const result = await db.execute(sql`
    SELECT id, tenant_id, kind, content_type, bytes, public_url, storage_key, status
    FROM media_assets
    WHERE tenant_id = ${scope.tenantId} AND status <> 'deleted'
    ORDER BY created_at DESC
    LIMIT ${limit}
  `);
  return rows<Record<string, unknown>>(result).map(toAsset);
}
