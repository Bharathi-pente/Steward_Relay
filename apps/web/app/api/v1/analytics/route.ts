import { NextRequest } from 'next/server';
import { getDailySeries, getDashboard, getFollowerSeries } from '@relay/core';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Always carries `dataAsOf` and a per-platform `syncStatus`. A pending platform
 * renders a spinner rather than a zero — a zero is an assertion.
 */
export const GET = handler(async (request: NextRequest, scope) => {
  const params = request.nextUrl.searchParams;
  const profileId = params.get('profileId');
  const view = params.get('view') ?? 'dashboard';

  if (!profileId) {
    throw Object.assign(new Error('profileId is required.'), {
      status: 400,
      code: 'validation',
    });
  }

  if (view === 'daily') {
    return getDailySeries(scope, profileId, {
      fromDate: params.get('fromDate') ?? undefined,
      toDate: params.get('toDate') ?? undefined,
      attribution: (params.get('attribution') as 'publish' | 'received') ?? 'received',
    });
  }

  if (view === 'followers') {
    return getFollowerSeries(scope, profileId);
  }

  return getDashboard(scope, profileId, {
    fromDate: params.get('fromDate') ?? undefined,
    toDate: params.get('toDate') ?? undefined,
    compare: params.get('compare') === 'previous_period',
  });
}, 'analytics');
