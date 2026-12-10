import { resolve, type NormalizedEvent } from '@relay/adapters';

/**
 * Normalizing a stored payload happens in the worker, through the adapter that
 * owns the platform. The ingress never parses, so this is the first place a
 * payload is interpreted.
 *
 * A platform with no adapter registered is refused rather than guessed at.
 */
export function parseWithAdapter(
  platform: string,
  payload: Record<string, unknown>
): NormalizedEvent[] {
  const adapter = resolve(platform);
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  return adapter.webhook.parse(raw, new Headers());
}
