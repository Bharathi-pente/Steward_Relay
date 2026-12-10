import { describe, expect, it } from 'vitest';
import { register, registered, resolve, capabilityMatrix } from '../src/registry';
import type { PlatformAdapter } from '../src/types';

function stub(key: PlatformAdapter['key']): PlatformAdapter {
  return {
    key,
    capabilities: {
      publish: true,
      inbox: true,
      analytics: false,
      media: { maxItems: 1, images: true, video: false, maxBytes: 1024 },
      postTypes: ['text'],
      features: {
        typing: true,
        readReceipts: true,
        edit: false,
        delete: false,
        reactions: false,
        templates: false,
      },
      rules: {
        replyWindowHours: null,
        requiresTemplate: false,
        canStartConversation: true,
        perMessageStatus: false,
      },
    },
    connect: {
      async start() {
        return { kind: 'code', code: 'ABC', instructions: [], expiresAt: '' };
      },
      async complete() {
        throw new Error('unused');
      },
      async health() {
        return { tokenValid: true, canPost: true, canFetch: true, needsReconnect: false, issues: [] };
      },
      async disconnect() {},
    },
    webhook: {
      verify: () => true,
      parse: () => [],
    },
    limits: { velocityPerHour: 10 },
  };
}

describe('adapter registry', () => {
  it('refuses to resolve a channel that was never registered', () => {
    // Fail closed, never default to some adapter.
    expect(() => resolve('whatsapp')).toThrow(/No adapter registered/);
  });

  it('resolves a registered channel', () => {
    register(stub('telegram'));
    expect(resolve('telegram').key).toBe('telegram');
    expect(registered()).toContain('telegram');
  });

  it('serves the capability matrix the composer renders from', () => {
    register(stub('slack'));
    const matrix = capabilityMatrix();
    expect(matrix.slack?.features.typing).toBe(true);
  });
});
