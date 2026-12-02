# Vercel serverless deployment preparation — 2026-12-02

User explicitly authorized this deployment-preparation task (a detailed, itemized
spec pasted in chat) as an additional, parallel deployment target alongside the
existing Blitz/Docker path, not a new product milestone. Read PROJECT_SPEC.md,
AGENTS.md, context.md and docs/DECISIONS.md before changes. No business logic,
route shape, response contract, or test expectation was changed. STOP after
reporting; no commit/push/Vercel account/deployment performed.

## What changed

- New `api/index.js`: Vercel serverless entrypoint. Builds the same `createApp`
  result, forces `serveClient: false` and `trustProxy: 1`, never calls
  `app.listen`. `server/src/index.js` (local/Docker/Caddy) is unchanged.
- `server/src/db/pool.js`: pool memoized in module scope, `max: 1`,
  `idleTimeoutMillis: 10000`, kept 5s timeouts, adds `ssl: {rejectUnauthorized:
  true}` for non-local hosts. No test imports `createPool()` directly (every
  test builds its own pool), so this has no effect on existing concurrency tests.
- `server/src/services/auth.js`, `server/src/db/seed-consultant.js`: switched
  from `argon2` to `@node-rs/argon2` (prebuilt native bindings, no node-gyp).
  Same PHC-format encoded hash; `argon2` kept as a devDependency and still used
  by `server/tests/auth.test.js` to cross-check hash compatibility. Dummy-hash
  timing-equalization and all HttpError codes/messages unchanged.
- `server/src/services/confirmation.js`: added a synchronous startup check that
  throws a clear error if `server/assets/fonts/DejaVuSans.ttf` is missing.
- `server/src/config.js`: `readConfig` skips PORT/HOST validation only when
  `process.env.VERCEL` is set; all other validation (including production
  DATABASE_URL/SESSION_SECRET/APP_ORIGIN/https checks) unchanged.
- `server/src/routes/auth.js`: rate-limit store is pluggable — `rate-limit-redis`
  + `ioredis` when `RATE_LIMIT_REDIS_URL` is set, else the previous in-memory
  store (used by every existing test, unchanged). Limits unchanged (10 login,
  5 register per 15 minutes).
- `server/src/db/migrate-remote.js` + root/server `db:migrate:remote` script:
  one-off migrate+seed runner against whatever `DATABASE_URL` is already in the
  shell environment (never reads `server/.env`), for running before the first
  Vercel deploy.
- `server/src/release.js`: comment marking it as not used on the Vercel path.
- New `vercel.json`: root `npm ci` install, `npm run build` build command,
  `client/dist` output directory, Node 22 function runtime for `api/index.js`
  with `includeFiles` for `server/assets/fonts/**`, `/api/(.*)` rewrite plus an
  SPA fallback rewrite, and static-route headers mirroring the existing CSP/
  nosniff/Referrer-Policy directives from `server/src/app.js` (which stay in
  place there too, behind the `serveClient` flag, for local compiled preview).
- New `deploy/VERCEL.md`: required env vars, why `DATABASE_URL` must be a
  pooled connection string, the pre-deploy migration step, per-instance
  rate-limit caveat, the 10s Hobby function limit, and every behavior change
  made (listed below) stated explicitly rather than left silent.
- One-line "targets the self-hosted path, not Vercel" notes added to
  `Dockerfile`, `deploy/Caddyfile`, `.github/workflows/blitz-cloud.yml`. The
  Dockerfile's own Argon2 build-probe line was updated to use
  `@node-rs/argon2`, since `npm prune --omit=dev` would otherwise remove the
  now-devDependency `argon2` package the old probe line referenced.
- `server/package.json`: `argon2` moved to devDependencies; added
  `@node-rs/argon2`, `ioredis`, `rate-limit-redis` as dependencies; new
  `db:migrate:remote` script. Root `package.json`: matching
  `db:migrate:remote` script. `package-lock.json` updated accordingly.

## Reported behavior changes (not silent — see deploy/VERCEL.md for detail)

1. `@node-rs/argon2`'s default cost parameters (19456 KiB / t=2 / p=1) are
   lower than `argon2`'s own defaults (65536 KiB / t=3 / p=4) that the previous
   code relied on implicitly, so **newly hashed passwords are cheaper to
   compute than before** (deliberate, to stay inside Vercel Hobby's 10s limit).
   Existing stored hashes are unaffected: Argon2's PHC string carries its own
   parameters and `verify()` reads them from the hash, not from these
   defaults — confirmed by `server/tests/auth.test.js`, which independently
   hashes/verifies with `argon2` against hashes `@node-rs/argon2` produces.
2. `server/src/db/pool.js`'s default pool size dropped from `max: 5` to
   `max: 1` for both the local and Vercel paths (same module, per the spec).
   No test is affected (see above), but a local/self-hosted deployment under
   genuinely concurrent database load now queues for a connection sooner.
3. Rate-limit counters are per-function-instance on Vercel unless
   `RATE_LIMIT_REDIS_URL` is set — a platform constraint of any serverless
   deployment of the previous in-memory store, not a code regression.

## Verification

- `npm install` (lockfile had to be updated for the three new dependencies;
  `npm ci` was run first and correctly refused until that was done): passed,
  267 packages added.
- `npm audit --omit=dev`: **0 vulnerabilities.** `npm audit` (including dev)
  reports 1 critical + 3 moderate, all pre-existing in dev tooling
  (`cross-spawn` via `argon2`'s own `cross-env` devDependency, `minimatch` via
  `eslint`) — not introduced by this change; confirmed with `npm ls cross-spawn`.
- `npm run lint`: **PASS**, no errors.
- `npm run format:check`: reports the same 66 pre-existing CRLF-vs-LF warnings
  this Windows checkout always reports (`core.autocrlf=true`); confirmed by
  stashing all changes and re-running — identical list before and after.
  Confirmed with `prettier --write` + `git diff` on one such file that the
  difference is whitespace/line-endings only, no content change; reverted
  that probe write. This matches prior handoffs' recorded "LF/CRLF notices
  only" pattern. Not something this change introduced or could fix.
- `npm test` (non-DB suite): **PASS, 20 passed, 0 failed, 5 explicitly skipped**
  (the skipped ones require `TEST_DATABASE_URL`). Covers config validation
  (including the new Vercel PORT/HOST-skip branch via the untouched existing
  assertions, which omit `VERCEL` and so still exercise full validation),
  auth-validation, PDF generation/parsing, production static-serving, and
  release-skip paths.
- `npm run test:db`: **NOT RUN.** This environment has no `server/.env` and no
  `TEST_DATABASE_URL`/`DATABASE_URL` set, and no project-configured PostgreSQL
  reachable (a generic PostgreSQL service was listening on 5432, but no
  credentials or test database for it are known here, and port 55432 — the
  previously-documented dev cluster — was not reachable). This specifically
  means the real-PostgreSQL cross-check in `server/tests/auth.test.js`
  (independent `argon2` verifying a hash this service produced with
  `@node-rs/argon2`, and vice versa) and `server/tests/release.test.js`
  (`db:migrate:remote`'s underlying `migrate`/`seedConsultant` logic, exercised
  indirectly through `release.js`) were **not executed** in this session. Per
  AGENTS.md, this is reported as not run, not claimed as passed.
- `npm run build`: PASS, Vite 8.3.5, 22 modules, `client/dist` unchanged shape.
- Smoke-checked (no real database connection attempted; `pg.Pool` does not
  connect until a query runs): `import('./api/index.js')` resolves to a
  3-argument function (the Express app) under production-like Vercel env vars,
  both with and without `RATE_LIMIT_REDIS_URL` set (pointed at an unreachable
  address) — confirms the module loads and the Redis client connects lazily
  rather than throwing synchronously.
- Not run: an actual Vercel deployment/build, a real Upstash/Redis rate-limit
  integration test, or the `db:migrate:remote` script against a real remote
  database (no remote database was provided).

## Remaining issues and immediate next step

Real-PostgreSQL verification of this session's changes (`npm run test:db`,
particularly `auth.test.js`'s Argon2 cross-library check and
`release.test.js`) still needs to run in an environment with
`TEST_DATABASE_URL` configured, before relying on this for a real Vercel
deploy. No known failing check among what *did* run. Next step: run
`npm run test:db` against real PostgreSQL to close that gap, then (only when
the developer has Vercel/Neon-or-equivalent access and explicitly authorizes
it) run `npm run db:migrate:remote` against the real remote database and
perform a real Vercel deployment. No commit/push performed; no new product
milestone begun.

---

# Blitz deployment preparation — 2026-11-12

User explicitly authorized this single deployment-preparation milestone after the
completed product milestones. Implementation and available local verification are
complete. STOP after reporting; no commit/push/cloud deployment/settings changes made.
Read PROJECT_SPEC.md, existing context/decisions and relevant code before edits;
preserved all domain features, schema migrations, constraints and lock protocol.

Added root multi-stage Node 24/glibc Dockerfile with workspace npm ci, frontend build,
pruned runtime dependencies, Argon2 hash/verify build probe, font/license retention,
USER node, port 8080, direct Node CMD and readiness healthcheck. Ignore rules exclude
secrets/local/test artifacts; named private *.env files are now Git-ignored. Added
production DB/test-config guards, sanitized startup diagnostics, bounded shutdown,
separate /api/ready, explicit release.js initialization modes, and real Argon2id seed
validation with bounded costs. Normal startup never migrates/seeds. No direct dependency
or migration changed. Lockfile-only body-parser 2.3.0 → 2.4.0 fixes a high runtime
advisory. Four moderate development ESLint/minimatch advisories remain.

Official Blitz docs reviewed through Firecrawl: root Dockerfile builds, AMD64, 8080,
encrypted restart-applied env, private managed PostgreSQL 17, start-command override,
main-address assignment, backups/rollback and free plan limits. Complete proxy topology
and header-sanitization policy were not documented; TRUST_PROXY remains default 0.
Public authentication is blocked until safe proxy trust is verified. Do not weaken
Secure cookies or blindly set 1. Single-part shell/one-off jobs not established;
runbook supplies an explicit initialize-start command, then restoration of normal CMD
and removal of seed variables. Prefer confirmed pre-release/admin job where available.

Actual commands on Windows Node 22.14 / npm 10.9.2 / PostgreSQL 18.1:

- npm ci: passed twice, after focused lockfile update as well.
- npm run lint: passed.
- npm test: 20 passed, 0 failed, 5 explicit DB skips.
- npm run test:db: 54 passed, 0 failed, 0 skipped, dedicated slotsure_test and isolated
  schemas. Includes new real release-start child-process checks for fresh migration,
  seed repetition/account preservation and migration-only startup; existing auth,
  concurrency, cancellation, ownership, PDF and migration rollback checks retained.
- npm run build: passed, Vite 8.3.5, 22 modules.
- npm audit --omit=dev: zero vulnerabilities after body-parser remediation.
- Final npm run format:check and git diff --check: passed (Git line-ending notices
  only). Git ignore checks passed for server/.env, blitz-local.env and .local files;
  no server/.env or .local paths tracked. Changed-file scan against loaded private
  database/session/seed values passed across 20 changed/new files without printing
  values. This source scan does not replace the pending image-layer inspection.
- docker build --platform linux/amd64 -t slotsure:blitz .: blocked; docker unavailable.
- No container build/run/restart, Linux signals, Node 24 execution, target PostgreSQL
  17, real hosted proxy/TLS/browser, image-layer secret scan or load measurement claimed.

Initial DB stopped: restarted existing ignored cluster on 55432. An early direct DB
test command had the wrong cwd; a later attempt overlapped npm ci and failed module
imports. Final complete DB suite passed after installation finished. Initial runbook
format check failed before formatting; final checks recorded below. No production or
development domain records were altered; test fixtures cleaned their unique schemas.

Full file inventory, results, requirement classifications and risks:
deploy/VERIFICATION.md. Precise deployment checklist/env/migration/seed/recovery:
deploy/BLITZ_CLOUD.md. Bounded loopback read-only metrics and synthetic DB/concurrency/
query/memory instructions: deploy/BENCHMARK.md and server/scripts/benchmark.js.
No benchmark numbers are claimed. Decisions recorded in docs/DECISIONS.md.

Immediate next step: install/use a Linux AMD64 Docker builder, run the documented
image/container checks on isolated PostgreSQL, obtain Blitz proxy-policy confirmation,
then configure the host/domain/secrets and verify real HTTPS journeys. Review and
explicitly authorize any Git commit/push separately. No new product milestone begun.

---

# Daily availability correction — 2026-10-22

User requested multiple available appointments every day. Initial Git status clean.
Inspected specification, agent instructions, historical context, decisions and slot/
availability services. Root cause was persisted demo configuration: Thursday only,
09:00–10:00 Asia/Karachi; today's interval had already passed. No window algorithm bug.

Updated the configured development database through createAvailabilityService.setHours
(existing validation and consultant-row transaction lock): all seven weekdays now
09:00–18:00 Asia/Karachi. No source/schema/dependency changes, no new milestone.
Previous hours saved privately in ignored .local/hours-before-daily-fix.json.
All three canceled booking records were compared before/after and remain unchanged;
there were no blocks or confirmed bookings to remove. No credentials printed.

Verification: inline Node script using server/.env and real PostgreSQL checked all
14 current dates (2026-10-22 through 2026-11-04): today 9 future slots, each remaining
date 18 slots. Asserted multiple slots per date, 30-minute duration, future starts,
and unchanged booking records. Live GET /api/availability?date=2026-10-23 on API port
3000 returned 18 slots with Asia/Karachi. npm run test:db: 53 passed, 0 failed,
0 skipped on real PostgreSQL. No browser verification performed in this correction.

Refresh the booking page to read updated hours. No restart/reseed required. Hours
remain consultant-editable; bookings, blocks, closed days and elapsed times can
legitimately reduce future availability. These are local database settings, not
hard-coded defaults for every installation. No commit or push performed. STOPPED.

---

# Milestone 8 handoff — 2026-10-22 (Asia/Karachi)

## Final status and boundaries

**Milestone 8 — Final Engineering Verification and Delivery: local portfolio delivery
implemented and automated verification passed. STOPPED.** Public deployment was not
performed; no host/domain/database credentials were supplied. The new compiled-client
browser origin was declined at the permission gate, so that browser check is unverified.
This supersedes historical handoffs. Initial Git status was clean. Read PROJECT_SPEC.md,
AGENTS.md, context.md, relevant source and decisions before edits. No commits or pushes.
All planned milestones are now implemented for local delivery; no next milestone started.

MVP remains one consultant, customer accounts, one consultation type, 30-minute aligned
appointments, 14 consultant-local booking dates. Same JavaScript/React/Vite/Express/pg/
PostgreSQL architecture and domain schema. No dependency/migration added. Existing
authentication, CSRF, ownership, schedule transactions, PDFs and UX were preserved.

## Delivery changes

- Express createApp serves only client/dist when configuration serveClient is enabled.
  NODE_ENV=production always enables it; optional validated SERVE_CLIENT=1 supports a
  local HTTP compiled preview. Production still requires HTTPS origin and Secure cookies.
- API unknown routes terminate with JSON before static middleware. No SPA wildcard
  fallback (the UI uses fragment links). Compiled serving adds same-origin CSP, nosniff
  and same-origin Referrer-Policy. Tests prove source/dotfiles/unknown assets unavailable.
- Startup checks client/dist/index.html before creating resources. Express 5 listen
  callback handles errors truthfully; a port collision no longer logs a false listener
  success and now closes session-store/pool resources. Root npm start command added.
- New server/tests/production.test.js: real HTTP public/private/API/error boundaries,
  compiled flag and production cookie settings, and child-process port collision exit.
- README consolidated into actual product/setup/architecture/database/concurrency/API/
  verification/limits documentation. New docs/DEMO_SETUP.md, FINAL_VERIFICATION.md,
  deploy/README.md, production.env.example and Caddyfile template. Existing Milestone 7
  synthetic screenshots copied into docs/screenshots for portable portfolio evidence.
- Private environment values preserved. Deployment placeholders are not usable secrets.
  Database migrations and consultant seed remain explicit operator commands, not startup.

## Actual commands and results

- Initial npm test (Node 22.14): PASS 14, 0 failed, 4 DB suites skipped.
- Initial npm run test:db: PASS 53, 0 failed, 0 skipped on real PostgreSQL 18.1.
- npm run db:check: PASS, actual SELECT 1.
- New focused production/startup tests under Node 22.14: PASS 3/3.
- Available bundled Node runtime discovered as 24.19.0. Full node --test tests/*.test.js
  from server/ with that executable: PASS 17, 0 failed, 4 explicit DB skips.
- Node 24 --env-file-if-exists=.env src/db/test.js from server/: PASS 53, 0 failed,
  0 skipped. Runner child processes use the same Node executable. Covers fresh empty
  schemas, repeat migrations, failed DDL rollback, seed/schema integrity, all existing
  authorization/CSRF/session/race/history/cancellation/PDF scenarios. Development DB
  never cleared. Intentional error-injection tests print only generic safe API messages.
- npm run build (Node 22) and explicit bundled Node 24 Vite build: PASS, 22 modules.
  Node 24 emitted only an informational build-plugin timing warning, not a failure.
- npm audit --omit=dev: 0 known production vulnerabilities. npm ls --depth=0 reviewed:
  no unused/speculative runtime additions. Audit is not a complete security certification.
- Ignored .local/m8-inspect.mjs: referenced compiled HTML JS/CSS assets exist; configured
  DATABASE_URL, TEST_DATABASE_URL and SESSION_SECRET absent from unignored source and
  compiled output. No actual secret or connection string printed.
- Final npm run lint and npm run format:check: PASS after documentation updates.
- git diff --check: PASS with configured LF/CRLF notices only. Ignored server/.env
  and .local audit/fixture files verified; git ls-files lists neither path.
- Production template checked against official Express/Caddy documentation using the
  read-docs workflow. Caddy is not installed locally; config validation command not run.

## Browser and deployment verification limits

Latest successful UI journeys remain Milestone 7 (docs/UX_REVIEW.md): actual customer
registration/login, conflict recovery/booking/confirmation/PDF, customer/consultant
cancellation/history/rebooking, hours/block/unblock, keyboard focus and 320–1280px checks.
Included screenshots are explicitly labeled as those development captures, not a
public deployment or proof of the new compiled configuration.

A separate local HTTP compiled smoke server started on port 3001 as owned PID 17892,
using transient process variables (SERVE_CLIENT=1, local APP_ORIGIN, non-production
cookies) without editing server/.env. Browser navigation to http://127.0.0.1:3001 was
explicitly declined by the browser permission gate. No alternate browser/origin or
indirect workaround was attempted. That server was stopped at the end. Automated
production HTTP tests use their own isolated test listeners and were executed normally.

No public deployment, actual deployed HTTPS/proxy/browser execution, remote PostgreSQL,
Caddy binary validation, fresh npm ci, load benchmark, physical-device matrix, or full
WCAG/screen-reader certification claimed. Public rollout requires the deploy runbook.

## Files and local state

Modified: server/src/app.js, config.js, index.js, server/.env.example, root package.json,
README.md, docs/DECISIONS.md and context.md. New: server/tests/production.test.js,
deploy/{production.env.example,Caddyfile,README.md}, docs/{DEMO_SETUP.md,
FINAL_VERIFICATION.md,screenshots/consultant-desktop.png,screenshots/booking-confirmation.png}.
Package lock/dependencies and domain migrations unchanged. Local demo records/accounts
were not modified in this milestone. Existing dev servers and PostgreSQL were preserved;
only the owned temporary compiled smoke server was stopped. Ignored audit/inspection
files remain under .local. Existing screenshots are synthetic-data captures.

## Remaining limits and immediate next step

No failing executed checks. Local delivery is ready with the explicit browser/deployment
verification limits above. Public deployment is pending supplied hosting/domain/database
configuration and authorized access; perform and record real HTTPS/UI verification there.
No later milestone is defined. Product limits remain documented: no email recovery,
process-local rate limits (single API instance), no persisted idempotency response replay,
stale other tabs/offset pages, and dated PDFs with finite font coverage. Do not invent
rollout success or URLs. Never commit/push without explicit user instruction.

---

# Milestone 7 handoff — 2026-10-22 (Asia/Karachi)

## Current status and boundaries

**Milestone 7 — Product Quality and UX: implemented and verified. STOPPED.** This
supersedes historical handoffs below, including their browser-connectivity limits.
Read PROJECT_SPEC.md completely, AGENTS.md, context.md and decisions; initial Git
status was clean. Preserved existing features and backend. No commits/pushes.
Milestone 8 has not begun. Same one-consultant, customers, one consultation type,
30-minute/14-date JS/React/Vite/Express/PostgreSQL MVP. No dependencies, migrations,
API contracts or backend application code changed in this milestone.

## Implemented changes

- Role-aware header links, primary hero action, keyboard skip link and stable fragment
  targets for account, schedule and bookings. No router/new page infrastructure.
- Responsive slot grid, wrapping navigation, mobile spacing, 44px controls, focus
  styles, explicit confirmed/canceled status badges, and password visibility toggle.
- Email keyboard hints and local hours validation (end must follow start), invalid
  field focus and aria-invalid. Server remains authoritative for all business rules.
- Availability loading failures separated from action feedback. Conflict no longer
  hides valid refreshed slots behind its error banner; selection clears and alternatives
  remain actionable. Uncertain outcomes now point to My bookings instead of retrying.
- Provider block mutations have synchronous duplicate guard and abort-on-unmount.
  Errors clear selection and refresh times. Read failures expose a clear retry path.
- Cancellation inline confirmation: Yes/Keep controls; focus enters confirmation,
  returns to trigger on Keep, and moves to dashboard heading after cancellation.
- ConsultantAvailability keeps its account key and accepts a refreshRevision prop.
  Refreshed metadata/blocks no longer overwrite the hours draft. Picker still resets
  after cancellation; unsaved provider edits survive. Schedule load has a retry button.
- API helper and PDF download normalize network/parser failures for users while keeping
  HTTP error status and aborts. Errors retain original cause for diagnostics. No mutation
  proceeds after failed CSRF preparation; no automatic retry POST added.
- Three focused client-request tests added in server/tests/client-api.test.js; no
  database mocks substitute for PostgreSQL. docs/UX_REVIEW.md records executed journeys.

## Actual verification

- npm test: PASS, 14 passed, 0 failed, 4 database suites explicitly skipped.
- npm run test:db: PASS, 53 tests, 0 failed, 0 skipped using real PostgreSQL 18.1.
  Existing schema/auth/availability/booking/cancellation races and PDF access retained.
- Intermediate npm run lint: FAILED (two preserve-caught-error errors in friendly error
  wrappers). Added original error as cause. Final lint PASS; focused client API tests
  rerun afterward: 3 passed, 0 failed. No source workaround or weakened security.
- npm run build: PASS after final source fix; Vite 8.3.5, 22 modules.
- Actual in-app browser connected after restarting verified stale SlotSure listeners
  outside sandbox isolation. No firewall or other security protection was changed.
  Backend/Vite started hidden with logs under ignored .local; loopback ports 3000/5173.
- Browser customer journey: registration, password visibility, invalid/correct login,
  empty states, date/time selection, real stale-availability 409 caused by independent
  authenticated consultant block, direct recovery to 09:30, booking confirmation,
  PDF download, cancellation Keep/Yes, history and canceled PDF, and rebooking all PASS.
- Browser consultant journey: login, invalid hours alert/focus then save original hours,
  unblock/block/unblock, dashboard cancellation while Monday had an unsaved edit;
  draft stayed checked after refresh. Restored unchecked Monday; saved Thursday-only
  hours. Booking history persisted, blocks cleared, both Thursday slots returned.
- Parsed actual browser Downloads/SlotSure-SS-000001.pdf and its canceled (1) version
  using existing PDF.js helper: CONFIRMED and CANCELED respectively; canceled PDF
  contains no CONFIRMED status. Existing on-demand PDF implementation unchanged.
- Browser keyboard: Shift+Tab reaches visible skip link, Enter focuses schedule.
  Keep returns to cancel trigger; successful cancellation focuses dashboard heading.
  DOM checks found no missing input/select labels or broken fragment links.
- Viewports: 320, 390, 820, 1280px; no horizontal overflow. Actual mobile customer
  controls, provider forms and desktop confirmation visually inspected. Temporary
  viewport override reset, browser signed out at end. No exhaustive WCAG claim.
- Intentional API outage: friendly read failure and enabled retry shown; restored API,
  retried without reload, alert cleared and availability returned. API restored afterward.
- Final npm run format:check and npm run lint: PASS after documentation updates.
- git diff --check: PASS, with configured LF/CRLF notices only. git check-ignore
  confirms server/.env, QA credentials and screenshots remain ignored; git ls-files
  lists no server/.env or .local paths.

## Files and local state

Modified: client/src/main.jsx, styles.css, components/{SlotPicker.jsx,
ConsultantAvailability.jsx,BookingDashboard.jsx,ConfirmationDownload.jsx}, lib/api.js;
README.md, docs/DECISIONS.md, context.md. New: server/tests/client-api.test.js,
docs/UX_REVIEW.md. Dependencies and backend application/schema remain unchanged.

Browser fixtures are synthetic only. One QA customer remains; credentials in ignored
.local/m7-browser.env. Two browser-created bookings (SS-000001 and SS-000002) remain
canceled for history. Final development counts: 0 confirmed, 0 blocks, 2 canceled,
1 new QA customer. Original Thursday 09:00–10:00 hours preserved; existing accounts
not deleted. Original temp conflict block removed through provider UI. Ignored QA
scripts and screenshots under .local/m7-*. Actual downloads remain in Downloads.
Final screenshots include .local/m7-desktop.png, m7-desktop-confirmation.png,
m7-mobile-conflict.png and m7-mobile-confirmation.png. No secrets printed/tracked.
API restored as owned PID 24400, Vite PID 11824; PostgreSQL port 55432. Process IDs
are session observations, not stable setup configuration. See README for start commands.

## Remaining limits and next step

No known failing checks or Milestone 7 blocker. Essential local browser journeys now
verified; historical browser-timeout limitations are superseded. Other tabs still need
manual refresh; offset pagination can shift. Retained provider draft is not overwritten
by another tab's hours update; reload to discard it. Cancellation resets selected time
but preserves draft. PDFs remain snapshots and font coverage is finite. No persistent
booking idempotency replay. Not run: physical mobile devices, screen-reader matrix,
full WCAG audit, Node 24 or deployed HTTPS. No deployment/final delivery work attempted.
Next: Milestone 8 — Final Engineering Verification and Delivery, only when authorized.
Do not begin it or commit/push automatically.

---

# Milestone 6 handoff — 2026-10-22 (Asia/Karachi)

## Current status and boundaries

**Milestone 6 — PDF Confirmation: implemented; real HTTP/PostgreSQL, parsed PDF, and
rendered layout verification passed. STOPPED.** This supersedes historical handoffs.
Read PROJECT_SPEC.md completely, AGENTS.md, context.md and decisions; initial Git
status was clean. Preserved existing milestones. No commits/pushes. Milestone 7 has
not begun. SlotSure remains the JS/React/Vite/Express/pg one-consultant MVP, customer
accounts, one type, 30 minutes, 14 consultant-local booking dates. No schema migration.

## Implementation and architecture

- New services/confirmation.js: customer-owned PDF lookup and in-memory rendering.
  Reuses exported bookingId validation from booking-management.js. One parameterized
  SQL statement fetches current ownership/role, customer name/email, consultant name,
  booking instant/status/canceled_at, and statement_timestamp as the status check time.
- GET /api/bookings/:id/confirmation.pdf uses requireUser + requireCustomer. Customer
  ownership is enforced in SQL, not in the URL or UI. Anonymous 401, consultant 403,
  malformed bigint 400, and identical foreign/missing 404. Existing JSON error shape.
- Complete PDF buffer is generated before headers. Success: 200 application/pdf,
  attachment filename SlotSure-SS-000123.pdf (actual padded booking id), no-store,
  nosniff, actual Content-Length. No application files/URLs/permanent storage created.
- PDF contains reference, customer name/email, consultant, local date/time range,
  IANA zone, 30 minutes, status and status-check timestamp. Canceled documents say
  CANCELED, show cancellation time, and say they do not reserve a time. Documents
  explicitly describe snapshot semantics and direct users to My bookings for current
  status. No schedule lock held for rendering; read snapshot is one statement.
- Bundled server/assets/fonts/DejaVuSans.ttf (unmodified Poppler runtime font), its
  official redistribution license and README. Embedded glyphs support tested accented
  Latin and Greek names. Controls in names/email are rendered as spaces, not markup.
- New ConfirmationDownload.jsx is reused in success confirmation and every customer
  dashboard row, including canceled history. Same-origin session fetch, pending/error
  feedback, duplicate-click guard, abort on unmount/account change, MIME check, blob
  download and deferred temporary URL revocation. Consultant uses existing dashboard;
  no consultant PDF route/button added.
- Dependencies: PDFKit 0.20.2 runtime, PDF.js 6.4.299 dev-only for parsing assertions;
  root lockfile updated. No frontend PDF generator. Node 22.14 satisfies these packages.
- Existing booking HTTP suite extended with three PDF cases using its real sessions
  and disposable PostgreSQL schema. Added confirmation.test.js (two pure PDF tests)
  and tests/helpers/pdf.js (real parser). No new test schema scaffolding needed.

## Actual commands and verification

- Initial npm install PDFKit failed in sandbox DNS (ENOTFOUND). Approved retry of
  npm install --workspace server pdfkit --fetch-retries=0 --fetch-timeout=15000 passed:
  19 packages added, audit 0 vulnerabilities. Dev-only pdfjs-dist install passed:
  3 packages added, 262 audited, 0 vulnerabilities. No credentials printed.
- Initial npm test: 9 passed, 2 failed, 4 skipped; initial test:db: 50 passed, 3 failed
  (two PDF parser subtests plus parent). Cause was test helper calling pdf.destroy,
  which is not the installed PDF.js proxy API. Inspected installed implementation;
  changed cleanup to await loadingTask.destroy in finally. No application workaround.
- Focused node --test server/tests/confirmation.test.js after fix: PASS, 2/2.
- Final npm test: PASS, 11 passed, 0 failed, 4 explicitly skipped DB integration suites.
- Final npm run test:db: PASS, 53 tests, 0 failed, 0 skipped, real PostgreSQL 18.1.
  Verifies actual PDF response MIME/attachment/cache/nosniff/length, parsed identity,
  date/time/duration/reference/status, owner isolation, anonymous/consultant/invalid-ID
  rejection, foreign/missing privacy, fresh canceled state, preserved row, and safe
  JSON on simulated DB failure followed by recovery. All previous race/auth tests pass.
- npm run lint: PASS. npm run build: PASS, Vite 8.3.5, 22 modules.
- Generated synthetic confirmed/canceled/max-length canceled PDF QA fixtures using
  .local/verify-confirmation.mjs; rendered each with bundled Poppler pdftoppm to PNG.
  Visually inspected all three: one A4 page each, readable text, proper wrapping,
  no clipping/overlap, clear status and timestamps. PDF.js separately checks one-page
  layout, full long names/email retention and accented/Greek text extraction.
- Browser click-to-download attempt: NOT VERIFIED; in-app browser navigation to
  http://127.0.0.1:5173 failed ERR_CONNECTION_TIMED_OUT, as in previous handoffs.
  Do not claim the full login/book/download visual journey or a browser screenshot.
- Final npm run format:check and npm run lint: PASS after documentation updates.
- git diff --check: PASS (configured LF/CRLF notices only). git check-ignore confirms
  server/.env and .local PDF fixtures remain ignored; git ls-files lists neither.

## Files changed and local state

New: server/src/services/confirmation.js, server/assets/fonts/{DejaVuSans.ttf,
LICENSE.txt,README.md}, server/tests/confirmation.test.js, server/tests/helpers/pdf.js,
client/src/components/ConfirmationDownload.jsx.
Updated: server/src/app.js, routes/bookings.js, services/booking-management.js,
server/tests/bookings.test.js, server/package.json, root package-lock.json,
client/src/components/{BookingConfirmation.jsx,BookingDashboard.jsx}, README.md,
docs/DECISIONS.md, context.md. Existing server/.env and secrets preserved/ignored.
QA PDF/PNG/script files remain ignored under .local/pdf-qa and .local; they are test
artifacts, not a new application storage mechanism. Integration fixtures are removed
with their isolated test schema. No development booking/account data modified.

## Remaining limitations and next step

No known failing automated checks. Browser click/save UX remains unverified due to
local browser timeout. A downloaded PDF is a dated snapshot and cannot update after
later cancellation; every fresh download rechecks stored status. Bundled font is not
universal; multilingual typesetting/fallback remains outside scope. No persistent
booking idempotency replay; offset pagination can shift and other tabs need refresh
(as previously recorded). Not run: Node 24, deployed HTTPS, mobile browser matrix.
Next: Milestone 7 — Product Quality and UX, only with explicit user instruction.
Do not begin it or commit/push automatically.

---

# Milestone 5 handoff — 2026-10-22 (Asia/Karachi)

## Current status and boundaries

**Milestone 5 — Booking Management: implemented and verified through real HTTP and
PostgreSQL tests. STOPPED.** This section supersedes the retained historical handoffs.
Read PROJECT_SPEC.md, AGENTS.md, context.md and decisions before edits; initial Git
status was clean. Existing Milestone 4 implementation was preserved. No commits/pushes.
Milestone 6 (PDF) has not begun. MVP remains one consultant, customers, one type,
30-minute appointments, 14 consultant-local booking dates; same JS/React/Vite/Express/pg
stack, ignored environment files and existing schema. No dependencies/migrations added.

## Implemented architecture and API

- New server/src/services/booking-management.js handles listing and cancellation.
- GET /api/bookings/my: authenticated customer only; SQL filters authenticated owner.
- GET /api/provider/bookings: consultant only, includes customer name/email.
- Both accept only view=upcoming|history (default upcoming) and page=1..9999 (default 1).
  Upcoming = future confirmed, sorted starts_at/id ascending. History = canceled OR
  started/past, sorted descending. At most 50 rows returned, one extra row for hasMore.
  Response: bookings, view, page, hasMore, timeZone. Booking fields: id, reference,
  consultantName, startsAt, endsAt, durationMinutes, timeZone, status, canceledAt,
  canCancel; provider list additionally includes customer name/email. No password data.
- PATCH /api/bookings/:id/cancel: authenticated customer owner or consultant; JSON {},
  existing CSRF/origin/JSON protections. Validate decimal positive bigint; foreign and
  missing records share 404. Recheck current role/ownership/time after consultant lock.
  Future confirmed -> canceled with timestamp, 200 only after COMMIT. Started/past
  confirmed -> 409 BOOKING_STARTED for both roles. Repeated cancellation -> 200,
  unchanged timestamp, including after appointment start. Never delete history.
- Reuses withScheduleLock and parameterized SQL. Same schedule lock orders booking,
  cancellation, blocks and hours. Existing confirmed partial unique index allows
  rebooking while retaining canceled rows. Current hours/blocks still determine whether
  cancellation makes the time publicly available.
- New BookingDashboard.jsx serves both roles: Upcoming/History, refresh, pagination,
  cancellation feedback/disabled duplicate submissions, server-derived eligibility.
  Account-keyed unmount aborts requests. Main refresh revisions connect successful
  booking to dashboard and cancellation outcomes to dashboard/availability. Picker
  callback added without losing successful confirmation. Labels now include year.
- README and docs/DECISIONS.md document contracts, policy, and trade-offs.

## Commands and actual verification results

- Formatted only changed source/docs using installed Prettier.
- npm run test:db: PASS, 50 tests, 0 failed, 0 skipped, real PostgreSQL 18.1.
  Added nine management subtests to existing booking HTTP suite, reusing real
  authenticated sessions and isolated per-run schema. All existing suites still pass.
  Coverage: customer/provider reads, foreign/missing privacy, current owner permissions,
  anonymous/CSRF/role rejection, malformed IDs/body/query, bounded pagination,
  past/started rejection, timestamp-preserving repeats, history, availability release,
  rebooking, simultaneous owner/provider cancellation, cancellation versus rebooking
  and block races, time advancing while a lock waits, commit-failure rollback/retry,
  and unavailable canceled times when blocked or outside hours.
- npm run lint: PASS.
- Initial sandbox npm test: FAILED, foundation HTTP fetch blocked by loopback access
  (8 passed, 1 failed, 4 skipped). Reran with required escalation; no source workaround.
- Escalated npm test: PASS, 9 passed, 0 failed, 4 DB integration suites explicitly
  skipped. Mandatory DB command above separately ran them against PostgreSQL.
- npm run build: PASS, Vite 8.3.5, 21 modules, production bundle generated.
- Browser attempt: NOT VERIFIED. In-app browser opening http://127.0.0.1:5173 timed
  out (ERR_CONNECTION_TIMED_OUT), consistent with prior milestone's local limitation.
  No successful visual cancellation journey or screenshot claimed.
- npm run format:check: PASS after documentation updates.
- git diff --check: PASS; only configured LF/CRLF notices. git check-ignore confirms
  server/.env and .local remain ignored; git ls-files returns neither path.

## Files changed

New: server/src/services/booking-management.js; client/src/components/BookingDashboard.jsx.
Modified: server/src/app.js, server/src/routes/bookings.js, server/tests/bookings.test.js;
client/src/main.jsx, client/src/components/SlotPicker.jsx, client/src/lib/schedule.js,
client/src/styles.css; README.md, docs/DECISIONS.md, context.md.
No development data was inserted or removed by this milestone's tests: all new fixtures
live in the isolated test schema, which is removed after verification. No secrets printed.

## Known limitations and immediate next step

No known failing automated checks. Visual browser workflow remains unverified because
local browser access timed out. Offset pages may shift as records change; refresh.
Cancellation refresh remounts availability, resetting selected times and any unsaved
provider-hours draft. Other tabs require manual refresh. Eligibility in a displayed list
can age; the server rechecks on submission. Past appointments cannot be canceled by
either role. Confirmation screen is page-memory only, but persisted reservations can
now be recovered through My bookings. No persistent booking idempotency response replay.
Not run: Node 24, deployed HTTPS, mobile-width browser checks. PDFs are not implemented.
Next step: Milestone 6 — PDF Confirmation, only when explicitly authorized. Do not
start it automatically. Never commit/push without explicit user authorization.

---

# Milestone 4 handoff — 2026-10-22 (Asia/Karachi)

## Current milestone and boundaries

**Milestone 4 — Booking Engine: implementation complete; PostgreSQL verification passed. STOPPED.**
This supersedes historical handoffs below. Resumed after a usage interruption;
read PROJECT_SPEC.md, AGENTS.md, context.md, decisions and Git changes before edits.
Preserved the existing interrupted implementation rather than restarting it.
Milestone 5 has not begun. No commit or push was performed.

## Implementation and decisions

- POST /api/bookings requires a current authenticated customer and session CSRF.
  Accepts only startsAt; owner, duration and status are server-controlled.
- Booking uses the existing consultant-row FOR UPDATE transaction protocol and
  shared availability validator. Current time, grid, 14-date window, hours, blocks
  and confirmed occupancy are checked after waiting, on the transaction client.
- Parameterized INSERT; confirmed partial unique index remains defense in depth.
  Conflicts return 409, invalid input 400, authentication/role failures 401/403.
  Response is returned only after COMMIT. Rollback failure discards the client
  without replacing the original error. No dependencies or migrations added.
- Customer picker submits a booking, guards repeated clicks, refreshes on conflict,
  and shows consultant/date/time/zone/duration/reference/status confirmation.
  Account changes unmount the picker and abort its pending request. Uncertain
  network/server outcomes warn before retry; no automatic repeat POST.
- New real PostgreSQL booking suite covers authorization/CSRF, ownership, input,
  persistence, duplicates, two authenticated customer races, booking/block races,
  newly committed hours, time advancing during lock wait, commit-time rollback,
  and rebooking alongside canceled historical fixtures. No cancellation API added.
- See docs/DECISIONS.md and README.md for contracts and engineering trade-offs.

## Commands and actual results

- npm test: PASS, 9 passed, 0 failed, 4 database integration suites explicitly skipped.
- Initial resumed npm run test:db: FAILED, local PostgreSQL stopped (ECONNREFUSED).
  Restarted existing ignored .local/postgres using the README pg_ctl command.
- npm run test:db after restart: PASS, 41 passed, 0 failed, 0 skipped against real
  PostgreSQL 18.1. Observed two customer lock waiters, exactly one 201/one 409 and
  one confirmed row. Booking versus block cannot both succeed. Commit failure
  leaves zero rows and a subsequent request succeeds.
- npm run lint: PASS. An earlier no-useless-assignment test warning was corrected.
- npm run build: PASS, Vite production output, 20 modules.
- npm run format:check: PASS after final documentation formatting.
- git diff --check: PASS; only Git's configured LF/CRLF notices. Ignored server/.env
  and .local fixture files verified with git check-ignore; neither is tracked.
- Browser booking confirmation/conflict journey: NOT VERIFIED. Resumed in-app
  browser attempts timed out connecting to local Vite; CLI fixture API also timed
  out. Previous browser progress reached customer selection before interruption.
  Do not claim a successful browser booking or screenshot.
- Temporary synthetic block from interrupted browser work was cleaned by exact
  recorded id AND timestamp using parameterized SQL after API timeout. Development
  database count then: 0 blocks, 0 bookings. No customer/consultant data removed.

## Files and local state

New: server/src/services/bookings.js, server/src/routes/bookings.js,
server/tests/bookings.test.js, client/src/components/BookingConfirmation.jsx.
Updated: app wiring, customer middleware, shared availability validation and lock
helper, DB test runner, SlotPicker, main.jsx, styles.css, README, decisions, context.
Ignored environment/credentials preserved. Local PostgreSQL runs on port 55432;
API/Vite start commands were attempted on 3000/5173 but browser connectivity was
unavailable. Do not assume development listeners remain healthy after this session.
No Node 24, deployed HTTPS, mobile-width or production browser verification run.

## Remaining limitations and immediate next step

No known failing automated checks. Browser end-to-end confirmation remains unverified.
Confirmation is page-memory only: reload loses the screen, not the saved booking.
No persistent idempotency response recovery. Booking history, cancellation, and PDFs
remain outside Milestone 4. Keep the one-consultant, 30-minute, 14-date MVP boundary.
Next authorized milestone would be Milestone 5 — Booking Management; await user
instruction and do not begin it automatically.

---

# Milestone 3 handoff — 2026-10-22 (Asia/Karachi)

## Current milestone and boundaries

**Milestone 3 — Availability Management: implemented and verified. STOPPED.**
The user authorized continuing after Milestone 2. Milestone 4 has not begun.
This section supersedes the historical handoffs retained below.

MVP remains one consultant, customers, one consultation type, 30-minute appointments,
and a 14-day booking window. JavaScript, React/Vite, Express, PostgreSQL, pg and
parameterized SQL remain the stack. Existing authentication, sessions, security,
schema constraints, and useful frontend work were preserved. No booking/cancellation
API, reservation submission, confirmation screen, PDF, or excluded feature was added.

## Implemented architecture and behavior

- Added Luxon 3.7.2 to the server and updated the root lockfile. The existing configured
  IANA zone now reaches the availability service through index/createApp; default
  remains Asia/Karachi. Intl formats browser labels in that zone with UTC offsets.
- `services/slots.js`: shared pure date/window/grid/hour/overlap rules. The window is
  **14 consultant-local dates, today through today+13 inclusive**, with starts at or
  before now excluded. A final slot may end exactly at midnight. Slots last exactly
  30 elapsed minutes. No manual UTC offsets are added.
- Walk real instants within a local day rather than constructing ambiguous local
  times: spring gaps are absent, autumn repetitions retain distinct UTC instants.
  The first and final occupied instants must remain within the local working interval.
- `services/availability.js`: one domain SQL statement per requested date reads a
  consistent PostgreSQL snapshot of weekly hours and date-bounded blocked/confirmed
  instants. Session middleware may perform its own constant session-store queries.
  No per-slot queries or persistent generated slots. Canceled history is excluded
  from occupied times; overlapping occupied instants are handled defensively.
- GET `/api/availability?date=YYYY-MM-DD` is public and returns only date, timeZone,
  minDate, maxDate, durationMinutes, and slots with UTC startsAt/endsAt. Missing date
  defaults to consultant-local today so the browser obtains authoritative bounds.
  Invalid/repeated date parameters and out-of-window dates return safe 400 errors.
- GET/PUT `/api/provider/hours` supports full-week replacement of up to seven ISO
  weekday intervals, one per day. Omitted weekdays mean unavailable; boundaries
  must align to 00/30 minutes; 24:00 is supported only as an end; overnight/equal
  boundaries, duplicates, extra fields, and malformed inputs are rejected.
- GET/POST `/api/provider/blocks` and DELETE `/api/provider/blocks/:id`: list current
  window blocks, block valid future working slots, and unblock. Duplicate blocks
  and conflicts with confirmed reservations return 409; missing blocks return 404.
  Existing bookings are never canceled or modified. Existing blocks survive hours changes.
- `db/schedule-transaction.js`: actual shared helper for all three schedule mutations.
  Checks out one client, begins a transaction, obtains the consultant-row FOR UPDATE
  lock, executes the operation, commits/rolls back, and releases the client. Block
  time/grid/window/hours/occupancy checks happen after lock acquisition. Missing
  consultant returns controlled 503. Future booking/cancellation writes must join
  this same protocol and revalidate using their checked-out transaction client.
- Hours reads/saves return outsideHoursCount for existing future confirmed bookings.
  The consultant UI warns about that count while preserving all reservation records.
- React shares SlotPicker between visitors/customers and consultant blocking, with
  separate ConsultantAvailability weekly-hours and block-list management. Requests
  are aborted on replacement/unmount; date/refresh/schedule changes clear selections.
  Empty/loading/error/success states and labeled controls are provided. Date/time
  selection explicitly creates no reservation. Changing hours/unblocking resets the
  consultant picker to today; other tabs require a refresh for schedule updates.
- No schema migration was needed; the existing tables/indexes already support this
  milestone. The auth test now expects consultant hours GET to succeed rather than 404.

## Actual commands and verification

Executed with Node 22.14.0, npm 10.9.2, PostgreSQL 18.1:

- `npm install --workspace server luxon --fetch-retries=0 --fetch-timeout=15000`:
  passed after sandbox DNS failure and approved retry outside sandbox; one package
  added, audit reported 0 vulnerabilities (240 packages audited).
- `npm test`: passed **9 tests, 0 failures, 3 explicitly skipped integration suites**.
  Includes date parsing/window edges, local midnight, past exclusion, exact duration,
  overlap exclusion, weekly-hour validation, explicit-offset/grid validation,
  Kathmandu non-hour offset, midnight end, DST spring gap and autumn repeated times.
- `npm run test:db`: passed **28 tests, 0 failures, 0 skipped** using real PostgreSQL
  and HTTP. Includes all prior schema/auth tests plus availability metadata/privacy,
  consultant authorization and CSRF, valid/invalid week updates, one-query domain
  generation, invalid dates, blocking/unblocking, duplicate/conflict responses,
  canceled-history availability, reservation preservation and warning counts,
  rollback and missing-consultant handling, concurrent duplicate blocks, and an
  actual observed PostgreSQL row-lock wait with post-lock working-hour revalidation.
  Existing auth outage test intentionally logs the safe `API request failed.` line.
- `npm run db:check`: passed, real SELECT 1. Count-only browser-fixture check found
  one working weekday, zero blocks, zero bookings in development after verification.
- `npm run lint`: passed.
- `npm run format:check`: passed after writing and formatting this handoff.
- `npm run build`: passed after final UI change, Vite 8.3.5, 19 modules transformed.
- Actual in-app browser at its existing desktop viewport: consultant login; enabled
  Thursday 09:00–10:00; saved hours; selected/blocked 09:00; confirmed it disappeared
  while 09:30 remained; unblocked and confirmed 09:00 returned. Then signed in as the
  existing synthetic customer, changed date to 2026-10-29, selected 09:00, and saw
  the explicit no-reservation notice. Date changes cleared previous selection.
  Saved ignored screenshots `.local/availability-blocked.png` and
  `.local/availability-selection.png`; visually inspected both.
- `git diff --check`: passed after writing this handoff. Environment/fixture/screenshots
  remain ignored; no secrets were printed or tracked. No commits or pushes made.

No application-test failures occurred. Browser automation initially appended text
into an autofilled email field; replaced values and continued successfully. Its
first date-fill attempt did not change the date; native setValue did, and the final
AX state and screenshot verified the actual selected date and time. These were
interaction corrections rather than application workarounds. Tests and connectivity
used approved outside-sandbox execution because loopback restrictions were established.

## Local state, limitations, and next step

Existing development servers were reused at ports 3000/5173; PostgreSQL remains on 55432. Existing ignored server/.env was preserved. A synthetic consultant was seeded
only after confirming none existed, through the existing controlled seed function.
Private demo email/password are in ignored `.local/availability-demo.env`; they were
not printed. One browser-created customer from Milestone 2 remains. The demo week
has Thursday 09:00–10:00 only; browser test blocks were removed; no booking was made.
Disposable integration-test schemas and all contained fixtures were cleaned up.

Not run: Node 24, mobile viewport matrix, deployed HTTPS/production hosting, the full
customer booking/PDF journey, or booking-versus-booking / booking-versus-block HTTP
race tests. Those booking races require the real booking engine in Milestone 4.
Availability is a snapshot, not a reservation. Other tabs need refresh. Expired blocks
remain stored but are omitted from the current-window management list. No known
Milestone 3 blocker remains. See docs/DECISIONS.md for decisions and trade-offs.

**Immediate next step:** wait for authorization for **Milestone 4 — Booking Engine**.
Implement authenticated customer booking, server validation after acquiring the shared
consultant-row lock, persistence/conflicts, customer submission/confirmation UI,
duplicate-submission handling, and real PostgreSQL booking/booking and booking/block
races. Reuse the existing slot rules and perform every transaction query on the same
checked-out client. Do not begin booking management or PDFs in that milestone.

---

# Historical Milestone 2 handoff (retained)

# Milestone 2 handoff — 2026-10-22 (Asia/Karachi)

## Current milestone and scope

**Milestone 2 — Authentication: implemented and verified. STOPPED.**
The user authorized the next milestone after the verified Milestone 1 handoff.
Milestone 3 has not begun. This section supersedes the historical notes below.

SlotSure remains one consultant, customers, one consultation type, fixed 30-minute
appointments, and a 14-day booking window. React/Vite, Express, JavaScript, pg/raw
parameterized SQL, PostgreSQL, and same-origin frontend/API remain the agreed stack.
No availability, booking, cancellation, PDF, or other excluded feature was added.

## Implemented architecture and functionality

- `createApp({ pool, config })` constructs the app; index owns the bounded pool,
  listener, and shutdown. Health remains independent of database queries.
- Account validation and parameterized SQL live in `services/auth.js`; auth HTTP
  handling and rate limits live in `routes/auth.js`; middleware reads the current
  database user and role. Sessions store user ID and CSRF state, never passwords/roles.
- Customer registration creates only the customer role. Extra fields including role
  are rejected. Names are trimmed (1–100 characters), email is normalized lowercase
  (max 254), passwords are 12–128 characters and hashed with Argon2id defaults.
- POST register, login, logout; GET me and csrf. Registration returns 201 and requires
  a separate sign-in step. Login rotates and explicitly saves session/CSRF state.
  CSRF token retrieval saves before responding. Logout deletes server-side session
  state and clears the cookie; invalid credentials share a generic 401 response.
- `002_sessions.sql` creates user_sessions and expiry index for connect-pg-simple.
  Migration runner remains the only schema-creation mechanism. Existing migration
  001 was preserved. Session persistence is real PostgreSQL, including after app restart.
- HttpOnly, SameSite=Lax, host-only cookies with eight-hour lifetime; Secure in
  production. SESSION_SECRET requires at least 32 bytes; no default secret.
  APP_ORIGIN must be a single HTTP(S) origin and HTTPS in production. Proxy trust
  defaults off; TRUST_PROXY=1 is only for one trusted, exclusive reverse-proxy route.
- csrf-sync protects all unsafe API methods, including login/register/logout.
  Mismatched supplied Origin is rejected; missing Origin still requires a valid
  session-bound token. JSON-only mutations, 8 KiB body limit, no-store auth responses,
  and safe consistent JSON errors. No permissive CORS was added.
- express-rate-limit: ten failed login requests and five registration requests per
  IP per 15 minutes; successful logins are uncounted. JSON 429 and Retry-After.
  Counters are process-local and reset on restart; this MVP uses one API process.
- `/api/provider` namespace guard returns 401 for anonymous clients and 403 for
  customers. Consultants pass authorization and reach 404 because availability
  endpoints do not exist yet. No new redundant management endpoint was introduced.
- Existing consultant seed remains local-only and hash-based. Fixed its parameter
  regex to accept m,p,t as emitted by argon2 0.45.1, as well as earlier m,t,p order.
- React provides login/registration views, pending/error/success feedback, account
  summary and logout. It uses relative fetch URLs, a fresh CSRF request before
  mutations, no localStorage credentials, and aborts stale initial account fetches.

## Dependencies and significant decisions

Added argon2 0.45.1, express-session 1.19.0, connect-pg-simple 10.0.0,
csrf-sync 4.2.1, express-rate-limit 8.7.1 and updated the root lockfile. These implement
the specified password/session/security requirements without custom cryptography.
Read official documentation using the read-docs workflow and inspected installed
library APIs. See docs/DECISIONS.md for alternatives, rationale, and trade-offs.

## Actual verification results

Executed with Node 22.14.0, npm 10.9.2, and PostgreSQL 18.1:

- Dependency install: passed; 18 packages added, 0 audit vulnerabilities reported.
- `npm run db:migrate`: passed; new session migration applied to development DB;
  repeat run passed without duplicating tracked migrations.
- `npm run test:db`: final run passed **17 tests, 0 failures, 0 skipped**, real
  PostgreSQL and actual HTTP. Includes previous database integrity tests plus account
  registration/hashing, duplicate email, role-assignment rejection, anonymous access,
  CSRF missing/forged/cross-session/stale token rejection, mismatched/null origins,
  content type/invalid JSON/oversized body rejection, generic failed credentials,
  session/CSRF rotation, old cookie replay rejection, app-restart persistence,
  logout invalidation, consultant seed/login, role/deleted-user checks, session expiry,
  login/registration rate limits, production Secure cookie policy, and safe JSON
  after a real session-table outage. The outage emits the expected safe log line
  `API request failed.`; it does not indicate a failed test.
- `npm test`: passed **4 tests, 0 failures, 2 explicit integration-suite skips**.
  Integration suites were separately run with test:db as recorded above.
- `npm run db:check`: passed against real PostgreSQL (SELECT 1).
- `npm run build`: passed, Vite 8.3.5, 16 modules transformed.
- `npm run lint`: passed after fixing the error middleware's unused next argument
  by correctly delegating errors when headers are already sent.
- `npm run format:check`: passed after writing and formatting this handoff.
- Actual in-app browser: registration with synthetic customer data, invalid password
  feedback, successful login, authenticated reload, logout, and logged-out reload
  all passed. Inspected the account screen at the browser's existing narrow viewport.
  Screenshot of the verified signed-out screen: ignored `.local/auth-desktop.png`
  (filename does not imply a desktop-width test).
- `git diff --check`: passed after writing this handoff; local environment and screenshot
  remain ignored. No connection strings, passwords, or secrets were printed.

Initial npm installation could not resolve the registry inside the sandbox. Retried
outside the sandbox with approval and installation succeeded. PostgreSQL/HTTP tests
and dev servers ran outside the sandbox because loopback restrictions were already
established. One Firecrawl GitHub scrape failed; raw official README retrieval and
installed documentation supplied the needed API details. First integration run found
the seed parameter-order assumption; corrected it and reran successfully. No failed
checks remain after correction.

## Local state, limitations, and immediate next step

Ignored server/.env was preserved and extended with a random SESSION_SECRET and
APP_ORIGIN=http://127.0.0.1:5173; TEST_DATABASE_URL remains slotsure_test on port 55432.
Development migrations are applied. One synthetic browser-registration customer
remains in development; no default credentials or consultant were seeded there.
Integration test users/sessions exist only in disposable schemas, which were removed.
PostgreSQL and both dev servers are running on the existing documented ports.
No commits or pushes were made. README and .env.example document setup requirements.

Not run: Node 24, separate desktop/phone viewport matrix, deployed HTTPS/TLS, production
hosting, availability/booking races, booking management, or PDFs. Production cookie
flags were verified with simulated trusted forwarded HTTPS headers, not a TLS deployment.
Email verification, password recovery, and MFA are absent; this remains an MVP rather
than a commercial identity system. Other tabs can display stale account UI after
logout; backend authorization still rejects the destroyed session.

**Next:** wait for authorization for **Milestone 3 — Availability Management**.
Then implement consultant hours/blocks/unblocking, correct time-zone-aware slot
generation, read-only customer availability, minimal interfaces, and tests. Use the
required consultant-row transaction lock and preserve existing reservations. Do not
implement booking yet. No known Milestone 2 blocker remains.

---

# Historical Milestone 1 handoff (retained)

# Milestone 1 handoff — 2026-10-22 (Asia/Karachi)

## Current milestone

**Milestone 1 — Database Foundation: implemented and verified. STOPPED.**
The user explicitly authorized the next milestone. Milestone 2 has not begun.
This section supersedes the historical Milestone 0 notes retained below.

## Product, stack, and architecture

One consultant, customer accounts, one consultation type, fixed 30-minute appointments,
14-day booking window. All specification exclusions remain in force. Existing
React/Vite and Express JavaScript workspaces, pg/raw SQL, same-origin development
proxy, and foundation screen remain intact. Verified runtime: Node 22.14.0,
PostgreSQL 18.1. No dependencies added and no commits or pushes made.

## Implemented database foundation

- `server/migrations/001_initial.sql`: users, weekly_hours, blocked_slots, bookings.
- Lowercase trimmed unique email; customer/consultant roles; singleton consultant
  partial index; nonempty names; Argon2id hash prefix guard.
- ISO weekdays 1–7, one interval per day, aligned half-hour boundaries, no overnight
  intervals; absent weekday means unavailable; 24:00 allowed as interval end.
- TIMESTAMPTZ appointment instants with finite checks; unique blocks.
- Restrictive customer foreign key; confirmed/canceled states with cancellation
  timestamp consistency; customer/time index; confirmed-only unique start index.
- Migration runner uses one checked-out client, transaction, tracking table,
  rollback, and reliable release. Applied migrations are immutable. Run a single
  setup process; concurrent initial migration processes are not supported.
- Local-only consultant seed accepts name, normalized email, and an externally
  generated encoded Argon2id hash. Repeat seed preserves the existing account.
  No default consultant or plaintext password was created. Tests use synthetic
  hash fixtures solely for integrity checks; hashing/login remain Milestone 2.
- Dedicated test database setup never drops databases. Tests require an explicit
  TEST_DATABASE_URL ending in `_test`, create fresh per-run schemas, apply migrations,
  and clean up only those schemas. Explicit test:db fails when configuration is absent.

## Actual commands and final verification

- `npm run db:test:setup`: passed; created slotsure_test on existing local cluster.
- `npm run db:migrate` twice: passed; development schema applied, repeat run unchanged.
- `npm run test:db`: final run passed, 7 tests, 0 failures, 0 skipped, real PostgreSQL.
  Verified fresh and repeat migrations, rollback after failed DDL, seed repeatability,
  identity/role/singleton constraints, weekly-hour checks, duplicate block rejection,
  finite timestamps, foreign keys, confirmed uniqueness, cancellation history, and rebooking.
- `npm test`: passed, 2 foundation tests, 0 failures, 1 explicit database-suite skip.
  Database tests were separately executed using test:db as recorded above.
- `npm run db:check`: passed, real SELECT 1.
- `npm run build`: passed, Vite production assets generated (15 modules).
- `npm run lint` and `npm run format:check`: passed after handoff formatting.
- `git diff --check`: passed; local environment and cluster paths remain ignored.

Initial failures were investigated and corrected: sandbox loopback access denied;
escalated connection found the local database stopped, so restarted the existing
cluster with documented pg_ctl command. First suite expected SQLSTATE 23503 for
RESTRICT deletion; PostgreSQL 18 returns 23001 for that path, and the assertion now
accepts either valid restrictive-foreign-key result. Node default test discovery also
executed helper scripts named test/setup-test; test discovery is now limited to
`tests/*.test.js`. Final suites above passed after those corrections.

## Local state and limitations

Existing ignored server/.env preserved and extended with TEST_DATABASE_URL pointing
to slotsure_test on port 55432; no connection values were printed or tracked.
Local PostgreSQL is running. Development schema exists with no seeded account or
weekly hours. Frontend/API server processes were not started during this milestone.
README documents migration, seed, and test setup. See docs/DECISIONS.md for trade-offs.
The pre-existing context.md review entry was preserved in the history below.

Database constraints do not implement the booking service: customer-role checks,
consultant-local grid, time-zone handling, booking window, hours, cross-table
block/booking consistency, authorization, and the consultant-row lock protocol remain
for the authorized later milestones. Do not claim overlap or concurrency correctness
yet: confirmed start uniqueness requires later grid validation. No database triggers,
HTTP booking/auth APIs, session tables, or frontend booking features were added.

Not run: Node 24, browser verification (no UI changes), authenticated race tests,
password hashing/verification, production deployment. No known Milestone 1 blocker.

## Immediate next step

Wait for authorization for **Milestone 2 — Authentication**. Add established Argon2id
hashing, session persistence, CSRF protection, registration/login/logout, authorization,
minimal auth interfaces, and relevant tests. Do not implement booking yet.

---

# Historical Milestone 0 handoff (retained)

# SlotSure project handoff

Last updated: 2026-10-21 (Asia/Karachi).

## Product purpose and boundaries

SlotSure helps one independent consultant and registered customers schedule consultations without conflicting reservations. Read `PROJECT_SPEC.md` completely before development. MVP: customer and consultant roles only, one appointment type, exactly 30 minutes, 14-day advance window, weekly hours, individual blocks, booking/cancellation, and on-demand PDF confirmations. No payments, notifications, multiple consultants, calendar integration, or other excluded scope.

## Current milestone

**Milestone 0 — Project Foundation: implemented and verified. STOPPED.**

Milestone 1 has not begun. Do not begin it until the developer explicitly authorizes it.

## Agreed stack and current architecture

- JavaScript ES modules; React 19 / Vite 8 in `client/`; Node.js / Express 5 in `server/`.
- PostgreSQL through `pg`, raw parameterized SQL for future user-controlled values; no ORM.
- npm workspaces and one root lockfile. Node 24 LTS recommended (`.nvmrc`); installed Node 22.14.0 used and verified under the specification's environment exception. Node 24 execution not run locally.
- Browser fetches relative `/api/health`; Vite on 127.0.0.1:5173 proxies `/api` to Express on 127.0.0.1:3000. No cross-origin deployment or CORS package.
- Express app is separate from the listener so HTTP tests can use an ephemeral port.
- `/api/health` is liveness only, returns `{ "status": "ok", "service": "slotsure-api" }`. Unknown routes return a JSON error with HTTP 404.
- `server/src/config.js` validates the port and consultant IANA time zone. Defaults: 3000, loopback host, Asia/Karachi.
- `server/src/db/pool.js` creates a bounded pool only for database access; `db:check` performs real `SELECT 1`, always closes the pool, and returns nonzero on failure. Public errors do not print credentials.
- Node built-in environment file support, watch mode, and test runner avoid extra runtime tooling. ESLint with React Hooks rules and Prettier provide basic checks.

## Database design summary

**Implemented:** connection configuration and a connectivity command only. Empty local database; no domain schema, migrations, seed accounts, sessions, or booking tables.

**Planned:** users, weekly hours, blocked slots, bookings; appropriate checks/foreign keys; unique email; one consultant; partial unique index for confirmed start times. Booking/availability mutations will acquire a transaction-scoped consultant-row lock using one checked-out client, recheck rules, and reliably roll back/release. These are requirements, not completed functionality. See `docs/DECISIONS.md`.

## Implemented and verified functionality

- Inspected initial repository: only `PROJECT_SPEC.md`; no existing code or Git repository. Initialized Git without staging, committing, or pushing.
- Created client/server workspace packages, lockfile, environment example, ignore rules, ESLint/Prettier configuration, README, agent rules, and decision journal. Original specification preserved.
- React foundation screen renders in an actual in-app browser, displays `API connected`, and explains that booking arrives later. Screenshot inspected at normal desktop size.
- Frontend and backend development commands start successfully.
- Health and unknown-route behavior tested over actual HTTP. Configuration rejects invalid ports/time zones.
- Real PostgreSQL 18.1 connectivity verified using the application command. No mocked database verification.
- Generated local credentials and cluster files are excluded by Git ignore rules.

## Verification results

Executed on Windows, Node 22.14.0, npm 10.9.2, PostgreSQL 18.1:

| Command/check                                                                  | Actual result                                                                   |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `npm install`                                                                  | Passed; 218 packages added; installation audit reported 0 vulnerabilities.      |
| `npm run format`                                                               | Passed; authored files formatted, specification excluded.                       |
| `npm run lint`                                                                 | Passed.                                                                         |
| `npm test`                                                                     | Final run passed: 2 tests, 0 failures (HTTP health/404 and config validation).  |
| `npm run build`                                                                | Passed; Vite produced `client/dist`.                                            |
| `npm run dev:server`                                                           | Passed; API listening on port 3000.                                             |
| `npm run dev:client`                                                           | Passed; Vite listening on port 5173.                                            |
| `npm run db:check`                                                             | Passed against real PostgreSQL: `PostgreSQL connectivity verified (SELECT 1).`  |
| Browser                                                                        | Passed: page rendered and showed `API connected`; desktop screenshot inspected. |
| `git check-ignore server/.env .local/pg-password .local/postgres node_modules` | Passed; all paths ignored. No commits made.                                     |

Final `npm run format:check` passed: all matched files use Prettier code style. Final lint also passed after writing the handoff documents. Offline lockfile metadata refresh passed with 0 reported vulnerabilities.

Initial attempts encountered environmental failures: npm DNS was blocked in the sandbox; HTTP fetch and PostgreSQL loopback access were denied; browser access to sandboxed servers timed out. Retried required network/install/test/server/database commands outside the sandbox with approval. Initial HTTP test was 1 pass / 1 failure; final rerun was 2 passes. Restart attempts briefly collided with old development processes; stopped owned processes and restarted successfully. No application workaround weakened security or replaced a real database test.

Not run: Node 24 runtime verification, mobile browser testing, future authentication/availability/booking/concurrency/PDF tests, production deployment. `npm ci` is documented for future checkouts; this session installed dependencies with `npm install`.

## Local state and commands

- Ignored `server/.env` already configured; do not print or commit it.
- Isolated, password-authenticated PostgreSQL cluster: `.local/postgres`; loopback port 55432; database `slotsure`; local development role `slotsure`. No system service was changed.
- Both development servers and PostgreSQL were left running at handoff. Ctrl+C stops the app servers. See README for cluster start/stop commands after a reboot; `.local` and `.env` are not portable setup artifacts.
- `npm run dev:server` and `npm run dev:client` in separate terminals. Open http://127.0.0.1:5173.
- Checks: `npm test`, `npm run db:check`, `npm run lint`, `npm run format:check`, `npm run build`.

## Important decisions

See `docs/DECISIONS.md` for the required decision/problem/alternatives/reasoning/trade-off records. Minimal workspaces, same-origin development proxy, explicit database connectivity separate from API liveness, supported existing runtime, and deferred schema are deliberate choices. Dependencies serve the specified stack and basic checks; no authentication, date-time, PDF, or migration dependencies were installed prematurely.

## Work in progress, bugs, and pending tasks

- No known foundation application bugs. Final formatting and lint checks passed after writing the handoff documents.
- No work in progress beyond Milestone 0 handoff. No production hosting, Fast Refresh plugin, or domain functionality yet.
- A live API health response does not prove database availability. Use the separate database check.
- Future authentication excludes email verification/password recovery; public demonstrations must use synthetic data. Do not claim a commercial production-ready identity system.
- Future database and concurrency requirements remain unimplemented and untested by design.

## Immediate next step

Wait for explicit authorization for **Milestone 1 — Database Foundation**. Then implement minimum schema, migrations, controlled consultant seeding, test database setup, and real PostgreSQL integrity tests. Do not implement authentication in that milestone.

## Milestone 0 verification review — 2026-10-21

Read the specification, agent instructions, handoff, README, decision journal, configuration, frontend, backend, database-check code, and tests. Reviewed against all Milestone 0 tasks and acceptance criteria. No incomplete Milestone 0 requirements or application defects were identified. No application code, dependencies, configuration, or database schema were changed during this review. Milestone 1 remains unstarted.

Actual rerun results on the installed Node 22.14.0 / npm 10.9.2 environment:

- `npm test`: passed, 2 tests, 0 failures, 0 skipped; actual HTTP health/404 responses and configuration validation.
- `npm run lint`: passed.
- `npm run format:check`: passed before this review entry; checked again after updating this document.
- `npm run build`: passed with Vite 8.3.5; 15 modules transformed and frontend assets generated.
- `npm run db:check`: passed against the existing real PostgreSQL instance, reporting successful `SELECT 1` connectivity.
- Direct HTTP checks against the running backend: `/api/health` returned 200 and the expected status/service JSON; `/api/missing` returned 404 and the expected safe JSON error.
- Direct HTTP check through Vite: `http://127.0.0.1:5173/api/health` returned 200 and the expected health JSON.
- Actual browser opened the existing frontend on port 5173, rendered the React page, and displayed `API connected`. Reused running development servers rather than stopping or duplicating them.
- Git working tree was clean at review start. Existing foundation commit: `81af9a0` (`chore: initialize SlotSure project foundation`). This review did not create that commit or make any new commits. Local environment/cluster files and dependencies remain ignored; `git ls-files server/.env .local` returned no tracked paths.

No failed checks in this review. Network checks ran outside the sandbox because its loopback restrictions were established during initial implementation. Not rerun: fresh `npm ci` installation, Node 24 runtime verification, mobile browser testing, and database-cluster recreation. These verification limits do not represent missing Milestone 0 implementation. Database liveness remains deliberately separate from API liveness; future schema, authorization, and concurrency tests belong to later milestones.
