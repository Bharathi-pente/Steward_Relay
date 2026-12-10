import { NextRequest, NextResponse } from 'next/server';
import { signInUser } from '@relay/core';
import { SESSION_COOKIE } from '@/lib/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Sign in, as a plain form POST.
 *
 * Deliberately NOT a server action: a server action id is baked into the client
 * bundle, so any rebuild while a tab is open produces "Server Action was not
 * found". A route handler has no such coupling and works without JavaScript.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const form = await request.formData();
  const email = String(form.get('email') ?? '').trim();
  const password = String(form.get('password') ?? '');

  if (!email || !password) {
    return NextResponse.redirect(new URL('/login?error=missing', request.url), 303);
  }

  const result = await signInUser(email, password, request.headers.get('user-agent') ?? undefined);

  if (!result.ok || !result.sessionId) {
    // One message for every failure — never reveal which part was wrong.
    return NextResponse.redirect(new URL('/login?error=invalid', request.url), 303);
  }

  const response = NextResponse.redirect(new URL('/inbox', request.url), 303);
  response.cookies.set(SESSION_COOKIE, result.sessionId, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 60 * 60 * 24 * 7,
  });

  return response;
}
