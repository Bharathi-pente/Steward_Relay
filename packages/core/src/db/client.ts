import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { config } from '../config';
import * as schema from './schema';

/**
 * One pool, pinned on globalThis so a hot reload does not leak connections.
 */
declare global {
  // eslint-disable-next-line no-var
  var __relayDb: { pool: Pool; db: ReturnType<typeof drizzle> } | undefined;
}

function create() {
  const pool = new Pool({
    connectionString: config.DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  return { pool, db: drizzle(pool, { schema }) };
}

export const { pool, db } = globalThis.__relayDb ?? create();
globalThis.__relayDb = { pool, db };

export type Db = typeof db;
export { schema };

/**
 * `db.execute` returns a driver `QueryResult`. This is the one place that
 * bridges it to a typed row array, so services never repeat the cast.
 */
export function rows<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows ?? [];
}

/** Like `rows`, but throws when nothing came back — for queries that must hit. */
export function row<T>(result: unknown, message = 'Not found.'): T {
  const found = rows<T>(result)[0];
  if (!found) {
    const error = new Error(message);
    (error as Error & { status?: number }).status = 404;
    throw error;
  }
  return found;
}

/**
 * Postgres array literals.
 *
 * Drizzle interpolates a JS array as nothing at all, which produces a syntax
 * error rather than a wrong value. Every `text[]` / `uuid[]` column therefore
 * has to be written as an explicit literal.
 */
export function textArray(values: string[] | null | undefined, type = 'text') {
  const safe = values ?? [];
  // These are SQL *literals*, so they need single quotes (with internal ones
  // doubled). Double quotes would make each element an identifier, which
  // Postgres reads as a column reference — `ARRAY["message.received"]` fails
  // with `column "message.received" does not exist`.
  const literal = safe
    .map((value) => `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`)
    .join(',');
  return sql.raw(`ARRAY[${literal}]::${type}[]`);
}
