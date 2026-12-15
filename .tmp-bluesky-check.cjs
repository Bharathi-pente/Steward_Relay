const { Client } = require('C:/projects/steward_relay/node_modules/pg');

const client = new Client({
  connectionString: 'postgres://postgres:postgres@localhost:5432/steward_relay',
});

(async () => {
  await client.connect();
  const accounts = await client.query(
    "select id, display_name, platform_account_ref, status, created_at from accounts where platform='bluesky' order by created_at"
  );
  console.log('ACCOUNTS', JSON.stringify(accounts.rows, null, 1));

  const legs = await client.query(`
    select p.id as post_id, left(coalesce(p.content,''), 120) as content, p.status as post_status,
           p.created_at, pt.account_id, pt.status as leg_status, pt.attempts,
           pt.error_message, pt.platform_url, pt.next_attempt_at, pt.updated_at
    from post_targets pt
    join posts p on p.id = pt.post_id
    where pt.platform = 'bluesky'
    order by p.created_at desc
    limit 12
  `);
  console.log('LEGS', JSON.stringify(legs.rows, null, 1));

  await client.end();
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
