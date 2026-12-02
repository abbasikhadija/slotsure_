# Deploying to Vercel

This is an alternative deployment path: a static `client/dist` build served by
Vercel plus the Express API running as one Vercel serverless function
(`api/index.js`). It does not replace the self-hosted Docker/Caddy path
(`Dockerfile`, `deploy/Caddyfile`, `.github/workflows/blitz-cloud.yml`); use
whichever target you have hosting/database access for.

## Before the first deploy: run migrations

Vercel's build step only runs `npm run build` (the Vite client build) and
bundles `api/index.js`. It never runs database migrations, and a Vercel
serverless function has no one-off/shell-job mechanism to run them after
deploy. **Run migrations against the remote database before the first
deploy**, from your own machine or CI, with `DATABASE_URL` set to the same
remote database Vercel will use:

```powershell
$env:DATABASE_URL = "<remote pooled connection string>"
npm run db:migrate:remote
```

This applies `server/migrations/*.sql` (including `002_sessions.sql`, which
creates `user_sessions` — required before the app can start a session) and, if
`CONSULTANT_PASSWORD_HASH` is also set, seeds the singleton consultant account
the same way `npm run db:seed` does locally. `user_sessions` must exist before
the first request; `createTableIfMissing` stays `false` in
`server/src/app.js`, matching the existing self-hosted behavior — the
serverless function does not create it on cold start.

Re-run `db:migrate:remote` after adding new migration files; it only applies
files not already recorded in `schema_migrations`, so it is safe to repeat.

## Required environment variables (Vercel Project Settings → Environment Variables)

| Variable | Value |
| --- | --- |
| `SESSION_SECRET` | Random value, at least 32 bytes (`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`) |
| `APP_ORIGIN` | Your `https://` Vercel domain, e.g. `https://slotsure.vercel.app` (no path) |
| `DATABASE_URL` | A **pooled** PostgreSQL connection string — see below |
| `TRUST_PROXY` | `1` |
| `SERVE_CLIENT` | `0` (the client is served as static files by Vercel itself, not by this API process) |
| `CONSULTANT_TIME_ZONE` | The consultant's IANA zone, e.g. `Asia/Karachi` |
| `NODE_ENV` | `production` |

Optional:

| Variable | Value |
| --- | --- |
| `RATE_LIMIT_REDIS_URL` | A Redis connection URL (e.g. an Upstash Redis-protocol URL) to share login/register rate-limit counters across function instances — see below |

`VERCEL=1` is set automatically by the platform; it only skips the local
PORT/HOST validation in `server/src/config.js` (meaningless on Vercel, since
Vercel's runtime owns the socket) and changes nothing else.

## `DATABASE_URL` must be a pooled connection string

`server/src/db/pool.js` opens at most one connection per function instance and
reuses it across warm invocations, but a burst of concurrent cold starts can
still open many connections at once. Use your provider's **pooled** endpoint,
not a direct one:

- **Neon**: use the connection string from the "Pooled connection" toggle
  (hostname contains `-pooler`), not the direct one.
- **Supabase**: use the pgBouncer connection string (port `6543`), not the
  direct database port (`5432`).
- **Vercel Postgres**: use the pooled connection string it provides by
  default.

A direct (non-pooled) connection string will work at low traffic but can
exhaust the database's connection limit as concurrent function instances
scale up.

## Rate limiting is per-instance without Redis

`server/src/routes/auth.js` falls back to express-rate-limit's in-memory store
when `RATE_LIMIT_REDIS_URL` is not set. That store is **per function
instance**: Vercel can route requests to several instances (or recycle an
idle one), each with its own counter, so the configured login/register limits
are not actually enforced across the whole deployment. Set
`RATE_LIMIT_REDIS_URL` to a Redis-protocol URL (Upstash's Redis endpoint, or
any other Redis-compatible service) to share counters through Redis instead.
Login/register limits themselves are unchanged (10 and 5 per 15 minutes).

## The 10-second Hobby function limit

Vercel's Hobby plan caps a serverless function invocation at **10 seconds**.
Two code paths in this app can take noticeably longer under load than a plain
API read:

- **Password hashing** (`server/src/services/auth.js`,
  `server/src/db/seed-consultant.js`) — Argon2id is deliberately slow by
  design. `@node-rs/argon2`'s default cost parameters (19 MiB memory, 2
  iterations, 1 thread) are lighter than the previous `argon2` package's
  defaults (64 MiB, 3 iterations, 4 threads) specifically to stay well inside
  this limit on a shared, single-vCPU function instance; see the "Behavior
  changes" note below.
- **PDF generation** (`GET /api/bookings/:id/confirmation.pdf`,
  `server/src/services/confirmation.js`) — generated in memory per request;
  normally fast, but a cold start (loading the function, connecting to the
  database, and loading the bundled font) adds to the same 10-second budget.

If you see timeouts under real traffic, upgrade to a paid plan (which raises
this limit) rather than removing the Argon2 cost or skipping PDF generation.

## Behavior changes made for this deployment path (reported, not silent)

- **Argon2 cost parameters changed for newly hashed passwords.** Replacing
  `argon2` with `@node-rs/argon2` (to avoid a node-gyp build step for a native
  module in the serverless build) also changes the *default* cost parameters
  used for passwords hashed from now on: `@node-rs/argon2`'s defaults (19456
  KiB memory, time cost 2, parallelism 1) are lower than `argon2`'s own
  defaults (65536 KiB, time cost 3, parallelism 4), which the previous code
  relied on implicitly. Both remain Argon2id and well above common minimum
  recommendations; the lower cost keeps hashing comfortably inside the Hobby
  function's 10-second budget. This does not affect existing stored password
  hashes: Argon2's encoded PHC string carries its own parameters, and
  `verify()` reads them from the stored hash, not from these defaults, so
  previously hashed passwords (including ones created by the original
  `argon2` package) continue to verify unchanged.
- **`PORT`/`HOST` validation is skipped only when `process.env.VERCEL` is
  set** (`server/src/config.js`). Local and Docker/Caddy startup are
  unaffected; this only avoids rejecting a configuration that has no
  meaningful `PORT`/`HOST` because Vercel's runtime owns the listening socket.
- **Rate-limit counters are per-instance unless `RATE_LIMIT_REDIS_URL` is
  set** — see above. This is a platform constraint, not a code regression:
  the same would be true of any serverless deployment of the previous
  in-memory store.

No route shape, response contract, validation rule, booking/availability
logic, or test expectation was changed. `argon2` remains a devDependency used
only by `server/tests/*.test.js` to independently verify that hashes produced
by `@node-rs/argon2` are readable by the original library (and vice versa),
proving the encoded-hash format is unchanged.
