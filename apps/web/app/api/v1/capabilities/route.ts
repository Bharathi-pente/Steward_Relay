import { capabilityMatrix } from '@relay/adapters';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The capability matrix the composer and setup screens render from.
 *
 * This is the enforcement point for "no channel name in the UI": a control
 * exists because a flag is true, not because a component checked a platform.
 */
export async function GET(): Promise<Response> {
  return Response.json({ data: capabilityMatrix() });
}
