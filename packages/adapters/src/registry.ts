import type { PlatformAdapter, PlatformKey } from './types';

/**
 * The only place a platform name is resolved. Core never branches on a channel
 * — it asks the registry, and the registry answers from this map.
 */
const adapters = new Map<PlatformKey, PlatformAdapter>();

export function register(adapter: PlatformAdapter): void {
  adapters.set(adapter.key, adapter);
}

export function resolve(key: string): PlatformAdapter {
  const adapter = adapters.get(key as PlatformKey);
  if (!adapter) {
    // Fail closed: an unregistered channel is refused, never defaulted.
    throw new Error(`No adapter registered for platform "${key}".`);
  }
  return adapter;
}

export function registered(): PlatformKey[] {
  return [...adapters.keys()];
}

/**
 * The capability matrix served by GET /v1/capabilities and rendered by the
 * composer. Channels we cannot support stay absent rather than appearing as
 * "coming soon".
 */
export function capabilityMatrix(): Record<string, PlatformAdapter['capabilities']> {
  const out: Record<string, PlatformAdapter['capabilities']> = {};
  for (const [key, adapter] of adapters) out[key] = adapter.capabilities;
  return out;
}
