/**
 * Create a user who can sign in to the Relay UI.
 *
 *   npm run user:create -- --email you@company.com --password secret123
 *   npm run user:create -- --email ops@acme.com --password secret123 --role admin
 *
 * A user reaches a tenant through a membership; the first user on a tenant
 * becomes its owner.
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { db, pool } from '../packages/core/src/db/client';
import { createUser, type Role } from '../packages/core/src/security/auth';

const DEFAULT_TENANT = '00000000-0000-4000-8000-0000000000aa';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const email = arg('email');
  const password = arg('password');
  const name = arg('name');
  const role = (arg('role') ?? 'owner') as Role;
  const tenantId = arg('tenant') ?? DEFAULT_TENANT;

  if (!email || !password) {
    console.error('Usage: npm run user:create -- --email you@x.com --password secret123');
    process.exitCode = 1;
    return;
  }

  // The tenant must exist before a membership can point at it.
  await db.execute(sql`
    INSERT INTO tenants (id, name) VALUES (${tenantId}, ${arg('tenant-name') ?? 'Acme Corp'})
    ON CONFLICT (id) DO NOTHING
  `);

  try {
    const { user, tenantId: resolvedTenant } = await createUser({
      email,
      password,
      name,
      role,
      tenantId,
    });

    console.log('');
    console.log('User created.');
    console.log(`  email   ${user.email}`);
    console.log(`  role    ${role}`);
    console.log(`  tenant  ${resolvedTenant.slice(0, 8)}`);
    console.log('');
    console.log('Sign in at http://localhost:3000/login, then generate a developer');
    console.log('token from the "Developer tokens" page.');
    console.log('');
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error('user:create failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
