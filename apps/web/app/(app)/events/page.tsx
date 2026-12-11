import Link from 'next/link';
import { sql } from 'drizzle-orm';
import { db, listDeadLetters, openDeadLetterCount } from '@relay/core';
import { requireSession } from '@/lib/session';
import { ReplayButton } from './replay-button';

export const dynamic = 'force-dynamic';

/**
 * Events — the operational log.
 *
 * Four things can go wrong in four different places, so they get four views
 * rather than one table that only ever shows the path that happens to be
 * interesting today:
 *
 *   deliveries → what Relay sent to a consumer (and whether it was accepted)
 *   inbound    → what arrived from a provider
 *   webhooks   → the generic ingress queue
 *   dead       → what exhausted its retries
 */
type Tab = 'all' | 'deliveries' | 'inbound' | 'imessage' | 'webhooks' | 'dead';

const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'all', label: 'All events' },
  { key: 'deliveries', label: 'Outbound deliveries' },
  { key: 'inbound', label: 'Inbound messages' },
  { key: 'imessage', label: 'iMessage webhooks' },
  { key: 'webhooks', label: 'Ingress events' },
  { key: 'dead', label: 'Dead letters' },
];

type EventKind = 'inbound' | 'outbound' | 'publish' | 'webhook' | 'imessage';

const EVENT_KINDS: EventKind[] = ['inbound', 'outbound', 'publish', 'webhook', 'imessage'];

const EVENT_KIND_LABEL: Record<EventKind, string> = {
  inbound: 'Inbound',
  outbound: 'Outbound',
  publish: 'Publish',
  webhook: 'Webhook',
  imessage: 'iMessage',
};

interface FilterChannel {
  value: string;
  platform: string;
  label: string;
}

interface AllEventRow {
  kind: EventKind;
  id: string;
  platform: string;
  channel: string;
  summary: string;
  occurred_at: string;
  status: string;
  detail: string | null;
}

interface DeliveryRow {
  id: string;
  event_id: string;
  event_type: string;
  status: string;
  attempts: number;
  response_code: number | null;
  response_snippet: string | null;
  created_at: string;
  delivered_at: string | null;
  url: string;
  text: string | null;
}

interface InboundRow {
  id: string;
  body: string | null;
  sender_name: string | null;
  sent_at: string;
  platform: string;
  participant: string | null;
  conversation_id: string;
}

interface EventRow {
  id: string;
  platform: string;
  event_name: string;
  received_at: string;
  applied_at: string | null;
  attempts: number;
  last_error: string | null;
}

export default async function EventsPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; account?: string; kind?: string }>;
}) {
  const session = await requireSession();
  const { tab: rawTab, account: rawAccount, kind: rawKind } = await searchParams;
  const tab: Tab = (TABS.find((entry) => entry.key === rawTab)?.key ?? 'all') as Tab;
  const kind = EVENT_KINDS.includes(rawKind as EventKind) ? (rawKind as EventKind) : null;

  const tenantId = session.scope.tenantId;

  const counts = (
    await db.execute(sql`
      SELECT
        (SELECT count(*)::int FROM outbound_deliveries d
          JOIN webhook_endpoints e ON e.id = d.endpoint_id WHERE e.tenant_id = ${tenantId}) AS deliveries,
        (SELECT count(*)::int FROM messages
          WHERE tenant_id = ${tenantId} AND direction = 'inbound') AS inbound,
        (SELECT count(*)::int FROM imessage_events WHERE tenant_id = ${tenantId}) AS imessage,
        (SELECT count(*)::int FROM webhook_events WHERE tenant_id = ${tenantId}) AS webhooks,
        (SELECT count(*)::int FROM messages
          WHERE tenant_id = ${tenantId} AND direction IN ('inbound', 'outbound'))
        + (SELECT count(*)::int FROM post_targets pt
            JOIN posts p ON p.id = pt.post_id WHERE p.tenant_id = ${tenantId})
        + (SELECT count(*)::int FROM webhook_events WHERE tenant_id = ${tenantId})
        + (SELECT count(*)::int FROM imessage_events WHERE tenant_id = ${tenantId}) AS all_events
    `)
  ).rows as unknown as Array<{
    deliveries: number;
    inbound: number;
    imessage: number;
    webhooks: number;
    all_events: number;
  }>;

  const [deadLetters, openCount] = await Promise.all([
    listDeadLetters(session.scope, 20),
    openDeadLetterCount(session.scope),
  ]);

  const countFor = (key: Tab): number => {
    const row = counts[0];
    if (!row) return 0;
    if (key === 'all') return row.all_events;
    if (key === 'deliveries') return row.deliveries;
    if (key === 'inbound') return row.inbound;
    if (key === 'imessage') return row.imessage;
    if (key === 'webhooks') return row.webhooks;
    return openCount;
  };

  return (
    <>
      <div className="topbar">
        <h2>Events</h2>
        <span className="sub">Inbound, outbound and delivery outcomes</span>
      </div>

      <div className="page">
        <div className="toolbar" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 14 }}>
          {TABS.map((entry) => (
            <Link
              key={entry.key}
              href={`/events?tab=${entry.key}`}
              className={`chip ${entry.key === tab ? 'info' : 'neutral'}`}
              style={{ textDecoration: 'none' }}
            >
              {entry.label}
              <span className="mono" style={{ marginLeft: 6, color: 'inherit' }}>
                {countFor(entry.key)}
              </span>
            </Link>
          ))}
        </div>

        {tab === 'all' ? (
          <AllEvents tenantId={tenantId} account={rawAccount ?? null} kind={kind} />
        ) : null}
        {tab === 'deliveries' ? <Deliveries tenantId={session.scope.tenantId} /> : null}
        {tab === 'inbound' ? <Inbound tenantId={session.scope.tenantId} /> : null}
        {tab === 'imessage' ? <ImessageEvents tenantId={session.scope.tenantId} /> : null}
        {tab === 'webhooks' ? <Ingress tenantId={session.scope.tenantId} /> : null}
        {tab === 'dead' ? (
          <div className="card">
            <h4>Dead letters · {openCount} open</h4>
            {deadLetters.length === 0 ? (
              <div className="empty">
                <b>No dead letters</b>
                Poison payloads and exhausted retries land here with their error, so they can be
                replayed rather than silently lost.
              </div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Kind</th>
                    <th>Reference</th>
                    <th>Error</th>
                    <th>Attempts</th>
                    <th>Replayed</th>
                  </tr>
                </thead>
                <tbody>
                  {deadLetters.map((letter) => (
                    <tr key={letter.id}>
                      <td className="mono">{letter.kind}</td>
                      <td className="mono">{letter.refId}</td>
                      <td className="mono">{letter.error ?? '—'}</td>
                      <td className="mono">{letter.attempts}</td>
                      <td>
                        <span className={`chip ${letter.replayedAt ? 'ok' : 'warn'}`}>
                          {letter.replayedAt ? 'yes' : 'open'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <ReplayButton open={openCount} />
          </div>
        ) : null}
      </div>
    </>
  );
}

/**
 * Every channel event in one feed.
 *
 * Messages (inbound and outbound), publish legs, provider webhooks and iMessage
 * webhooks are unioned so an operator can answer "what happened on this channel"
 * without guessing which tab holds it.
 */
async function AllEvents({
  tenantId,
  account,
  kind,
}: {
  tenantId: string;
  account: string | null;
  kind: EventKind | null;
}) {
  const channels = (
    await db.execute(sql`
      SELECT id::text AS value, platform, COALESCE(display_name, username, platform) AS label
      FROM accounts
      WHERE tenant_id = ${tenantId}
      UNION ALL
      SELECT 'imessage:' || id::text, 'imessage', COALESCE(display_name, 'iMessage')
      FROM imessage_connections
      WHERE tenant_id = ${tenantId}
      ORDER BY platform, label
    `)
  ).rows as unknown as FilterChannel[];

  const selected = channels.find((channel) => channel.value === account) ?? null;
  const selectedPlatform = selected?.platform ?? null;
  const selectedAccountId =
    selected && !selected.value.startsWith('imessage:') ? selected.value : null;
  const selectedImessageId = selected?.value.startsWith('imessage:')
    ? selected.value.slice('imessage:'.length)
    : null;

  const union = sql`
    SELECT 'inbound' AS kind, m.id::text AS id, a.platform AS platform,
           COALESCE(a.display_name, a.username, a.platform) AS channel,
           COALESCE(m.body, '(no text)') AS summary, m.sent_at AS occurred_at,
           m.status AS status, m.sender_name AS detail
    FROM messages m
    JOIN accounts a ON a.id = m.account_id
    WHERE m.tenant_id = ${tenantId} AND m.direction = 'inbound'
      AND (${selectedAccountId}::uuid IS NULL OR m.account_id = ${selectedAccountId}::uuid)
      AND (${selectedPlatform}::text IS NULL OR a.platform = ${selectedPlatform}::text)

    UNION ALL
    SELECT 'outbound', m.id::text, a.platform,
           COALESCE(a.display_name, a.username, a.platform),
           COALESCE(m.body, '(no text)'), m.sent_at, m.status, NULL
    FROM messages m
    JOIN accounts a ON a.id = m.account_id
    WHERE m.tenant_id = ${tenantId} AND m.direction = 'outbound'
      AND (${selectedAccountId}::uuid IS NULL OR m.account_id = ${selectedAccountId}::uuid)
      AND (${selectedPlatform}::text IS NULL OR a.platform = ${selectedPlatform}::text)

    UNION ALL
    SELECT 'publish', pt.post_id::text || ':' || pt.account_id::text, pt.platform,
           COALESCE(a.display_name, a.username, a.platform),
           COALESCE(NULLIF(p.content, ''), 'Image post'),
           COALESCE(pt.published_at, pt.updated_at, pt.created_at), pt.status, pt.error_message
    FROM post_targets pt
    JOIN posts p ON p.id = pt.post_id
    JOIN accounts a ON a.id = pt.account_id
    WHERE p.tenant_id = ${tenantId}
      AND (${selectedAccountId}::uuid IS NULL OR pt.account_id = ${selectedAccountId}::uuid)
      AND (${selectedPlatform}::text IS NULL OR pt.platform = ${selectedPlatform}::text)

    UNION ALL
    SELECT 'webhook', w.id, w.platform,
           COALESCE(a.display_name, a.username, w.platform),
           w.event_name, w.received_at,
           CASE
             WHEN w.applied_at IS NOT NULL THEN 'applied'
             WHEN w.last_error IS NOT NULL THEN 'retrying'
             ELSE 'queued'
           END,
           w.last_error
    FROM webhook_events w
    LEFT JOIN accounts a ON a.id = w.account_id
    WHERE w.tenant_id = ${tenantId}
      AND (
        ${selectedAccountId}::uuid IS NULL
        OR w.account_id = ${selectedAccountId}::uuid
        OR (
          w.account_id IS NULL
          AND ${selectedPlatform}::text IS NOT NULL
          AND w.platform = ${selectedPlatform}::text
        )
      )
      AND (${selectedPlatform}::text IS NULL OR w.platform = ${selectedPlatform}::text)

    UNION ALL
    SELECT 'imessage', e.webhook_id, 'imessage',
           COALESCE(ic.display_name, 'iMessage'), e.event_type, e.received_at,
           'received', e.payload->>'contact'
    FROM imessage_events e
    JOIN imessage_connections ic ON ic.id = e.connection_id AND ic.tenant_id = e.tenant_id
    WHERE e.tenant_id = ${tenantId}
      AND (${selectedPlatform}::text IS NULL OR ${selectedPlatform}::text = 'imessage')
      AND (${selectedImessageId}::uuid IS NULL OR e.connection_id = ${selectedImessageId}::uuid)
  `;

  const rows = (
    await db.execute(sql`
      SELECT * FROM (${union}) AS events
      WHERE (${kind}::text IS NULL OR events.kind = ${kind})
      ORDER BY events.occurred_at DESC
      LIMIT 100
    `)
  ).rows as unknown as AllEventRow[];

  return (
    <>
      <form
        method="get"
        action="/events"
        className="toolbar"
        style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}
      >
        <input type="hidden" name="tab" value="all" />

        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="mono">Channel</span>
          <select
            className="field"
            name="account"
            defaultValue={selected?.value ?? ''}
            style={{ width: 220 }}
          >
            <option value="">All connected channels</option>
            {channels.map((channel) => (
              <option key={channel.value} value={channel.value}>
                {channel.label} · {channel.platform}
              </option>
            ))}
          </select>
        </label>

        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="mono">Type</span>
          <select className="field" name="kind" defaultValue={kind ?? ''} style={{ width: 160 }}>
            <option value="">All types</option>
            {EVENT_KINDS.map((eventKind) => (
              <option key={eventKind} value={eventKind}>
                {EVENT_KIND_LABEL[eventKind]}
              </option>
            ))}
          </select>
        </label>

        <button className="btn sm" type="submit">
          Apply
        </button>
        <Link className="btn ghost sm" href="/events?tab=all">
          Reset
        </Link>
        <span className="mono" style={{ marginLeft: 'auto' }}>
          {rows.length} shown · newest first
        </span>
      </form>

      {rows.length === 0 ? (
        <div className="card empty">
          <b>No events for this view</b>
          Inbound and outbound messages, publishes, provider webhooks and iMessage events from every
          connected channel appear here.
        </div>
      ) : (
        <div className="card flush">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Type</th>
                <th>Channel</th>
                <th>Event</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={`${row.kind}:${row.id}:${row.occurred_at}`}>
                  <td className="mono">{relative(row.occurred_at)}</td>
                  <td>
                    <span className={`chip ${eventKindTone(row.kind)}`}>
                      {EVENT_KIND_LABEL[row.kind] ?? row.kind}
                    </span>
                  </td>
                  <td>
                    <b>{row.channel}</b>
                    <div className="mono">{row.platform}</div>
                  </td>
                  <td style={{ maxWidth: 560, overflowWrap: 'anywhere' }}>
                    {row.summary}
                    {row.detail ? (
                      <div className="mono" style={{ color: 'var(--muted)', marginTop: 2 }}>
                        {row.detail}
                      </div>
                    ) : null}
                  </td>
                  <td>
                    <span className={`chip ${statusTone(row.status)}`}>{row.status}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function eventKindTone(kind: EventKind): string {
  if (kind === 'inbound') return 'info';
  if (kind === 'publish') return 'info';
  return 'neutral';
}

function statusTone(status: string): string {
  const value = status.toLowerCase();
  if (['published', 'delivered', 'sent', 'received', 'applied', 'read', 'ok'].includes(value)) {
    return 'ok';
  }
  if (['failed', 'error', 'dead_lettered', 'dead'].includes(value)) return 'bad';
  if (['pending', 'queued', 'retrying', 'sending', 'scheduled', 'draft'].includes(value)) {
    return 'warn';
  }
  return 'neutral';
}

/** What Relay sent to a consumer, and what the consumer answered. */
async function Deliveries({ tenantId }: { tenantId: string }) {
  const rows = (
    await db.execute(sql`
      SELECT d.id, d.event_id, d.event_type, d.status, d.attempts, d.response_code,
             d.response_snippet, d.created_at, d.delivered_at, e.url,
             d.payload->'message'->>'text' AS text
      FROM outbound_deliveries d
      JOIN webhook_endpoints e ON e.id = d.endpoint_id
      WHERE e.tenant_id = ${tenantId}
      ORDER BY d.created_at DESC
      LIMIT 50
    `)
  ).rows as unknown as DeliveryRow[];

  if (rows.length === 0) {
    return (
      <div className="card empty">
        <b>Nothing delivered yet</b>
        Relay posts to a registered endpoint whenever a message is received or sent. Register one
        under Settings → Webhook endpoints, or from the API.
      </div>
    );
  }

  return (
    <div className="card flush">
      <table>
        <thead>
          <tr>
            <th>Event</th>
            <th>Endpoint</th>
            <th>Status</th>
            <th>Attempts</th>
            <th>Response</th>
            <th>When</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td>
                <b className="mono">{row.event_type}</b>
                {row.text ? (
                  <div className="mono" style={{ color: 'var(--muted)', marginTop: 2 }}>
                    “{row.text}”
                  </div>
                ) : null}
              </td>
              <td className="mono" style={{ maxWidth: 240, overflowWrap: 'anywhere' }}>
                {row.url}
              </td>
              <td>
                <span className={`chip ${deliveryTone(row.status)}`}>{row.status}</span>
              </td>
              <td className="mono">{row.attempts}</td>
              <td className="mono">
                {row.response_code ?? '—'}
                {row.response_snippet ? ` · ${row.response_snippet.slice(0, 40)}` : ''}
              </td>
              <td className="mono">{relative(row.delivered_at ?? row.created_at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * What actually arrived from a person.
 *
 * This reads stored messages rather than provider update rows, because inbound
 * can arrive two ways — a webhook push or a getUpdates pull — and only the
 * message table covers both. It is also what an operator means by "inbound".
 */
async function Inbound({ tenantId }: { tenantId: string }) {
  const rows = (
    await db.execute(sql`
      SELECT m.id, m.body, m.sender_name, m.sent_at, m.conversation_id,
             a.platform, c.participant->>'name' AS participant
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN accounts a ON a.id = m.account_id
      WHERE m.tenant_id = ${tenantId} AND m.direction = 'inbound'
      ORDER BY m.sent_at DESC
      LIMIT 50
    `)
  ).rows as unknown as InboundRow[];

  if (rows.length === 0) {
    return (
      <div className="card empty">
        <b>No inbound messages yet</b>
        Send a message to a connected bot from Telegram and it appears here.
      </div>
    );
  }

  return (
    <div className="card flush">
      <table>
        <thead>
          <tr>
            <th>From</th>
            <th>Message</th>
            <th>Channel</th>
            <th>Received</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td>
                <b>{row.sender_name ?? row.participant ?? 'Unknown'}</b>
                <div className="mono">{row.conversation_id.slice(0, 8)}</div>
              </td>
              <td style={{ maxWidth: 420, overflowWrap: 'anywhere' }}>
                {row.body ?? '(no text)'}
              </td>
              <td className="mono">{row.platform}</td>
              <td className="mono">{relative(row.sent_at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * What LoopMessage actually sent us.
 *
 * This is the first place to look when an iMessage is not in the Inbox: an empty
 * list means the provider never reached the ingress (wrong URL or secret), while
 * a listed event means the problem is downstream.
 */
async function ImessageEvents({ tenantId }: { tenantId: string }) {
  const rows = (
    await db.execute(sql`
      SELECT e.webhook_id, e.event_type, e.received_at,
             e.payload->>'contact' AS contact,
             e.payload->>'messageId' AS message_id
      FROM imessage_events e
      WHERE e.tenant_id = ${tenantId}
      ORDER BY e.received_at DESC
      LIMIT 50
    `)
  ).rows as unknown as Array<{
    webhook_id: string;
    event_type: string;
    received_at: string;
    contact: string | null;
    message_id: string | null;
  }>;

  if (rows.length === 0) {
    return (
      <div className="card empty">
        <b>No iMessage webhooks received</b>
        LoopMessage has never reached the ingress. Check that the webhook URL on the Channels card
        is the public tunnel, that the sandbox webhook header matches the secret, and that the
        ingress is running.
      </div>
    );
  }

  return (
    <div className="card flush">
      <table>
        <thead>
          <tr>
            <th>Event</th>
            <th>Contact</th>
            <th>Message</th>
            <th>Webhook id</th>
            <th>Received</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.webhook_id}>
              <td>
                <span className={`chip ${row.event_type === 'message_inbound' ? 'ok' : 'neutral'}`}>
                  {row.event_type}
                </span>
              </td>
              <td className="mono">{row.contact ?? '—'}</td>
              <td className="mono">{row.message_id ?? '—'}</td>
              <td className="mono">{row.webhook_id}</td>
              <td className="mono">{relative(row.received_at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The generic ingress queue (non-Telegram providers). */
async function Ingress({ tenantId }: { tenantId: string }) {
  const rows = (
    await db.execute(sql`
      SELECT id, platform, event_name, received_at, applied_at, attempts, last_error
      FROM webhook_events
      WHERE tenant_id = ${tenantId}
      ORDER BY received_at DESC
      LIMIT 50
    `)
  ).rows as unknown as EventRow[];

  if (rows.length === 0) {
    return (
      <div className="card empty">
        <b>No ingress events</b>
        Signed payloads posted to the ingress appear here. Telegram traffic is recorded under
        Inbound updates.
      </div>
    );
  }

  return (
    <div className="card flush">
      <table>
        <thead>
          <tr>
            <th>Event id</th>
            <th>Platform</th>
            <th>Name</th>
            <th>Received</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.id}-${row.received_at}`}>
              <td className="mono">{row.id}</td>
              <td className="mono">{row.platform}</td>
              <td className="mono">{row.event_name}</td>
              <td className="mono">{relative(row.received_at)}</td>
              <td>
                {row.applied_at ? (
                  <span className="chip ok">applied</span>
                ) : row.last_error ? (
                  <span className="chip bad" title={row.last_error}>
                    retrying ({row.attempts})
                  </span>
                ) : (
                  <span className="chip neutral">queued</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function deliveryTone(status: string): string {
  if (status === 'delivered') return 'ok';
  if (status === 'dead_lettered') return 'bad';
  if (status === 'pending') return 'warn';
  return 'neutral';
}

function relative(iso: string | null): string {
  if (!iso) return '—';
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
