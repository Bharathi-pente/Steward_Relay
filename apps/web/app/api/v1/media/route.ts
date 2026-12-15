import { NextRequest } from 'next/server';
import { storeUpload, storeVideoUpload } from '@relay/core';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Upload one image for a post. The bytes are stored server-side and the caller
 * receives an asset id to reference from `POST /api/v1/posts`.
 *
 * This is the same path the UI uses through a server action; external callers
 * (the POC) use this bearer-authenticated route.
 */
export const POST = handler(
  async (request: NextRequest, scope) => {
    const form = await request.formData();
    const file = form.get('file');

    if (!(file instanceof File) || file.size === 0) {
      throw Object.assign(new Error('A file is required.'), { status: 400, code: 'validation' });
    }

    const profileId = form.get('profileId');
    const contentType = file.type || 'application/octet-stream';
    const bytes = Buffer.from(await file.arrayBuffer());

    const asset = contentType.toLowerCase().startsWith('video/')
      ? await storeVideoUpload({
          tenantId: scope.tenantId,
          profileId: typeof profileId === 'string' ? profileId : null,
          filename: file.name,
          contentType,
          bytes,
        })
      : await storeUpload({
          tenantId: scope.tenantId,
          profileId: typeof profileId === 'string' ? profileId : null,
          filename: file.name,
          contentType,
          bytes,
        });

    return {
      id: asset.id,
      kind: asset.kind,
      contentType: asset.contentType,
      bytes: asset.bytes,
      url: asset.publicUrl,
    };
  },
  'publishing',
  { write: true, successStatus: 201 }
);
