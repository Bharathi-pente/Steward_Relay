import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  config,
  enqueue,
  ingestEvent,
  QUEUE_NAMES,
  verifySlackSignature,
  verifyTelegramSecret,
  verifyWhatsAppSignature,
} from '@relay/core';
import { handleTelegramWebhook } from './telegram-webhook';
import { handleImessageWebhook } from './imessage-webhook';
import { handleLineWebhook } from './line-webhook';
import { handleWhatsAppWebhook } from './whatsapp-webhook';
import { handleFacebookWebhook, verifyFacebookChallenge } from './facebook-webhook';
import { handleInstagramWebhook, verifyInstagramChallenge } from './instagram-webhook';

/**
 * Ingress does exactly one thing: verify, dedupe, enqueue, acknowledge.
 *
 * No domain work happens on this path. That bounds the damage of a malformed
 * payload and keeps the acknowledgement inside the provider's budget — a slow
 * database must never become duplicate deliveries.
 */

const app = express();
app.disable('x-powered-by');

/** Raw bytes only. A parser here would break the signature computation. */
const rawBody = express.raw({ type: '*/*', limit: '2mb' });

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function tooLarge(req: Request): boolean {
  const length = Number(req.headers['content-length'] ?? 0);
  return Number.isFinite(length) && length > MAX_BODY_BYTES;
}

/**
 * Shared shape for every channel, because the guarantee is identical even
 * though each scheme differs.
 */
/**
 * The dedupe key, derived per platform.
 *
 * Every provider names its event differently, and none of them is "id". Using a
 * header or the secret here would silently collapse every update onto one key —
 * so each platform gets its real identifier, and an unrecognisable payload is
 * refused rather than stored under a guess.
 */
function eventIdFor(
  platform: string,
  payload: Record<string, unknown>,
  headerId: string | undefined
): string | null {
  switch (platform) {
    case 'telegram': {
      // update_id is unique per update for the lifetime of the bot.
      const updateId = payload['update_id'];
      if (updateId !== undefined && updateId !== null) {
        const message = payload['message'] ?? payload['edited_message'];
        const messageId =
          message && typeof message === 'object'
            ? (message as Record<string, unknown>)['message_id']
            : undefined;
        return `tg_${String(updateId)}${messageId ? `_${String(messageId)}` : ''}`;
      }
      break;
    }

    case 'slack': {
      if (typeof payload['event_id'] === 'string') return String(payload['event_id']);
      break;
    }

    case 'whatsapp': {
      // A WhatsApp delivery batches messages and statuses; the first stable id
      // represents the batch the way the provider retries it.
      const entry = (payload['entry'] as Array<Record<string, unknown>> | undefined)?.[0];
      const value = (entry?.['changes'] as Array<Record<string, unknown>> | undefined)?.[0]?.[
        'value'
      ] as Record<string, unknown> | undefined;
      const message = (value?.['messages'] as Array<Record<string, unknown>> | undefined)?.[0];
      const status = (value?.['statuses'] as Array<Record<string, unknown>> | undefined)?.[0];
      const candidate = message?.['id'] ?? status?.['id'];
      if (candidate) return `wa_${String(candidate)}_${String(status?.['status'] ?? 'msg')}`;
      break;
    }
  }

  if (typeof payload['id'] === 'string' && payload['id']) return payload['id'];
  if (headerId) return headerId;
  return null;
}

function eventNameFor(platform: string, payload: Record<string, unknown>): string {
  if (typeof payload['event'] === 'string') return payload['event'];

  switch (platform) {
    case 'telegram':
      return payload['edited_message'] ? 'message.edited' : 'message.received';
    case 'slack':
      return String(payload['type'] ?? 'slack.event');
    case 'whatsapp':
      return 'whatsapp.event';
    default:
      return `${platform}.event`;
  }
}

async function handle(
  req: Request,
  res: Response,
  platform: string,
  verify: (raw: Buffer, headers: Request['headers']) => boolean | 'challenge'
) {
  if (tooLarge(req)) {
    res.status(413).json({ error: 'payload too large' });
    return;
  }

  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

  // Verify before parse. A parse error must never precede an authenticity check.
  let verdict: boolean | 'challenge';
  try {
    verdict = verify(raw, req.headers);
  } catch {
    verdict = false;
  }

  if (verdict === 'challenge') {
    res.status(200).send(String(req.query['hub.challenge'] ?? ''));
    return;
  }

  if (verdict !== true) {
    res.status(400).json({ error: 'invalid signature' });
    return;
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  } catch {
    res.status(400).json({ error: 'invalid JSON body' });
    return;
  }

  const id = eventIdFor(platform, payload, req.headers['x-relay-event-id'] as string | undefined);
  const eventName = eventNameFor(platform, payload);

  if (!id) {
    // No stable id means we cannot dedupe, so we refuse rather than risk
    // applying the same message twice.
    res.status(400).json({ error: 'payload carries no stable event id' });
    return;
  }

  try {
    const result = await ingestEvent({ id, platform, eventName, payload });

    if (result === 'duplicate') {
      // Acknowledged, not re-applied. The provider should stop retrying.
      res.status(200).json({ ok: true, duplicate: true });
      return;
    }

    // The row is committed before the queue sees it, so a Redis failure can
    // never lose an acknowledged event — the worker's sweep picks it up.
    await enqueue(QUEUE_NAMES.applyEvent, id);
    res.status(200).json({ ok: true });
  } catch (error) {
    // 500 so the provider retries; the row was not committed.
    console.error(`[ingress] ${platform} ${id} failed:`, (error as Error).message);
    res.status(500).json({ error: 'failed to record event' });
  }
}

app.post('/api/webhooks/telegram', rawBody, (req, res) => {
  void handle(req, res, 'telegram', (_raw, headers) => {
    const secret = config.TELEGRAM_WEBHOOK_SECRET;
    if (!secret) return false; // fail closed, never accept unverified traffic
    return verifyTelegramSecret(secret, headers['x-telegram-bot-api-secret-token'] as string);
  });
});

app.post('/api/webhooks/slack', rawBody, (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const secret = config.SLACK_SIGNING_SECRET;
  const verified =
    Boolean(secret) &&
    verifySlackSignature(
      secret as string,
      raw,
      req.headers['x-slack-request-timestamp'] as string,
      req.headers['x-slack-signature'] as string
    );

  let parsed: {
    type?: string;
    challenge?: string;
    team_id?: string;
    event?: { type?: string; channel?: string };
  } = {};
  try {
    parsed = JSON.parse(raw.toString('utf8')) as typeof parsed;
  } catch {
    /* not JSON */
  }

  // One line per attempt: proves whether Slack called, and whether the
  // signature matched. No bodies or secrets are written.
  try {
    appendFileSync(
      join(process.cwd(), 'slack-webhook.log'),
      `${new Date().toISOString()} type=${parsed.type ?? '-'} event=${
        parsed.event?.type ?? '-'
      } team=${parsed.team_id ?? '-'} channel=${parsed.event?.channel ?? '-'} verified=${verified}\n`
    );
  } catch {
    /* logging must never fail a webhook */
  }

  // Slack's URL verification echoes the raw challenge after verifying.
  if (parsed.type === 'url_verification') {
    if (!verified) {
      console.warn('[slack] url_verification signature rejected');
      res.status(400).json({ error: 'invalid signature' });
      return;
    }
    res.status(200).send(String(parsed.challenge ?? ''));
    return;
  }

  if (!verified) console.warn('[slack] event signature rejected — check SLACK_SIGNING_SECRET');
  void handle(req, res, 'slack', () => verified);
});

app.get('/api/webhooks/whatsapp', (req, res) => {
  // Meta's verification handshake: exact raw text challenge, no JSON wrapper.
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const expected = config.WHATSAPP_VERIFY_TOKEN;

  if (
    mode === 'subscribe' &&
    typeof expected === 'string' &&
    expected.length > 0 &&
    typeof token === 'string' &&
    typeof challenge === 'string' &&
    challenge.length > 0 &&
    token === expected
  ) {
    res.status(200).type('text/plain').send(challenge);
    return;
  }
  res.status(403).json({ error: 'verification failed' });
});

app.post('/api/webhooks/whatsapp', rawBody, (req, res) => {
  if (tooLarge(req)) {
    res.status(413).json({ error: 'payload too large' });
    return;
  }
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const signature = req.header('x-hub-signature-256');
  void handleWhatsAppWebhook(raw, signature).then((result) => {
    console.log(
      `${new Date().toISOString()} [whatsapp] status=${result.status} ` +
        `signature=${signature ? 'present' : 'missing'}`
    );
    res.status(result.status).json(result.body);
  });
});

// Facebook Page webhooks (Messenger). Verification is GET with the verify token;
// signed POST events are persisted and enqueued for the worker.
app.get('/api/webhooks/facebook', (req, res) => {
  const result = verifyFacebookChallenge(
    req.query as Record<string, unknown>,
    config.FACEBOOK_WEBHOOK_VERIFY_TOKEN
  );
  if (result.ok && result.challenge) {
    res.status(200).type('text/plain').send(result.challenge);
    return;
  }
  res.status(403).json({ error: 'verification failed' });
});

// Instagram professional-account webhooks (DMs + public comments).
app.get('/api/webhooks/instagram', (req, res) => {
  const result = verifyInstagramChallenge(
    req.query as Record<string, unknown>,
    config.INSTAGRAM_WEBHOOK_VERIFY_TOKEN
  );
  if (result.ok && result.challenge) {
    res.status(200).type('text/plain').send(result.challenge);
    return;
  }
  res.status(403).json({ error: 'verification failed' });
});

app.post('/api/webhooks/instagram', rawBody, (req, res) => {
  if (tooLarge(req)) {
    res.status(413).json({ error: 'payload too large' });
    return;
  }
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const signature = req.header('x-hub-signature-256');
  void handleInstagramWebhook(raw, signature).then((result) => {
    console.log(
      `${new Date().toISOString()} [instagram] status=${result.status} ` +
        `signature=${signature ? 'present' : 'missing'}`
    );
    res.status(result.status).json(result.body);
  });
});

app.post('/api/webhooks/facebook', rawBody, (req, res) => {
  if (tooLarge(req)) {
    res.status(413).json({ error: 'payload too large' });
    return;
  }
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const signature = req.header('x-hub-signature-256');
  void handleFacebookWebhook(raw, signature).then((result) => {
    res.status(result.status).json(result.body);
  });
});

/**
 * Per-connection Telegram webhook.
 *
 * Registered before the generic `/api/webhooks/telegram` route, and with a path
 * parameter, because the secret belongs to one connection.
 */
app.post('/api/webhooks/telegram/:connectionId', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
  const connectionId = req.params.connectionId;
  const secret = req.header('x-telegram-bot-api-secret-token');

  let body: unknown;
  try {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    res.status(400).json({ ok: false });
    return;
  }

  void handleTelegramWebhook(connectionId, secret, body).then((result) => {
    res.status(result.status).json(result.body);
  });
});

app.post('/api/webhooks/telegram', rawBody, (req, res) => {
  void handle(req, res, 'telegram', (_raw, headers) => {
    const secret = config.TELEGRAM_WEBHOOK_SECRET;
    if (!secret) return false;
    return verifyTelegramSecret(secret, headers['x-telegram-bot-api-secret-token'] as string);
  });
});

/**
 * Per-connection iMessage webhook.
 *
 * LoopMessage authenticates with the raw `Authorization` header the operator
 * configured in its dashboard, so the secret belongs to one connection and the
 * path carries that connection id.
 */
app.post(
  '/api/webhooks/imessage/:connectionId',
  express.raw({ type: '*/*', limit: '1mb' }),
  (req, res) => {
    const connectionId = req.params.connectionId as string;
    const authorization = req.header('authorization');

    let body: unknown;
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      res.status(400).json({ ok: false });
      return;
    }

    void handleImessageWebhook(connectionId, authorization, body).then((result) => {
      // Under a background runner stdout can be swallowed, so the trace also
      // goes to a file. One line per attempt, never the payload or the secret:
      // enough to tell "the provider never called" from "it called and we
      // refused".
      const line =
        `${new Date().toISOString()} connection=${connectionId.slice(0, 8)} ` +
        `status=${result.status} authorization=${authorization ? 'present' : 'missing'}\n`;

      try {
        appendFileSync(join(process.cwd(), 'imessage-webhook.log'), line);
      } catch {
        /* logging must never fail a webhook */
      }

      console.log(line.trim());
      res.status(result.status).json(result.body);
    });
  }
);

/**
 * Per-connection LINE webhook.
 *
 * LINE signs the exact raw body with HMAC-SHA256 (x-line-signature). Parsing
 * before verification would change the bytes and break every valid request.
 */
app.post(
  '/api/webhooks/line/:connectionId',
  express.raw({ type: '*/*', limit: '1mb' }),
  (req, res) => {
    const connectionId = String(req.params.connectionId ?? '');
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const signature = req.header('x-line-signature');

    void handleLineWebhook(connectionId, raw, signature).then((result) => {
      console.log(
        `${new Date().toISOString()} [line] connection=${connectionId.slice(0, 8)} ` +
          `status=${result.status} signature=${signature ? 'present' : 'missing'}`
      );
      res.status(result.status).json(result.body);
    });
  }
);

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'ingress' });
});

/**
 * Unmatched webhook paths.
 *
 * A provider pointed at the wrong path — `/webhooks/imessage` instead of
 * `/api/webhooks/imessage/<connection-id>` — gets a bare 404 and no trace,
 * which looks identical to "the provider never called". Record the attempt and
 * say what the route should look like.
 */
app.use((req, res) => {
  const looksLikeWebhook =
    req.path.startsWith('/webhooks') || req.path.startsWith('/api/webhooks');

  if (looksLikeWebhook) {
    try {
      appendFileSync(
        join(process.cwd(), 'imessage-webhook.log'),
        `${new Date().toISOString()} unmatched ${req.method} ${req.path}\n`
      );
    } catch {
      /* logging must never fail a request */
    }

    res.status(404).json({
      error: {
        code: 'unknown_webhook_route',
        message:
          'Provider webhooks must be posted to /api/webhooks/[provider]/[connection-id]. Copy the exact URL from Relay → Channels.',
      },
    });
    return;
  }

  res.status(404).json({ error: { code: 'not_found' } });
});

app.listen(config.INGRESS_PORT, () => {
  console.log(`[ingress] listening on :${config.INGRESS_PORT}`);
  console.log('[ingress] verify → insert → enqueue → 2xx. Nothing else.');
});
