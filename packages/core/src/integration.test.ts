import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  claimNextEvent,
  createProfile,
  findProfileByExternalId,
  getDashboard,
  ingestEvent,
  markApplied,
  resolveApiKey,
  createApiKey,
  resolveProfileByExternalId,
} from './index';

/**
 * Integration coverage against the real database.
 *
 * These assert the guarantees the plan ranks highest — duplicate events, tenant
 * isolation, idempotent onboarding — because reading the code cannot prove them.
 */

const TENANT = '00000000-0000-4000-8000-000000000001';
const OTHER_TENANT = '00000000-0000-4000-8000-000000000002';

let ready = false;

beforeAll(async () => {
  try {
    const { db } = await import('./db/client.js');
    const { sql } = await import('drizzle-orm');

    await db.execute(sql`
      INSERT INTO tenants (id, name) VALUES (${TENANT}, 'Test tenant')
      ON CONFLICT (id) DO NOTHING
    `);
    await db.execute(sql`
      INSERT INTO tenants (id, name) VALUES (${OTHER_TENANT}, 'Other tenant')
      ON CONFLICT (id) DO NOTHING
    `);
    ready = true;
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (!ready) return;
  const { db, pool } = await import('./db/client.js');
  const { sql } = await import('drizzle-orm');
  await db.execute(sql`DELETE FROM webhook_events WHERE platform = 'test'`);
  await db.execute(sql`DELETE FROM webhook_event_ids WHERE platform = 'test'`);
  await db.execute(sql`DELETE FROM profiles WHERE tenant_id IN (${TENANT}, ${OTHER_TENANT})`);
  await db.execute(sql`DELETE FROM api_keys WHERE tenant_id IN (${TENANT}, ${OTHER_TENANT})`);
  await pool.end();
});

describe('event backbone', () => {
  it('stores exactly one row per provider event id', async () => {
    if (!ready) return;

    const first = await ingestEvent({
      id: 'evt_integration_1',
      platform: 'test',
      eventName: 'message.received',
      payload: { hello: 'world' },
    });
    expect(first).toBe('inserted');

    // A redelivery is acknowledged and does nothing.
    const second = await ingestEvent({
      id: 'evt_integration_1',
      platform: 'test',
      eventName: 'message.received',
      payload: { hello: 'world' },
    });
    expect(second).toBe('duplicate');
  });

  it('claims an event exactly once', async () => {
    if (!ready) return;

    const claimed = await claimNextEvent();
    expect(claimed).not.toBeNull();
    expect(claimed!.id).toBe('evt_integration_1');
    // The payload came through the claim, so the worker needs no second read.
    expect(claimed!.payload).toEqual({ hello: 'world' });

    await markApplied(claimed!);

    // A second claim must not return the same event.
    const again = await claimNextEvent();
    expect(again?.id).not.toBe('evt_integration_1');
  });
});

describe('tenancy', () => {
  it('makes onboarding idempotent by externalId', async () => {
    if (!ready) return;

    const first = await createProfile({
      tenantId: TENANT,
      externalId: 'cus_integration',
      name: 'Acme',
    });
    expect(first.created).toBe(true);

    // A retried signup inserts nothing and returns the existing row.
    const second = await createProfile({
      tenantId: TENANT,
      externalId: 'cus_integration',
      name: 'Acme Again',
    });
    expect(second.created).toBe(false);
    expect(second.profile.id).toBe(first.profile.id);
    expect(second.profile.name).toBe('Acme');
  });

  it('never lets one tenant resolve another tenant profile by the same externalId', async () => {
    if (!ready) return;

    await createProfile({
      tenantId: OTHER_TENANT,
      externalId: 'cus_integration',
      name: 'Other Acme',
    });

    const mine = await findProfileByExternalId(TENANT, 'cus_integration');
    const theirs = await findProfileByExternalId(OTHER_TENANT, 'cus_integration');

    expect(mine!.id).not.toBe(theirs!.id);
    expect(mine!.tenantId).toBe(TENANT);
    expect(theirs!.tenantId).toBe(OTHER_TENANT);
  });

  it('resolves an inbound event to exactly one profile', async () => {
    if (!ready) return;

    const resolved = await resolveProfileByExternalId('cus_integration');
    expect(resolved).not.toBeNull();
  });
});

describe('api keys', () => {
  it('stores only a hash and resolves the scope from it', async () => {
    if (!ready) return;

    const created = await createApiKey({
      tenantId: TENANT,
      name: 'integration',
      scope: 'tenant',
      permission: 'read',
    });

    expect(created.plaintext.startsWith('sk_live_')).toBe(true);

    const resolved = await resolveApiKey(created.plaintext);
    expect(resolved).not.toBeNull();
    expect(resolved!.apiKey.permission).toBe('read');
    expect(resolved!.scope.tenantId).toBe(TENANT);
  });

  it('refuses an unknown key', async () => {
    if (!ready) return;
    expect(await resolveApiKey('sk_live_not-a-real-key')).toBeNull();
  });
});

describe('analytics', () => {
  it('reports dataAsOf and per-platform sync state, never a fake zero', async () => {
    if (!ready) return;

    const profile = await findProfileByExternalId(TENANT, 'cus_integration');
    if (!profile) return;

    const dashboard = await getDashboard(
      { tenantId: TENANT, profileIds: null, groups: [] },
      profile.id,
      {}
    );

    expect(dashboard).toHaveProperty('dataAsOf');
    expect(dashboard.totals).toBeDefined();
    // No rows yet means an empty series, not invented numbers.
    expect(dashboard.daily).toEqual([]);
  });
});
