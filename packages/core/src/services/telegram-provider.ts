import { config } from '../config';

/**
 * Telegram Bot API client.
 *
 * Four rules from the implementation guide, all enforced here:
 *   1. The origin is fixed — a caller cannot point us at another host.
 *   2. The method is allow-listed, not merely parameterised.
 *   3. Provider errors are normalised; raw provider text never escapes.
 *   4. The token is in the URL, so the URL is NEVER logged or rethrown.
 */

const ORIGIN = 'https://api.telegram.org';

export type TelegramMethod =
  | 'getMe'
  | 'getChat'
  | 'getChatMember'
  | 'getWebhookInfo'
  | 'setWebhook'
  | 'deleteWebhook'
  | 'getUpdates'
  | 'sendMessage';

const ALLOWED: ReadonlySet<TelegramMethod> = new Set<TelegramMethod>([
  'getMe',
  'getChat',
  'getChatMember',
  'getWebhookInfo',
  'setWebhook',
  'deleteWebhook',
  'getUpdates',
  'sendMessage',
]);

/**
 * A normalised provider failure.
 *
 * `ambiguous` marks the cases where we genuinely do not know whether the call
 * landed — a timeout, a 5xx, an unparseable body. The caller must reconcile
 * rather than retry blindly.
 */
export class TelegramProviderError extends Error {
  constructor(
    readonly code: number,
    readonly retryAfter?: number,
    readonly ambiguous = false,
    readonly description?: string
  ) {
    super('Telegram provider request failed');
    this.name = 'TelegramProviderError';
  }
}

export interface BotIdentity {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  first_name?: string;
  username?: string;
}

export interface SentMessage {
  message_id: number;
  chat: TelegramChat;
  date: number;
}

export interface WebhookInfo {
  url: string;
  pending_update_count: number;
  last_error_date?: number;
}

export interface ChatMember {
  status: 'creator' | 'administrator' | 'member' | 'restricted' | 'left' | 'kicked';
  can_post_messages?: boolean;
}

export interface TelegramUpdate {
  update_id: number;
  message?: { message_id: number; chat: TelegramChat; date?: number; text?: string };
  channel_post?: { message_id: number; chat: TelegramChat; date?: number; text?: string };
  my_chat_member?: { chat: TelegramChat; new_chat_member?: { status?: string } };
}

interface Envelope<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

/**
 * The seam tests stub. Keeping this an interface means the orchestration can be
 * proven without a real bot, which matters because tokens are secrets.
 */
export interface TelegramApi {
  getMe(token: string): Promise<BotIdentity>;
  getChat(token: string, chatId: string): Promise<TelegramChat>;
  getChatMember(token: string, chatId: string, userId: string): Promise<ChatMember>;
  getWebhookInfo(token: string): Promise<WebhookInfo>;
  setWebhook(token: string, input: {
    url: string;
    secretToken: string;
    allowedUpdates: string[];
  }): Promise<boolean>;
  deleteWebhook(token: string): Promise<boolean>;
  getUpdates(token: string, offset?: number): Promise<TelegramUpdate[]>;
  sendMessage(token: string, chatId: string, text: string): Promise<SentMessage>;
}

export class HttpTelegramApi implements TelegramApi {
  async call<T>(token: string, method: TelegramMethod, body?: Record<string, unknown>): Promise<T> {
    if (!ALLOWED.has(method)) {
      throw new TelegramProviderError(400, undefined, false, 'Method not allowed');
    }
    if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
      throw new TelegramProviderError(400, undefined, false, 'Malformed bot token');
    }

    // The URL contains the token. Never include it in an error or a log line.
    const url = `${ORIGIN}/bot${token}/${method}`;

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      });
    } catch {
      // No URL, no cause echoed upward — both may carry the token.
      throw new TelegramProviderError(503, undefined, true, 'network');
    }

    let data: Envelope<T>;
    try {
      data = (await response.json()) as Envelope<T>;
    } catch {
      throw new TelegramProviderError(502, undefined, true, 'unparseable response');
    }

    if (!response.ok || data.ok !== true) {
      const code = data.error_code ?? response.status;
      throw new TelegramProviderError(
        code,
        data.parameters?.retry_after,
        code >= 500 || code === 0,
        // Telegram's own description ("chat not found", "bot was blocked by the
        // user") never contains the token, and it is the actionable part.
        typeof data.description === 'string' ? data.description : undefined
      );
    }

    return data.result as T;
  }

  getMe(token: string) {
    return this.call<BotIdentity>(token, 'getMe');
  }

  getChat(token: string, chatId: string) {
    return this.call<TelegramChat>(token, 'getChat', { chat_id: chatId });
  }

  getChatMember(token: string, chatId: string, userId: string) {
    return this.call<ChatMember>(token, 'getChatMember', { chat_id: chatId, user_id: userId });
  }

  getWebhookInfo(token: string) {
    return this.call<WebhookInfo>(token, 'getWebhookInfo');
  }

  setWebhook(
    token: string,
    input: { url: string; secretToken: string; allowedUpdates: string[] }
  ) {
    return this.call<boolean>(token, 'setWebhook', {
      url: input.url,
      secret_token: input.secretToken,
      allowed_updates: input.allowedUpdates,
      drop_pending_updates: false,
      max_connections: 10,
    });
  }

  deleteWebhook(token: string) {
    return this.call<boolean>(token, 'deleteWebhook', { drop_pending_updates: false });
  }

  getUpdates(token: string, offset?: number) {
    // The offset is the cursor: without it Telegram replays every update.
    return this.call<TelegramUpdate[]>(token, 'getUpdates', {
      offset,
      timeout: 0,
      limit: 20,
      allowed_updates: ['message', 'channel_post', 'my_chat_member'],
    });
  }

  sendMessage(token: string, chatId: string, text: string) {
    return this.call<SentMessage>(token, 'sendMessage', { chat_id: chatId, text });
  }
}

/** The production instance. Tests inject their own implementation. */
export const telegramApi: TelegramApi = new HttpTelegramApi();

export { config };
