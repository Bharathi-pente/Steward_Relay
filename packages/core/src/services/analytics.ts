import { sql } from 'drizzle-orm';
import { db, row, rows } from '../db/client';
import type { Scope } from './scope';
import { assertProfile } from './scope';

/**
 * Analytics is served from our own store and is explicitly stale.
 *
 * No dashboard render ever calls a provider: provider metrics are slow and
 * cached upstream, so a live read buys nothing and costs a rate-limit slot.
 */

export type Attribution = 'publish' | 'received';

export interface DailyPoint {
  date: string;
  impressions: number;
  reach: number;
  likes: number;
  comments: number;
  shares: number;
  saves: number;
  clicks: number;
  views: number;
  followersGained: number;
}

export interface Dashboard {
  dateRange: { fromDate: string; toDate: string };
  totals: Record<string, number>;
  previousTotals?: Record<string, number>;
  followers: { current: number; gained: number };
  daily: DailyPoint[];
  dataAsOf: string | null;
  syncStatus: Record<string, string>;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function daysAgo(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
}

/**
 * One call per customer per pass. Every figure carries `dataAsOf`, and a
 * platform with no data reports `pending` rather than a zero — a zero is an
 * assertion, a spinner is honest.
 */
export async function getDashboard(
  scope: Scope,
  profileId: string,
  input: { fromDate?: string; toDate?: string; compare?: boolean }
): Promise<Dashboard> {
  assertProfile(scope, profileId);

  const fromDate = input.fromDate ?? daysAgo(30);
  const toDate = input.toDate ?? today();

  const daily = await db.execute(sql`
    SELECT date, impressions, reach, likes, comments, shares, saves, clicks, views, followers_gained
    FROM analytics_daily
    WHERE profile_id = ${profileId}
      AND attribution = 'received'
      AND date BETWEEN ${fromDate} AND ${toDate}
    ORDER BY date
  `);

  const points = rows<{
    date: string;
    impressions: number;
    reach: number;
    likes: number;
    comments: number;
    shares: number;
    saves: number;
    clicks: number;
    views: number;
    followers_gained: number;
  }>(daily).map((r) => ({
    date: typeof r.date === 'string' ? r.date.slice(0, 10) : String(r.date),
    impressions: Number(r.impressions),
    reach: Number(r.reach),
    likes: Number(r.likes),
    comments: Number(r.comments),
    shares: Number(r.shares),
    saves: Number(r.saves),
    clicks: Number(r.clicks),
    views: Number(r.views),
    followersGained: Number(r.followers_gained),
  }));

  const totals = sumPoints(points);

  let previousTotals: Record<string, number> | undefined;
  if (input.compare) {
    const span = Math.max(
      1,
      Math.round(
        (new Date(toDate).getTime() - new Date(fromDate).getTime()) / 86_400_000
      )
    );
    const prevFrom = new Date(new Date(fromDate).getTime() - span * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const prevTo = new Date(new Date(fromDate).getTime() - 86_400_000)
      .toISOString()
      .slice(0, 10);

    const prev = await db.execute(sql`
      SELECT impressions, reach, likes, comments, shares, saves, clicks, views, followers_gained
      FROM analytics_daily
      WHERE profile_id = ${profileId}
        AND attribution = 'received'
        AND date BETWEEN ${prevFrom} AND ${prevTo}
    `);

    previousTotals = sumPoints(
      rows<Record<string, number>>(prev).map((r) => ({
        date: '',
        impressions: Number(r.impressions),
        reach: Number(r.reach),
        likes: Number(r.likes),
        comments: Number(r.comments),
        shares: Number(r.shares),
        saves: Number(r.saves),
        clicks: Number(r.clicks),
        views: Number(r.views),
        followersGained: Number(r.followers_gained ?? 0),
      }))
    );
  }

  const followers = await db.execute(sql`
    SELECT max(followers)::int AS current, sum(gained)::int AS gained
    FROM account_followers af
    JOIN accounts a ON a.id = af.account_id
    WHERE a.profile_id = ${profileId} AND af.date BETWEEN ${fromDate} AND ${toDate}
  `);
  const followerRow = rows<{ current: number; gained: number }>(followers)[0];

  const sync = await db.execute(sql`
    SELECT a.platform, s.data_as_of
    FROM accounts a
    LEFT JOIN analytics_sync_state s ON s.scope = 'account' AND s.scope_id = a.id
    WHERE a.profile_id = ${profileId}
  `);

  const syncStatus: Record<string, string> = {};
  let dataAsOf: string | null = null;
  for (const entry of rows<{ platform: string; data_as_of: string | null }>(sync)) {
    syncStatus[entry.platform] = entry.data_as_of ? 'synced' : 'pending';
    if (entry.data_as_of && (!dataAsOf || entry.data_as_of > dataAsOf)) dataAsOf = entry.data_as_of;
  }

  return {
    dateRange: { fromDate, toDate },
    totals,
    previousTotals,
    followers: {
      current: Number(followerRow?.current ?? 0),
      gained: Number(followerRow?.gained ?? 0),
    },
    daily: points,
    dataAsOf,
    syncStatus,
  };
}

function sumPoints(points: DailyPoint[]): Record<string, number> {
  const totals = {
    impressions: 0,
    reach: 0,
    likes: 0,
    comments: 0,
    shares: 0,
    saves: 0,
    clicks: 0,
    views: 0,
    followersGained: 0,
  };
  for (const p of points) {
    totals.impressions += p.impressions;
    totals.reach += p.reach;
    totals.likes += p.likes;
    totals.comments += p.comments;
    totals.shares += p.shares;
    totals.saves += p.saves;
    totals.clicks += p.clicks;
    totals.views += p.views;
    totals.followersGained += p.followersGained;
  }

  const engagement = totals.likes + totals.comments + totals.shares + totals.saves;
  const denominator = totals.impressions || totals.reach || totals.views;
  return {
    ...totals,
    engagement,
    engagementRate:
      denominator > 0 ? Math.round((engagement / denominator) * 10_000) / 100 : 0,
  };
}

export async function getDailySeries(
  scope: Scope,
  profileId: string,
  input: { fromDate?: string; toDate?: string; attribution?: Attribution }
): Promise<DailyPoint[]> {
  assertProfile(scope, profileId);

  const fromDate = input.fromDate ?? daysAgo(30);
  const toDate = input.toDate ?? today();
  const attribution = input.attribution ?? 'received';

  const result = await db.execute(sql`
    SELECT date, impressions, reach, likes, comments, shares, saves, clicks, views, followers_gained
    FROM analytics_daily
    WHERE profile_id = ${profileId}
      AND attribution = ${attribution}
      AND date BETWEEN ${fromDate} AND ${toDate}
    ORDER BY date
  `);

  return rows<Record<string, unknown>>(result).map((r) => ({
    date: String(r.date).slice(0, 10),
    impressions: Number(r.impressions),
    reach: Number(r.reach),
    likes: Number(r.likes),
    comments: Number(r.comments),
    shares: Number(r.shares),
    saves: Number(r.saves),
    clicks: Number(r.clicks),
    views: Number(r.views),
    followersGained: Number(r.followers_gained),
  }));
}

export async function getFollowerSeries(
  scope: Scope,
  profileId: string
): Promise<Array<{ accountId: string; date: string; followers: number; gained: number }>> {
  assertProfile(scope, profileId);

  const result = await db.execute(sql`
    SELECT af.account_id, af.date, af.followers, af.gained
    FROM account_followers af
    JOIN accounts a ON a.id = af.account_id
    WHERE a.profile_id = ${profileId}
    ORDER BY af.date DESC
    LIMIT 200
  `);

  return rows<Record<string, unknown>>(result).map((r) => ({
    accountId: String(r.account_id),
    date: String(r.date).slice(0, 10),
    followers: Number(r.followers),
    gained: Number(r.gained),
  }));
}

/**
 * The writer. Upserts aggregates and advances the cursor — last-writer-wins per
 * (post, platform, date).
 */
export async function upsertDailyMetrics(input: {
  profileId: string;
  date: string;
  platform: string;
  attribution: Attribution;
  metrics: Partial<DailyPoint>;
}): Promise<void> {
  const m = input.metrics;
  await db.execute(sql`
    INSERT INTO analytics_daily
      (profile_id, date, platform, attribution, impressions, reach, likes, comments,
       shares, saves, clicks, views, followers_gained)
    VALUES (${input.profileId}, ${input.date}, ${input.platform}, ${input.attribution},
            ${m.impressions ?? 0}, ${m.reach ?? 0}, ${m.likes ?? 0}, ${m.comments ?? 0},
            ${m.shares ?? 0}, ${m.saves ?? 0}, ${m.clicks ?? 0}, ${m.views ?? 0},
            ${m.followersGained ?? 0})
    ON CONFLICT (profile_id, date, platform, attribution) DO UPDATE SET
      impressions = EXCLUDED.impressions,
      reach = EXCLUDED.reach,
      likes = EXCLUDED.likes,
      comments = EXCLUDED.comments,
      shares = EXCLUDED.shares,
      saves = EXCLUDED.saves,
      clicks = EXCLUDED.clicks,
      views = EXCLUDED.views,
      followers_gained = EXCLUDED.followers_gained
  `);
}

export async function recordSyncState(input: {
  scope: 'account';
  scopeId: string;
  dataAsOf: string;
  backfillPending?: boolean;
  lastError?: string | null;
}): Promise<void> {
  await db.execute(sql`
    INSERT INTO analytics_sync_state (scope, scope_id, last_sync_at, data_as_of, backfill_pending, last_error)
    VALUES (${input.scope}, ${input.scopeId}, now(), ${input.dataAsOf},
            ${input.backfillPending ?? false}, ${input.lastError ?? null})
    ON CONFLICT (scope, scope_id) DO UPDATE SET
      last_sync_at = now(),
      data_as_of = EXCLUDED.data_as_of,
      backfill_pending = EXCLUDED.backfill_pending,
      last_error = EXCLUDED.last_error
  `);
}
