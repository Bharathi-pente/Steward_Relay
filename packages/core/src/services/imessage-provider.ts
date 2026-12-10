/**
 * LoopMessage transport.
 *
 * Kept separate from the service so tests can stub the network without touching
 * the database logic, exactly as `telegram-provider.ts` does for Telegram.
 */

const BASE = 'https://a.loopmessage.com';
const SEND_PATH = '/api/v1/message/send/';

export class ImessageError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'ImessageError';
  }
}

export interface LoopMessageApi {
  sendMessage(
    apiKey: string,
    input: { contact: string; text: string }
  ): Promise<{ messageId: string }>;
}

export class HttpLoopMessageApi implements LoopMessageApi {
  async sendMessage(
    apiKey: string,
    input: { contact: string; text: string }
  ): Promise<{ messageId: string }> {
    let response: Response;

    try {
      response = await fetch(`${BASE}${SEND_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // LoopMessage wants the raw key, never a Bearer prefix.
          authorization: apiKey,
        },
        body: JSON.stringify(input),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new ImessageError(
        'PROVIDER_UNAVAILABLE',
        502,
        `LoopMessage is unreachable: ${(error as Error).message}`
      );
    }

    const text = await response.text();
    let payload: Record<string, unknown> = {};
    try {
      payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      throw new ImessageError('PROVIDER_UNAVAILABLE', 502, 'LoopMessage returned a non-JSON response.');
    }

    if (!response.ok) {
      const message =
        String(payload['message'] ?? payload['error'] ?? '') ||
        `LoopMessage rejected the send (${response.status}).`;

      if (response.status === 401 || response.status === 403) {
        throw new ImessageError('INVALID_CREDENTIAL', 401, message);
      }

      // A closed 24-hour window or an unregistered sandbox contact is a rule,
      // not an outage. Saying so is the difference between "retry" and "act".
      if (/conversation|window|inactive|not allowed|sandbox|contact/i.test(message)) {
        throw new ImessageError('PLATFORM_LIMITATION', 409, message);
      }

      throw new ImessageError('PROVIDER_REJECTED', 502, message);
    }

    const messageId = payload['message_id'] ? String(payload['message_id']) : '';
    if (!messageId) {
      throw new ImessageError(
        'PROVIDER_UNAVAILABLE',
        502,
        'LoopMessage accepted the request without a message id.'
      );
    }

    return { messageId };
  }
}

export const loopMessageApi: LoopMessageApi = new HttpLoopMessageApi();
