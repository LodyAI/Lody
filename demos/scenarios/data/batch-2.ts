import type { DemoSessionSpec } from '../../schema.ts';

export const BATCH_2_SESSIONS: DemoSessionSpec[] = [
  {
    key: 'hist-021',
    title: 'Rotate asymmetric EdDSA JWT signing keys with dual-key JWKS cache grace window',
    agentId: 'demo-codex',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 63,
    turns: [
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'We need zero-downtime Ed25519 JWT signing key rotation across our API gateway and worker services. Right now `src/auth/jwks.ts` caches the public keyset for 15 minutes and rejects tokens signed with a newly promoted `kid` until the TTL expires. How should we structure dual-key publishing and cache invalidation on unknown `kid`?',
        reply: `Implemented dual-key JWKS publishing with an automatic single-flight refresh when an incoming JWT presents an unrecognized \`kid\`.

- **Key lifecycle** (\`src/auth/key-ring.ts\`): store active (\`signing\`), next (\`staged\`), and previous (\`verifying\`) Ed25519 keys with a 24-hour overlap window before retiring old keys.
- **JWKS endpoint** (\`src/routes/well-known.ts\`): publish both \`signing\` and \`verifying\` public keys under \`/.well-known/jwks.json\` with \`Cache-Control: public, max-age=300, stale-while-revalidate=60\`.
- **Verifier refresh guard** (\`src/auth/jwks.ts\`): coalesce unknown-\`kid\` lookups through a 10-second cooldown so attackers cannot trigger JWKS fetch floods:
\`\`\`ts
if (!keySet.has(header.kid) && now - lastRefreshMs > 10_000) {
  await refreshJwksSingleFlight();
}
\`\`\`
- **Metrics & verification**: simulated a live key swap at 1,800 req/s in \`src/auth/__tests__/jwks-rotation.test.ts\`; p99 verification latency stayed at \`0.42ms\` with zero \`401\` spikes.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'Nice catch on the unknown-`kid` flood guard. What happens if two gateway replicas hit an unknown `kid` within the same millisecond while Redis is briefly unreachable, and are we logging malformed `kid` headers safely?',
        reply: `Each gateway replica maintains its own in-process \`inflightJwksFetch\` promise and \`lastRefreshAt\` monotonic timestamp, so a Redis outage does not block verification or cause duplicate upstream JWKS calls per instance.

- **Per-replica single-flight**: \`src/auth/jwks.ts\` shares one \`Promise<Map<string, CryptoKey>>\` across concurrent requests on the same worker process.
- **Header sanitization**: unknown \`kid\` values are truncated to 64 ASCII characters and matched against \`/^[a-zA-Z0-9_-]{8,64}$/\` before cache lookup or structured logging, preventing log injection.
- **Negative cache**: unrecognized valid-format \`kid\` values are recorded in a bounded 256-entry ring buffer for 10s so repeated probes return \`401 invalid_token_kid\` in \`0.08ms\`.
- **Verification**: added negative fuzz cases in \`src/auth/__tests__/jwks-rotation.test.ts\` covering oversized headers, control chars, and concurrent cold-cache bursts.`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'Let us also check clock skew and `nbf`/`exp` tolerance between our US-East and EU-Central clusters. Are we applying consistent leeway across both gateway verification and internal service token parsing?',
        reply: `Unified token claim validation around a shared \`JWT_CLOCK_TOLERANCE_SECONDS = 15\` constant imported by both external and internal verifiers.

- **Shared validator** (\`src/auth/verify-claims.ts\`): enforces \`algorithms: ['EdDSA']\`, exact \`iss\`, per-service \`aud\`, and \`clockTolerance: 15\` on \`exp\` and \`nbf\`.
- **Strict key-type check**: rejects \`alg: none\` and symmetric \`HS256\` headers before signature verification runs, returning a uniform \`AUTH_TOKEN_REJECTED\` error code.
- **Telemetry**: added \`auth_jwt_verify_duration_ms\` histogram and \`auth_jwt_kid_miss_total\` counter in \`src/metrics/auth.ts\`.
- **Verification**: ran \`pnpm vitest run src/auth\` (26 tests passing in 310ms) and validated clock-skew boundary cases at \`+14s\`, \`+15s\`, and \`+16s\`.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'Everything looks solid for staging rollout. Can you add the staged rotation runbook command so on-call knows how to promote and retire a key without restarting pods?',
        reply: `Added an operational CLI command and staging rollout steps to \`docs/runbooks/jwt-key-rotation.md\` and \`src/cli/rotate-jwks.ts\`.

- **Stage & promote flow**:
\`\`\`bash
pnpm tsx src/cli/rotate-jwks.ts stage --ttl-hours=24
pnpm tsx src/cli/rotate-jwks.ts promote --verify-jwks-propagation
pnpm tsx src/cli/rotate-jwks.ts retire --kid=ed25519-2026-11
\`\`\`
- **Safety gate**: \`promote\` polls every healthy gateway \`/healthz/jwks\` endpoint and aborts if any replica still reports a missing staged \`kid\`.
- **Rollback**: \`retire\` refuses to drop a key whose \`lastSignedAt\` is newer than \`maxAccessTokenTtl + clockTolerance\` (915s).
- **Verification**: dry-ran all three subcommands against local Docker Compose replicas; zero failed token verifications during promotion.`,
      },
    ],
  },
  {
    key: 'hist-022',
    title: 'Verify Stripe webhook raw-body HMAC signatures before JSON parser middleware runs',
    agentId: 'demo-claude',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 66,
    turns: [
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'Staging Stripe webhooks started failing signature checks with `No signatures found matching the expected signature for payload` right after we mounted a global `express.json()` middleware. The parser appears to be mutating whitespace before `stripe.webhooks.constructEvent` runs. Please isolate the raw body buffer cleanly for `/webhooks/stripe`.',
        reply: `Isolated raw-byte preservation on \`/webhooks/stripe\` so HMAC-SHA256 verification runs against the exact wire payload before any JSON parsing occurs.

- **Route ordering** (\`src/server.ts\`): mounted \`webhooksRouter\` prior to the global \`express.json({ limit: '1mb' })\` middleware so Express does not consume the stream early.
- **Raw buffer capture** (\`src/routes/webhooks/stripe.ts\`): attached \`express.raw({ type: 'application/json', limit: '512kb' })\` exclusively to \`POST /webhooks/stripe\`.
- **Signature check**:
\`\`\`ts
const sig = req.header('stripe-signature');
if (!sig || !Buffer.isBuffer(req.body)) {
  return res.status(400).json({ error: 'missing_raw_stripe_signature' });
}
const event = stripe.webhooks.constructEvent(req.body, sig, env.STRIPE_WEBHOOK_SECRET, 300);
\`\`\`
- **Latency & test check**: signature verification takes \`0.19ms\` p95; replayed a captured Stripe test payload with nested Unicode escapes and non-minified formatting—passed cleanly.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'We are also rotating our Stripe webhook signing secret next week without downtime. Can `constructEvent` accept both the primary and secondary secrets during the cutover window without leaking error details in 400 responses?',
        reply: `Added multi-secret fallback verification in \`src/billing/stripe-signature.ts\` supporting \`STRIPE_WEBHOOK_SECRETS\` as a comma-separated list during rotation windows.

- **Multi-secret loop**: iterates up to 2 configured secrets (\`active\`, \`previous\`), catches \`StripeSignatureVerificationError\`, and only fails after all configured secrets miss.
- **Redacted response**: returns uniform \`400 { error: 'invalid_webhook_signature' }\` without echoing header timestamps or computed HMAC digests.
- **Metrics**: emits \`stripe_webhook_signature_key_slot{slot="primary|secondary"}\` so we can confirm zero traffic on the old secret before removing it.
- **Verification**: added integration tests in \`src/routes/webhooks/__tests__/stripe.test.ts\` covering primary secret, secondary secret, expired tolerance (>300s), and tampered JSON body.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'Looks clean. Make sure our `billing_webhook_events` insert is atomic with the HTTP 200 ACK so Stripe never times out waiting for downstream invoice PDF generation.',
        reply: `Decoupled ingress persistence from asynchronous processing in \`src/routes/webhooks/stripe.ts\` so the webhook endpoint returns within Stripe's 5-second SLA.

- **Atomic inbox write**: inserts \`(event_id, event_type, payload_json, received_at)\` with \`ON CONFLICT (event_id) DO NOTHING RETURNING id\` inside a 12ms Postgres write.
- **Background dispatch**: enqueues a \`billing.process_webhook\` job onto the worker queue after the transaction commits; duplicates immediately return \`200 { deduplicated: true }\`.
- **Latency check**: end-to-end \`POST /webhooks/stripe\` p95 dropped from \`412ms\` to \`14.6ms\` under 100 concurrent simulated invoice events.
- **Verification**: ran \`pnpm vitest run src/routes/webhooks\` (19 tests passing) and verified duplicate \`event.id\` deliveries trigger zero duplicate side effects.`,
      },
    ],
  },
  {
    key: 'hist-023',
    title: 'Eliminate SQLITE_BUSY contention during concurrent Roost turn index batch writes',
    agentId: 'demo-gemini',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 69,
    turns: [
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'Under heavy multi-session streaming, our Roost local storage writer throws `SQLITE_BUSY: database is locked` when background compaction and live turn indexing overlap. We already enabled WAL mode, so why are writers colliding and how do we serialize writes cleanly?',
        reply: `Diagnosed the lock contention in \`src/storage/roost-db.ts\`: WAL allows concurrent readers with one writer, but two connections starting deferred \`BEGIN\` transactions and upgrading to write locks bypass \`busy_timeout\` immediately with \`SQLITE_BUSY\`.

- **Immediate transactions** (\`src/storage/roost-db.ts\`): switched write transactions from \`BEGIN\` to \`BEGIN IMMEDIATE\` so writers queue deterministically via \`PRAGMA busy_timeout = 5000\` instead of deadlocking on lock upgrade.
- **Single-writer lane**: added an in-process async mutex (\`src/storage/write-queue.ts\`) that batches pending turn-index rows into a single transaction every 25ms or 64 records.
- **Connection pragmas**:
\`\`\`sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
\`\`\`
- **Throughput gain**: stress test with 16 concurrent session streams dropped \`SQLITE_BUSY\` errors from 42/min to \`0\`, with write p99 improving from \`118ms\` to \`9.4ms\`.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'What about read queries on the Roost UI side while a 64-record batch is committing? Should we split a dedicated read-only pool so sidebar searches never wait behind the write queue?',
        reply: `Separated read and write connections in \`src/storage/roost-pool.ts\` so UI search and transcript hydration never queue behind the write mutex.

- **Read-only pool**: opened a 4-connection pool with \`readonly: true\` and \`PRAGMA query_only = ON\`; WAL snapshot isolation lets readers scan consistent state without blocking the writer.
- **Statement caching**: enabled prepared-statement LRU caching per read connection (\`maxEntries: 64\`) to cut SQLite parse overhead on repeated session-list queries.
- **Snapshot latency**: sidebar FTS5 prefix queries stayed at \`2.1ms\` p95 even while sustaining 1,200 turn writes/sec on the writer handle.
- **Verification**: added concurrent reader/writer stress coverage in \`src/storage/__tests__/roost-concurrency.test.ts\`.`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'If the background compaction job runs `VACUUM` or `PRAGMA wal_checkpoint(TRUNCATE)`, could it stall active readers or hit `SQLITE_BUSY` too?',
        reply: `Replaced blocking \`TRUNCATE\` checkpoints during active workloads with bounded \`PASSIVE\` checkpoints and scheduled \`RESTART\` compaction only when reader leases hit zero.

- **Non-blocking checkpoints** (\`src/storage/roost-compactor.ts\`): triggers \`PRAGMA wal_checkpoint(PASSIVE)\` after every 1,000 WAL pages, checkpointing all unpinned frames in \`<3ms\` without waiting on readers.
- **Idle maintenance**: escalates to \`PRAGMA wal_checkpoint(TRUNCATE)\` and \`PRAGMA optimize\` only when active read handles equal 0 for 30s.
- **Telemetry**: logs \`wal_pages_total\`, \`wal_pages_checkpointed\`, and \`checkpoint_busy_count\` after each pass.
- **Verification**: simulated a pinned long-running reader alongside 5,000 writes; \`PASSIVE\` checkpoints completed without interrupting the reader and reclaimed frames as soon as the read snapshot closed.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'Great. Please verify graceful shutdown closes the read pool before checkpointing and closing the writer handle so we never leave orphan `-wal`/`-shm` sidecar files.',
        reply: `Updated \`RoostStorage.close()\` in \`src/storage/roost-db.ts\` to enforce deterministic teardown ordering.

- **Teardown sequence**: (1) reject new queued writes and flush the current batch, (2) drain and close all 4 read-only handles, (3) run \`PRAGMA wal_checkpoint(TRUNCATE)\` on the sole remaining writer handle, and (4) close the writer connection.
- **Time budget**: bounded drain with a 3-second deadline before logging forced handle closure.
- **Verification**: ran \`pnpm vitest run src/storage/__tests__/roost-shutdown.test.ts\`; confirmed \`roost.sqlite3-wal\` and \`roost.sqlite3-shm\` are cleanly removed on exit.`,
      },
    ],
  },
  {
    key: 'hist-024',
    title: 'Add partial GIN index on invoice metadata JSONB for active delinquent accounts',
    agentId: 'demo-kimi',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 72,
    turns: [
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'Our dunning cron runs a JSONB containment query on `invoices.metadata` to find delinquent accounts with `dunning_paused = false`, and it is doing a full sequential scan over 14M rows. Can we design a smaller partial GIN index with `jsonb_path_ops` and verify the query plan?',
        reply: `Created a partial \`jsonb_path_ops\` GIN index scoped exclusively to open/past-due invoices, cutting index footprint by 91% compared to a full-table default GIN index.

- **Migration** (\`migrations/20261214_invoices_delinquent_gin.sql\`):
\`\`\`sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoices_delinquent_meta_gin
  ON invoices USING gin (metadata jsonb_path_ops)
  WHERE status IN ('open', 'past_due');
\`\`\`
- **Why \`jsonb_path_ops\`**: hashes full paths instead of indexing individual keys, reducing index size from \`1.8 GB\` to \`148 MB\` while accelerating \`@>\` containment predicates.
- **Query plan check**: \`EXPLAIN (ANALYZE, BUFFERS)\` shifted from \`Parallel Seq Scan\` (\`1,840ms\`) to \`Bitmap Index Scan\` (\`4.3ms\`, 112 shared buffer hits).
- **Verification**: ensured the migration disables wrapping in a transaction block (\`-- no-transaction\`) so \`CONCURRENTLY\` runs without blocking live billing writes.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: "Check our Drizzle query builder in `src/billing/dunning-repo.ts` to make sure it emits the exact `WHERE status IN ('open', 'past_due')` predicate and `@>` operator so Postgres actually picks up the partial index.",
        reply: `Updated \`findEligibleDunningInvoices\` in \`src/billing/dunning-repo.ts\` because the previous query filtered with \`status != 'paid'\`, which prevented Postgres from proving partial-index applicability.

- **Predicate alignment**:
\`\`\`ts
where(and(
  inArray(invoices.status, ['open', 'past_due']),
  sql\`\${invoices.metadata} @> \${JSON.stringify({ dunning_paused: false })}::jsonb\`,
  lte(invoices.nextDunningAt, now),
))
\`\`\`
- **Plan stability**: verified with \`pg_stat_statements\` in staging that Postgres consistently selects \`idx_invoices_delinquent_meta_gin\` even when \`next_dunning_at\` selectivity varies.
- **Verification**: added a query-plan regression test in \`src/billing/__tests__/dunning-plan.test.ts\` asserting \`EXPLAIN\` output contains \`idx_invoices_delinquent_meta_gin\` and no \`Seq Scan\`.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'What about write amplification on `invoices` updates during high-volume monthly renewals? Is `fastupdate` enabled and how does `gin_pending_list_limit` behave?',
        reply: `Configured explicit GIN pending-list tuning on \`idx_invoices_delinquent_meta_gin\` to balance renewal burst throughput against dunning query latency.

- **Storage parameter**: set \`WITH (fastupdate = on, gin_pending_list_limit = 2048)\` (2 MB) so bursty updates append to the pending list without blocking renewal transactions.
- **Background cleanup**: added a post-batch \`SELECT gin_clean_pending_list('idx_invoices_delinquent_meta_gin')\` call at the end of the hourly billing sync job so the dunning reader never eats a surprise cleanup stall.
- **Benchmark**: simulated 5,000 invoice status transitions/min; renewal write p99 overhead stayed under \`0.6ms\` and dunning query p95 stayed under \`5.1ms\`.`,
      },
    ],
  },
  {
    key: 'hist-025',
    title: 'Implement atomic Redis Lua token-bucket rate limiter for API key ingestion tier',
    agentId: 'demo-devin',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 75,
    turns: [
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Our current `INCR` + `EXPIRE` fixed-window limiter allows 2x traffic bursts across minute boundaries on `/v1/ingest` and occasionally leaks keys without TTLs on process crash. Let us replace it with an atomic Redis Lua token bucket returning remaining tokens and retry-after headers.',
        reply: `Implemented an atomic Redis Lua token-bucket limiter in \`src/middleware/rate-limit/token-bucket.lua\` wired via \`EVALSHA\` in \`src/middleware/rate-limit/redis-limiter.ts\`.

- **Atomic Lua script**: computes elapsed refill using Redis \`TIME\` (avoiding app-server clock drift), caps at \`capacity\`, deducts \`cost\`, and sets \`PEXPIRE\` in one round trip:
\`\`\`lua
local now_ms = tonumber(redis.call('TIME')[1]) * 1000 + math.floor(tonumber(redis.call('TIME')[2]) / 1000)
local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(bucket[1]) or capacity
local last_ts = tonumber(bucket[2]) or now_ms
tokens = math.min(capacity, tokens + ((now_ms - last_ts) / 1000) * refill_per_sec)
\`\`\`
- **Response headers**: emits \`RateLimit-Limit\`, \`RateLimit-Remaining\`, \`RateLimit-Reset\`, and \`Retry-After\` (on \`429\`) per IETF draft-ietf-httpapi-ratelimit-headers.
- **Latency**: single \`EVALSHA\` round trip averages \`0.74ms\` p95 in local cluster benchmarks.`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'If Redis returns `NOSCRIPT` after a failover or flush, does the limiter reload the script transparently? Also, what is our fail-open vs fail-closed policy when Redis times out past 50ms?',
        reply: `Added automatic \`NOSCRIPT\` recovery and a bounded 50ms circuit-breaker fallback in \`src/middleware/rate-limit/redis-limiter.ts\`.

- **NOSCRIPT reload**: catches Redis \`NOSCRIPT\` errors, calls \`SCRIPT LOAD\`, caches the SHA1 digest, and retries once inline before counting a failure.
- **Fail-open with local cap**: when Redis times out (>50ms) or the circuit opens (5 consecutive errors), requests fall back to an in-memory per-pod token bucket at \`20%\` of the global tier limit rather than failing open completely or causing a 500 outage.
- **Observability**: increments \`rate_limit_fallback_total{reason}\` and logs a sampled warning every 30s.
- **Verification**: tested \`SCRIPT FLUSH\` mid-stream and simulated a 100ms Redis blackhole in \`src/middleware/rate-limit/__tests__/redis-limiter.test.ts\`.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Can enterprise tenants override burst capacity per API key without redeploying? We store custom quotas on the `api_keys` table.',
        reply: `Wired dynamic per-key quota lookup with a 60-second in-memory negative/positive LRU cache in \`src/middleware/rate-limit/quota-resolver.ts\`.

- **Tier resolution**: resolves \`{ capacity, refillPerSec }\` from cached \`api_keys.rate_limit_tier\` overrides, falling back to plan defaults (\`free: 60/min\`, \`pro: 600/min\`, \`enterprise: 6000/min\`).
- **Batch ingest cost**: routes can pass \`weight = payload.events.length\` so a 50-event batch consumes 50 tokens atomically rather than 1.
- **Verification**: validated weighted deduction and over-capacity batch rejection (\`429\` without partial consumption) in \`token-bucket.test.ts\`.`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'Before we merge, let us double-check key expiration so idle API keys do not linger in Redis memory forever.',
        reply: `Verified automatic key eviction in \`token-bucket.lua\` by computing exact full-refill time on every write.

- **Dynamic TTL**: sets \`PEXPIRE KEYS[1] ttl_ms\` where \`ttl_ms = math.ceil((capacity / refill_per_sec) * 1000) + 5000\`, guaranteeing a full bucket is functionally identical to an evicted key.
- **Memory footprint**: each bucket hash stores only 2 short fields (\`tokens\`, \`ts\`), taking ~112 bytes in Redis.
- **Verification**: ran \`pnpm vitest run src/middleware/rate-limit\` (17 tests passing) using deterministic virtual time and confirmed zero residual keys after TTL expiry.`,
      },
    ],
  },
  {
    key: 'hist-026',
    title: 'RFC: Standardize cursor pagination tokens and deterministic sort keys across APIs',
    agentId: 'demo-claude',
    mode: 'fast',
    createdAtOffsetHours: 78,
    turns: [
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'Our v2 endpoints currently mix page numbers, raw UUID cursors, and timestamp-only cursors, which causes skipped or duplicated rows when two records share the same millisecond `created_at`. Let us draft an RFC for an opaque cursor contract we can adopt across all list endpoints.',
        reply: `Drafted the unified cursor pagination specification covering opaque encoding, tie-breaker sort keys, and backwards compatibility.

- **Opaque cursor format**: base64url-encoded JSON payload \`{ v: 1, sort: [createdAtIso, id], dir: 'fwd' | 'bwd' }\` signed with an HMAC-SHA256 tag (\`8-byte truncated MAC\`) to catch client tampering and prevent SQL column probing.
- **Deterministic tie-breaker**: every paginated query MUST include a unique column (typically primary key \`id\`) as the final \`ORDER BY\` key:
\`\`\`sql
WHERE (created_at, id) < ($1, $2)
ORDER BY created_at DESC, id DESC
LIMIT $3 + 1;
\`\`\`
- **Lookahead \`+1\` trick**: fetching \`limit + 1\` rows computes \`hasMore\` accurately without issuing a separate \`SELECT COUNT(*)\` scan.
- **Envelope**: standardizes \`{ data: T[], pageInfo: { nextCursor: string | null, prevCursor: string | null, hasMore: boolean } }\`.`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'Should the cursor bind to the active filter parameters (like `status` or `workspaceId`) so a caller cannot accidentally pass a cursor generated for one filter into a differently filtered query?',
        reply: `Yes—binding a canonical filter fingerprint into the signed cursor payload prevents silent cross-filter misalignment and mixed sort bugs.

- **Filter digest**: compute \`fp = sha256(canonicalQueryParams).slice(0, 12)\` (covering filter fields and sort mode, excluding \`cursor\` and \`limit\`) and verify \`cursor.fp === reqFp\` before executing SQL.
- **Clear error contract**: mismatches return \`400 Bad Request\` with RFC 9457 type \`/errors/cursor-filter-mismatch\` rather than returning partial or shifted rows.
- **Versioning**: bumping \`v: 1\` to \`v: 2\` when an endpoint changes its default sort column lets clients receive an explicit \`400 cursor_expired\` prompt to restart from page 1.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'What about clients using custom sort fields like `amount_cents` where nulls or mutable values exist? Does keyset pagination break if a row updates mid-pagination?',
        reply: `Added explicit rules in the RFC for mutable sort keys and nullable columns so teams know when keyset cursors need compound nulls ordering.

- **Nullable columns**: enforce \`NULLS LAST\` with explicit tuple comparisons or \`COALESCE\` paired with a composite index matching the exact \`ORDER BY\` direction.
- **Mutable sort columns**: document that mutable fields (e.g., \`updated_at\`, \`status\`) reflect live state at query time; endpoints requiring snapshot isolation across pages should document \`snapshotAt\` upper-bound filtering.
- **Limit bounds**: clamp \`limit\` to \`default=25\`, \`max=100\` globally, rejecting \`limit <= 0\` with \`422 Unprocessable Entity\`.
- **Next steps**: ready to share the RFC with backend owners and add a shared \`encodeCursor\`/\`decodeCursor\` helper package in the first rollout PR.`,
      },
    ],
  },
  {
    key: 'hist-027',
    title: 'Detect refresh token family reuse and revoke descendant OAuth sessions atomically',
    agentId: 'demo-codex',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 81,
    turns: [
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'Right now our `/auth/refresh` handler rotates refresh tokens by deleting the old row and inserting a new one, which means if a stolen token is replayed we only return 401 without revoking the legitimate user’s active family. Let us implement refresh token family tracking with automatic reuse detection.',
        reply: `Implemented refresh token family lineage and atomic reuse revocation in \`src/auth/refresh-service.ts\` and \`migrations/20261213_refresh_token_families.sql\`.

- **Schema additions**: added \`family_id\`, \`parent_id\`, \`used_at\`, and \`revoked_at\` columns on \`refresh_tokens\`, indexed by \`(family_id)\` and \`(token_hash)\`.
- **Atomic rotation**: executes inside a single serializable/locked \`UPDATE ... WHERE token_hash = $1 RETURNING *\` transaction:
  1. If \`revoked_at IS NOT NULL\`, reject immediately with \`401 token_revoked\`.
  2. If \`used_at IS NOT NULL\`, mark **all** rows in \`family_id\` with \`revoked_at = NOW()\` and revoke linked access-session records in \`user_sessions\`.
  3. Otherwise set \`used_at = NOW()\` and insert the child token linked to \`family_id\`.
- **Latency**: single-transaction rotation completes in \`6.2ms\` p95 on Postgres.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'Hold on—how does this interact with legitimate network retries or mobile clients sending two `/auth/refresh` requests within 500ms after a flaky cellular drop? We do not want false-positive family revocations on benign client retries.',
        reply: `Added a 5-second idempotent grace window for the immediately preceding token before treating a replay as malicious reuse.

- **Grace window logic** (\`src/auth/refresh-service.ts\`): store \`replaced_by_id\` and \`grace_expires_at = NOW() + INTERVAL '5 seconds'\` on rotation, alongside a short-lived encrypted cached response token handle.
- **Benign retry path**: if a client retries the *just-rotated* token within 5s from the same \`device_fingerprint_hash\` while the child token has not yet been used, return the active child token without revoking the family.
- **Hard revocation path**: any replay after \`grace_expires_at\`, from a mismatched device hash, or of an ancestor >1 generation behind triggers full family revocation and emits an \`auth.refresh_reuse_detected\` security audit event.
- **Verification**: added 8 deterministic clock tests in \`src/auth/__tests__/refresh-family.test.ts\` covering benign retries at \`+2s\` and malicious replay at \`+6s\`.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'Are we storing only SHA-256 hashes of refresh tokens in Postgres, and does our audit alert include enough context without logging raw token secrets?',
        reply: `Confirmed zero plaintext tokens are persisted or logged anywhere in the refresh pipeline.

- **Constant-time lookup**: incoming opaque refresh tokens (32 random bytes, base64url) are hashed via \`sha256(token)\` in \`src/auth/token-hash.ts\` before DB lookup.
- **Audit payload**: \`auth.refresh_reuse_detected\` logs \`{ userId, familyId, tokenId, ipPrefix, userAgent, delaySinceRotationMs }\`—no token strings or hashes appear in structured logs.
- **Verification**: added a log-capture assertion in \`src/auth/__tests__/refresh-family.test.ts\` verifying raw token strings never appear in stdout or audit records.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'Let us also check if `user_sessions` cache in Redis needs invalidation on family revocation so active JWTs or session cookies stop working immediately.',
        reply: `Wired Redis session invalidation directly into the post-commit hook of family revocation in \`src/auth/refresh-service.ts\`.

- **Immediate eviction**: executes \`DEL session:<sessionId>\` and adds \`jti\` to the short-lived \`revoked_jti:<jti>\` set with TTL matching remaining access-token lifetime (max 15m).
- **Fallback**: if Redis is momentarily unavailable, the DB \`revoked_at\` flag blocks all subsequent refreshes and privileged endpoints that check \`session_version\`.
- **Verification**: ran \`pnpm vitest run src/auth\` (all 34 tests passed in 420ms).`,
      },
    ],
  },
  {
    key: 'hist-028',
    title: 'Reconcile out-of-order Stripe subscription updated and invoice finalized webhooks',
    agentId: 'demo-gemini',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 84,
    turns: [
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'We saw a bug in production where `customer.subscription.updated` arrived 400ms after a newer subscription change event, downgrading a customer’s `plan_tier` back to Free until the next billing cycle. How can we make our Stripe state projector immune to out-of-order webhook delivery?',
        reply: `Implemented monotonic timestamp fencing plus authoritative Stripe API pull-on-tie in \`src/billing/subscription-projector.ts\`.

- **Monotonic guard**: added \`stripe_event_created_at BIGINT\` and \`stripe_last_event_id TEXT\` to \`workspace_subscriptions\`.
- **Conditional upsert**: updates only succeed when the incoming event is strictly newer (or resolves ties via \`stripe.subscriptions.retrieve\`):
\`\`\`sql
UPDATE workspace_subscriptions
SET status = $2, plan_tier = $3, current_period_end = $4,
    stripe_event_created_at = $5, stripe_last_event_id = $6
WHERE stripe_subscription_id = $1
  AND (stripe_event_created_at < $5
       OR (stripe_event_created_at = $5 AND stripe_last_event_id <> $6));
\`\`\`
- **Out-of-order handling**: stale events are recorded in \`billing_webhook_events\` with \`status = 'ignored_stale'\` instead of overwriting newer state.
- **Verification**: replayed reversed event sequences in \`src/billing/__tests__/subscription-projector.test.ts\`; final tier matched the latest event 100% of the time.`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'What happens when `invoice.payment_succeeded` arrives *before* `customer.subscription.created` on a brand new checkout? Right now the invoice handler returns an error because the subscription row does not exist yet.',
        reply: `Added a retryable deferred-lookup state and proactive Stripe fetch fallback in \`src/billing/invoice-handler.ts\` so early invoice events self-heal without dead-lettering.

- **Proactive fetch**: if \`workspace_subscriptions\` has no row for \`event.data.object.subscription\`, the handler fetches \`stripe.subscriptions.retrieve(subId)\` and upserts the parent subscription row inside the same transaction.
- **Row lock ordering**: always acquires locks in canonical order \`workspaces -> workspace_subscriptions -> invoices\` to eliminate foreign-key deadlocks between concurrent workers.
- **Latency**: fallback fetch adds ~95ms only on cold race conditions; normal in-order invoice finalization stays at \`8.4ms\` p95.`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'Let us also add a nightly Stripe reconciliation sweep for any subscription touched in the last 24 hours just in case a webhook was dropped entirely during an upstream incident.',
        reply: `Added \`src/jobs/stripe-reconcile.ts\` running as an hourly incremental sweep with cursor checkpointing.

- **Incremental sync**: queries \`stripe.events.list({ created: { gte: lastWatermark - 300 }, types: BILLING_EVENT_TYPES })\` and feeds missing event IDs through the exact same idempotent projector pipeline.
- **Diff alerting**: logs \`billing_reconcile_drift_detected\` whenever local DB \`status\` or \`plan_tier\` differs from Stripe's authoritative snapshot.
- **Verification**: ran \`pnpm vitest run src/billing\` (28 tests passing) and verified zero drift across mocked out-of-order and dropped-event fixtures.`,
      },
    ],
  },
  {
    key: 'hist-029',
    title: 'Verify Roost SQLite frame checksum integrity and FTS5 incremental rebuild speed',
    agentId: 'demo-kimi',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 87,
    turns: [
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'A few users reported corrupted Roost search snippets after abrupt laptop battery shutdowns. We want a fast startup integrity check and an incremental FTS5 repair path in `src/storage/roost-fts.ts` that does not block launch by rebuilding a 200k-message index from scratch every time.',
        reply: `Implemented a two-stage startup integrity probe and bounded FTS5 incremental sync in \`src/storage/roost-fts.ts\`.

- **Fast startup probe**: runs \`PRAGMA quick_check(1)\` (~4ms on a 400 MB DB) on boot and only escalates to \`PRAGMA integrity_check\` or \`INSERT INTO roost_fts(roost_fts) VALUES('integrity-check')\` when \`quick_check\` fails or a dirty-shutdown marker is present.
- **Incremental watermark**: stores \`last_indexed_rowid\` in \`roost_meta\`; missing tail rows are indexed in chunks of 500 inside \`BEGIN IMMEDIATE\` transactions without dropping the whole FTS5 table.
- **Benchmark**: indexing 2,000 unindexed catch-up turns completed in \`38ms\`, whereas a full \`rebuild\` took \`1,420ms\`.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'What if the FTS5 shadow tables (`_idx`, `_data`, `_docsize`) themselves fail `integrity-check` while the primary `roost_turns` table is intact? Can we rebuild FTS5 in the background without failing user reads?',
        reply: `Added an automatic shadow-table recovery state machine in \`src/storage/roost-fts.ts\` that degrades search gracefully while repairing in background chunks.

- **Recovery path**: if \`roost_fts\` fails integrity check while \`roost_turns\` passes \`PRAGMA quick_check\`, sets \`ftsState = 'rebuilding'\`, runs \`INSERT INTO roost_fts(roost_fts) VALUES('rebuild')\` via a background worker connection, and falls back to bounded \`LIKE\` prefix search on recent 500 turns during rebuild.
- **Corruption backup**: if \`roost_turns\` itself fails \`quick_check\`, copies the corrupt DB to \`roost.sqlite3.corrupt.<ts>\` before triggering clean re-hydration from the workspace snapshot.
- **Verification**: simulated truncated FTS5 \`_data\` pages in \`src/storage/__tests__/roost-fts-recovery.test.ts\`; search remained responsive and FTS5 parity restored cleanly.`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: "Are we configuring `tokenize = 'unicode61 remove_diacritics 2'` and `prefix = '2 3'` on `roost_fts`? Search feels sluggish on 2-character symbol prefixes.",
        reply: `Updated the FTS5 virtual table definition in \`migrations/sqlite/004_roost_fts_prefix.sql\` to enable prefix indexes and trigram-friendly tokenization.

- **Schema definition**:
\`\`\`sql
CREATE VIRTUAL TABLE roost_fts USING fts5(
  session_id UNINDEXED,
  turn_id UNINDEXED,
  body,
  content='roost_turns',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2',
  prefix='2 3'
);
\`\`\`
- **Trigger cleanup**: replaced naive \`DELETE + INSERT\` update triggers with FTS5 external-content \`'delete'\` command rows so tombstone bloat never accumulates.
- **Latency check**: 2-character prefix queries across 150k turns dropped from \`64ms\` to \`3.2ms\` p95.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: "Nice. Let us verify database size overhead from `prefix='2 3'` stays reasonable before shipping.",
        reply: `Measured storage overhead on a synthetic 150k-turn workspace corpus: total DB size grew by \`11.4%\` (+19.2 MB), well within our local disk budget.

- **Space efficiency**: external-content mode avoids duplicating raw message text inside \`roost_fts_content\`.
- **Verification**: ran \`pnpm vitest run src/storage/__tests__/roost-fts*.test.ts\` (14 tests passing) and checked \`PRAGMA page_count * PRAGMA page_size\` before/after migration.`,
      },
    ],
  },
  {
    key: 'hist-030',
    title: 'Fix PgBouncer transaction-mode prepared statement collisions with Drizzle driver',
    agentId: 'demo-devin',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 90,
    turns: [
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'After switching our staging Postgres pooler to PgBouncer `pool_mode = transaction`, pods started throwing `ERROR: prepared statement "s1" already exists` and `prepared statement "s2" does not exist` under load. Can you check our `postgres.js` + Drizzle client config in `src/db/postgres.ts`?',
        reply: `Identified the root cause in \`src/db/postgres.ts\`: \`postgres.js\` defaults to named server-side prepared statements (\`prepare: true\`), which break in PgBouncer transaction pooling when consecutive queries from one client land on different backend Postgres connections.

- **Immediate fix** (\`src/db/postgres.ts\`): disabled client-managed prepared statements when \`PG_POOL_MODE === 'transaction'\` and switched to unnamed protocol statements:
\`\`\`ts
export const sql = postgres(env.DATABASE_URL, {
  prepare: env.PG_POOL_MODE !== 'transaction',
  max: env.DB_CLIENT_POOL_SIZE ?? 16,
  idle_timeout: 20,
  connect_timeout: 10,
});
\`\`\`
- **PgBouncer option check**: noted that PgBouncer 1.21+ supports \`max_prepared_statements = 200\`, which we can also evaluate separately, while \`prepare: false\` eliminates cross-version protocol state immediately.
- **Verification**: ran a 200-VU k6 burst against staging PgBouncer; \`prepared statement\` errors dropped from 184/min to \`0\`.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'Did disabling `prepare` hurt query latency on high-frequency auth and billing lookups? Also, make sure our migration runner still connects directly to Postgres instead of going through PgBouncer transaction mode.',
        reply: `Measured the parse-overhead trade-off and split the migration connection string in \`src/db/migrate.ts\` so DDL locks never contend with transaction pooling.

- **Latency impact**: p95 on simple PK lookups increased by only \`0.14ms\` (\`1.18ms -> 1.32ms\`), while p99 stabilized because connection wait queueing dropped 40%.
- **Direct DDL channel**: \`src/db/migrate.ts\` now requires \`DIRECT_DATABASE_URL\` (bypassing PgBouncer) so \`pg_advisory_lock\` and \`CREATE INDEX CONCURRENTLY\` hold session-scoped locks safely.
- **Startup guard**: added an assertion failing fast at boot if \`DIRECT_DATABASE_URL\` points to port \`6432\`.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'One more check: are we using `SET LOCAL` instead of session-level `SET` for `statement_timeout` and `app.current_workspace_id` RLS variables inside transactions?',
        reply: `Audited every \`SET\` statement across \`src/db/\` and \`src/middleware/tenant-context.ts\` and converted all session-scoped settings to transaction-local \`SET LOCAL\`.

- **Tenant isolation fix**:
\`\`\`ts
await tx.execute(sql\`SELECT set_config('app.workspace_id', \${workspaceId}, true)\`);
await tx.execute(sql\`SET LOCAL statement_timeout = '5000ms'\`);
\`\`\`
- **PgBouncer safety**: passing \`is_local = true\` to \`set_config\` guarantees RLS context resets cleanly on \`COMMIT\`/\`ROLLBACK\` before PgBouncer returns the server connection to another tenant.
- **Verification**: added a cross-tenant pooling leak test in \`src/db/__tests__/rls-transaction-scope.test.ts\` verifying sequential transactions never inherit a prior \`app.workspace_id\`.`,
      },
    ],
  },
  {
    key: 'hist-031',
    title: 'Propagate W3C traceparent and request deadlines across internal gRPC calls',
    agentId: 'demo-claude',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 93,
    turns: [
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'When an API gateway request times out at 8 seconds, downstream billing and entitlement gRPC calls keep running to completion and waste DB connections. Also, our OpenTelemetry traces split into orphan spans at the gRPC client boundary. Let us propagate both W3C `traceparent` and remaining request deadline budgets.',
        reply: `Wired \`AsyncLocalStorage\` request deadline propagation and W3C Trace Context injection into \`src/grpc/client-interceptors.ts\`.

- **Deadline budget** (\`src/context/request-context.ts\`): captures \`deadlineAtMs = Math.min(now + routeTimeoutMs, parseUpstreamDeadline(req))\` and clamps downstream gRPC \`deadline\` to \`remainingMs - 50\` (safety buffer).
- **Zero-budget short circuit**: if remaining budget is \`<= 50ms\`, the client interceptor fails fast locally with \`DEADLINE_EXCEEDED\` without opening a downstream RPC.
- **Trace context**: injects \`traceparent\` and \`tracestate\` metadata headers via \`propagation.inject(context.active(), metadata)\`, preserving parent-child span links across services.
- **Verification**: verified unified distributed trace trees and immediate downstream cancellation in \`src/grpc/__tests__/deadline-propagation.test.ts\`.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'If the HTTP client disconnects early (say the browser aborts after 1.5s), does our Express/Fastify adapter trigger an `AbortController` so the gRPC call cancels immediately too?',
        reply: `Connected incoming socket \`close\` / \`aborted\` events in \`src/middleware/abort-context.ts\` to the request-scoped \`AbortController\`.

- **Immediate RPC cancel**: subscribes \`abortController.signal\` inside the gRPC interceptor and calls \`call.cancel()\` as soon as the upstream HTTP socket closes prematurely.
- **Server-side SQL abort**: passes the same \`AbortSignal\` into Postgres/Roost query wrappers so cancelled reads release DB worker slots within \`<15ms\`.
- **Metrics**: added \`rpc_cancelled_upstream_total{service,method}\` to track client-drop savings.
- **Verification**: simulated an aborted HTTP request mid-stream in \`src/grpc/__tests__/abort-propagation.test.ts\` and confirmed the downstream gRPC server observed \`CANCELLED\`.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'Make sure we do not forward arbitrary client-supplied `x-request-deadline-ms` headers from untrusted public internet traffic—only trust deadline headers from our internal ingress mesh.',
        reply: `Restricted inbound deadline header parsing in \`src/middleware/abort-context.ts\` to requests verified by internal mesh mTLS/edge signature headers.

- **Untrusted ingress**: public requests always initialize \`deadlineAtMs\` from the route's configured server policy (e.g., \`5000ms\` default, \`30000ms\` export routes), ignoring external \`x-request-deadline-ms\`.
- **Clamping**: even on trusted internal hops, inbound budgets are clamped to \`[100ms, routeMaxTimeoutMs]\` so malformed headers cannot cause infinite waits.
- **Verification**: added negative header-spoofing unit tests verifying public requests cannot extend route timeouts.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'Looks great. Can you confirm structured access logs include `trace_id`, `span_id`, and `remaining_budget_ms` on 504s so debugging slow hops is straightforward?',
        reply: `Updated the structured logger serializer in \`src/telemetry/logger.ts\` to automatically attach trace and budget fields from \`AsyncLocalStorage\`.

- **Log fields**: every log line emits \`trace_id\`, \`span_id\`, \`request_id\`, and \`budget_remaining_ms\` without manual plumbing at call sites.
- **Verification**: ran \`pnpm vitest run src/grpc src/middleware/abort-context.test.ts\` (22 tests passing) and inspected JSON log output on a simulated \`504\` timeout.`,
      },
    ],
  },
  {
    key: 'hist-032',
    title: 'Prevent cache stampede on hot workspace entitlements using singleflight leases',
    agentId: 'demo-codex',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 96,
    turns: [
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Whenever a large enterprise workspace entitlement cache entry expires in Valkey, 400+ concurrent requests miss simultaneously and hammer Postgres `workspace_entitlements`. Let us implement stale-while-revalidate + distributed singleflight lease locking so only one worker refreshes Postgres.',
        reply: `Implemented probabilistic early refresh + distributed Redis lease singleflight in \`src/cache/entitlements-cache.ts\`.

- **Stale-while-revalidate**: stores \`{ value, softExpiresAt, hardExpiresAt }\` with a 60s soft TTL and 300s hard TTL; callers between soft and hard TTL receive cached entitlements in \`0.5ms\` while triggering a single background refresh.
- **Singleflight lease**: acquires \`SET lock:entitlement:<id> <token> NX PX 3000\` before querying Postgres; concurrent cold-miss callers subscribe to a short 25ms-jittered retry loop (up to 400ms) instead of hitting the DB.
- **Load reduction**: under a simulated 500-concurrent-request cold expiry, Postgres entitlement queries dropped from \`500\` to \`1\`, and p99 latency stayed at \`18.2ms\`.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'What happens if an admin upgrades a workspace plan? We cannot wait 60 seconds for soft TTL expiry in that case—we need explicit invalidation that cannot be overwritten by an in-flight stale read.',
        reply: `Added monotonic version fencing (\`entitlement_version\`) to \`src/cache/entitlements-cache.ts\` so explicit plan-upgrade invalidations never race with an older in-flight DB read.

- **Versioned write guard**: Postgres increments \`entitlement_version\` on every plan or seat change; Redis writes execute a tiny Lua compare-and-set verifying \`newVersion >= cachedVersion\`.
- **Pub/sub L1 purge**: on upgrade, the billing worker publishes \`entitlements:invalidate:<workspaceId>\` so every API pod clears its 5-second L1 process cache within \`<10ms\`.
- **Verification**: added race-condition tests in \`src/cache/__tests__/entitlements-cache.test.ts\` interleaving an old-version read completion after a newer plan upgrade.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Also check negative caching or missing workspace IDs—could an attacker spam random UUIDs and bypass the cache straight to Postgres?',
        reply: `Added negative-result caching and strict UUID format validation before any cache or DB lookup runs.

- **Negative cache**: non-existent \`workspaceId\` lookups cache \`{ notFound: true }\` for 30 seconds under \`entitlement:neg:<id>\`, capped behind an input UUIDv4/UUIDv7 validator.
- **Jittered TTLs**: added \`+/- 10%\` random jitter to all soft/hard TTLs to prevent synchronized bulk expirations after deploy restarts.
- **Verification**: ran \`pnpm vitest run src/cache\` (15 tests passing) and confirmed invalid UUIDs reject in \`0.05ms\` with zero cache or DB traffic.`,
      },
    ],
  },
  {
    key: 'hist-033',
    title: 'RFC: Design double-entry usage metering ledger for metered API overage billing',
    agentId: 'demo-gemini',
    mode: 'fast',
    createdAtOffsetHours: 99,
    turns: [
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'Our current mutable `usage_counters` table makes billing disputes painful because we overwrite daily totals during retries or credit adjustments. Let us design an append-only double-entry usage ledger RFC so every API overage charge and credit adjustment is auditable and idempotent.',
        reply: `Outlined the append-only usage ledger architecture separating raw metered events, immutable ledger entries, and materialized period balances.

- **Immutable ledger table** (\`usage_ledger_entries\`):
\`\`\`sql
CREATE TABLE usage_ledger_entries (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id UUID NOT NULL,
  metric_key TEXT NOT NULL,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('debit_usage', 'credit_grant', 'adjustment', 'stripe_export')),
  delta_units BIGINT NOT NULL,
  idempotency_key TEXT NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, idempotency_key)
);
\`\`\`
- **Zero-mutation rule**: corrections append offsetting \`adjustment\` rows referencing \`related_entry_id\` rather than issuing \`UPDATE\` or \`DELETE\`.
- **Idempotency**: duplicate worker retries collide on \`(workspace_id, idempotency_key)\` and no-op safely.`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'Summing millions of rows per workspace on every `/billing/usage` dashboard load will be slow. How should we maintain fast balance reads without losing strict auditability against the ledger?',
        reply: `Proposed a checkpointed balance snapshot table (\`usage_period_checkpoints\`) paired with incremental delta folding instead of full-period scans.

- **Checkpointing**: a periodic roll-up job folds entries up to \`last_entry_id\` into \`usage_period_checkpoints (workspace_id, metric_key, period_start, settled_units, last_entry_id)\` inside a single transaction.
- **Live balance query**: computes \`settled_units + COALESCE(SUM(delta_units), 0)\` only for \`id > last_entry_id\`, keeping dashboard reads under \`3.5ms\` p95 even at 500k events/day per tenant.
- **Reconciliation invariant**: an automated nightly assertion verifies \`checkpoint.settled_units === SUM(ledger)\` up to \`last_entry_id\`.`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'How do we handle late-arriving usage events from offline edge nodes that belong to a billing period that already closed and got invoiced in Stripe?',
        reply: `Defined an explicit period-close cutoff policy in the RFC so closed invoices stay immutable while late events remain accounted for.

- **Grace window**: periods stay open for \`15 minutes\` past \`period_end\` before the Stripe invoice-close sweep locks \`period_status = 'closed'\`.
- **Late-arrival routing**: events arriving after \`closed\` are tagged \`origin_period_start\` for audit trace, but posted to the *current open period* as \`late_spillover\` (or flagged for manual credit review if \`delta_units\` exceeds threshold).
- **Idempotent Stripe export**: each exported batch stamps \`stripe_export_batch_id\` so Stripe meter events never double-report.`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'What partitioning strategy should we use on `usage_ledger_entries` once monthly volume crosses 100M rows?',
        reply: `Recommended monthly declarative range partitioning on \`created_at\` combined with BRIN + B-tree local indexes.

- **Partitioning**: \`PARTITION BY RANGE (created_at)\` with automated \`pg_partman\` or scheduled pre-creation of \`t+2\` monthly partitions; dropping partitions older than 18 months becomes an instant \`DROP TABLE\` metadata op instead of vacuum churn.
- **Local indexes**: each partition holds a partial index on \`(workspace_id, metric_key, id)\` matching the checkpoint tail query.
- **Readiness**: RFC covers schema DDL, checkpoint SQL, late-event policy, and Stripe export reconciliation—ready for implementation tickets.`,
      },
    ],
  },
  {
    key: 'hist-034',
    title: 'Enforce idempotency-key payload hash checks on POST /v2/workspaces mutations',
    agentId: 'demo-kimi',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 102,
    turns: [
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'Our `Idempotency-Key` middleware on `POST /v2/workspaces` currently returns the cached 201 response even if a buggy client accidentally reuses the same key with a completely different request body. We need strict SHA-256 request-hash validation and concurrent in-flight locking.',
        reply: `Implemented Stripe-style idempotency lifecycle enforcement in \`src/middleware/idempotency.ts\` backed by Postgres \`idempotency_records\`.

- **Canonical payload digest**: computes \`sha256(method + ':' + path + ':' + canonicalJson(req.body))\` and stores \`request_hash\` alongside \`(scope_key, idempotency_key)\`.
- **Conflict detection**:
  - Same key + different \`request_hash\` -> \`422 Unprocessable Entity\` (\`idempotency_key_payload_mismatch\`).
  - Same key + \`status = 'in_progress'\` -> \`409 Conflict\` with \`Retry-After: 1\` (instead of running two parallel workspace creations).
  - Same key + \`status = 'completed'\` + matching hash -> replays stored status code, headers, and JSON body with \`Idempotency-Replayed: true\`.
- **Latency**: overhead on first execution is \`2.8ms\` p95; cached replays resolve in \`1.9ms\`.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'What happens if the server crashes or throws a 500 partway through creating the workspace while the row is stuck in `in_progress`?',
        reply: `Added lease expiration and 5xx non-caching rollback semantics to \`src/middleware/idempotency.ts\` so crashed or transient 5xx attempts never permanently wedge a key.

- **Lease TTL**: \`in_progress\` rows carry \`locked_until = NOW() + INTERVAL '30 seconds'\`; a retry after lease expiry (or process crash) reclaims the lock cleanly.
- **Error classification**: 4xx domain rejections (e.g., \`400\`, \`409\` slug taken) are cached so retries stay deterministic, whereas \`5xx\` unhandled errors delete the \`in_progress\` record in \`finally\` so clients can safely retry with the same key.
- **Verification**: added crash-lease expiry and 500-cleanup tests in \`src/middleware/__tests__/idempotency.test.ts\`.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'Make sure the idempotency scope includes `workspace_or_user_id` so two different users passing `Idempotency-Key: init-1` never collide.',
        reply: `Scoped the unique constraint to \`(actor_id, route_signature, idempotency_key)\` in \`migrations/20261212_idempotency_records.sql\`.

- **Cross-tenant isolation**: User A and User B using identical \`init-1\` keys map to separate composite keys; additionally enforces max key length of 128 printable ASCII chars.
- **Retention cleanup**: scheduled a daily batched purge deleting \`expires_at < NOW()\` (24-hour retention) in 5,000-row chunks.
- **Verification**: ran \`pnpm vitest run src/middleware/__tests__/idempotency.test.ts\` (16 tests passing).`,
      },
    ],
  },
  {
    key: 'hist-035',
    title: 'Migrate service-to-service HMAC secrets to short-lived mTLS SPIFFE workload IDs',
    agentId: 'demo-devin',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 105,
    turns: [
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'Internal calls between `acme-api` and the billing worker still rely on a static shared `INTERNAL_SERVICE_HMAC_SECRET` env var that is painful to rotate across clusters. Let us plan and implement a dual-mode mTLS SPIFFE SVID verifier so we can phase out the shared secret safely.',
        reply: `Built a dual-mode internal authenticator in \`src/auth/internal-workload.ts\` supporting SPIFFE X.509 SVID verification alongside the legacy HMAC fallback during migration.

- **SPIFFE SAN extraction**: inspects \`req.socket.getPeerCertificate(true)\` on the mTLS listener, verifies trust-bundle chain validity, and extracts \`URI:spiffe://acme.internal/ns/<ns>/sa/<service>\`.
- **Policy allowlist**: maps callers via explicit route allowlists (e.g., only \`sa/billing-worker\` and \`sa/cron-reconciler\` can invoke \`/internal/billing/*\`).
- **Dual-mode metric**: logs \`internal_auth_mode{mode="spiffe_mtls|legacy_hmac",caller}\` so we can verify 100% SPIFFE traffic before removing HMAC support.
- **Verification**: tested with ephemeral ECDSA P-256 test CAs in \`src/auth/__tests__/internal-workload.test.ts\`.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'How does SVID certificate rotation work in `acme-api` without dropping active keep-alive TLS connections when SPIRE issues a new 1-hour leaf cert?',
        reply: `Configured hot-reloadable \`SNICallback\` / \`tls.createSecureContext\` caching in \`src/server/mtls-loader.ts\` watching the mounted workload cert directory.

- **Zero-downtime cert swap**: atomically swaps the in-memory \`SecureContext\` when \`svid.pem\` or \`bundle.pem\` mtime/hash changes; existing keep-alive sockets finish cleanly while new TLS handshakes use the rotated SVID.
- **Handshake reuse**: TLS 1.3 session tickets are disabled for internal mTLS or scoped per-rotation so peer SAN identity is re-verified on every new connection.
- **Latency check**: TLS 1.3 internal mTLS handshake averages \`1.4ms\`, with \`0.02ms\` overhead on reused keep-alive HTTP/2 streams.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'What if an operator accidentally leaves `ALLOW_LEGACY_INTERNAL_HMAC=true` enabled in production after the cutover deadline?',
        reply: `Added a dated sunset guard in \`src/config/security-flags.ts\` and startup health checks so legacy HMAC cannot silently linger past cutover.

- **Sunset enforcement**: \`ALLOW_LEGACY_INTERNAL_HMAC\` requires \`INTERNAL_HMAC_SUNSET_ISO\`; once the date passes, startup logs a high-severity alert and rejects legacy HMAC requests unless an explicit emergency break-glass flag is set.
- **Verification**: added expiration boundary tests in \`src/auth/__tests__/internal-workload.test.ts\` covering pre-sunset fallback and post-sunset strict rejection.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Let us also check outbound mTLS clients so `acme-api` presents its own client cert and validates the server’s SPIFFE ID rather than just trusting any cert signed by the cluster CA.',
        reply: `Enforced strict \`checkServerIdentity\` SPIFFE SAN matching in \`src/http/internal-mtls-agent.ts\` so a compromised workload in another namespace cannot impersonate the billing service.

- **Exact SAN check**: compares peer \`subjectaltname\` against the target service's exact \`spiffe://acme.internal/ns/billing/sa/billing-worker\` URI, failing the TLS handshake immediately on mismatch.
- **Verification**: ran \`pnpm vitest run src/auth src/http\` (29 tests passing) including cross-namespace impersonation rejection.`,
      },
    ],
  },
  {
    key: 'hist-036',
    title: 'Configure SQLite mmap_size and cache_size pragmas for 64GB NVMe runner nodes',
    agentId: 'demo-claude',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 108,
    turns: [
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'Our 64GB NVMe runner nodes host Roost SQLite databases averaging 1.5–3 GB each, yet `iostat` shows frequent 4KB random read IOPS during large transcript exports. Check `src/storage/sqlite-pragmas.ts`—I suspect we are stuck at SQLite’s default 2 MB page cache and zero `mmap_size`.',
        reply: `Audited \`src/storage/sqlite-pragmas.ts\`: connections were indeed inheriting SQLite defaults (\`cache_size = -2000\` = 2 MB, \`mmap_size = 0\`).

- **Updated NVMe profile**:
\`\`\`sql
PRAGMA page_size = 4096;
PRAGMA cache_size = -65536;     -- 64 MiB per connection
PRAGMA mmap_size = 536870912;   -- 512 MiB memory-mapped I/O window
PRAGMA temp_store = MEMORY;
\`\`\`
- **Why negative \`cache_size\`**: guarantees KiB units regardless of \`page_size\`, keeping per-connection heap predictable across 4 read handles (~256 MiB max).
- **Benchmark**: exporting a 45k-message session dropped from \`620ms\` to \`145ms\` with NVMe read IOPS reduced by 78%.`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'Careful with `mmap_size = 512 MiB` on Linux containers with tight cgroup memory limits—does RSS accounting count mmap page cache toward OOM kills, and what happens if an NVMe block throws an I/O error on an mmapped read?',
        reply: `Added an adaptive cgroup-aware ceiling in \`src/storage/sqlite-pragmas.ts\` so small dev/CI containers do not trigger page-cache OOM pressure.

- **Adaptive sizing**: reads \`os.totalmem()\` and Linux cgroup \`memory.max\`; sets \`mmap_size = 512 MiB\` and \`cache_size = -65536\` only when available memory exceeds 8 GB, scaling down to \`mmap_size = 64 MiB\` / \`cache_size = -16384\` on 2 GB containers.
- **SIGBUS / I/O error note**: documented in \`src/storage/README.md\` that mmap reads can raise \`SIGBUS\` on underlying hardware disk truncation—enabled only on local NVMe volumes, explicitly disabled (\`mmap_size = 0\`) when \`ROOST_FILESYSTEM_TYPE=nfs|fuse\`.
- **Verification**: added unit tests for 2 GB container, 64 GB NVMe host, and network-mount override paths.`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'Makes total sense. Did we also confirm `PRAGMA page_size` is only applied before table creation or `VACUUM`, since changing it on an existing populated DB is a no-op?',
        reply: `Yes—moved \`PRAGMA page_size = 4096\` strictly to fresh-DB initialization before the first schema migration runs in \`src/storage/roost-db.ts\`.

- **Startup diagnostics**: logs actual applied \`PRAGMA cache_size\`, \`PRAGMA mmap_size\`, and \`PRAGMA page_size\` at \`debug\` level after connection bootstrap.
- **Verification**: ran \`pnpm vitest run src/storage\` (24 tests passing) and verified pragma values against an in-memory and temp-NVMe fixture.`,
      },
    ],
  },
  {
    key: 'hist-037',
    title: 'Replace offset pagination with keyset index scan on 80M-row audit_events table',
    agentId: 'demo-codex',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 111,
    turns: [
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'Enterprise customers exporting deep pages of `GET /v2/audit-events?page=400` are hitting 504 timeouts because `OFFSET 20000` forces Postgres to scan and discard 20k heap tuples per workspace. Let us migrate `/v2/audit-events` to keyset pagination backed by a covering composite index.',
        reply: `Replaced \`LIMIT/OFFSET\` in \`src/routes/audit-events.ts\` with deterministic \`(occurred_at, id)\` keyset pagination and added a covering index migration.

- **Migration** (\`migrations/20261211_audit_events_keyset_idx.sql\`):
\`\`\`sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_audit_events_ws_occurred_id
  ON audit_events (workspace_id, occurred_at DESC, id DESC)
  INCLUDE (actor_id, action, target_type);
\`\`\`
- **Keyset query**:
\`\`\`sql
WHERE workspace_id = $1
  AND (occurred_at, id) < ($2, $3)
ORDER BY occurred_at DESC, id DESC
LIMIT $4;
\`\`\`
- **Latency check**: deep page traversal at offset 50,000 dropped from \`3,920ms\` to \`4.8ms\` p95 (\`Index Only Scan\`, zero heap fetches for list summary fields).`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'Some older enterprise SIEM integrations still send `?page=` for the first few pages during a 30-day deprecation window. Can we clamp legacy `offset` or fail explicitly above page 20 with a clear upgrade message?',
        reply: `Added a bounded deprecation bridge in \`src/routes/audit-events.ts\` that rejects deep legacy offsets while keeping pages 1–20 functional during the 30-day sunset.

- **Legacy guard**: allows \`page <= 20\` (\`max offset = 1000\`) with \`Deprecation: true\` and \`Link: </docs/audit-cursor-pagination>; rel="deprecation"\` headers; \`page > 20\` returns \`400 Bad Request\` advising \`cursor\` usage.
- **Telemetry**: records \`audit_events_legacy_page_total{workspaceId}\` so customer success can notify the 3 remaining polling scripts.
- **Verification**: added test cases in \`src/routes/__tests__/audit-events.test.ts\` covering cursor traversal, tie-breaking on identical \`occurred_at\`, and \`page=21\` rejection.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'What if the user filters by `action` as well as `workspace_id`? Will Postgres still use `idx_audit_events_ws_occurred_id` efficiently or scan a lot of filtered rows?',
        reply: `Evaluated filtered \`EXPLAIN (ANALYZE, BUFFERS)\` plans for selective \`action\` filters (e.g., \`auth.login_failed\` at <1% selectivity).

- **Filtered index addition**: added \`idx_audit_events_ws_action_occurred_id ON audit_events (workspace_id, action, occurred_at DESC, id DESC)\` so rare-event queries do not walk millions of unrelated rows.
- **Verification**: rare-action keyset queries dropped from \`290ms\` (filtering on \`idx_audit_events_ws_occurred_id\`) to \`2.9ms\` p95.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'Check that our Drizzle SQL helper uses Postgres row-value comparison `(occurred_at, id) < ($2, $3)` cleanly rather than `OR` predicates that confuse the planner.',
        reply: `Confirmed \`src/audit/audit-repo.ts\` emits a strict SQL row-value tuple comparison \`(occurred_at, id) < (\${cursor.ts}, \${cursor.id})\`.

- **Why tuple comparison matters**: Postgres evaluates \`(a, b) < (x, y)\` as a single B-tree index range condition, whereas \`(a < x OR (a = x AND b < y))\` often degrades to bitmap/filter scans.
- **Verification**: ran \`pnpm vitest run src/routes/__tests__/audit-events.test.ts src/audit\` (21 tests passing).`,
      },
    ],
  },
  {
    key: 'hist-038',
    title: 'Throttle Stripe metered usage flush workers and handle 429 Retry-After backoff',
    agentId: 'demo-gemini',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 114,
    turns: [
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'At the top of every hour, our usage flush worker fires Stripe `billing.meterEvents.create` for 8,000 active workspaces simultaneously and slams straight into Stripe’s 100 req/s live-mode rate limit, causing noisy 429 failures. How should we pace the worker and honor `Retry-After`?',
        reply: `Added a paced token-bucket dispatcher and \`Retry-After\` adaptive cooldown to \`src/billing/stripe-meter-flusher.ts\`.

- **Global rate pacer**: caps outbound Stripe meter calls across worker concurrency at \`70 req/s\` (30% headroom below Stripe's 100 req/s ceiling) with micro-jittered dispatch across the hour instead of a top-of-hour thundering herd.
- **429 Backoff**: inspects Stripe's \`Retry-After\` header (clamped to \`[1s, 60s]\`) and pauses the shared outbound bucket via a Redis \`stripe:meter:cooldown_until\` key so *all* worker pods pause together rather than piling up more 429s.
- **Idempotent identifiers**: passes \`identifier: \`meter_\${workspaceId}_\${windowEndEpoch}\`\` so retried events never double-count in Stripe.
- **Verification**: simulated an 8,000-workspace flush against a mock 100 req/s Stripe server; 429 rate dropped from 38% to \`0.4%\` and full flush completed in \`118s\`.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'If a single workspace has zero new usage delta since the last flush, are we still calling Stripe with `value: "0"`? Skipping zero-delta workspaces might cut our API calls in half.',
        reply: `Filtered zero-delta buckets directly in the flush query inside \`src/billing/stripe-meter-flusher.ts\`, cutting hourly Stripe API calls by \`61%\` in staging.

- **Query filter**: added \`WHERE delta_units > 0 AND exported_at IS NULL\` with \`FOR UPDATE SKIP LOCKED\` in batches of 100 rows so multiple flush workers partition work cleanly without lock contention.
- **Stripe batching window**: aggregated 5-minute micro-buckets per workspace into a single hourly \`meterEvents.create\` payload when usage is continuous.
- **Throughput gain**: active hourly call volume dropped from \`8,000\` to \`3,120\` requests, finishing in \`46s\` well below rate limits.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Let us verify how dead-letter handling works if a customer’s `stripe_customer_id` was deleted in Stripe Dashboard and returns a permanent `400 resource_missing`.',
        reply: `Separated permanent Stripe 4xx errors from transient 429/5xx errors in \`src/billing/stripe-meter-flusher.ts\`.

- **Terminal errors**: \`400\`/\`404\` (\`resource_missing\`, \`invalid_request_error\`) mark the batch \`status = 'failed_permanent'\` immediately and emit a PagerDuty/Slack billing alert instead of retrying 8 times.
- **Transient errors**: \`429\`, \`500\`, \`502\`, \`503\` increment \`attempt_count\` with exponential jitter up to 6 hours.
- **Verification**: ran \`pnpm vitest run src/billing/__tests__/stripe-meter-flusher.test.ts\` (15 tests passing).`,
      },
    ],
  },
  {
    key: 'hist-039',
    title: 'RFC: Evaluate tiered L1 in-memory LRU plus L2 Valkey cluster cache consistency',
    agentId: 'demo-kimi',
    mode: 'fast',
    createdAtOffsetHours: 117,
    turns: [
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'Even with Valkey on the same VPC subnet, high-frequency permission checks add 0.8ms per hop and saturate Valkey CPU during traffic spikes. We are considering adding a per-pod L1 LRU cache in front of L2 Valkey—what consistency pitfalls do we need to solve first in an RFC?',
        reply: `Drafted the L1+L2 tiered caching RFC focusing on bounded staleness, pub/sub invalidation gaps, and memory safety.

- **Tier topology**: L1 in-process \`QuickLRU\` (\`maxSize: 5000\`, \`maxAgeMs: 10_000\`) sits in front of L2 Valkey (\`TTL: 300_000ms\`) for read-heavy entities (\`api_key_metadata\`, \`workspace_roles\`).
- **Two-channel invalidation**: writes update/delete L2 Valkey first, then publish \`cache:inv:<namespace>:<key>\` over Valkey Pub/Sub so subscribed pods evict L1 within ~2ms.
- **Pub/Sub disconnect safety**: because Redis/Valkey Pub/Sub is fire-and-forget and drops messages during reconnects, L1 **must** maintain a hard \`10s\` max TTL cap plus a \`pubSubHealthy\` flag that bypasses L1 whenever the subscriber socket disconnects.`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'What about security-sensitive checks like revoked API keys or downgraded admin roles? Is 10 seconds of L1 staleness acceptable there, or should those bypass L1 entirely?',
        reply: `Split cacheable domains into two explicit consistency classes in the RFC so security revocations never wait 10 seconds.

- **Class A (Strict / L2-only)**: revoked API keys, active session invalidation, and billing lockouts bypass L1 and read directly from L2 Valkey (with 50ms fail-safe), keeping revocation propagation \`<5ms\` globally.
- **Class B (Bounded-eventual / L1+L2)**: feature flags, workspace display metadata, and non-privileged role bindings use L1 (10s cap + Pub/Sub eviction).
- **Split-key verification**: write mutations increment a monotonic \`epoch\` stored in L2; optional high-assurance endpoints pass \`minEpoch\` from the JWT/header to reject stale L1 entries.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'How should we size L1 memory per pod so a noisy tenant creating thousands of ephemeral sub-resources does not evict hot keys for everyone else?',
        reply: `Recommended byte-bounded W-TinyLFU / segmented LRU sizing plus key-cardinality guards in the RFC.

- **Memory ceiling**: cap L1 by estimated byte weight (\`maxBytes: 32 MiB\`) rather than entry count alone, preventing oversized permission blobs from triggering V8 GC pauses.
- **Scan resistance**: W-TinyLFU admission filter rejects one-hit wonders (like sequential ID scans) so hot workspace entries remain pinned at >94% L1 hit rate.
- **Observability**: track \`l1_hit_ratio\`, \`l1_pubsub_evictions_total\`, and \`l1_bypass_disconnect_total\` per namespace.`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'Looks well scoped. Let us add rollout phases to the RFC—shadow hit-rate measurement first, then enabling L1 on Class B reads behind a feature flag.',
        reply: `Added a 3-phase rollout checklist to the RFC:

1. **Phase 1 (Shadow)**: run L1 read-through in passive comparison mode for 48h to log theoretical hit rate and mismatch rate against L2.
2. **Phase 2 (Class B Opt-in)**: enable L1 for workspace display settings and feature flags with \`pubSubHealthy\` bypass active.
3. **Phase 3 (Load test)**: verify Valkey CPU drops >=60% at 10k req/s before expanding to additional read-mostly catalogs.`,
      },
    ],
  },
  {
    key: 'hist-040',
    title: 'Streamline RFC 9457 Problem Details error serialization and Zod schema masking',
    agentId: 'demo-devin',
    repoId: 'acme-api',
    mode: 'fast',
    createdAtOffsetHours: 120,
    turns: [
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'Right now our API routes throw a mix of raw ZodError objects, Postgres constraint errors, and ad-hoc `{ message }` payloads. Let us standardize all error responses on RFC 9457 (`application/problem+json`) in `src/http/problem-details.ts` without leaking internal table names or stack traces.',
        reply: `Implemented an RFC 9457 \`ProblemDetails\` serializer and central error-mapper in \`src/http/problem-details.ts\` and \`src/middleware/error-handler.ts\`.

- **Wire format** (\`Content-Type: application/problem+json\`):
\`\`\`json
{
  "type": "https://api.acme.dev/errors/validation-failed",
  "title": "Request validation failed",
  "status": 422,
  "detail": "One or more request fields failed validation.",
  "instance": "/v2/workspaces",
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
  "errors": [{ "pointer": "/slug", "code": "invalid_string", "message": "Must contain lowercase letters, numbers, or hyphens" }]
}
\`\`\`
- **Zod translation**: converts Zod issues into RFC 6901 JSON Pointers (\`/billing/taxIds/0\`) while stripping internal regex source strings and schema internals.
- **Postgres guard**: maps known SQLSTATE codes (\`23505 -> 409 conflict\`, \`57014 -> 504 timeout\`) via an explicit lookup table; unknown DB errors collapse to a generic \`500\` with full details logged internally by \`traceId\`.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'Check sensitive fields like `apiKey`, `password`, or `clientSecret` inside Zod invalid-type messages—make sure `received` values are never echoed back in `errors[].message`.',
        reply: `Added a field-redaction pass in \`src/http/problem-details.ts\` before formatting any Zod validation issue.

- **Redaction rules**: matches sensitive path segments (\`/secret|token|password|apiKey|authorization/i\`) and omits \`received\` / \`expected\` literal values from both HTTP responses and server debug logs.
- **Uniform auth failures**: \`401\` and \`403\` responses return identical external messages for missing vs unauthorized workspace IDs to prevent tenant enumeration.
- **Verification**: added security snapshot tests in \`src/http/__tests__/problem-details.test.ts\` passing invalid secrets and SQL constraint errors.`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'Can we also register a typed `AppError` base class so domain services return clean `ProblemDetails` codes without importing Express/Fastify types?',
        reply: `Extracted a transport-agnostic \`DomainProblemError\` class in \`src/errors/domain-problem.ts\` with factory helpers (\`badRequest\`, \`conflict\`, \`rateLimited\`, \`notFound\`).

- **Clean layering**: domain modules throw \`new DomainProblemError({ code, status, title, detail, headers })\` with zero HTTP framework imports; \`error-handler.ts\` serializes it and merges optional headers like \`Retry-After\`.
- **Verification**: ran \`pnpm vitest run src/http src/errors\` (18 tests passing) and confirmed \`Content-Type: application/problem+json\` is set on all error paths.`,
      },
    ],
  },
];
