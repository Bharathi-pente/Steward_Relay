# Steward Relay — P0 Foundation

A minimum of setup, then the gate. If the gate fails, nothing else should be built.

## 1. Start dependencies

```powershell
docker compose up -d
```

Postgres `:5432`, Redis `:6379`, MinIO `:9000` (console `:9001`).

## 2. Configure

```powershell
Copy-Item .env.example .env
```

Fill in every value. `packages/core/src/config.ts` validates them at import, so a
missing secret stops the process instead of accepting unverified traffic.

Generate the two secrets:

```powershell
# CREDENTIAL_ENCRYPTION_KEY — 32 random bytes, base64
[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))

# TELEGRAM_WEBHOOK_SECRET — any random string
-join ((1..32) | ForEach-Object { '{0:x}' -f (Get-Random -Maximum 16) })
```

## 3. Install and migrate

```powershell
npm install
npm run db:migrate
```

Migrations run as their own step, never inside app startup — a rolling deploy
would run them concurrently.

## 4. Run

```powershell
npm run dev:web        # :3000  UI shell + /api/health
npm run dev:ingress    # :4000  webhook receiver
npm run dev:worker     #        applies events
```

## 5. Prove the gate

The exit criteria for P0, in order:

```powershell
# A validly signed event stores exactly one row
curl -X POST http://localhost:4000/api/webhooks/telegram ^
  -H "content-type: application/json" ^
  -H "x-telegram-bot-api-secret-token: %TELEGRAM_WEBHOOK_SECRET%" ^
  -d "{\"id\":\"evt_1\",\"event\":\"message.received\"}"

# A replay stores none and returns duplicate:true  (same command again)

# A bad signature returns 400 and stores nothing
curl -X POST http://localhost:4000/api/webhooks/telegram ^
  -H "content-type: application/json" ^
  -H "x-telegram-bot-api-secret-token: wrong" ^
  -d "{\"id\":\"evt_2\"}"
```

Then confirm the worker applied it:

```sql
select id, event_name, applied_at, attempts from webhook_events order by received_at;
```

Expected: `evt_1` present with `applied_at` set; `evt_2` absent.

## 6. Tests

```powershell
npm test
npm run typecheck
```

## What is deliberately not here

No channel adapter, no inbox table, no publishing table, no product UI.
The backbone is proven before a single provider is wired.
