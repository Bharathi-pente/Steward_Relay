import { NextRequest } from 'next/server';
import { createProfile, findProfileByExternalId, listProfiles } from '@relay/core';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Create is idempotent by externalId, which is what makes a signup retry safe. */
export const POST = handler(
  async (request: NextRequest, scope) => {
    const body = (await request.json()) as {
      externalId?: string;
      name?: string;
      timezone?: string;
    };

    if (!body.externalId || !body.name) {
      throw Object.assign(new Error('externalId and name are required.'), {
        status: 400,
        code: 'validation',
      });
    }

    const result = await createProfile({
      tenantId: scope.tenantId,
      externalId: body.externalId,
      name: body.name,
      timezone: body.timezone,
    });

    // A retried signup is a conflict that names the existing profile, so the
    // caller can carry on with it instead of failing.
    if (!result.created) {
      throw Object.assign(new Error('A profile with this externalId already exists.'), {
        status: 409,
        code: 'profile_external_id_conflict',
        details: { existingProfileId: result.profile.id },
      });
    }

    return result.profile;
  },
  'accounts',
  { write: true, successStatus: 201 }
);

export const GET = handler(async (request: NextRequest, scope) => {
  const externalId = request.nextUrl.searchParams.get('externalId');

  if (externalId) {
    const found = await findProfileByExternalId(scope.tenantId, externalId);
    if (!found) {
      throw Object.assign(new Error('Profile not found.'), { status: 404, code: 'not_found' });
    }
    return found;
  }

  return listProfiles(scope);
}, 'accounts');
