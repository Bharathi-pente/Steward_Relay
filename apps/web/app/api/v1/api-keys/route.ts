import { NextRequest } from 'next/server';
import { createApiKey, listApiKeys, revokeApiKey } from '@relay/core';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handler(async (_request, scope) => listApiKeys(scope.tenantId), 'accounts');

/**
 * The plaintext is returned exactly once, here. It is stored hashed and can
 * never be retrieved again.
 */
export const POST = handler(
  async (request: NextRequest, scope) => {
    const body = (await request.json()) as {
      name?: string;
      scope?: 'tenant' | 'profiles';
      profileIds?: string[];
      permission?: 'read' | 'write';
      disabledGroups?: string[];
      expiresInDays?: number;
    };

    if (!body.name) {
      throw Object.assign(new Error('name is required.'), { status: 400, code: 'validation' });
    }

    return createApiKey({
      tenantId: scope.tenantId,
      name: body.name,
      scope: body.scope ?? 'tenant',
      profileIds: body.profileIds,
      permission: body.permission,
      disabledGroups: body.disabledGroups,
      expiresInDays: body.expiresInDays,
    });
  },
  'accounts',
  { write: true }
);

export async function DELETE(
  request: NextRequest
): Promise<Response> {
  return handler(async (req, scope) => {
    const id = req.nextUrl.searchParams.get('id');
    if (!id) {
      throw Object.assign(new Error('id is required.'), { status: 400, code: 'validation' });
    }
    const revoked = await revokeApiKey(scope.tenantId, id);
    return { revoked };
  }, 'accounts', { write: true })(request);
}
