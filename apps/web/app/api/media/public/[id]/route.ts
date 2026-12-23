import { NextRequest } from 'next/server';
import { readPublicAsset, verifyMediaPublicSignature } from '@relay/core';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Signed public media fetch for Meta services (Instagram publishing).
 *
 * No session cookie is involved; the short-lived HMAC signature is the
 * capability. Any missing, expired or tampered signature fails closed.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;
  const expires = request.nextUrl.searchParams.get('expires');
  const signature = request.nextUrl.searchParams.get('signature');

  if (!verifyMediaPublicSignature(id, expires, signature)) {
    return new Response('Forbidden', { status: 403 });
  }

  const asset = await readPublicAsset(id);
  if (!asset) return new Response('Not found', { status: 404 });

  return new Response(new Uint8Array(asset.bytes), {
    headers: {
      'content-type': asset.contentType,
      'content-length': String(asset.bytes.length),
      'cache-control': 'public, max-age=300',
    },
  });
}
