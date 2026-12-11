import 'dotenv/config';
import { enqueue, ingestEvent, QUEUE_NAMES } from '@relay/core';

/**
 * Discord Gateway worker.
 *
 * Discord delivers ordinary messages only through a persistent Gateway
 * connection, not an HTTP webhook. This worker connects once with the operator
 * bot token, listens for messages that mention the bot, and feeds the same
 * `ingest_event` → queue → apply pipeline the ingress uses. It never parses
 * content itself: the Discord adapter's `webhook.parse` normalizes the payload
 * in the existing worker.
 *
 * DMs are intentionally ignored in this release: a DM to a shared central bot
 * does not identify a tenant. Add them only with an explicit tenant binding.
 *
 * Uses the built-in WebSocket (Node >= 22), so no SDK dependency is added.
 */

const TOKEN = process.env.DISCORD_BOT_TOKEN;
if (!TOKEN) {
  console.error('[discord-gateway] DISCORD_BOT_TOKEN is not set — exiting');
  process.exit(1);
}

const GATEWAY = 'wss://gateway.discord.gg/?v=10&encoding=json';
// Guilds | GuildMessages | DirectMessages. Content is delivered for mentions
// and DMs without the privileged Message Content intent.
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12);

const WebSocketImpl = (globalThis as unknown as {
  WebSocket: new (url: string) => {
    onopen: (() => void) | null;
    onmessage: ((event: { data: unknown }) => void) | null;
    onclose: ((event: { code: number }) => void) | null;
    onerror: ((event: unknown) => void) | null;
    send: (data: string) => void;
    close: () => void;
  };
}).WebSocket;

if (!WebSocketImpl) {
  console.error('[discord-gateway] global WebSocket is unavailable (Node >= 22 required)');
  process.exit(1);
}

type Socket = ReturnType<typeof makeSocket>;
function makeSocket() {
  const ws = new WebSocketImpl(GATEWAY);
  return ws;
}

let socket: Socket | null = null;
let botUserId: string | null = null;
let sessionId: string | null = null;
let sequence: number | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;
let resumeNext = false;
let attempts = 0;
let stopping = false;

const log = (message: string): void => console.log(`[discord-gateway] ${message}`);

function send(payload: unknown): void {
  try {
    socket?.send(JSON.stringify(payload));
  } catch {
    /* a dead socket is handled by onclose */
  }
}

function stopHeartbeat(): void {
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
}

function startHeartbeat(interval: number): void {
  stopHeartbeat();
  heartbeat = setInterval(() => send({ op: 1, d: sequence }), Math.max(interval, 1000));
}

function connect(resume: boolean): void {
  if (stopping) return;
  resumeNext = resume && Boolean(sessionId) && sequence !== null;

  const ws = makeSocket();
  socket = ws;

  ws.onopen = () => {
    attempts = 0;
    log(`connected${resumeNext ? ' (resume)' : ''}`);
  };

  ws.onmessage = (event) => {
    let payload: {
      op?: number;
      s?: number | null;
      t?: string | null;
      d?: Record<string, unknown>;
    };
    try {
      payload = JSON.parse(String(event.data));
    } catch {
      return;
    }
    void onGatewayMessage(payload);
  };

  ws.onclose = (event) => {
    stopHeartbeat();
    if (stopping) return;
    if (event.code === 4004) {
      console.error('[discord-gateway] authentication failed (4004) — check DISCORD_BOT_TOKEN');
      process.exit(1);
    }
    attempts += 1;
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempts, 5));
    log(`closed (${event.code}); reconnecting in ${delay}ms`);
    setTimeout(() => connect(true), delay);
  };

  ws.onerror = () => {
    /* onclose follows */
  };
}

async function onGatewayMessage(payload: {
  op?: number;
  s?: number | null;
  t?: string | null;
  d?: Record<string, unknown>;
}): Promise<void> {
  if (typeof payload.s === 'number') sequence = payload.s;

  switch (payload.op) {
    case 10: {
      // HELLO
      const interval = Number((payload.d as { heartbeat_interval?: number })?.heartbeat_interval ?? 0);
      startHeartbeat(interval);

      if (resumeNext) {
        send({ op: 6, d: { token: TOKEN, session_id: sessionId, seq: sequence } });
      } else {
        send({
          op: 2,
          d: {
            token: TOKEN,
            intents: INTENTS,
            properties: { os: process.platform, browser: 'relay', device: 'relay' },
          },
        });
      }
      return;
    }

    case 1:
      send({ op: 1, d: sequence });
      return;

    case 7:
      socket?.close();
      return;

    case 9:
      // Invalid session: identify again next time.
      sessionId = null;
      sequence = null;
      socket?.close();
      return;

    case 0:
      if (payload.t === 'READY') {
        const ready = payload.d as { session_id?: string; user?: { id?: string } } | undefined;
        sessionId = ready?.session_id ?? null;
        botUserId = ready?.user?.id ?? botUserId;
        log(`ready as ${botUserId ?? 'unknown bot'}`);
        return;
      }
      if (payload.t === 'MESSAGE_CREATE') {
        await onMessage(payload.d ?? {});
      }
      return;
  }
}

async function onMessage(message: Record<string, unknown>): Promise<void> {
  const author = message.author as { id?: string; username?: string; bot?: boolean } | undefined;
  if (!author || author.bot || message.webhook_id) return;

  const id = String(message.id ?? '');
  const channelId = String(message.channel_id ?? '');
  const guildId = message.guild_id ? String(message.guild_id) : '';

  // DMs are deferred: a shared central bot cannot infer the tenant.
  if (!guildId || !id || !channelId) return;

  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  const mentioned = botUserId
    ? mentions.some((entry) => (entry as { id?: string })?.id === botUserId) ||
      String(message.content ?? '').includes(`<@${botUserId}>`)
    : false;
  if (!mentioned) return;

  const payload = {
    guildId,
    channelId,
    messageId: id,
    authorId: author.id ?? '',
    authorName: author.username ?? '',
    content: String(message.content ?? ''),
    createdAt: String(message.timestamp ?? new Date().toISOString()),
  };

  try {
    const eventId = `dc_${id}`;
    const result = await ingestEvent({
      id: eventId,
      platform: 'discord',
      eventName: 'message.received',
      payload,
    });
    if (result !== 'duplicate') {
      await enqueue(QUEUE_NAMES.applyEvent, eventId);
    }
    log(`ingested message ${id} (${result})`);
  } catch (error) {
    // Never log content or the token; ids only.
    console.error(`[discord-gateway] ingest failed for ${id}:`, (error as Error).message);
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopping = true;
    stopHeartbeat();
    try {
      socket?.close();
    } catch {
      /* ignore */
    }
    log(`${signal} — stopping`);
    process.exit(0);
  });
}

connect(false);
