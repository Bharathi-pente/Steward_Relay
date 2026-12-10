import { sql } from 'drizzle-orm';
import { db } from '@relay/core';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Health is deliberately shallow: is the process up, and can it reach its
 * dependencies. "Can we actually send a message" is the synthetic probe, which
 * is a different question.
 */
export async function GET() {
  const checks: Record<string, 'ok' | 'error'> = {};

  try {
    await db.execute(sql`select 1`);
    checks.database = 'ok';
  } catch {
    checks.database = 'error';
  }

  const healthy = Object.values(checks).every((value) => value === 'ok');

  return Response.json(
    { ok: healthy, service: 'web', checks },
    { status: healthy ? 200 : 503 }
  );
}
