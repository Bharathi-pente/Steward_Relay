import { NextRequest } from 'next/server';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Slack events arrive on the ingress, but the public URL an operator has to
 * hand is often the web app's. Accept either origin: forward the exact raw body
 * and signature headers to the ingress, which owns verification and ingestion.
 *
 * This is a transport proxy only — no verification or storage happens here.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const raw = await request.text();
  const ingress = process.env.INGRESS_INTERNAL_URL ?? 'http://localhost:4000';

  try {
    appendFileSync(
      join(process.cwd(), 'slack-webhook.log'),
      `${new Date().toISOString()} web-proxy -> ${ingress}/api/webhooks/slack bytes=${raw.length}\n`
    );
  } catch {
    /* logging must never fail a webhook */
  }

  const headers = new Headers();
  for (const key of ['x-slack-signature', 'x-slack-request-timestamp', 'content-type']) {
    const value = request.headers.get(key);
    if (value) headers.set(key, value);
  }

  try {
    const response = await fetch(`${ingress}/api/webhooks/slack`, {
      method: 'POST',
      headers,
      body: raw,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    return new Response(text, {
      status: response.status,
      headers: { 'content-type': response.headers.get('content-type') ?? 'text/plain' },
    });
  } catch {
    return new Response('ingress unavailable', { status: 502 });
  }
}
