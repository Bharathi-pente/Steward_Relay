/**
 * Seed a demo customer so the UI has something real to render.
 *
 * Deliberately goes through the same services the API uses — if this works,
 * the screens are showing genuine data, not fixtures.
 *
 * Run: npx tsx scripts/seed-demo.ts
 */
import { sql } from 'drizzle-orm';
import {
  db,
  createProfile,
  upsertAccount,
  upsertConversation,
  upsertMessage,
  bumpUnread,
  upsertDailyMetrics,
  recordSyncState,
  insertOutboundPlaceholder,
} from '../packages/core/src/index';
import { telegramAdapter, whatsappAdapter, slackAdapter, capabilityMatrix } from '../packages/adapters/src/index';

const TENANT = '00000000-0000-4000-8000-0000000000aa';

async function main() {
  // Demo creds must never mix with a live WhatsApp/Meta connector or production data.
  if (process.env.NODE_ENV === 'production' || process.env.WHATSAPP_ENABLED === 'true') {
    console.error(
      'Refusing to seed demo data while NODE_ENV=production or WHATSAPP_ENABLED=true. Use an isolated demo environment.'
    );
    process.exit(1);
  }
  await db.execute(sql`
    INSERT INTO tenants (id, name) VALUES (${TENANT}, 'Acme Corp')
    ON CONFLICT (id) DO NOTHING
  `);

  const { profile } = await createProfile({
    tenantId: TENANT,
    externalId: 'cus_demo_001',
    name: 'Acme Corp',
  });

  const matrix = capabilityMatrix();

  const telegram = await upsertAccount({
    profileId: profile.id,
    tenantId: TENANT,
    platform: 'telegram',
    platformAccountRef: '4242',
    displayName: '@acme_announce',
    status: 'active',
    capabilities: matrix.telegram as unknown as Record<string, unknown>,
    credential: { token: 'demo-token-telegram', accountRef: '4242' },
  });

  const whatsapp = await upsertAccount({
    profileId: profile.id,
    tenantId: TENANT,
    platform: 'whatsapp',
    platformAccountRef: 'phone_1001',
    displayName: 'Acme Support',
    status: 'active',
    capabilities: matrix.whatsapp as unknown as Record<string, unknown>,
    credential: { token: 'demo-token-whatsapp', accountRef: 'phone_1001' },
  });

  const slack = await upsertAccount({
    profileId: profile.id,
    tenantId: TENANT,
    platform: 'slack',
    platformAccountRef: 'team_acme',
    displayName: '#support',
    status: 'needs_reconnect',
    capabilities: matrix.slack as unknown as Record<string, unknown>,
  });

  const now = Date.now();
  const minutesAgo = (n: number) => new Date(now - n * 60_000).toISOString();

  // ── WhatsApp thread: the one with unread messages ──────────────────────
  const waConv = await upsertConversation({
    accountId: whatsapp.id,
    profileId: profile.id,
    tenantId: TENANT,
    platform: 'whatsapp',
    platformThreadRef: '13105550100',
    participant: { name: 'Jane Doe', handle: '+1 310 •• 4471' },
    lastMessageAt: minutesAgo(2),
    lastMessagePreview: 'Can you do delivery on Friday?',
  });

  await upsertMessage({
    conversationId: waConv, accountId: whatsapp.id, profileId: profile.id, tenantId: TENANT,
    platformMessageRef: 'wa_1', direction: 'inbound', status: 'received',
    body: 'Hi, is this still available?', senderName: 'Jane Doe', sentAt: minutesAgo(8),
  });
  await upsertMessage({
    conversationId: waConv, accountId: whatsapp.id, profileId: profile.id, tenantId: TENANT,
    platformMessageRef: 'wa_2', direction: 'outbound', status: 'read',
    body: 'Yes — it is. Want me to hold it for you?', sentAt: minutesAgo(6),
  });
  await upsertMessage({
    conversationId: waConv, accountId: whatsapp.id, profileId: profile.id, tenantId: TENANT,
    platformMessageRef: 'wa_3', direction: 'inbound', status: 'received',
    body: 'That would be great. Can you do delivery on Friday?', senderName: 'Jane Doe', sentAt: minutesAgo(2),
  });
  await bumpUnread(waConv);
  await bumpUnread(waConv);

  // ── Telegram thread ────────────────────────────────────────────────────
  const tgConv = await upsertConversation({
    accountId: telegram.id,
    profileId: profile.id,
    tenantId: TENANT,
    platform: 'telegram',
    platformThreadRef: '9001',
    participant: { name: 'Marcus Webb', handle: '@marcus_webb' },
    lastMessageAt: minutesAgo(65),
    lastMessagePreview: 'Got it — thanks.',
  });

  await upsertMessage({
    conversationId: tgConv, accountId: telegram.id, profileId: profile.id, tenantId: TENANT,
    platformMessageRef: 'tg_1', direction: 'outbound', status: 'sent',
    body: "Friday's post is scheduled for 14:00 UTC.", sentAt: minutesAgo(70),
  });
  await upsertMessage({
    conversationId: tgConv, accountId: telegram.id, profileId: profile.id, tenantId: TENANT,
    platformMessageRef: 'tg_2', direction: 'inbound', status: 'received',
    body: 'Got it — thanks.', senderName: 'Marcus Webb', sentAt: minutesAgo(65),
  });

  // ── Slack thread ───────────────────────────────────────────────────────
  const slConv = await upsertConversation({
    accountId: slack.id,
    profileId: profile.id,
    tenantId: TENANT,
    platform: 'slack',
    platformThreadRef: 'C0SUPPORT',
    participant: { name: 'Acme Support', handle: '#support' },
    lastMessageAt: minutesAgo(180),
    lastMessagePreview: 'Deploy is green, shipping now.',
  });

  await upsertMessage({
    conversationId: slConv, accountId: slack.id, profileId: profile.id, tenantId: TENANT,
    platformMessageRef: 'sl_1', direction: 'inbound', status: 'received',
    body: 'Deploy is green, shipping now.', senderName: 'Acme Support', sentAt: minutesAgo(180),
  });

  // ── An outbound queued placeholder, so status states are visible ───────
  await insertOutboundPlaceholder({
    conversationId: tgConv, accountId: telegram.id, profileId: profile.id, tenantId: TENANT,
    body: 'Sending the deck now.', idempotencyKey: 'seed-key-1',
  });

  // ── Analytics: 14 days of real rows, sync state set ────────────────────
  for (let i = 13; i >= 0; i--) {
    const date = new Date(now - i * 86_400_000).toISOString().slice(0, 10);
    const base = 900 + Math.round(Math.sin(i) * 300) + i * 40;
    await upsertDailyMetrics({
      profileId: profile.id,
      date,
      platform: 'whatsapp',
      attribution: 'received',
      metrics: {
        impressions: base,
        reach: Math.round(base * 0.78),
        likes: Math.round(base * 0.05),
        comments: Math.round(base * 0.008),
        shares: Math.round(base * 0.003),
        saves: Math.round(base * 0.006),
      },
    });
  }

  await recordSyncState({
    scope: 'account',
    scopeId: whatsapp.id,
    dataAsOf: new Date(now - 20 * 60_000).toISOString(),
  });

  // ── Two webhook events so the Events screen is populated ───────────────
  await db.execute(sql`
    INSERT INTO webhook_events (id, platform, event_name, payload, applied_at)
    VALUES
      ('tg_90011_101', 'telegram', 'message.received', '{"text":"Got it"}'::jsonb, now()),
      ('wa_wamid_DEMO', 'whatsapp', 'message.received', '{"text":"Hi"}'::jsonb, now())
    ON CONFLICT DO NOTHING
  `);

  console.log('seeded');
  console.log('  profile:', profile.id);
  console.log('  accounts: telegram, whatsapp (active), slack (needs reconnect)');
  console.log('  3 conversations, 6 messages, 14 days of analytics');
  console.log('  adapters registered:', Object.keys(matrix).join(', '));
  process.exit(0);
}

main().catch((error) => {
  console.error('seed failed:', error);
  process.exit(1);
});
