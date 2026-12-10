import { NextRequest } from 'next/server';
import { deleteProfile, getProfile, listAccounts, updateProfile } from '@relay/core';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;
  return handler(async (_req, scope) => {
    const profile = await getProfile(scope, id);
    const accounts = await listAccounts(scope, id);
    return { profile, accounts };
  }, 'accounts')(request);
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;
  return handler(
    async (req, scope) => {
      const body = (await req.json()) as { name?: string; timezone?: string };
      return updateProfile(scope, id, body);
    },
    'accounts',
    { write: true }
  )(request);
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;
  return handler(
    async (_req, scope) => {
      // Refused while accounts are still connected; the error names the count.
      await deleteProfile(scope, id);
      return { deleted: true };
    },
    'accounts',
    { write: true }
  )(request);
}
