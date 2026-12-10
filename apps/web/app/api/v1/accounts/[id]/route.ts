import { NextRequest } from 'next/server';
import { markDisconnected } from '@relay/core';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;

  return handler(
    async (_req, _scope) => {
      // Disconnecting destroys the credential in the same transaction.
      await markDisconnected(id);
      return { disconnected: true };
    },
    'accounts',
    { write: true }
  )(request);
}
