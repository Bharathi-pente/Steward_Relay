'use server';

import { revalidatePath } from 'next/cache';
import {
  getAccount,
  listWhatsAppAccounts,
  markDisconnected,
  markWhatsAppSubscription,
  readCredential,
  saveWhatsAppAccount,
  saveWhatsAppTemplates,
  setAccountHealth,
  whatsappConfigured,
  whatsappWebhookUrl,
} from '@relay/core';
import { resolve } from '@relay/adapters';
import { requireSession } from '@/lib/session';
import type { ActionState } from './telegram-actions';

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'Request failed.';
}

async function findWhatsAppConfig(scope: Parameters<typeof listWhatsAppAccounts>[0], profileId: string, accountId: string) {
  const accounts = await listWhatsAppAccounts(scope, profileId);
  return accounts.find((account) => account.id === accountId) ?? null;
}

/**
 * Connect or rotate a live WhatsApp account. Validation happens against the
 * pinned Graph API before a single credential is stored.
 */
export async function connectWhatsAppAccount(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  const session = await requireSession();
  if (!session.profileId) return { error: 'Create a profile before connecting a channel.' };
  if (!whatsappConfigured()) {
    return {
      error:
        'WhatsApp is not configured. Set WHATSAPP_ENABLED=true, WHATSAPP_APP_ID and the real WHATSAPP_APP_SECRET in .env, then restart.',
    };
  }

  const label = String(formData.get('label') ?? '').trim();
  const wabaId = String(formData.get('wabaId') ?? '').trim();
  const phoneNumberId = String(formData.get('phoneNumberId') ?? '').trim();
  const accessToken = String(formData.get('accessToken') ?? '').trim();
  const businessPortfolioId = String(formData.get('businessPortfolioId') ?? '').trim();

  if (!wabaId) return { error: 'Enter the WhatsApp Business Account (WABA) ID.' };
  if (!phoneNumberId) return { error: 'Enter the Phone Number ID.' };
  if (!accessToken) return { error: 'Paste the Meta access token.' };

  try {
    const adapter = resolve('whatsapp');
    const connected = await adapter.connect.complete(
      { profileId: session.profileId },
      { label, wabaId, phoneNumberId, accessToken, businessPortfolioId }
    );

    await saveWhatsAppAccount({
      scope: session.scope,
      profileId: session.profileId,
      connected,
      label: label || connected.displayName,
      capabilities: adapter.capabilities as unknown as Record<string, unknown>,
    });

    revalidatePath('/channels');
    return {
      ok: true,
      message: `Connected ${connected.displayName ?? phoneNumberId}. Configure the callback URL in Meta, then subscribe the app to the WABA.`,
    };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function subscribeWhatsAppAccount(accountId: string): Promise<ActionState> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'whatsapp') return { error: 'Not a WhatsApp account.' };
    const credential = await readCredential(account.id);
    const adapter = resolve('whatsapp');
    if (!adapter.connect.subscribe) return { error: 'Subscription is not supported.' };
    const result = await adapter.connect.subscribe(
      {
        id: account.id,
        platform: 'whatsapp',
        platformAccountRef: account.platformAccountRef,
      },
      { token: credential.token, accountRef: credential.accountRef, extra: credential.extra }
    );
    if (!result.subscribed) return { error: 'Meta did not confirm the WABA subscription.' };
    await markWhatsAppSubscription(account.id);
    revalidatePath('/channels');
    return { ok: true, message: 'Meta app subscribed to this WABA.' };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function checkWhatsAppAccount(accountId: string): Promise<ActionState> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    const credential = await readCredential(account.id);
    const adapter = resolve('whatsapp');
    const health = await adapter.connect.health(
      {
        id: account.id,
        platform: 'whatsapp',
        platformAccountRef: account.platformAccountRef,
        displayName: account.displayName ?? undefined,
      },
      { token: credential.token, accountRef: credential.accountRef, extra: credential.extra }
    );
    await setAccountHealth(account.id, health);
    revalidatePath('/channels');
    return health.needsReconnect
      ? { error: health.issues.join(' ') || 'Credentials need attention.' }
      : { ok: true, message: 'Meta accepted the access token for this sender.' };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function syncWhatsAppTemplates(accountId: string): Promise<ActionState> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'whatsapp') return { error: 'Not a WhatsApp account.' };
    const credential = await readCredential(account.id);
    const adapter = resolve('whatsapp');
    if (!adapter.inbox?.listTemplates) return { error: 'Template sync is not supported.' };
    const result = await adapter.inbox.listTemplates(
      { id: account.id, platform: 'whatsapp', platformAccountRef: account.platformAccountRef },
      { token: credential.token, accountRef: credential.accountRef, extra: credential.extra }
    );
    const count = await saveWhatsAppTemplates(session.scope, account.id, result.items);
    revalidatePath('/channels');
    revalidatePath('/inbox');
    return { ok: true, message: `Synced ${count} template${count === 1 ? '' : 's'} from Meta.` };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function disconnectWhatsAppAccount(accountId: string): Promise<ActionState> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'whatsapp') return { error: 'Not a WhatsApp account.' };
    await markDisconnected(account.id);
    revalidatePath('/channels');
    return {
      ok: true,
      message: `Disconnected. Sends and inbound routing are disabled; history is kept. Callback: ${whatsappWebhookUrl()}`,
    };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function reconnectWhatsAppAccount(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  const session = await requireSession();
  if (!session.profileId) return { error: 'No profile.' };
  const accountId = String(formData.get('accountId') ?? '');
  if (!accountId) return { error: 'Missing account.' };

  const existing = await findWhatsAppConfig(session.scope, session.profileId, accountId);
  if (!existing) return { error: 'WhatsApp account not found.' };

  const form = new FormData();
  form.set('label', String(formData.get('label') ?? existing.displayName ?? ''));
  form.set('wabaId', existing.wabaId ?? '');
  form.set('phoneNumberId', existing.phoneNumberId ?? '');
  form.set('accessToken', String(formData.get('accessToken') ?? ''));
  const result = await connectWhatsAppAccount({}, form);
  if (result.ok) revalidatePath('/channels');
  return result;
}
