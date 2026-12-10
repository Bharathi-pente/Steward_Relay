import {
  pgTable,
  text,
  timestamp,
  uuid,
  smallint,
  boolean,
  jsonb,
  index,
  primaryKey,
} from 'drizzle-orm/pg-core';

/**
 * Tenancy, in one place:
 *   tenant → profile (external_id = Steward's customer id) → account → conversation → message
 *
 * P0 needs the tenant, profile and event tables only.
 * Accounts, conversations and messages arrive in P1 and P2.
 */

export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  status: text('status').notNull().default('active'),
  plan: text('plan').notNull().default('standard'),
  /** Write-path flag: message bodies are never stored for this tenant. */
  zeroRetention: boolean('zero_retention').notNull().default(false),
  /** null = indefinite, which is the default. */
  messageRetentionDays: smallint('message_retention_days'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const profiles = pgTable(
  'profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    /**
     * Steward's own customer id. Every inbound event carries it back, which is
     * what makes routing an event free — no lookup table.
     */
    externalId: text('external_id').notNull(),
    name: text('name').notNull(),
    timezone: text('timezone').notNull().default('UTC'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    // Makes onboarding idempotent: a retried signup inserts nothing.
    index('ix_profiles_tenant_external_id').on(table.tenantId, table.externalId),
    index('ix_profiles_tenant_deleted').on(table.tenantId, table.deletedAt),
  ]
);

/**
 * The backbone, not a debug table. Ingress writes here before anyone interprets
 * the payload, which is what gives dedupe, replay and audit from one structure.
 *
 * `id` is the PROVIDER event id — never a uuid. Ingress dedupes on it.
 *
 * MANAGED BY SQL: this table is declaratively partitioned by month on
 * received_at. Drizzle cannot express partitioning, so the migration is
 * hand-written and this definition must not be regenerated over it.
 */
export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: text('id').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    tenantId: uuid('tenant_id'),
    profileId: uuid('profile_id'),
    accountId: uuid('account_id'),
    platform: text('platform').notNull(),
    eventName: text('event_name').notNull(),
    /** Pruned at 30 days, or never written for zero-retention tenants. */
    payload: jsonb('payload'),
    payloadPrunedAt: timestamp('payload_pruned_at', { withTimezone: true }),
    /** null = not yet applied */
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    attempts: smallint('attempts').notNull().default(0),
    lastError: text('last_error'),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    deadLetteredAt: timestamp('dead_lettered_at', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.id, table.receivedAt] }),
    index('ix_events_unapplied').on(table.nextAttemptAt),
    index('ix_events_tenant').on(table.tenantId, table.receivedAt),
  ]
);
