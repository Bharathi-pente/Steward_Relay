import { NextRequest } from 'next/server';
import { getAsset, readAssetBytes } from '@relay/core';
import { requireSession } from '@/lib/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Serve an uploaded image to the signed-in tenant for previews and thumbnails.
 * The asset id is tenant-checked before any bytes are read.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;

  const session = await requireSession();
  const asset = await getAsset(session.scope, id).catch(() => null);
  if (!asset) return new Response('Not found', { status: 404 });

  const bytes = await readAssetBytes(id);
  if (!bytes) return new Response('Not found', { status: 404 });

  return new Response(new Uint8Array(bytes), {
    headers: {
      'content-type': asset.contentType,
      'cache-control': 'private, max-age=300',
    },
  });
}
