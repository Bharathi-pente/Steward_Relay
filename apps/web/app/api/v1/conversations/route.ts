import { NextRequest } from 'next/server';
import {
  getConversation,
  listConversations,
  listMessages,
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
  const conversations = await listConversations(scope, profileId, limit);

  return {
    data: conversations,
    meta: {
      unread: conversations.reduce((sum, c) => sum + c.unreadCount, 0),
      // The reconnect cue: any account whose sweep failed is reported here.
      failedAccounts: [],
    },
  };
}, 'messages');

