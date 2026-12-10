import { NextRequest, NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { destroySession } from '@relay/core';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Sign out. Deletes the session row and the cookie. */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const store = await cookies();
  const sessionId = store.get('relay_session')?.value;

  if (sessionId) await destroySession(sessionId);

  const response = NextResponse.redirect(new URL('/login', request.url), 303);
  response.cookies.delete('relay_session');
  return response;
}
