import type { DemoSessionSpec } from '../../schema.ts';

export const BATCH_2_SESSIONS: DemoSessionSpec[] = [
  {
    key: 'hist-021',
    title: 'fix jwt aud check on /v2',
    agentId: 'demo-codex',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 63,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: `Internal service calls to \`/v2/workspaces\` started returning 401 after we added \`relay-worker\` to the token's audience list. Not sure if the gateway or \`relay-api\` is rejecting it:

\`\`\`
HTTP/1.1 401 Unauthorized
content-type: application/problem+json

{"title":"Unauthorized","status":401,"code":"invalid_audience"}

Decoded claims:
{"iss":"https://auth.relay.dev","sub":"svc:sync","aud":["relay-api","relay-worker"],"exp":1766084400}
\`\`\``,
        reply: `\`src/auth/verify.ts\` is doing a strict string check (\`claims.aud !== 'relay-api'\`), which fails whenever \`aud\` comes back as a string array.

\`\`\`diff
--- a/src/auth/verify.ts
+++ b/src/auth/verify.ts
@@ -41,7 +41,10 @@ export function assertServiceClaims(claims: VerifiedJwtClaims) {
-  if (claims.aud !== 'relay-api') {
+  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
+  if (!audiences.includes('relay-api')) {
     throw new AuthError(401, 'invalid_audience');
   }
\`\`\`

Updated \`assertServiceClaims\` and added an array-\`aud\` case to \`src/auth/__tests__/verify.test.ts\`; all 14 tests in that file pass.`,
      },
    ],
  },
  {
    key: 'hist-022',
    title: 'webhook raw body sig error',
    agentId: 'demo-codex',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 66,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: `Stripe webhooks on staging keep failing signature verification and I can't tell if it's middleware ordering or a stale webhook secret:

\`\`\`
StripeSignatureVerificationError: No signatures found matching the expected signature for payload.
Are you passing the raw request body you received from Stripe?
    at Object.verifyHeader (node_modules/stripe/cjs/Webhooks.js:118:13)
    at verifyStripeWebhook (src/routes/webhooks/stripe.ts:29:28)
\`\`\``,
        reply: `It's middleware ordering in \`src/app.ts\`. \`app.use(express.json())\` is registered on line 19 before \`app.use('/webhooks', webhooksRouter)\` on line 34, so \`req.body\` is already parsed into an object by the time the Stripe route runs.

\`\`\`diff
--- a/src/app.ts
+++ b/src/app.ts
@@ -16,6 +16,9 @@ export function createApp() {
   const app = express();
   app.use(requestId());
+
+  // Mount before express.json() so Stripe HMAC checks see untouched bytes.
+  app.use('/webhooks', webhooksRouter);
   app.use(express.json({ limit: '1mb' }));
-  app.use('/webhooks', webhooksRouter);
\`\`\`

I also added \`express.raw({ type: 'application/json', limit: '512kb' })\` directly on \`POST /stripe\` in \`src/routes/webhooks/stripe.ts\`. Want me to run the webhook suite?`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'run the webhook tests',
        reply: `Ran \`pnpm vitest run src/routes/webhooks\`. One test in \`stripe.test.ts\` failed at first because its helper sent \`JSON.stringify(payload)\` without setting \`content-type: application/json\`, so \`express.raw\` left \`req.body\` as \`{}\`. Fixed the test header and all 8 tests pass now.`,
      },
    ],
  },
  {
    key: 'hist-023',
    title: 'sqlite busy on bulk upsert',
    agentId: 'demo-claude',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 69,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: `The local ingest cache worker throws \`SQLITE_BUSY\` when two webhook batches land at the same time. WAL mode and \`busy_timeout = 5000\` are both set, so I'm not sure why it isn't waiting:

\`\`\`
SqliteError: database is locked
    at Statement.run (node_modules/better-sqlite3/lib/methods/wrappers.js:43:14)
    at upsertDeliveryBatch (src/storage/event-cache.ts:68:19)
    at Database.transaction (node_modules/better-sqlite3/lib/methods/transaction.js:65:24)
\`\`\``,
        reply: `\`db.transaction(fn)\` in \`better-sqlite3\` issues a deferred \`BEGIN\` by default. When two connections both start with a read and then try to upgrade to a write lock inside the same transaction, SQLite can't wait on \`busy_timeout\` because that would deadlock—it returns \`SQLITE_BUSY\` right away.

Switching the write wrapper to \`BEGIN IMMEDIATE\` acquires the reserved write lock up front so the second writer sleeps up to \`5000ms\`.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'try BEGIN IMMEDIATE',
        reply: `Changed \`db.transaction(fn)\` to \`db.transaction(fn).immediate()\` in \`src/storage/event-cache.ts\` and ran a 16-worker concurrency test. The batch upserts queued cleanly, though 2 runs still hit \`SQLITE_BUSY\` when \`pruneExpiredEntries()\` ran on its 30s interval using a separate connection without \`busy_timeout\`.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "let's route the prune timer through the same writer handle and retry",
        reply: `Moved \`pruneExpiredEntries()\` onto the shared writer connection inside an \`.immediate()\` transaction and wrapped writes with a tiny in-process mutex queue so batches don't even contend on OS file locks. Re-ran the 16-worker stress test 10 times with 0 \`SQLITE_BUSY\` errors.`,
      },
    ],
  },
  {
    key: 'hist-024',
    title: 'Add partial index on delinquent invoices table',
    agentId: 'demo-claude',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 72,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: `Our dunning cron runs every 10 minutes and Postgres is doing a full sequential scan on \`invoices\` even though only a tiny fraction of rows are past due. Here's the plan from staging:

\`\`\`
Limit  (cost=0.00..48219.44 rows=200 width=116) (actual time=312.841..341.209 rows=184 loops=1)
  Buffers: shared hit=412 read=29840
  ->  Seq Scan on invoices  (cost=0.00..48219.44 rows=420 width=116) (actual time=312.839..341.182 rows=184 loops=1)
        Filter: ((status = 'past_due'::text) AND (dunning_attempts < 4) AND (next_retry_at <= now()))
        Rows Removed by Filter: 1418920
Planning Time: 0.412 ms
Execution Time: 341.260 ms
\`\`\``,
        reply: `Adding a partial composite index on \`(next_retry_at)\` filtered to \`status = 'past_due' AND dunning_attempts < 4\` keeps the index tiny while matching the cron predicate directly:

\`\`\`sql
-- migrations/041_idx_invoices_dunning_due.sql
-- no-transaction
SET lock_timeout = '2s';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoices_dunning_due
  ON invoices (next_retry_at, id)
  WHERE status = 'past_due' AND dunning_attempts < 4;
\`\`\`

Two caveats: \`CONCURRENTLY\` requires running outside a transaction block, and the query's \`WHERE\` clause has to include \`status = 'past_due' AND dunning_attempts < 4\` verbatim for the planner to pick this partial index.`,
      },
    ],
  },
  {
    key: 'hist-025',
    title: 'Atomic Redis token-bucket limiter for /v2/events/batch',
    agentId: 'demo-codex',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 75,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'Our `/v2/events/batch` rate limiter checks Redis with `GET` and updates in a separate `SET` call, so bursty SDK clients slip 25-30 requests through a 10 req/s cap before the counter updates. Can we replace that with an atomic Lua script?',
        reply: `Replaced the read-then-write sequence in \`src/middleware/rate-limit.ts\` with a single Lua token-bucket script using Redis server time (\`TIME\`) so all API pods share one clock:

\`\`\`lua
local now = redis.call('TIME')
local now_ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(bucket[1]) or tonumber(ARGV[1])
local last_ts = tonumber(bucket[2]) or now_ms
local refilled = math.min(tonumber(ARGV[1]), tokens + ((now_ms - last_ts) / 1000.0) * tonumber(ARGV[2]))
if refilled < 1 then
  local retry_ms = math.ceil((1 - refilled) / tonumber(ARGV[2]) * 1000)
  return { 0, 0, retry_ms }
end
redis.call('HSET', KEYS[1], 'tokens', refilled - 1, 'ts', now_ms)
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[3]))
return { 1, math.floor(refilled - 1), 0 }
\`\`\``,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "what happens if Redis restarts and wipes the script cache (`NOSCRIPT`), or if Redis is briefly unreachable? we can't drop customer event ingestion during a 5s Redis blip",
        reply: `Good point—I handled both in \`evalTokenBucket()\`:
- On \`NOSCRIPT\`, it reloads the script with \`EVAL\` once and retries.
- On connection/timeout errors (\`ECONNREFUSED\`, \`ETIMEDOUT\`, or >40ms command timeout), it fails open and lets the batch through instead of returning 500s.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'add a `rate_limit_redis_fallback_total` counter when it fails open and run the rate-limit tests',
        reply: `Added \`rate_limit_redis_fallback_total\` in \`src/metrics/http.ts\` and wired it into the \`catch\` block in \`src/middleware/rate-limit.ts\`. Ran \`pnpm vitest run src/middleware/__tests__/rate-limit.test.ts\` — all 11 tests pass, including concurrent burst enforcement and \`NOSCRIPT\` recovery.`,
      },
    ],
  },
  {
    key: 'hist-026',
    title: 'Architecture: cursor pagination tokens and tie-breakers across v2 API',
    agentId: 'demo-claude',
    mode: 'fast',
    createdAtOffsetHours: 78,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "We're adding pagination to `/v2/events`, `/v2/deliveries`, and `/v2/audit-logs`. Right now each endpoint invents its own offset or timestamp cursor and breaks when two rows share the same millisecond. How should we standardize cursor tokens across `relay-api`?",
        reply: `Standardize on keyset tuple pagination with an opaque base64url cursor encoding the last item's sort tuple plus a short sort tag:

1. **Deterministic sort**: every paginated query orders by \`(created_at DESC, id DESC)\` (or whatever primary sort column + unique \`id\` tie-breaker) backed by a matching composite index.
2. **Cursor shape**: JSON \`{ s: 'created_desc', v: isoTimestamp, id: ulid }\` base64url-encoded and parsed through a strict Zod schema. If \`s\` doesn't match the endpoint's active \`sort\` parameter, return \`400 invalid_cursor\`.
3. **No \`COUNT(*)\` by default**: fetch \`limit + 1\` rows and return \`{ items, nextCursor: hasMore ? encodeCursor(last) : null }\`.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "From `relay-web`'s side, we never want to parse the cursor string. Just confirming: if `items.length === limit` on the exact last page, `nextCursor` will be `null` instead of making us fire an empty extra request?",
        reply: `Yes—fetching \`limit + 1\` handles that exact-multiple boundary cleanly. When \`rows.length <= limit\`, \`nextCursor\` is \`null\`; when \`rows.length === limit + 1\`, we slice to \`limit\` and encode \`items[limit - 1]\`.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'what about ascending vs descending if `/v2/deliveries` lets users flip sort order? can we share one Drizzle helper for the tuple comparison?',
        reply: `Yes, a small \`keysetWhere(sortDir, cursor)\` helper can emit Postgres row-value comparisons:

\`\`\`sql
-- descending
WHERE org_id = $1 AND (created_at, id) < ($2, $3)
ORDER BY created_at DESC, id DESC
-- ascending
WHERE org_id = $1 AND (created_at, id) > ($2, $3)
ORDER BY created_at ASC, id ASC
\`\`\`

Since \`id\` is a ULID/UUID primary key, the pair is unique and Postgres satisfies both directions with a single \`(org_id, created_at DESC, id DESC)\` index.`,
      },
    ],
  },
  {
    key: 'hist-027',
    title: 'Revoke refresh token family on reuse in OAuth callback',
    agentId: 'demo-claude',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 81,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "When someone replays a rotated refresh token against `POST /v2/auth/token`, we currently just return `401 invalid_grant` and leave the newer child token active. Let's revoke the entire token family whenever an already-rotated token comes back.",
        reply: `Updated \`rotateRefreshToken()\` in \`src/auth/refresh.ts\` inside a serializable/locked row update:
- Locks the presented token row with \`SELECT ... FOR UPDATE\`.
- If \`row.used_at !== null\` or \`row.revoked_at !== null\`, it updates \`refresh_token_families SET revoked_at = now(), revoke_reason = 'token_reuse'\` for that \`family_id\`, commits, and throws \`401 invalid_grant\`.
- Otherwise marks \`used_at = now()\` and issues the next token in the same family.`,
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: "Quick check from `relay-ios`: if the app wakes from background and two queued requests hit `/v2/auth/token` 100ms apart before our token-refresh actor finishes, won't that revoke the user's whole session? Should the backend have a 5s grace window or should we fix it solely in Swift?",
        reply: `Fixing it in \`relay-ios\`'s refresh actor is safer than relaxing reuse detection on the server. A 5-second server grace window lets an attacker who stole a refresh token race the legitimate client right after rotation and keep a forked family alive. Keep the server check strict and ensure \`relay-ios\` coalesces concurrent refresh calls through one \`Task\` per session.`,
      },
    ],
  },
  {
    key: 'hist-028',
    title: 'stripe invoice.paid dupes',
    agentId: 'demo-codex',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 84,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: `A customer got billed/provisioned twice on renewal even though \`stripe_events\` has a \`PRIMARY KEY (event_id)\`. Pulled these two lines from prod logs 80ms apart:

\`\`\`
[billing] provisioned seats org=org_01J9X4M2 qty=25 event=evt_3QX8a12eZvKYlo2C01
[billing] provisioned seats org=org_01J9X4M2 qty=25 event=evt_3QX8a12eZvKYlo2C09
\`\`\``,
        reply: `Look at \`src/routes/webhooks/stripe.ts\`—my first guess is \`INSERT INTO stripe_events ... ON CONFLICT (event_id) DO NOTHING\` isn't checking \`RETURNING event_id\`, so duplicate deliveries fall through into \`provisionSeats()\`. Let me check the handler.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'no, we already check `RETURNING event_id`. look closer at the two IDs—those are different `evt_` IDs',
        reply: `You're right, those are two distinct Stripe events. Looking at \`src/billing/webhook-handlers.ts\`, both \`checkout.session.completed\` and \`invoice.paid\` call \`provisionSeats(orgId, subscriptionId, qty)\`, and Stripe emits both for the same invoice when a checkout session finishes.

We shouldn't rely on \`stripe_events.event_id\` alone to prevent double provisioning.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'makes sense. how should we dedupe across event types without dropping genuine seat changes on the next renewal?',
        reply: `Key provisioning claims on the Stripe \`invoice.id\` (e.g., \`billing_provision_claims(stripe_invoice_id PRIMARY KEY, event_id, applied_at)\`) inside the same Postgres transaction that updates \`subscriptions.seat_limit\`.

That way \`checkout.session.completed\` and \`invoice.paid\` for \`in_1QX...\` race safely on the primary key and only one applies, while next month's \`in_1QY...\` gets a new invoice ID.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'what if an old `invoice.paid` arrives out of order after `customer.subscription.updated` already lowered seats?',
        reply: `Added \`last_stripe_event_created\` (unix seconds) on \`subscriptions\`. \`provisionSeats()\` checks \`WHERE id = $1 AND (last_stripe_event_created IS NULL OR last_stripe_event_created <= $2)\` so stale events still record in \`stripe_events\` for audit but don't overwrite newer subscription state.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'run the billing suite',
        reply: `Ran \`pnpm vitest run src/billing\`. One out-of-order test failed initially because both synthetic events shared the same second timestamp and my first check used \`<\` instead of \`<=\` plus \`last_stripe_event_id\` tie-breaking. Fixed that condition and all 22 tests pass.`,
      },
    ],
  },
  {
    key: 'hist-029',
    title: 'Fix SQLite FTS5 tokenizer for hyphenated slug ids',
    agentId: 'demo-kimi',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 87,
    turns: [
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: `Our local CLI/API doc search index breaks whenever a developer searches for a hyphenated workspace slug like \`org-billing-prod\`:

\`\`\`
SqliteError: no such column: billing
    at searchLocalDocs (src/search/fts.ts:34:21)
Query: org-billing-prod
\`\`\``,
        reply: `Two things are happening in \`src/search/fts.ts\`:
1. Unquoted \`org-billing-prod\` is parsed by FTS5's query syntax as \`org - billing - prod\` (the \`-\` column filter operator), which is why SQLite looks for a column named \`billing\`.
2. Even when quoted, the default \`unicode61\` tokenizer treats \`-\` as a separator, splitting slugs into three separate tokens.

Wrapping user search terms in double quotes fixes the syntax error immediately, and adding \`tokenchars '-_'\` to the FTS5 virtual table preserves hyphenated slugs as single tokens.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: "if we change `tokenize` on the FTS5 table definition, existing local `.sqlite` caches won't update automatically, right?",
        reply: `Correct—FTS5 \`CREATE VIRTUAL TABLE\` options aren't altered in place. We need a schema migration that bumps \`PRAGMA user_version\`, drops and recreates \`docs_fts\` with \`tokenize = "unicode61 tokenchars '-_'"\`, and runs \`INSERT INTO docs_fts(docs_fts) VALUES('rebuild')\`.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'add that migration and check how long the rebuild takes on 10k rows',
        reply: `Added \`src/search/migrations/014_fts_tokenchars.sql\` and quoted sanitized tokens in \`buildFtsQuery()\`. Rebuilding 10,000 synthetic workspace rows took ~45ms on local SSD, and \`pnpm vitest run src/search\` passed (9/9).`,
      },
    ],
  },
  {
    key: 'hist-030',
    title: 'pgbouncer idle conn drops',
    agentId: 'demo-codex',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 90,
    turns: [
      {
        authorId: 'local:owen-kowalski',
        authorName: 'Owen Kowalski',
        user: `Staging \`relay-api\` started throwing both of these right after we put PgBouncer in front of RDS:

\`\`\`
PostgresError: prepared statement "s1" already exists
    at ErrorResponse (node_modules/postgres/cjs/src/connection.js:788:26)

Error: Connection terminated unexpectedly
    at Socket.<anonymous> (node_modules/pg/lib/client.js:132:73)
\`\`\``,
        reply: `Those two look connected to pool lifetimes. Let's bump \`idleTimeoutMillis\` in \`src/db/pool.ts\` up to \`120_000\` and check if \`pgbouncer.ini\` has \`server_idle_timeout\` set too aggressively.`,
      },
      {
        authorId: 'local:owen-kowalski',
        authorName: 'Owen Kowalski',
        user: 'bumped `idleTimeoutMillis` to 120s and `prepared statement already exists` is actually firing more often now',
        reply: `Wait—look at the error again: \`prepared statement "s1" already exists\` is classic PgBouncer \`pool_mode = transaction\`. In transaction pooling, PgBouncer hands different Postgres backend connections to the client on each transaction, so named prepared statements registered on one backend collide or disappear on the next.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "don't flip PgBouncer to `session` mode—we need transaction pooling for our pod count. Doesn't our `postgres` / Drizzle client have a `prepare: false` option?",
        reply: `Yes—keeping \`pool_mode = transaction\` in PgBouncer and setting \`prepare: false\` in \`src/db/client.ts\` stops the driver from naming and caching prepared statements across pooled transactions.`,
      },
      {
        authorId: 'local:owen-kowalski',
        authorName: 'Owen Kowalski',
        user: 'reverted the `idleTimeoutMillis` bump and set `prepare: false`. The prepared statement errors are gone, but we still see `Connection terminated unexpectedly` after ~60s of quiet traffic',
        reply: `Check \`client_idle_timeout\` in \`pgbouncer.ini\` vs \`idleTimeoutMillis\` in Node. If PgBouncer's \`client_idle_timeout\` is \`60\` and Node's pool keeps idle connections for \`90s\` (or default \`10s\` disabled), PgBouncer closes the socket while Node still thinks it's warm and hands it to the next query.`,
      },
      {
        authorId: 'local:owen-kowalski',
        authorName: 'Owen Kowalski',
        user: "yep, `client_idle_timeout = 60` in pgbouncer.ini. so set Node's `idleTimeoutMillis` under 60s?",
        reply: `Set \`idleTimeoutMillis: 30_000\` (safely below PgBouncer's 60s) along with \`keepAlive: true\` and \`keepAliveInitialDelayMillis: 10_000\` so Node retires idle sockets cleanly before PgBouncer or the NLB drops them.`,
      },
      {
        authorId: 'local:owen-kowalski',
        authorName: 'Owen Kowalski',
        user: 'deployed to staging and ran the 5-minute soak script — zero drops so far',
        reply: `Good to hear. Keep an eye on \`db_pool_checkout_errors_total\` after the next prod deploy, and don't re-enable \`prepare: true\` unless we upgrade PgBouncer and turn on \`max_prepared_statements\`.`,
      },
    ],
  },
  {
    key: 'hist-031',
    title: 'Propagate W3C traceparent headers through billing worker HTTP client',
    agentId: 'demo-gemini',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 93,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "Distributed traces break whenever `relay-api` enqueues an invoice PDF job and the billing worker calls the internal renderer over HTTP. Let's save the active `traceparent` on the job payload and forward it in our internal fetch wrapper.",
        reply: `Wired trace propagation through both ends:
- \`src/queue/enqueue.ts\`: captures the current OpenTelemetry context's \`traceparent\` into \`job.meta.traceparent\` when enqueuing.
- \`src/lib/internal-http.ts\`: extracts \`job.meta.traceparent\` into \`AsyncLocalStorage\` for the job execution scope and attaches it to outbound \`fetch()\` headers.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "make sure `traceparent` and `baggage` aren't forwarded to customer webhook URLs—that helper shouldn't leak internal trace IDs outside `.relay.internal`",
        reply: `Added a hostname allowlist check in \`src/lib/internal-http.ts\`: \`traceparent\` and \`baggage\` headers are only attached when \`url.hostname.endsWith('.relay.internal')\` or matches \`INTERNAL_SERVICE_HOSTS\`. Customer webhook delivery keeps using the separate \`deliverWebhookFetch()\` client with no trace headers.`,
      },
    ],
  },
  {
    key: 'hist-032',
    title: 'Prevent Redis cache stampede on hot workspace entitlements lookups',
    agentId: 'demo-claude',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 96,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "Whenever a large workspace's Redis entitlement key expires during peak ingest, 30+ API pods all hit Postgres `workspace_plans` at once and spike DB CPU. Can we guard `getWorkspaceEntitlements()`?",
        reply: `Added a Redis \`SET lock:entitlements:<orgId> 1 NX PX 3000\` mutex in \`src/cache/entitlements.ts\`. Only the pod that acquires the lock queries Postgres; other pods sleep \`50ms\` and re-read Redis.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "we simulated killing the lock-holder pod mid-query and callers stalled for 3 seconds. also a single pod shouldn't fire 15 parallel queries for the same workspace",
        reply: `Replaced the blocking sleep-wait with two layers:
1. **In-process single-flight** (\`inflightByOrg\` \`Map\`): collapses concurrent calls on the same pod into one promise.
2. **Soft/hard TTL envelope**: stores \`{ value, softExpiresAt }\` with a 10-minute hard Redis TTL and 60-second soft TTL. When \`now > softExpiresAt\`, callers still get the cached value immediately while one background refresh runs under \`SET NX\`.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "wait, if an admin upgrades their plan via Stripe, stale-while-revalidate can't hide the new seat limit for 60 seconds",
        reply: `Right—the plan-update path has to invalidate eagerly. Should we broadcast an invalidation over Redis Pub/Sub to clear in-memory caches too, or are we only storing entitlements in Redis?`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'Redis only—no local L1 cache. just `DEL` the key after the Postgres commit',
        reply: `Added \`await redis.del(\`entitlements:\${orgId}\`)\` in an \`afterCommit\` callback inside \`src/billing/update-plan.ts\` so it never runs before the DB transaction commits or leaves stale pre-commit data in Redis.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'check the entitlement cache tests',
        reply: `Ran \`pnpm vitest run src/cache/__tests__/entitlements.test.ts\` — 13/13 passed, covering concurrent intra-pod collapse, stale serve during soft expiry, and post-commit invalidation.`,
      },
    ],
  },
  {
    key: 'hist-033',
    title: 'Design usage metering ledger and monthly invoice reconciliation job',
    agentId: 'demo-claude',
    mode: 'fast',
    createdAtOffsetHours: 99,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "We're rolling out metered event overage billing next quarter. Ingestion runs around 2k events/sec, Stripe meters get flushed hourly, and finance needs an audit trail for adjustments and retries. How should we structure the ledger in Postgres?",
        reply: `Keep the raw ingest path completely off Postgres—aggregate per-workspace counters in Redis/ClickHouse into 1-hour buckets, then write immutable rows into a Postgres \`usage_ledger_entries\` table:

- **Append-only entries**: \`(id, org_id, metric, bucket_hour, delta, entry_type, idempotency_key, created_at)\` where \`entry_type\` is \`'usage' | 'adjustment' | 'void'\`. Never \`UPDATE\` historical rows; fix mistakes with a compensating entry.
- **Hourly Stripe flush**: sums uncommitted ledger rows per \`(org_id, bucket_hour)\` and posts to Stripe Billing Meters using \`identifier = "\${orgId}:\${bucketHour}"\` so retries are idempotent on Stripe's side too.`,
      },
      {
        authorId: 'local:rachel-morales',
        authorName: 'Rachel Morales',
        user: "Before we scope the whole system, what's the smallest version we can ship for our Q2 design partners without painting ourselves into a corner for finance audits later?",
        reply: `Ship the append-only \`usage_ledger_entries\` table and the hourly Stripe meter flush worker first. We can defer automated credit-note reversals, self-serve overage email alerts, and real-time billing dashboards to phase 2—keeping the ledger append-only from day one means finance gets the exact audit trail later with zero schema rewrite.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'agreed on keeping it append-only. what should we do with straggler SDK batches that arrive 20 minutes after midnight on the last day of a billing period?',
        reply: `Give the monthly close job a 15-minute grace window after period end before finalizing the close watermark. Anything arriving after that still gets recorded with its true \`event_bucket_hour\` for audit, while its \`billed_period_id\` rolls into the next open billing cycle so closed invoices never mutate retroactively.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: '15-minute grace then roll forward works. give me a quick DDL sketch for the ticket',
        reply: `\`\`\`sql
CREATE TABLE usage_ledger_entries (
  id              uuid PRIMARY KEY,
  org_id          text NOT NULL,
  metric          text NOT NULL,
  bucket_hour     timestamptz NOT NULL,
  billed_period   date NOT NULL,
  delta           bigint NOT NULL,
  entry_type      text NOT NULL CHECK (entry_type IN ('usage', 'adjustment', 'void')),
  idempotency_key text NOT NULL UNIQUE,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stripe_meter_flushes (
  org_id          text NOT NULL,
  bucket_hour     timestamptz NOT NULL,
  reported_total  bigint NOT NULL,
  stripe_event_id text NOT NULL,
  flushed_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, bucket_hour)
);
\`\`\``,
      },
    ],
  },
  {
    key: 'hist-034',
    title: 'Idempotency key payload hash check on POST /v2/orgs',
    agentId: 'demo-codex',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 102,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "Right now `POST /v2/orgs` replays the cached response whenever `Idempotency-Key` matches, even if the caller accidentally reused the same key with a completely different JSON body. Let's hash the request payload and reject mismatches.",
        reply: `Updated \`src/middleware/idempotency.ts\` to store a SHA-256 hash of the canonicalized request body (\`request_hash\`) alongside the cached status and response JSON in \`idempotency_keys\`.

When an existing key arrives with a different \`request_hash\`, should we return \`409 Conflict\` or \`422 Unprocessable Entity\`?`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'Please use `422`—`relay-web` maps `409` on `POST /v2/orgs` straight to the "Organization slug is already taken" inline form error.',
        reply: `Set the mismatch error to \`422\` with \`code: 'idempotency_payload_mismatch'\` so \`relay-web\`'s slug-conflict handler isn't triggered. Also verified that \`key_in_flight\` (concurrent duplicate while the first request is still running) returns \`409\` with \`Retry-After: 1\`, and all 10 tests in \`idempotency.test.ts\` pass.`,
      },
    ],
  },
  {
    key: 'hist-035',
    title: 'Replace shared HMAC secret with per-service JWTs on RPC',
    agentId: 'demo-codex',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 105,
    turns: [
      {
        authorId: 'local:owen-kowalski',
        authorName: 'Owen Kowalski',
        user: "We want to get off the single shared `INTERNAL_HMAC_SECRET` between `relay-api`, `relay-worker`, and the PDF renderer so rotating one service key doesn't require coordinated deploys across all three.",
        reply: `Set up per-service Ed25519 keypairs in \`src/auth/internal-jwt.ts\`:
- Each caller signs a 60-second JWT with \`iss\` (service name), \`aud\` (target service), and \`jti\`.
- Each receiver reads \`INTERNAL_TRUSTED_KEYS_JSON\` (mapping \`iss\` -> list of valid public keys) so each service can rotate its own key independently.`,
      },
      {
        authorId: 'local:owen-kowalski',
        authorName: 'Owen Kowalski',
        user: "we'll need a zero-downtime cutover—can receivers accept both HMAC and JWT behind a flag until all pods roll?",
        reply: `Added dual-mode verification in \`internalAuthMiddleware()\`: it checks \`Authorization: Bearer\` first and falls back to \`X-Relay-Signature\` only when \`ALLOW_LEGACY_INTERNAL_HMAC=true\`, incrementing \`internal_auth_mode_total{mode="jwt|hmac"}\` so we can confirm HMAC traffic hits zero before flipping the flag off.`,
      },
      {
        authorId: 'local:owen-kowalski',
        authorName: 'Owen Kowalski',
        user: 'what if someone captures a 60s token inside the cluster and replays a billing adjustment RPC?',
        reply: `For mutating billing RPCs under \`/internal/billing/*\`, we can require a \`jti\` claim and record it in Redis with \`SET jti:<id> 1 NX EX 90\`, rejecting duplicates with 401. Read-only endpoints don't need the extra Redis round-trip.`,
      },
      {
        authorId: 'local:owen-kowalski',
        authorName: 'Owen Kowalski',
        user: 'wire the `jti` replay guard on `/internal/billing/*` only and leave reads fast',
        reply: `Scoped \`requireSingleUseJti()\` to \`/internal/billing/*\` in \`src/routes/internal/index.ts\`, failing closed if Redis is down on that sensitive path. Added unit tests covering valid JWT, expired \`exp\`, replayed \`jti\`, and legacy HMAC fallback.`,
      },
    ],
  },
  {
    key: 'hist-036',
    title: 'Configure SQLite PRAGMA cache_size on ingest job',
    agentId: 'demo-gemini',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 108,
    turns: [
      {
        authorId: 'local:owen-kowalski',
        authorName: 'Owen Kowalski',
        user: "In `src/jobs/ingest-stage-db.ts`, we set `PRAGMA cache_size = 65536` thinking that was 64 MB, and the worker RSS ballooned on our 4 GB containers. Isn't negative KiB what we wanted?",
        reply: `Yes—positive \`cache_size\` is **pages** (with a 4 KB page size, \`65536\` is ~256 MB per connection), while negative is **KiB**:

\`\`\`sql
PRAGMA cache_size = -65536; -- 64 MiB
PRAGMA temp_store = MEMORY;
PRAGMA busy_timeout = 5000;
\`\`\`

Updated \`src/jobs/ingest-stage-db.ts\` to \`-65536\` and left \`mmap_size\` unset inside containers so cgroup memory accounting stays predictable.`,
      },
    ],
  },
  {
    key: 'hist-037',
    title: 'Replace OFFSET pagination with keyset scan on 80M-row audit_events table',
    agentId: 'demo-codex',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 111,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: `Deep pages on \`GET /v2/audit-events\` are timing out in prod. Here's the \`EXPLAIN (ANALYZE, BUFFERS)\` on an 80M-row snapshot:

\`\`\`
Limit  (cost=19842.10..19941.25 rows=50 width=204) (actual time=1812.441..1814.102 rows=50 loops=1)
  Buffers: shared hit=1920 read=18420
  ->  Sort  (cost=19792.10..20210.44 rows=167336 width=204) (actual time=1804.112..1811.883 rows=20050 loops=1)
        Sort Key: created_at DESC, id DESC
        Sort Method: top-N heapsort  Memory: 5124kB
        ->  Index Scan using idx_audit_org_id on audit_events  (cost=0.57..14102.88 rows=167336 width=204)
              Index Cond: (org_id = 'org_01J8K9...'::text)
Planning Time: 0.388 ms
Execution Time: 1814.310 ms
\`\`\``,
        reply: `\`OFFSET 20000\` plus sorting 167k matching rows in memory is why it's reading 18k pages. Switched \`src/routes/audit-events.ts\` to keyset cursor pagination and added \`CREATE INDEX idx_audit_org_created ON audit_events (org_id, created_at DESC)\`.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: `Tested the new query on the snapshot and it's still doing a heapsort—why didn't it use an index-only order scan?

\`\`\`
Limit  (cost=18402.00..18451.12 rows=50 width=204) (actual time=1490.210..1491.004 rows=50 loops=1)
  ->  Sort  (cost=18352.00..18770.34 rows=167336 width=204)
        Sort Key: created_at DESC, id DESC
        Sort Method: top-N heapsort  Memory: 5124kB
        ->  Index Scan using idx_audit_org_created on audit_events
\`\`\``,
        reply: `The index only covered \`(org_id, created_at DESC)\`, so Postgres still had to sort to break ties on \`id DESC\`. Recreating the index as \`(org_id, created_at DESC, id DESC)\` and filtering with tuple comparison \`(created_at, id) < ($2, $3)\` lets the \`Limit\` read straight off the B-tree.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'updated the migration with `(org_id, created_at DESC, id DESC)` and CI failed: `ERROR: CREATE INDEX CONCURRENTLY cannot run inside a transaction block`',
        reply: `Our migration runner wraps files in \`BEGIN ... COMMIT\` unless \`-- no-transaction\` is at the top of the file. Added \`-- no-transaction\` to \`migrations/042_audit_keyset_idx.sql\` and replaced the earlier index with \`DROP INDEX CONCURRENTLY IF EXISTS idx_audit_org_created\`.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "ran it on staging—execution time dropped to ~4ms! wait, `GET /v2/audit-events` still runs a separate `SELECT COUNT(*)` for `totalCount`, isn't that going to keep scanning 167k rows?",
        reply: `Yes, exact \`COUNT(*)\` will still scan every matching row for that org. We can either drop \`totalCount\` in favor of \`hasMore\` (\`limit + 1\`) or cap counting at \`1001\` with a subquery.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'drop `totalCount`, `relay-web` only uses `nextCursor` now anyway',
        reply: `Removed the \`COUNT(*)\` query from \`src/routes/audit-events.ts\`, switched to \`limit + 1\` \`nextCursor\` detection, and updated the route response schema and tests (12/12 passing).`,
      },
    ],
  },
  {
    key: 'hist-038',
    title: '429 retry-after header bug',
    agentId: 'demo-devin',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 114,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: `Our Stripe usage-flush worker got rate-limited and hammered the API in a tight loop because \`Retry-After\` parsed to \`NaN\`:

\`\`\`
HTTP/1.1 429 Too Many Requests
Retry-After: Fri, 18 Dec 2026 18:14:22 GMT

TimeoutNaNWarning: NaN is not a number. Timeout duration was set to 1.
    at meterFlushLoop (src/billing/meter-flush.ts:91:11)
\`\`\``,
        reply: `\`Number(header)\` in \`parseRetryAfterMs()\` returns \`NaN\` whenever an upstream sends an HTTP-date instead of integer seconds. Updated \`src/billing/meter-flush.ts\` to try numeric seconds first, then fall back to \`Date.parse(header) - Date.now()\`, clamping invalid or past dates to exponential backoff.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "add a small jitter cap too so 8 worker pods don't all wake up at the exact same millisecond",
        reply: `Added \`±20%\` jitter on top of the parsed \`Retry-After\` delay (clamped between \`500ms\` and \`60_000ms\`) and unit tests in \`src/billing/__tests__/meter-flush.test.ts\` covering integer seconds, HTTP-date strings, past dates, and malformed headers.`,
      },
    ],
  },
  {
    key: 'hist-039',
    title: 'Fix Postgres deadlock during concurrent workspace seat sync and invite',
    agentId: 'demo-devin',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 117,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: `We're hitting Postgres deadlocks whenever an org's hourly seat-sync job overlaps with a user accepting an invite:

\`\`\`
PostgresError: deadlock detected
DETAIL: Process 4128 waits for ShareLock on transaction 991824; blocked by process 4131.
Process 4131 waits for ShareLock on transaction 991821; blocked by process 4128.
CONTEXT: while updating tuple (14,9) in relation "orgs"
    at acceptWorkspaceInvite (src/services/invites.ts:74:5)
\`\`\``,
        reply: `Let's check \`src/services/invites.ts\`—\`acceptWorkspaceInvite\` runs \`SELECT ... FROM org_members WHERE org_id = $1 FOR UPDATE\`, which locks multiple member rows while counting seats. Removing \`FOR UPDATE\` from the count query and computing seats from \`orgs.seats_used\` should clear the contention.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'nope, still deadlocking',
        reply: `Looking at both \`src/services/invites.ts\` and \`src/jobs/sync-seat-billing.ts\`, it's a lock-order inversion between \`orgs\` and \`org_invites\`:
- \`acceptWorkspaceInvite()\` updates \`org_invites\` first, then updates \`orgs.seats_used\`.
- \`syncSeatBilling()\` locks \`orgs FOR UPDATE\` first, then expires stale rows in \`org_invites\`.

If both transactions always lock the parent \`orgs\` row first via \`SELECT id FROM orgs WHERE id = $1 FOR UPDATE\`, they serialize on one row instead of deadlocking.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'if we lock the `orgs` row first in `acceptWorkspaceInvite`, does that block normal `GET /v2/invites` reads?',
        reply: `No—plain \`SELECT\`s in Postgres MVCC never block on \`FOR UPDATE\` row locks. Only writers touching that specific \`orgs\` row wait briefly while an invite acceptance or seat sync commits. I've reordered the lock in \`src/services/invites.ts\`.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'ran the parallel invite test: deadlocks are gone, but two rapid retries for the same user hit a unique violation on `org_members`',
        reply: `Changed the member insert in \`acceptWorkspaceInvite()\` to \`INSERT INTO org_members ... ON CONFLICT (org_id, user_id) DO NOTHING RETURNING id\` and only increment \`orgs.seats_used\` when \`returning.length === 1\`.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'run the concurrency test 20 times in a loop',
        reply: `Ran \`for i in {1..20}; do pnpm vitest run src/services/__tests__/invites-concurrency.test.ts || break; done\` — all 20 runs passed with 0 deadlocks and exact \`seats_used\` counts.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'clean up the temp lock-timing logs we left in invites.ts',
        reply: `Removed the two temporary \`console.debug\` lines from \`src/services/invites.ts\` and re-ran \`pnpm vitest run src/services/__tests__/invites-concurrency.test.ts\` (4/4 passing).`,
      },
    ],
  },
  {
    key: 'hist-040',
    title: 'Standardize RFC 9457 error responses and Zod masking',
    agentId: 'demo-claude',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 120,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'Several `/v2` endpoints are leaking raw Zod issue objects and Postgres constraint names like `violates unique constraint "orgs_slug_key"` straight into 400/500 JSON responses. Let\'s wrap everything in a clean RFC 9457 Problem Details serializer.',
        reply: `Added \`toProblemDetails()\` in \`src/http/errors.ts\` returning \`application/problem+json\` with \`{ type, title, status, detail, instance, requestId }\`, and mapped \`ZodError\` issues to \`errors: [{ field, code, message }]\` without raw schema internals.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "don't swallow Postgres `23505` unique violations as generic 500s—map known constraints like `orgs_slug_key` to 409s",
        reply: `Added a constraint map for \`23505\` (\`orgs_slug_key\` -> \`409 slug_already_exists\`, \`api_keys_prefix_key\` -> \`409\`) and \`23503\` -> \`400 invalid_reference\`. Unmapped SQLSTATE errors log internally with \`requestId\` and return a generic redacted 500.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "also check that if a Zod schema validates `apiKey` or `clientSecret`, the rejected input value isn't echoed in error messages or logs",
        reply: `Stripped \`received\` values from serialized Zod issues across the board and added key redaction matching \`/secret|token|password|apikey/i\` before structured error logging runs.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'run the error-handler tests',
        reply: `Ran \`pnpm vitest run src/http/__tests__/errors.test.ts\` — 16/16 passing, including \`23505\` mapping and secret masking checks.`,
      },
    ],
  },
];
