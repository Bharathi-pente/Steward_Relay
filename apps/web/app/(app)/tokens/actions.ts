'use server';

import { revalidatePath } from 'next/cache';
import { canManageTokens, createApiKey, revokeApiKey } from '@relay/core';
import { requireSession } from '@/lib/session';

export interface TokenState {
  created?: { name: string; token: string; prefix: string };
  error?: string;
}

/**
 * Mint a developer token.
 *
 * The plaintext is returned once, into this result. It is never stored anywhere
 * readable again — the database keeps only a hash and a prefix.
 */
export async function createToken(_prev: TokenState, formData: FormData): Promise<TokenState> {
  const session = await requireSession();

  if (!canManageTokens(session.role)) {
    return { error: 'Only an owner or admin can create developer tokens.' };
  }

  const name = String(formData.get('name') ?? '').trim();
  if (!name) return { error: 'Give the token a name so you can identify it later.' };

  const readOnly = formData.get('readOnly') === 'on';
  const expiresInDays = formData.get('days') ? Number(formData.get('days')) : undefined;

  try {
    const { apiKey, plaintext } = await createApiKey({
      tenantId: session.scope.tenantId,
      name,
      scope: 'tenant',
      permission: readOnly ? 'read' : 'write',
      expiresInDays: expiresInDays && expiresInDays > 0 ? expiresInDays : undefined,
    });

    revalidatePath('/tokens');
    return {
      created: { name: apiKey.name, token: plaintext, prefix: apiKey.keyPrefix },
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not create the token.' };
  }
}

export async function revokeToken(keyId: string): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();

  if (!canManageTokens(session.role)) {
    return { ok: false, error: 'Only an owner or admin can revoke tokens.' };
  }

  try {
    const ok = await revokeApiKey(session.scope.tenantId, keyId);
    revalidatePath('/tokens');
    return ok ? { ok: true } : { ok: false, error: 'Token not found.' };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Revoke failed.' };
  }
}
