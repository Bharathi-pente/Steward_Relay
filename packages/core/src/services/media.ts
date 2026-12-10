import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, row, rows } from '../db/client';
import type { Scope } from './scope';
import { NotFoundError } from './profiles';

/**
 * Media metadata. Bytes live in the object store; this row is the promotion
 * state machine: temp for 7 days, durable once a post references it.
 *
 * One upload is reused across every target, so a video goes to four platforms
 * with one transfer.
 */

const TEMP_TTL_DAYS = 7;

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

export function kindFromContentType(contentType: string): MediaAsset['kind'] {
  const value = contentType.toLowerCase();
  if (value === 'image/gif') return 'gif';
  if (value.startsWith('image/')) return 'image';
  if (value.startsWith('video/')) return 'video';
  return 'document';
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
