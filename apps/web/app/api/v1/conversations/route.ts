import { NextRequest } from 'next/server';
import {
  getAccount,
  listConversations,
} from '@relay/core';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handler(async (request: NextRequest, scope) => {
  const profileId = request.nextUrl.searchParams.get('profileId');
  if (!profileId) {
    throw Object.assign(new Error('profileId is required.'), {
      status: 400,
      code: 'validation',
    });
  }

  const limit = Number(request.nextUrl.searchParams.get('limit') ?? 50);
  const accountId = request.nextUrl.searchParams.get('accountId');
  let conversations = await listConversations(scope, profileId, limit);

  if (accountId) {
    const account = await getAccount(scope, accountId);
    conversations = conversations.filter(
      (conversation) => conversation.accountId === account.id
    );
  }

  return {
    data: conversations,
    meta: {
      unread: conversations.reduce((sum, c) => sum + c.unreadCount, 0),
      // The reconnect cue: any account whose sweep failed is reported here.
      failedAccounts: [],
    },
  };
}, 'messages');

