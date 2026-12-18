import type { DemoScenario, DemoSessionSpec, DemoTodayEntry } from '../schema.ts';

type HistoricalSessionItem = {
  title: string;
  repoId?: string;
  agentId: string;
  user: string;
  reply: string;
  isPinned?: boolean;
  isArchived?: boolean;
  followUp?: boolean;
};

const HISTORICAL_SESSIONS: ReadonlyArray<HistoricalSessionItem> = [
  // Pinned & high-priority recent work
  {
    title:
      'Optimize virtualized sidebar session list scrolling and selector memoization for 100+ items',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    isPinned: true,
    followUp: true,
    user: 'Profile the sidebar session list when 100+ sessions are loaded and eliminate frame drops during fast wheel scrolling.',
    reply:
      'Memoized row-level presence selectors and hoisted date-bucket headers out of the virtualizer loop. Frame time dropped from 18.4ms to 3.1ms with 120 sessions mounted.',
  },
  {
    title:
      'Add RFC 6585 sliding-window rate-limit headers and burst protection to /api/billing endpoints',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    isPinned: true,
    followUp: true,
    user: 'Expose `X-RateLimit-Remaining` and `Retry-After` on billing routes and add unit tests for burst exhaustion.',
    reply:
      'Added sliding-window middleware to `src/routes/billing.ts` with standard `Retry-After` headers and deterministic clock tests covering burst exhaustion and window reset.',
  },
  {
    title: '排查 iOS 端弱网重连后离线队列状态胶囊未及时切回 Synced 的竞态问题',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    followUp: true,
    user: '弱网切回 Wi-Fi 后顶部同步胶囊偶尔卡在 Retrying，帮我定位状态机转换漏掉的事件。',
    reply:
      '定位到 `OfflineQueue.swift` 在 `reachabilityChanged` 回调早于最后一个 ACK 返回时覆盖了 `retrying -> synced` 转换。已改为按单调递增 `syncEpoch` 合并状态，并补齐了 6 组弱网切换单测。',
  },
  {
    title:
      'Audit SQLite WAL checkpoint cadence and prevent unbounded journal growth during bulk imports',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Check why `roost-history.sqlite3-wal` grows past 40 MB during workspace bundle imports.',
    reply:
      'Set `wal_autocheckpoint=1000` and triggered a passive `PRAGMA wal_checkpoint(PASSIVE)` after batch commits. Peak WAL footprint stays under 4 MB.',
  },
  {
    title:
      'Fix Cmd+K command palette focus trap and restore composer caret position on Escape in Safari',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Investigate why pressing Escape in Cmd+K drops focus instead of returning the cursor to the chat composer.',
    reply:
      'Captured `document.activeElement` and selection range before portal mount, then restored focus inside `requestAnimationFrame` after unmount.',
  },
  {
    title:
      'Harden JWT audience and issuer validation across preview worker and billing service middlewares',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Ensure tokens minted for preview workers cannot authenticate against billing or organization admin routes.',
    reply:
      'Enforced strict `aud` + `iss` claim matching per service scope and added negative regression tests for cross-audience token replay.',
  },
  {
    title: 'Benchmark GFM Markdown table rendering with 500+ rows and add incremental row chunking',
    repoId: 'acme-web',
    agentId: 'demo-gemini',
    user: 'Measure initial mount cost for large Markdown tables inside session transcripts and eliminate main-thread stalls.',
    reply:
      'Added incremental chunked rendering beyond 80 rows with stable column widths; first paint improved 4.2x with zero CLS.',
  },
  {
    title:
      'Add table-driven deep-link URL parser tests for Unicode workspace slugs and Today focus anchors',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    user: 'Verify percent-encoded workspace slugs, trailing slashes, and `focus=` tree IDs round-trip cleanly on iOS.',
    reply:
      'Added 18 table-driven parser tests covering CJK/Unicode slugs, query ordering, and malformed scheme rejection.',
  },
  {
    title:
      'Migrate legacy 5-minute webhook retry cron to jittered exponential backoff with dead-letter tagging',
    repoId: 'acme-api',
    agentId: 'demo-devin',
    followUp: true,
    user: 'Replace fixed 5-minute webhook polling with exponential backoff up to 6 hours and mark dead-letter rows after 8 failures.',
    reply:
      'Implemented `nextAttemptAt = now + min(6h, 30s * 2^attempt) * jitter(0.85..1.15)` and added dead-letter status transitions with alert hooks.',
  },
  {
    title: 'Tune dark-mode syntax and diff gutter foreground tokens to pass WCAG AA 4.5:1 contrast',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Audit added/removed line numbers and inline diff badges in dark theme for WCAG AA compliance.',
    reply:
      'Adjusted gutter foreground tokens to 6.1:1 contrast while keeping diff background fills subtle and balanced.',
  },
  {
    title: 'Calculate optimal PgBouncer transaction pool sizing for 12 EU-Central worker replicas',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Review Postgres `max_connections` headroom and recommend PgBouncer pool limits for our EU deployment.',
    reply:
      'Recommended `default_pool_size = 24` per replica group, `max_client_conn = 400`, and `server_idle_timeout = 15s`, leaving 35% connection headroom for migrations.',
  },
  {
    title:
      'Analyze Q4 self-serve onboarding funnel drop-off telemetry and prioritize top 3 UX fixes',
    agentId: 'demo-gemini',
    user: 'Summarize the biggest drop-off steps in our desktop onboarding funnel from the last 30 days.',
    reply:
      'Top drop-offs: (1) local repository folder picker permissions (28%), (2) provider API key validation latency (19%), (3) initial agent capability probe timeout (11%).',
  },
  {
    title:
      'Preserve NavigationSplitView selected session and scroll offset across iPadOS cold restarts',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    user: 'Restore the last active conversation on iPadOS when the app is terminated in the background.',
    reply:
      'Persisted selected session ID in `@SceneStorage` with a safe fallback to the inbox root if the session was archived or deleted.',
  },
  {
    title:
      'Emit structured shutdown_phase_ms JSON logs during daemon SIGTERM drain and socket unlink',
    repoId: 'acme-api',
    agentId: 'demo-devin',
    user: 'Add per-phase timing diagnostics for active turn drain, SQLite flush, and Unix socket cleanup on shutdown.',
    reply:
      'Added structured JSON phase timers (`drain_ms`, `flush_ms`, `unlink_ms`) guarded by a 5-second hard shutdown barrier.',
  },
  {
    title:
      'Fix duplicate drag-and-drop overlay flicker when dragging image attachments over nested panels',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Dragging a PNG over the split editor flickers the drop overlay on every child boundary.',
    reply:
      'Replaced `dragleave` counter heuristics with `currentTarget.contains(relatedTarget)` checks; overlay now stays rock solid.',
  },
  {
    title:
      'Add weak ETag and 304 Not Modified caching to workspace catalog and machine metadata endpoints',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Avoid re-sending unchanged workspace catalog JSON on every 30s background poll.',
    reply:
      'Generated weak ETags from `(workspaceId, metaRevision)` and wired `If-None-Match` handling, cutting catalog payload bandwidth by 74%.',
  },
  {
    title:
      'Draft architecture RFC comparing ephemeral Loro presence heartbeats against durable lastSeen writes',
    agentId: 'demo-gemini',
    followUp: true,
    user: 'Write a concise RFC explaining why machine online status should move from durable `lastSeen` to ephemeral presence.',
    reply:
      'Documented the 3-state liveness model (`online` / `offline` / `unknown`), 30s heartbeat / 90s TTL budget, and why separating transport health eliminates false offline flashes.',
  },
  {
    title:
      'Fix Android IME bottom inset overlap in chat composer on Pixel 9 and Samsung Galaxy S25',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    user: 'The send button gets clipped by 12dp when the gesture navigation bar and soft keyboard animate together.',
    reply:
      'Enabled `WindowInsetsAnimationCompat` and pinned composer bottom padding to `max(ime, navigationBars)` across gesture and 3-button nav modes.',
  },
  {
    title:
      'Build deterministic synthetic load generator for 200 concurrent session turn dispatches',
    repoId: 'acme-api',
    agentId: 'demo-devin',
    user: 'Create a repeatable load harness that records p50/p95/p99 dispatch latency without real LLM calls.',
    reply:
      'Built a loopback load harness backed by scripted ACP replies; p99 dispatch latency stays at 41ms under 200 concurrent turns.',
  },
  {
    title: '支持在每日笔记（Today）中通过 Markdown 粘贴自动转换多级缩进待办与代码块',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: '从外部编辑器复制带三级缩进和 fenced code block 的 Markdown 粘贴进 Today 时，保留层级和代码语言高亮。',
    reply:
      '在粘贴管线接入了 `addTodayOutlineNodes({ markdown: true })`，自动保留标题嵌套、`- [ ]` 待办状态和 fenced code language 标记。',
  },
  {
    title:
      'Investigate Electron renderer memory retention after closing detached Code Collab diff windows',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Heap snapshots show Monaco text models staying alive after closing a detached diff window.',
    reply:
      'Disposed per-pane `ITextModel` instances and cleared Jotai atom subscriptions in the window `beforeunload` teardown hook.',
  },
  {
    title:
      'Add idempotency key header validation and 409 conflict payload to POST /api/invoices/finalize',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Prevent double-finalization when mobile clients retry timed-out invoice requests.',
    reply:
      'Required `Idempotency-Key` UUIDs with a 24h response cache and returned `409 Conflict` if the same key is reused with a different request hash.',
  },
  {
    title:
      'Design keyboard-first triage shortcuts for inbox sessions (j/k navigate, e archive, s snooze)',
    agentId: 'demo-gemini',
    user: 'Propose a non-conflicting shortcut map for desktop inbox triage that respects IME composition.',
    reply:
      'Mapped `j`/`k` selection, `e` archive, `s` snooze popover, and `p` pin — all gated on `!event.isComposing` and non-input focus.',
  },
  {
    title: 'Fix macOS universal binary notarization staple timeout on GitHub Actions arm64 runners',
    agentId: 'demo-devin',
    user: 'Release workflow occasionally hangs for 20 minutes during `xcrun notarytool submit --wait`.',
    reply:
      'Split submission and polling with bounded 15-minute deadline and automatic retry on transient Apple 502 responses.',
  },
  {
    title:
      'Add inline diff folding for unchanged hunks larger than 12 lines in Code Collab review pane',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Allow reviewers to expand 20 lines above or below collapsed context blocks without losing scroll position.',
    reply:
      'Added symmetric `+20` / `Expand all` hunk controls with scroll-anchor preservation when inserting unfolded rows.',
  },
  {
    title: 'Optimize TypeScript incremental build graph to cut cold CI typecheck time by 35%',
    repoId: 'acme-api',
    agentId: 'demo-devin',
    user: 'Audit project references and `.tsbuildinfo` caching across monorepo packages.',
    reply:
      'Removed circular type-only imports between `shared` and `cloud-api` and enabled `--incremental` cache hits across shards.',
  },
  {
    title: '排查 Windows 命名管道并发连接数达到上限导致本地 CLI 探活偶发超时的根因',
    repoId: 'acme-api',
    agentId: 'demo-kimi',
    user: 'Windows 11 下同时打开 3 个窗口时，本地探活 `/healthz` 偶发 800ms 超时。',
    reply:
      '复用长连接池并把探活客户端和事件推送拆分成独立命名管道实例，3 窗口并发下 P99 探活耗时降至 6ms。',
  },
  {
    title:
      'Add custom cron timezone preview showing next 5 scheduled fire times in schedule editor',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Show the exact next 5 run timestamps in the target machine timezone when editing a schedule.',
    reply:
      'Added a live `Intl.DateTimeFormat` preview strip underneath the cron/interval picker, highlighting DST transitions.',
  },
  {
    title: 'Implement streaming NDJSON backpressure handling for large terminal output bursts',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Prevent memory spikes when a command prints 500k lines to stdout in 2 seconds.',
    reply:
      'Wired `stream.write()` drain pausing and coalesced 16ms PTY frame batches before pushing to the renderer.',
  },
  {
    title:
      'Create accessibility audit checklist for screen-reader announcements on live agent streaming',
    agentId: 'demo-gemini',
    user: 'Define `aria-live` politeness rules so VoiceOver announces turn completion without reading every token.',
    reply:
      'Set `aria-live="polite"` only on turn status transitions (`started`, `permission requested`, `completed`) and kept streaming chunks silent.',
  },
  {
    title:
      'Fix SwiftUI Markdown code block horizontal scroll gesture conflicting with swipe-back navigation',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    user: 'Swiping left inside a wide code block accidentally pops the navigation stack on iOS.',
    reply:
      'Added an edge-inset gesture exclusion zone of 24pt so horizontal code scrolling never triggers interactive pop.',
  },
  {
    title: 'Automate stale branch cleanup and preview environment teardown 48 hours after PR merge',
    agentId: 'demo-devin',
    user: 'Clean up preview worker KV namespaces and temporary R2 buckets once PRs close or merge.',
    reply:
      'Added a scheduled workflow with dry-run reporting and idempotent resource deletion tagged by `pr-<number>`.',
  },
  {
    title:
      'Refactor workspace switcher dropdown to support fuzzy search by workspace slug and member name',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Users with 10+ workspaces struggle to find team workspaces quickly in the top-left switcher.',
    reply:
      'Added instant fuzzy filtering with keyboard arrow navigation and pinned the 3 most recently visited workspaces at the top.',
  },
  {
    title: 'Investigate sporadic ECONNRESET errors when uploading 15MB PDF attachments over HTTP/2',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Large PDF uploads fail halfway through on cellular networks with `ECONNRESET`.',
    reply:
      'Switched uploads over 5 MB to resumable 2 MB chunked PUTs with SHA-256 per-part verification and automatic retry.',
  },
  {
    title: 'Compare R2 vs S3 presigned URL caching behavior for managed runtime tarball downloads',
    agentId: 'demo-gemini',
    user: 'Evaluate CDN cache-hit ratio and egress cost for distributing versioned runtime binaries globally.',
    reply:
      'Content-addressed immutable URLs on R2 behind Cloudflare Cache achieve 98.4% hit rate with zero egress fees.',
  },
  {
    title:
      'Add offline-safe optimistic pinning and reordering for sessions in the sidebar Pinned section',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Dragging a pinned session to reorder it should update immediately without waiting for remote sync.',
    reply:
      'Computed fractional `orderKey` locally in the Meta Flock transaction so drag-and-drop commits in under 2ms even offline.',
  },
  {
    title:
      'Fix git worktree cleanup leaving orphaned `.git/worktrees` admin directories after crash',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'When the daemon is SIGKILLed mid-session, `git worktree list` accumulates stale prunable entries.',
    reply:
      'Added a startup `git worktree prune --expire now` sweep scoped to Lody-managed worktree prefixes.',
  },
  {
    title: '梳理多机 E2EE 密钥恢复流程的错误提示文案并补齐中英文 i18n 键值',
    repoId: 'acme-web',
    agentId: 'demo-kimi',
    user: '检查恢复密钥导入失败时的 5 种错误状态，确保中英文提示清晰且包含可执行下一步。',
    reply:
      '统一补齐了 `en.json` 和 `zh_CN.json` 中 5 个恢复失败场景的文案，通过 `pnpm lint:i18n` 全量校验。',
  },
  {
    title:
      'Add Prometheus metrics exporter for active ACP sessions, queue depth, and turn duration histograms',
    repoId: 'acme-api',
    agentId: 'demo-devin',
    user: 'Expose `/metrics` on loopback for self-hosted operators monitoring daemon saturation.',
    reply:
      'Exported `lody_acp_active_sessions`, `lody_turn_queue_depth`, and `lody_turn_duration_seconds` histograms behind an opt-in flag.',
  },
  {
    title:
      'Fix code-block copy button overlapping horizontal scrollbar on narrow split-pane viewports',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'On 480px split panes, the floating copy button covers the last line of single-line shell snippets.',
    reply:
      'Moved the copy trigger into the persistent code block header bar alongside the language label.',
  },
  {
    title:
      'Validate webhook HMAC-SHA256 signatures with constant-time comparison and 5-minute replay window',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Audit incoming GitHub and Stripe webhook verification for timing attacks and replay tolerance.',
    reply:
      'Replaced string equality with `crypto.timingSafeEqual` and rejected timestamps older than 300 seconds.',
  },
  {
    title:
      'Design unified notification center grouping permission requests, failed schedules, and PR mentions',
    agentId: 'demo-gemini',
    user: 'Outline how high-urgency permission prompts should surface above passive completion notifications.',
    reply:
      'Designed a 2-tier inbox (`Needs Attention` pinned above `Activity`) with one-click deep link directly to the waiting turn.',
  },
  {
    title: 'Fix iOS Dynamic Type scaling clipping long session titles in the compact list cell',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    user: 'At Accessibility Extra Large text size, session titles truncate to 1 line and overlap the timestamp.',
    reply:
      'Switched the compact cell to an adaptive `ViewThatFits` vertical stack above `accessibility1` category.',
  },
  {
    title: 'Add automated bundle size regression guard commenting diff deltas on every frontend PR',
    agentId: 'demo-devin',
    user: 'Fail CI or warn when the main renderer chunk grows by more than 75 KB gzipped.',
    reply:
      'Wired Vite manifest diffing into CI to post a compact chunk-by-chunk delta table against `main`.',
  },
  {
    title:
      'Investigate slow git status polling on monorepos with 50,000+ untracked build artifacts',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Repo status refresh takes 1.8s in large Rust/Node monorepos with populated `target/` directories.',
    reply:
      'Passed `--untracked-files=normal --no-optional-locks` and enabled `core.fsmonitor` detection, cutting poll time to 95ms.',
  },
  {
    title:
      'Implement keyboard-accessible popover menu for switching agent model and reasoning effort mid-session',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Let users switch model and effort level right from the composer toolbar without opening Settings.',
    reply:
      'Built a compact toolbar selector bound to `session/configOptions` with full arrow-key navigation and instant persistence.',
  },
  {
    title:
      'Draft customer migration guide for moving from local-only OSS workspace to team cloud sync',
    agentId: 'demo-gemini',
    user: 'Write a clear step-by-step checklist explaining what data migrates and how local backups are preserved.',
    reply:
      'Drafted the migration checklist covering `lw_` workspace export, pre-flight backup verification, and rollback steps.',
  },
  {
    title: 'Fix Electron tray icon crispness on 150% and 200% Windows HiDPI multi-monitor setups',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Tray icon looks blurry when moving the primary display between a 4K monitor and laptop screen.',
    reply:
      'Bundled multi-resolution `.ico` frames (16/20/24/32/48px) and refreshed the tray image on `display-metrics-changed`.',
  },
  {
    title:
      'Add dead-letter replay CLI command for retrying failed automation runs with updated env vars',
    repoId: 'acme-api',
    agentId: 'demo-devin',
    user: 'Allow operators to replay a specific failed automation run ID without re-triggering the entire schedule.',
    reply:
      'Added `lody automation replay <runId>` with dry-run diff output and idempotent execution guards.',
  },
  {
    title: '优化长对话页面虚拟滚动在流式输出自动吸底时的抖动问题',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Agent 流式输出带代码块和表格时，自动跟随滚动到底部会出现 1-2px 的来回跳动。',
    reply:
      '在 `ResizeObserver` 回调中改用单帧合并 `scrollTo` 并锁定用户手动上滚时的粘滞阈值（48px），彻底消除了流式抖动。',
  },
  {
    title: 'Fix race condition where rapid session archive + undo leaves stale unread badge count',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Archiving a session with unread replies and clicking Undo within 2 seconds leaves the badge count off by 1.',
    reply:
      'Derived unread counts purely from the reactive visible-session selector instead of mutating a separate cached counter.',
  },
  {
    title:
      'Add TLS 1.3 and custom corporate CA bundle support for self-hosted loopback test proxies',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Allow enterprise users behind inspecting proxies to supply `NODE_EXTRA_CA_CERTS` cleanly.',
    reply:
      'Honored custom CA PEMs in both Node fetch and Electron `setCertificateVerifyProc` with strict hostname validation.',
  },
  {
    title: 'Evaluate WebGPU vs Canvas2D performance for live token throughput sparkline charts',
    agentId: 'demo-gemini',
    user: 'Compare CPU usage and memory overhead for rendering 20 concurrent activity sparklines in the dashboard.',
    reply:
      'Canvas2D with batched `Path2D` redraws uses <0.4% CPU and 2 MB RAM vs 45 MB context overhead for WebGPU; recommended Canvas2D.',
  },
  {
    title:
      'Fix Android TalkBack focus jumping to top toolbar after sending a follow-up chat message',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    user: 'When TalkBack is active, submitting a message resets accessibility focus to the back button.',
    reply:
      'Anchored accessibility focus to the newly appended user turn container via `sendAccessibilityEvent(TYPE_VIEW_FOCUSED)`.',
  },
  {
    title:
      'Add deterministic fake-clock helper to replace real setTimeout sleeps in schedule supervisor tests',
    repoId: 'acme-api',
    agentId: 'demo-devin',
    user: 'Eliminate 12 seconds of wall-clock sleeps in `schedule-supervisor.test.ts` that flake on slow CI.',
    reply:
      'Injected `TestClock` and replaced all real timers with explicit clock advances; suite now runs in 140ms deterministically.',
  },
  {
    title:
      'Support dragging a file from the repo tree directly into the chat composer as a file reference chip',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Dragging `src/api/auth.ts` from the sidebar file tree into the composer should insert an `@src/api/auth.ts` mention.',
    reply:
      'Added custom `application/x-lody-repo-path` drag payload handling in the composer with inline path chip preview.',
  },
  {
    title:
      'Audit Stripe webhook event ordering when invoice.paid arrives before customer.subscription.updated',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Handle out-of-order Stripe billing events without temporarily downgrading active Pro workspaces.',
    reply:
      'Guarded entitlement state transitions with monotonic Stripe `event.created` timestamps and reconciliation fetches.',
  },
  {
    title: 'Prepare engineering onboarding handbook for new contributors working on ACP extensions',
    agentId: 'demo-gemini',
    user: 'Summarize the ACP v2 handshake, session lifecycle, and local testing loop in one concise guide.',
    reply:
      'Compiled a 1-page contributor guide covering `initialize`, `session/new`, `session/prompt`, `_lody/*` extensions, and `unified-acp.mjs`.',
  },
  {
    title: 'Fix iOS share sheet extension failing to attach HEIC photos without converting to JPEG',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    user: 'Sharing screenshots or iPhone camera photos directly into a Lody session fails when MIME is `image/heic`.',
    reply:
      'Transcoded HEIC/HEIF images to compressed JPEG (0.85 quality) in the share extension before enqueuing upload.',
  },
  {
    title:
      'Add canary smoke check verifying signed macOS Sparkle delta updates apply cleanly on arm64',
    agentId: 'demo-devin',
    user: 'Verify every nightly release delta archive applies cleanly on top of the previous two versions.',
    reply:
      'Added an automated post-publish delta verification job that downloads, verifies EdDSA signatures, and tests binary patching.',
  },
  {
    title:
      'Fix inline diff word-level highlight drifting on lines containing tabs and CJK wide characters',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Word-level diff highlights shift 2 columns to the right on indented lines with Chinese comments.',
    reply:
      'Switched highlight range calculations from display column offsets to UTF-16 code unit indices matching DOM text nodes.',
  },
  {
    title:
      'Reduce cold startup latency of local Loro SQLite repo store by deferring archived doc hydration',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Workspaces with 200+ archived sessions take 1.4s to open on cold boot.',
    reply:
      'Lazy-loaded archived session docs on demand while keeping active Meta Flock hydration under 65ms.',
  },
  {
    title:
      'Design visual comparison matrix for team sharing permissions across machines, projects, and sessions',
    agentId: 'demo-gemini',
    user: 'Clarify owner vs teammate read/write capabilities in the workspace settings modal.',
    reply:
      'Designed a 3-row capability matrix (`Machines`, `Local Projects`, `Sessions`) with explicit badges for private vs team-shared resources.',
  },
  {
    title: 'Fix Swift concurrency actor isolation warning in WebSocket reconnect backoff scheduler',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    user: 'Resolve Swift 6 strict concurrency warnings in `StreamsWebSocketClient.swift`.',
    reply:
      'Isolated reconnect state inside a dedicated `actor` and replaced `@unchecked Sendable` closures with structured `Task` cancellation.',
  },
  {
    title:
      'Automate weekly dependency security audit and license attribution regeneration in GitHub Actions',
    agentId: 'demo-devin',
    user: 'Keep `THIRD_PARTY_NOTICES.md` and `pnpm audit` reports automatically checked every Monday morning.',
    reply:
      'Configured a weekly scheduled job that flags high/critical advisories and opens a PR if attribution notices drift.',
  },
  {
    title: '实现工作区全局搜索支持按仓库名、Agent 类型和时间范围组合过滤',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: '在全局搜索弹窗里支持 `repo:acme-web agent:claude` 这种组合筛选语法，并给出自动补全提示。',
    reply: '实现了结构化查询解析器和过滤标签自动补全，查询响应时间在 150 条会话下稳定在 8ms 以内。',
  },
  {
    title:
      'Fix memory leak in Loro Streams SSE client when server closes idle connections without retry header',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Long-running daemons accumulate dangling `AbortController` listeners after network sleep/wake cycles.',
    reply:
      'Detached abort listeners in `finally` on every SSE reconnect cycle and added a 1,000-cycle leak regression test.',
  },
  {
    title:
      'Add collapsible thinking/reasoning trace block with elapsed duration badge in assistant messages',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Display agent reasoning steps collapsed by default with a subtle `Thought for 3.2s` summary toggle.',
    reply:
      'Added an accessible disclosure block that streams live while active and auto-collapses smoothly once the final reply begins.',
  },
  {
    title:
      'Investigate Postgres slow query on `sessionAccess` join when workspace has 50+ team members',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'The `listSessionAccess` query spiked to 420ms p95 for large enterprise workspaces.',
    reply:
      'Added a composite covering index on `(workspaceId, granteeUserId, updatedAt DESC)`, dropping p95 query time to 4.8ms.',
  },
  {
    title:
      'Review product copy and empty-state illustrations across Today, Schedules, and Archive views',
    agentId: 'demo-gemini',
    user: 'Audit empty states to ensure every view has concise, jargon-free guidance and one clear primary action.',
    reply:
      'Tightened empty-state headlines to under 8 words and aligned CTA buttons across Today, Schedules, and Archive.',
  },
  {
    title:
      'Fix Android cold-start deep link losing target session route when biometric unlock is enabled',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    user: 'Opening a `lody://` notification link while the app is locked drops the pending route after Face/Fingerprint unlock.',
    reply:
      'Buffered pending deep-link intents in `LaunchNavigationQueue` until biometric authentication succeeds.',
  },
  {
    title:
      'Add parallel shard balancing to Vitest CI runner based on historical per-file test durations',
    agentId: 'demo-devin',
    user: 'Shard 1 finishes in 3m while Shard 2 takes 6m; rebalance test files across shards.',
    reply:
      'Implemented LPT greedy bin-packing over recorded test timings; both shards now finish within 15 seconds of each other.',
  },
  {
    title:
      'Fix markdown link click handler opening relative file paths in external browser instead of preview pane',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Clicking `[auth.ts](src/api/auth.ts#L42)` in an agent reply should open the in-app file preview at line 42.',
    reply:
      'Intercepted workspace-relative markdown links and routed them to the Code Collab file preview drawer with line-range highlighting.',
  },
  {
    title:
      'Add graceful degradation when local git binary is missing or outdated on fresh Windows machines',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Show a clear actionable diagnostic instead of an unhandled `ENOENT` crash when `git` is not on PATH.',
    reply:
      'Added a preflight `git --version` probe with structured error code `git_unavailable` and guided install instructions.',
  },
  {
    title:
      'Summarize telemetry findings on average turn latency across Claude, Codex, Gemini, and Kimi adapters',
    agentId: 'demo-gemini',
    user: 'Compare median time-to-first-token (TTFT) and session startup overhead across all supported ACP adapters.',
    reply:
      'Compiled adapter startup and TTFT percentiles; pre-warming adapter processes cut median first-turn startup by 620ms.',
  },
  {
    title: 'Fix macOS window bounds restoration when an external ultrawide monitor is disconnected',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Restoring saved window coordinates from a disconnected monitor opens Lody off-screen.',
    reply:
      'Clamped restored window bounds against `screen.getDisplayMatching()` workArea before showing the window.',
  },
  {
    title: 'Add checksum verification and atomic rename when staging managed ACP runtime binaries',
    repoId: 'acme-api',
    agentId: 'demo-devin',
    user: 'Prevent partial downloads from corrupting `~/.lody/agent-binaries` if interrupted mid-transfer.',
    reply:
      'Downloaded into a sibling `.part` file, verified SHA-256 digest against manifest, and committed via atomic `fs.rename`.',
  },
  {
    title: '排查 Electron 主进程在系统休眠唤醒后本地 IPC Socket 重连偶发卡死的问题',
    repoId: 'acme-web',
    agentId: 'demo-kimi',
    user: 'macOS 合盖休眠一小时后唤醒，渲染进程偶发停留在 Reconnecting 状态直到手动刷新。',
    reply:
      '监听 `powerMonitor.on("resume")` 后主动触发本地数据面 Socket 探活与重连退避重置，唤醒后 300ms 内自动恢复同步。',
  },
  {
    title: 'Implement collapsible tool-call group cards when an agent reads 5+ files sequentially',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Compact consecutive read-only tool calls into a single expandable summary row to keep transcripts scannable.',
    reply:
      'Grouped adjacent `read`/`search` tool calls into a compact pill (`Read 6 files`) while keeping file edits and shell commands expanded.',
  },
  {
    title: 'Add per-workspace quota warning banner at 80% and 95% monthly usage thresholds',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Surface non-blocking quota banners before teams hit hard billing limits mid-sprint.',
    reply:
      'Added threshold flags to `billing:getWorkspaceUsage` with dismissible per-cycle banner persistence.',
  },

  // Archived historical sessions (20 completed past tasks)
  {
    title:
      'Archive: Migrate legacy LoroDoc session transcripts to Roost append-only SQLite backend',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    isArchived: true,
    user: 'Verify dual-read compatibility during the v2.2 Roost history migration.',
    reply:
      'Completed zero-downtime migration with parity checksums verified across 10,000 test transcripts.',
  },
  {
    title: 'Archive: Redesign desktop Settings modal navigation with instant section search',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    isArchived: true,
    user: 'Group desktop settings into General, Machines, Agents, MCP, and Security sections.',
    reply:
      'Shipped the redesigned Settings sidebar with keyboard navigation and deep-linkable section anchors.',
  },
  {
    title: 'Archive: Investigate Vite 7 WASM bundling regression in Electron preload worker',
    repoId: 'acme-web',
    agentId: 'demo-devin',
    isArchived: true,
    user: 'Fix `loro_wasm_bg.wasm` failing to resolve in packaged production builds.',
    reply:
      'Pinned WASM asset emission to `out/main/assets` with explicit `import.meta.url` resolution; verified in packaged `.app`.',
  },
  {
    title:
      'Archive: Build iOS Live Activity widget showing active coding session progress on Lock Screen',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    isArchived: true,
    user: 'Display session title, active agent badge, and elapsed time in Dynamic Island.',
    reply:
      'Implemented ActivityKit attributes and push-to-update token registration for live turn progress.',
  },
  {
    title: 'Archive: Draft v2.3 release blog post highlighting multi-machine Code Collab diffs',
    agentId: 'demo-gemini',
    isArchived: true,
    user: 'Write a concise technical launch post with architecture diagrams and latency benchmarks.',
    reply: 'Finalized v2.3 launch post copy, diagrams, and social preview cards.',
  },
  {
    title: 'Archive: Fix Windows installer PATH registration duplicating entries on upgrade',
    repoId: 'acme-api',
    agentId: 'demo-devin',
    isArchived: true,
    user: 'Ensure NSIS upgrades deduplicate `%LOCALAPPDATA%\\Lody\\bin` in user PATH.',
    reply: 'Normalized and deduplicated PATH segments in the NSIS post-install script.',
  },
  {
    title:
      'Archive: Add syntax highlighting themes for Swift, Rust, Zig, and Nix in file previewer',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    isArchived: true,
    user: 'Lazy-load Shiki language grammars on demand so initial renderer bundle stays lean.',
    reply:
      'Configured dynamic grammar chunks for 24 languages with automatic dark/light theme switching.',
  },
  {
    title: 'Archive: Harden local IPC auth token file permissions (0600) across macOS and Linux',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    isArchived: true,
    user: 'Verify `daemon.json` and `local-identity.json` are never created world-readable.',
    reply:
      'Enforced `0o600` file mode and `0o700` directory mode with startup permission assertions.',
  },
  {
    title:
      'Archive: Audit keyboard shortcuts for conflict-free operation across macOS, Windows, and Linux',
    repoId: 'acme-web',
    agentId: 'demo-gemini',
    isArchived: true,
    user: 'Verify `Cmd` vs `Ctrl` bindings and eliminate collisions with OS window management shortcuts.',
    reply:
      'Standardized modifier mapping via `isMac` helper and resolved `Ctrl+W` / `Alt+Left` collisions on Linux.',
  },
  {
    title:
      'Archive: Implement automatic crash report redaction stripping bearer tokens and local paths',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    isArchived: true,
    user: 'Ensure stack traces and diagnostic logs never leak API keys or user home directory names.',
    reply:
      'Added regex + structured-field scrubbers for Bearer tokens, JWTs, API keys, and home path prefixes.',
  },
  {
    title:
      'Archive: Fix Android push notification grouping collapsing multiple permission alerts into one',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    isArchived: true,
    user: 'Each waiting permission prompt should show its own actionable notification with Allow/Reject.',
    reply: 'Keyed notification IDs by `(sessionId, requestId)` inside a summary group channel.',
  },
  {
    title:
      'Archive: Optimize Loro EphemeralStore snapshot encoding for workspaces with 20+ connected peers',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    isArchived: true,
    user: 'Reduce presence broadcast frame size during peak team hours.',
    reply:
      'Trimmed redundant static metadata from heartbeat payloads, reducing average presence frame size by 61%.',
  },
  {
    title: 'Archive: Add side-by-side vs unified diff toggle with persisted user preference',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    isArchived: true,
    user: 'Let reviewers switch between split and unified diff views and remember their choice.',
    reply:
      'Added toolbar toggle persisted in `electron-settings.json` with automatic unified fallback below 760px width.',
  },
  {
    title: 'Archive: Benchmark Node 24 vs Node 26 startup time and V8 memory usage for bundled CLI',
    agentId: 'demo-devin',
    isArchived: true,
    user: 'Verify CLI cold-start latency and native addon ABI compatibility on Node 26.',
    reply:
      'Node 26 improved cold-start by 14% with Node-API 10 addons compiling cleanly on macOS, Linux, and Windows.',
  },
  {
    title:
      'Archive: Fix Today outline drag-and-drop losing nested child nodes when dropping onto a collapsed parent',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    isArchived: true,
    user: 'Re-parenting a bullet with 3 children onto a collapsed heading should preserve the entire subtree.',
    reply:
      'Used atomic Loro Tree `move()` operations so subtrees transfer intact and auto-expand the target parent.',
  },
  {
    title:
      'Archive: Add interactive onboarding tour using isolated fixture data without network calls',
    repoId: 'acme-web',
    agentId: 'demo-gemini',
    isArchived: true,
    user: 'Let first-time users explore a live workspace walkthrough before signing in.',
    reply:
      'Shipped `TourCloudBoundary` mounting real product components against deterministic in-memory fixtures.',
  },
  {
    title:
      'Archive: Fix GitHub PR status badge failing to refresh after force-push updates head SHA',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    isArchived: true,
    user: 'PR check rollup stayed stuck on the previous commit SHA after rebasing a branch.',
    reply:
      'Invalidated PR poller cache whenever `headRefOid` changes and immediately fetched updated check runs.',
  },
  {
    title:
      'Archive: Implement local-only OSS build boundary guard ensuring zero private cloud imports',
    agentId: 'demo-devin',
    isArchived: true,
    user: 'Prevent accidental imports of private backend packages in public OSS builds.',
    reply:
      'Added `scripts/check-public-boundary.mjs` scanning all 15,000+ workspace files and 43 manifests in CI.',
  },
  {
    title: 'Archive: 梳理桌面端冷启动耗时分布并将首屏可交互时间压缩至 1.2 秒以内',
    repoId: 'acme-web',
    agentId: 'demo-kimi',
    isArchived: true,
    user: '分析主进程到首屏渲染的完整时间线，把非关键模块改为懒加载。',
    reply:
      '将登录 shell 探测改为与窗口创建并行，懒加载 Monaco/PDF/XLSX 预览器，冷启动首屏可交互时间从 2.6s 降至 1.05s。',
  },
  {
    title:
      'Archive: Add export-to-Markdown action for sharing full session transcripts with tool summaries',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    isArchived: true,
    user: 'Allow users to export any session conversation as clean, self-contained Markdown.',
    reply:
      'Added session export command formatting user prompts, assistant replies, and collapsible tool summaries.',
  },
];

function buildHistoricalSessions(): DemoSessionSpec[] {
  return HISTORICAL_SESSIONS.map((item, idx) => ({
    key: `hist-${String(idx + 1).padStart(3, '0')}`,
    title: item.title,
    agentId: item.agentId,
    ...(item.repoId ? { repoId: item.repoId } : {}),
    mode: 'fast',
    ...(item.isPinned ? { isPinned: true } : {}),
    ...(item.isArchived ? { isArchived: true } : {}),
    createdAtOffsetHours: 2 + (idx + 1) * 3,
    turns: [
      {
        user: item.user,
        reply: item.reply,
      },
      ...(item.followUp
        ? [
            {
              user: 'Any remaining edge cases or follow-ups before we merge?',
              reply:
                'Verified all edge cases and confirmed zero regressions across unit and integration suites. Ready to merge.',
            },
          ]
        : []),
    ],
  }));
}

function buildWeeklyTodayEntries(): DemoTodayEntry[] {
  return [
    {
      dateOffsetDays: 0,
      markdown: `## Today — Product Demo & v2.4 Launch Prep
- [x] Pre-seed Standard Demo Workspace (100+ sessions, 4 machines, 5 harnesses)
- [ ] Record v2.4 feature walkthrough with deterministic agent replies
  - Highlight single-flight auth token refresh diff in \`acme-web\`
  - Demo interactive permission approval dialog on \`Claude Code (Demo)\`
  - Show multi-machine selector (\`MacBook Pro (Demo)\`, \`linux-gpu-01\`, \`prod-runner-us\`, \`mac-studio-lab\`)
- [ ] Final sign-off on billing webhook idempotency PR before 5pm freeze
## Notes
- \`build-e2e-fast\` + preset cache brings cold-to-ready demo launch down to ~3s`,
    },
    {
      dateOffsetDays: -1,
      markdown: `## Yesterday — Auth & Billing Hardening
- [x] Audited \`src/api/auth.ts\` for concurrent 401 refresh races
- [x] Implemented single-flight \`inflightRefresh\` promise + 30s expiry leeway
- [x] Reviewed \`handleBillingWebhook\` retry deduplication in \`acme-api\`
- [ ] Follow up with infra team on EU PgBouncer pool sizing (\`default_pool_size = 24\`)
## Standup Highlights
- Zero P0/P1 regressions in nightly smoke suite`,
    },
    {
      dateOffsetDays: -2,
      markdown: `## Performance & Sidebar Virtualization
- [x] Profiled sidebar list with 120 sessions loaded
  - Reduced frame time from 18.4ms -> 3.1ms
- [x] Benchmarked 500-row Markdown table chunking in transcript view
- [x] Tuned dark-mode diff gutter contrast to 6.1:1 WCAG AA`,
    },
    {
      dateOffsetDays: -3,
      markdown: `## Mobile Sync & Deep Links
- [x] Designed 3-state offline queue pill (\`Synced\`, \`Queued (N)\`, \`Retrying\`)
- [x] Added 18 table-driven unit tests for Unicode workspace slug deep links
- [x] Fixed Android IME bottom inset overlap on Pixel 9`,
    },
    {
      dateOffsetDays: -4,
      markdown: `## Storage & Reliability
- [x] Audited SQLite WAL growth during bulk imports (\`wal_autocheckpoint=1000\`)
- [x] Added structured \`shutdown_phase_ms\` timings for SIGTERM drain barrier
- [x] Enabled weak ETag \`304 Not Modified\` on workspace catalog endpoint (-74% bandwidth)`,
    },
    {
      dateOffsetDays: -5,
      markdown: `## Weekly Architecture Review
- [x] Drafted multi-machine ephemeral presence RFC (30s heartbeat / 90s TTL)
- [x] Ran 200-concurrent-turn synthetic load benchmark (p99 dispatch 42ms)
- [x] Triaged Q4 onboarding funnel drop-off metrics`,
    },
    {
      dateOffsetDays: -6,
      markdown: `## Sprint Kickoff — v2.4 Milestone
- [x] Locked scope for v2.4: Auth refresh, Billing idempotency, SearchBar Cmd+K hint
- [x] Provisioned \`linux-gpu-01\` and \`mac-studio-lab\` build nodes
- [x] Verified nightly changelog generator grouping (\`feat:\`, \`fix:\`, \`perf:\`)`,
    },
  ];
}

export const standardWorkspaceScenario: DemoScenario = {
  id: 'standard',
  name: 'Standard Demo Workspace',
  description:
    'Rich pre-seeded recording workspace with 4 machines, 5 mock harnesses, 3 fake repos, 103 unique realistic sessions, 7 days of Today notes, and schedules.',
  primaryMachineName: 'MacBook Pro (Demo)',
  extraMachines: [
    {
      id: 'demo-linux-gpu-01',
      name: 'linux-gpu-01',
      os: 'linux',
      cliVersion: '0.113.1',
      hostType: 'user',
    },
    {
      id: 'demo-prod-runner-us',
      name: 'prod-runner-us',
      os: 'linux',
      cliVersion: '0.113.1',
      hostType: 'cloud',
    },
    {
      id: 'demo-mac-studio-lab',
      name: 'mac-studio-lab',
      os: 'darwin',
      cliVersion: '0.113.1',
      hostType: 'user',
    },
  ],
  initialPath: 'session:auth-refresh',
  skipOnboarding: true,
  defaultStreamDelayMs: 16,

  repos: [
    {
      id: 'acme-web',
      name: 'acme-web',
      defaultBranch: 'main',
      files: {
        'package.json': `${JSON.stringify(
          {
            name: '@acme/web',
            version: '2.4.0',
            private: true,
            scripts: {
              dev: 'vite',
              build: 'tsc && vite build',
              test: 'vitest run',
            },
          },
          null,
          2
        )}\n`,
        'README.md': `# Acme Web\n\nFrontend dashboard for Acme Cloud.\n\n## Development\n\n\`\`\`bash\npnpm dev\npnpm test\n\`\`\`\n`,
        'src/api/auth.ts': `export type SessionToken = {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
};

let cachedToken: SessionToken | null = null;

export function getCachedToken(): SessionToken | null {
  return cachedToken;
}

export async function refreshAccessToken(refreshToken: string): Promise<SessionToken> {
  const res = await fetch('/api/auth/refresh', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken }),
  });
  if (!res.ok) {
    throw new Error(\`Token refresh failed (\${res.status})\`);
  }
  const next = (await res.json()) as SessionToken;
  cachedToken = next;
  return next;
}
`,
        'src/components/SearchBar.tsx': `import React from 'react';

export function SearchBar({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <input
      type="search"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder="Search sessions, projects, or notes..."
    />
  );
}
`,
      },
      commits: [
        {
          message: 'feat(search): add keyboard shortcut hint to SearchBar',
          files: {
            'src/components/SearchBar.tsx': `import React from 'react';

export function SearchBar({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <input
      type="search"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder="Search sessions, projects, or notes... (Cmd+K)"
    />
  );
}
`,
          },
        },
      ],
    },
    {
      id: 'acme-api',
      name: 'acme-api',
      defaultBranch: 'main',
      files: {
        'package.json': `${JSON.stringify(
          {
            name: '@acme/api',
            version: '2.4.0',
            private: true,
            scripts: {
              dev: 'tsx watch src/server.ts',
              test: 'vitest run',
            },
          },
          null,
          2
        )}\n`,
        'src/routes/billing.ts': `export type WebhookEvent = {
  id: string;
  type: 'invoice.paid' | 'invoice.payment_failed';
  attempt: number;
};

export async function handleBillingWebhook(event: WebhookEvent): Promise<{ ok: boolean }> {
  if (event.attempt > 5) {
    return { ok: false };
  }
  return { ok: true };
}
`,
      },
    },
    {
      id: 'acme-mobile',
      name: 'acme-mobile',
      defaultBranch: 'main',
      files: {
        'README.md': `# Acme Mobile\n\nNative iOS & Android companion app for Acme Cloud.\n`,
        'Sources/Sync/OfflineQueue.swift': `import Foundation

public enum SyncPillState: Equatable {
  case synced
  case queued(Int)
  case retrying
}
`,
      },
    },
  ],

  agents: [
    {
      id: 'demo-claude',
      name: 'Claude Code (Demo)',
      description: 'Deterministic scripted Claude Code harness for product demos',
      defaultGeneratedTitle:
        'Fix concurrent 401 token refresh race condition and add 30s expiry leeway in acme-web auth client',
      rules: [
        {
          match: '/permission|test|approve|运行测试|权限/i',
          action: {
            type: 'permission',
            title: 'Run `pnpm test` in acme-web',
            kind: 'execute',
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
            onAllowReply:
              'All 14 tests in `src/api/auth.test.ts` passed in 182ms:\n\n- `coalesces concurrent refreshAccessToken calls` ✓\n- `clears inflight promise after rejection` ✓\n- `reuses cached token until expiry window` ✓',
            onRejectReply:
              'Skipped running tests. You can run `pnpm test` manually whenever you are ready.',
          },
        },
        {
          match: '/diff|edit|fix|patch|修改|实现|加上/i',
          action: {
            type: 'write-diff',
            files: [
              {
                path: 'src/api/auth.ts',
                content: `export type SessionToken = {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
};

const REFRESH_LEEWAY_MS = 30_000;

let cachedToken: SessionToken | null = null;
let inflightRefresh: Promise<SessionToken> | null = null;

export function getCachedToken(nowMs = Date.now()): SessionToken | null {
  if (!cachedToken) return null;
  if (cachedToken.expiresAtMs - nowMs <= REFRESH_LEEWAY_MS) return null;
  return cachedToken;
}

export async function refreshAccessToken(refreshToken: string): Promise<SessionToken> {
  if (inflightRefresh) {
    return inflightRefresh;
  }
  inflightRefresh = (async () => {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!res.ok) {
      throw new Error(\`Token refresh failed (\${res.status})\`);
    }
    const next = (await res.json()) as SessionToken;
    cachedToken = next;
    return next;
  })().finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}
`,
              },
            ],
            reply:
              'Updated `src/api/auth.ts` to coalesce concurrent refresh calls with an `inflightRefresh` single-flight promise and added a 30s expiry leeway check in `getCachedToken()`. You can inspect the exact diff in the Code Collab panel.',
          },
        },
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'I inspected `src/api/auth.ts` and found two race conditions:\n\n1. Concurrent calls to `refreshAccessToken()` issue duplicate `/api/auth/refresh` requests.\n2. `getCachedToken()` does not check `expiresAtMs` before returning a stale token.\n\nSay **"apply the fix"** if you want me to patch `src/api/auth.ts` directly, or **"run tests"** to trigger a permission check.',
          },
        },
        {
          turn: 2,
          action: {
            type: 'write-diff',
            files: [
              {
                path: 'src/api/auth.ts',
                content: `export type SessionToken = {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
};

const REFRESH_LEEWAY_MS = 30_000;

let cachedToken: SessionToken | null = null;
let inflightRefresh: Promise<SessionToken> | null = null;

export function getCachedToken(nowMs = Date.now()): SessionToken | null {
  if (!cachedToken) return null;
  if (cachedToken.expiresAtMs - nowMs <= REFRESH_LEEWAY_MS) return null;
  return cachedToken;
}

export async function refreshAccessToken(refreshToken: string): Promise<SessionToken> {
  if (inflightRefresh) {
    return inflightRefresh;
  }
  inflightRefresh = (async () => {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!res.ok) {
      throw new Error(\`Token refresh failed (\${res.status})\`);
    }
    const next = (await res.json()) as SessionToken;
    cachedToken = next;
    return next;
  })().finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}
`,
              },
            ],
            reply:
              'Applied the single-flight refresh lock and 30s expiry leeway to `src/api/auth.ts`. Ready to run the test suite whenever you want.',
          },
        },
        {
          turn: 3,
          action: {
            type: 'permission',
            title: 'Run `pnpm test` in acme-web',
            kind: 'execute',
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
            onAllowReply:
              'All 14 unit tests passed (`src/api/auth.test.ts`, 182ms). The branch is clean and ready for review.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Got it! Everything in the demo workspace is in sync. Let me know if you want to apply a diff (`fix`) or run a permission-gated test (`test`).',
      },
    },
    {
      id: 'demo-codex',
      name: 'Codex (Demo)',
      description: 'Deterministic scripted Codex harness for backend & review demos',
      defaultGeneratedTitle:
        'Investigate duplicate Stripe invoice webhook retries and add idempotency guard to billing router',
      rules: [
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Reviewed `src/routes/billing.ts`. Currently `handleBillingWebhook` only checks `event.attempt > 5`, without deduplicating `event.id`.\n\nRecommended fix:\n- Track processed event IDs in an idempotency table with a 24h TTL\n- Return `200 OK` immediately on duplicate delivery\n\nWant me to implement the idempotency guard?',
          },
        },
        {
          turn: 2,
          action: {
            type: 'write-diff',
            files: [
              {
                path: 'src/routes/billing.ts',
                content: `export type WebhookEvent = {
  id: string;
  type: 'invoice.paid' | 'invoice.payment_failed';
  attempt: number;
};

const processedEventIds = new Set<string>();

export async function handleBillingWebhook(
  event: WebhookEvent
): Promise<{ ok: boolean; deduplicated?: boolean }> {
  if (processedEventIds.has(event.id)) {
    return { ok: true, deduplicated: true };
  }
  if (event.attempt > 5) {
    return { ok: false };
  }
  processedEventIds.add(event.id);
  return { ok: true };
}
`,
              },
            ],
            reply:
              'Added idempotency deduplication by `event.id` in `src/routes/billing.ts`. Duplicate webhook deliveries now short-circuit safely.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Codex (Demo) ready. Checked `acme-api` and confirmed all routes compile cleanly.',
      },
    },
    {
      id: 'demo-gemini',
      name: 'Gemini CLI (Demo)',
      description: 'Deterministic scripted Gemini harness for planning & release demos',
      defaultGeneratedTitle:
        'Prepare v2.4.0 production release checklist across acme-web, acme-api, and iOS/Android builds',
      rules: [
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Here is the release summary for **v2.4.0**:\n\n1. **Auth single-flight refresh** (`acme-web`) — eliminates duplicate refresh calls under burst traffic\n2. **Billing webhook idempotency** (`acme-api`) — prevents duplicate invoice processing\n3. **Offline queue pill** (`acme-mobile`) — clear sync progress on iOS & Android\n\nAll checks are green and ready for rollout.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Gemini CLI (Demo) noted your update and refreshed the release checklist.',
      },
    },
    {
      id: 'demo-kimi',
      name: 'Kimi Code (Demo)',
      description: 'Deterministic scripted Kimi harness for mobile & systems demos',
      defaultGeneratedTitle:
        'Wire OfflineQueue SyncPillState indicator into SwiftUI toolbar with reconnect backoff unit tests',
      rules: [
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Analyzed `Sources/Sync/OfflineQueue.swift`. Ready to wire the 3-state `SyncPillState` indicator into the SwiftUI toolbar and add unit tests for reconnect backoff.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Kimi Code (Demo) verified the workspace state — all mobile and storage checks are green.',
      },
    },
    {
      id: 'demo-devin',
      name: 'Devin CLI (Demo)',
      description: 'Deterministic scripted Devin harness for automation & CI demos',
      defaultGeneratedTitle:
        'Audit CI shard balance and nightly release automation across all four registered build machines',
      rules: [
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Checked the CI pipeline and nightly schedules. All 4 machines (`MacBook Pro (Demo)`, `linux-gpu-01`, `prod-runner-us`, `mac-studio-lab`) are registered and ready for parallel runs.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Devin CLI (Demo) completed the automation check with zero warnings.',
      },
    },
  ],

  sessions: [
    {
      key: 'auth-refresh',
      title:
        'Fix concurrent 401 token refresh race condition and add 30s expiry leeway in acme-web auth client',
      agentId: 'demo-claude',
      repoId: 'acme-web',
      mode: 'live',
      isPinned: true,
      createdAtOffsetHours: 0.2,
      turns: [
        {
          user: 'Audit src/api/auth.ts for concurrent token refresh races and propose a clean fix.',
          reply:
            'I audited `src/api/auth.ts` and spotted two issues:\n\n1. **Duplicate refresh calls**: Two parallel 401 retries will both invoke `refreshAccessToken()` simultaneously.\n2. **Missing expiry window**: `getCachedToken()` returns tokens that are seconds away from expiring.\n\nI recommend adding a shared `inflightRefresh` promise and a 30-second expiry leeway.',
        },
        {
          user: 'Looks great — go ahead and update src/api/auth.ts with the single-flight lock.',
          writeFiles: [
            {
              path: 'src/api/auth.ts',
              content: `export type SessionToken = {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
};

const REFRESH_LEEWAY_MS = 30_000;

let cachedToken: SessionToken | null = null;
let inflightRefresh: Promise<SessionToken> | null = null;

export function getCachedToken(nowMs = Date.now()): SessionToken | null {
  if (!cachedToken) return null;
  if (cachedToken.expiresAtMs - nowMs <= REFRESH_LEEWAY_MS) return null;
  return cachedToken;
}

export async function refreshAccessToken(refreshToken: string): Promise<SessionToken> {
  if (inflightRefresh) {
    return inflightRefresh;
  }
  inflightRefresh = (async () => {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!res.ok) {
      throw new Error(\`Token refresh failed (\${res.status})\`);
    }
    const next = (await res.json()) as SessionToken;
    cachedToken = next;
    return next;
  })().finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}
`,
            },
          ],
          reply:
            'Done! I updated `src/api/auth.ts` with:\n\n- `inflightRefresh` single-flight deduplication (cleared in `.finally()`)\n- `REFRESH_LEEWAY_MS = 30_000` expiry check in `getCachedToken()`\n\nYou can review the changes in the diff view or ask me to run the test suite next.',
        },
      ],
    },
    {
      key: 'billing-webhooks',
      title:
        'Investigate duplicate Stripe invoice webhook retries and add idempotency guard to billing router',
      agentId: 'demo-codex',
      repoId: 'acme-api',
      mode: 'live',
      isPinned: true,
      createdAtOffsetHours: 0.6,
      turns: [
        {
          user: 'Check src/routes/billing.ts and tell me if duplicate webhook deliveries are handled safely.',
          reply:
            'In `src/routes/billing.ts`, `handleBillingWebhook` currently checks `event.attempt > 5`, but it does **not** track previously processed `event.id` values. Adding an idempotency set (or database unique key) will make retries completely safe.',
        },
      ],
    },
    {
      key: 'release-checklist',
      title:
        'Prepare v2.4.0 production release checklist across acme-web, acme-api, and iOS/Android builds',
      agentId: 'demo-gemini',
      mode: 'live',
      createdAtOffsetHours: 1,
      turns: [
        {
          user: 'Draft a concise release checklist for v2.4 across acme-web and acme-api.',
          reply:
            '### v2.4 Release Checklist\n\n- [x] Verify single-flight auth token refresh in `acme-web`\n- [x] Confirm billing webhook retry cap in `acme-api`\n- [ ] Run staging smoke suite\n- [ ] Tag `v2.4.0` and publish release notes',
        },
      ],
    },
    ...buildHistoricalSessions(),
  ],

  today: buildWeeklyTodayEntries(),

  schedules: [
    {
      name: 'Daily PR Triage',
      prompt: 'Summarize open pull requests and highlight any CI failures from overnight runs.',
      cron: '0 9 * * 1-5',
      agentId: 'demo-claude',
      repoId: 'acme-web',
    },
    {
      name: 'Nightly Regression Audit',
      prompt: 'Inspect billing and auth integration test results and flag flaky suites.',
      cron: '0 2 * * *',
      agentId: 'demo-codex',
      repoId: 'acme-api',
    },
    {
      name: 'Weekly Release Digest',
      prompt: 'Compile merged features and fixes across acme-web, acme-api, and acme-mobile.',
      cron: '0 10 * * 5',
      agentId: 'demo-devin',
    },
  ],
};
