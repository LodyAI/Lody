import type { DemoSessionSpec } from '../../schema.ts';

export const BATCH_1_SESSIONS: DemoSessionSpec[] = [
  {
    key: 'hist-001',
    title: 'safari cmd+k focus bug',
    agentId: 'demo-claude',
    repoId: 'relay-web',
    mode: 'fast',
    isPinned: true,
    createdAtOffsetHours: 2.5,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "When I'm typing a thread reply and hit Cmd+K then Escape in Safari, focus disappears to `document.body` instead of going back to the composer. Also Tab leaks out to the sidebar behind the palette.",
        reply: `Looked through \`src/components/command-palette/CommandPalette.tsx\` and \`src/components/threads/ReplyComposer.tsx\`. Two things are happening together:

1. The Radix dialog closes synchronously on \`Escape\`, and Safari drops focus to \`body\` before the composer ref tries to reclaim it.
2. \`CommandPalette\` has an \`onKeyDownCapture\` handler that calls \`e.stopPropagation()\` on \`Tab\` to cycle filter pills, which bypasses the dialog focus trap.

Before I wire up focus restoration — does \`CommandPalette\` need to restore cursor selection offset too, or just focus the textarea?`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "Definitely restore selection offset, it's super jarring when the cursor jumps to the start of a long reply.",
        reply: `Added \`src/components/command-palette/useFocusRestore.ts\` and removed the \`stopPropagation()\` on \`Tab\` inside \`CommandPalette.tsx\`. It snapshots \`activeElement\`, \`selectionStart\`, and \`selectionEnd\` when the palette opens, then restores them inside \`requestAnimationFrame\` on close.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'still broken on safari',
        reply: `Aha — WebKit fires the dialog's \`onCloseAutoFocus\` before Radix finishes unmounting the portal backdrop, so our \`requestAnimationFrame\` callback was racing with Radix's own focus fallback.

\`\`\`diff
- <Dialog.Content onOpenAutoFocus={captureFocus}>
+ <Dialog.Content
+   onOpenAutoFocus={captureFocus}
+   onCloseAutoFocus={(e) => {
+     e.preventDefault();
+     restoreSavedFocus();
+   }}
+ >
\`\`\`

Patched that in \`CommandPalette.tsx\`. Can you retry Escape in Safari?`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: `Escape works now, wait no, running "Assign Thread" from Cmd+K opens the assignee modal and then yanks focus back to the composer right after:

FAIL e2e/command-palette.spec.ts > Cmd+K > keeps focus inside secondary modal
Error: expect(locator).toBeFocused() failed
Locator: getByPlaceholder('Search teammates...')
Expected: focused
Received: <textarea data-testid="reply-composer" />`,
        reply: `Right, \`onCloseAutoFocus\` runs even when the palette closes to launch another modal. Tracked \`closeReasonRef.current = 'dismiss' | 'execute'\` in \`CommandPalette.tsx\` so \`restoreSavedFocus()\` only runs on \`'dismiss'\` (or when a command explicitly marks \`restoreFocus: true\`, like inserting a canned macro).`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'run tests',
        reply: `Ran \`pnpm exec playwright test e2e/command-palette.spec.ts --project=webkit\` — 6/6 passed (Escape caret restore, Tab wrap, and "Assign Thread" modal handoff).`,
      },
    ],
  },
  {
    key: 'hist-002',
    title: 'Investigate virtualized thread list scroll jump during live SSE stream',
    agentId: 'demo-claude',
    repoId: 'relay-web',
    mode: 'fast',
    isPinned: true,
    createdAtOffsetHours: 5,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "getting a weird scroll jump when the thread list streams in, can you grep for virtualizer? Also feels janky when we've got ~150 threads loaded.",
        reply: `Found \`useVirtualizer\` in \`src/features/inbox/ThreadList.tsx\`. Two issues jump out right away:

- \`useThreadRowState(id)\` in \`src/stores/inboxSelectors.ts\` allocates a fresh \`{ unread, assignee, status }\` object on every SSE event, so \`React.memo\` on \`ThreadRow\` never bails out.
- \`groupThreadsByDay()\` runs unmemoized inside render and recreates \`Intl.DateTimeFormat\` per row on every scroll tick.

Should I profile a 150-thread scroll trace first or go ahead and split the selector?`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'fix the selector and grouping first, then check the scroll trace',
        reply: `Switched \`useThreadRowState\` to shallow-compared primitives and hoisted a module-level \`DateTimeFormat\` plus memoized flat items array (\`header\` + \`thread\` rows).

In a 150-row DevTools trace, commit time during fast wheel scrolling dropped from ~22ms per frame down to ~3.4ms.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "scrolling is smooth now, but whenever a background thread updates via SSE while I'm scrolled down looking at yesterday's inbox, my scroll position jumps up by one row",
        reply: `In \`ThreadList.tsx\`, \`useVirtualizer\` was using array index keys instead of thread IDs, and \`inboxStore\` re-sorted the \`Today\` group in place whenever \`updatedAt\` changed — shifting every index below it.

Added \`getItemKey: (i) => items[i].key\` and enabled \`shouldAdjustScrollPositionOnItemSizeChange\`, plus pinned a \`"New activity above"\` pill when \`scrollOffset > 120\` instead of shifting rows above the viewport.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: "actually, on the SSE stream side, `thread.updated` fires for silent metadata ticks too, not just new replies. Shouldn't the list only bump threads on `lastReplyAt`?",
        reply: `Yes, \`inboxStore.ts\` was sorting on \`thread.updatedAt\`. Changed the sort key to \`thread.lastActivityAt\` (ignoring background metadata heartbeat ticks) so silent metric updates don't reorder the inbox at all.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'nope, now pinned threads at the top get pushed down when new threads stream in',
        reply: `\`pinnedIds\` were folded into the same sorted array before slicing. Split \`pinnedItems\` into a dedicated sticky section above the virtualized body in \`ThreadList.tsx\` so live updates only insert into the unpinned feed.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'run tests',
        reply: `Ran \`pnpm vitest run src/features/inbox/ThreadList.test.tsx\` — 11 passed, including the \`scrollTop\` invariance check during live SSE events.`,
      },
    ],
  },
  {
    key: 'hist-003',
    title: 'react 19 composer re-render spike',
    agentId: 'demo-codex',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 8,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: `After bumping to React 19, typing in the thread composer stutters when the @mention menu is mounted. Pasted the React Profiler output for a single keystroke:

ReplyComposer: 1.8ms
  MentionPopover: 29.4ms (props changed: filters, onSelect)
    TeammateRow x48: 0.5ms each
  ToolbarFormatting: 4.1ms (context changed: ComposerContext)`,
        reply: `Two clear culprits in that trace:

1. \`ComposerContext.Provider\` in \`src/components/composer/ComposerContext.tsx\` passes an inline \`{ draft, setDraft, attachments }\` object, so every keystroke re-renders \`ToolbarFormatting\` even though it only reads \`formatSelection\`.
2. \`MentionPopover\` filters all 48 teammates synchronously on every keystroke instead of deferring the query.

Want me to split the context into actions vs state, or switch \`MentionPopover\` to \`useDeferredValue\` first?`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "let's do both, they're small",
        reply: `Split \`ComposerActionsContext\` out from \`ComposerValueContext\` in \`src/components/composer/ComposerContext.tsx\`, wrapped \`MentionPopover\`'s filter query in \`useDeferredValue(query)\`, and memoized \`TeammateRow\`.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'also, now pressing Enter while typing fast selects the old highlighted teammate from before `useDeferredValue` caught up',
        reply: `Right — \`activeIndex\` was reset inside a \`useEffect\` tied to \`filteredTeammates\`, leaving a 1-frame window where Enter acted on stale results. Reset \`activeIndex\` synchronously during render when \`deferredQuery !== query\` (and block Enter commit until \`query === deferredQuery\`).`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'nice, check the profiler again and run the composer specs',
        reply: `Re-ran the keystroke trace: \`MentionPopover\` commit dropped from 29.4ms to 4.2ms and \`ToolbarFormatting\` no longer re-renders while typing. \`pnpm vitest run src/components/composer\` passed 16/16.`,
      },
    ],
  },
  {
    key: 'hist-004',
    title: 'Fix Vite chunk preload error after new deploys',
    agentId: 'demo-claude',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 11,
    turns: [
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: `Users with an open tab are hitting a blank screen right after we ship a deploy. Where do we handle lazy route chunk failures? Seeing this in Sentry:

ChunkLoadError: Failed to fetch dynamically imported module: https://app.relay.io/assets/BillingSettings-Dk8a91f.js
  at Lazy (<anonymous>)
  at RouteErrorBoundary (src/app/RouteErrorBoundary.tsx:18:9)`,
        reply: `Checked \`src/main.tsx\` and \`src/app/RouteErrorBoundary.tsx\` — there's no \`vite:preloadError\` handler wired up anywhere yet, and \`RouteErrorBoundary\` treats dynamic import failures like generic 500s.

When a new build invalidates old hashed chunk URLs on the CDN, Vite emits \`window.addEventListener('vite:preloadError', ...)\` before the lazy import rejects. I can add a guarded reload there.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: "make sure it doesn't infinite-reload if the user is actually offline or the CDN is 503ing",
        reply: `Added \`src/lib/chunkReloadGuard.ts\` and hooked it into \`src/main.tsx\`:

\`\`\`ts
window.addEventListener('vite:preloadError', (event) => {
  const key = 'relay:chunk-reload-ts';
  const last = Number(sessionStorage.getItem(key) ?? 0);
  if (Date.now() - last < 15_000) return;
  event.preventDefault();
  sessionStorage.setItem(key, String(Date.now()));
  window.location.reload();
});
\`\`\`

If a second failure happens within 15s (offline or broken CDN), it lets \`RouteErrorBoundary\` show the \`"Update available — Reload page"\` fallback card instead of looping.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: "what if they've got an unsaved thread draft when it triggers?",
        reply: `Right — updated \`chunkReloadGuard.ts\` to skip auto-reload when \`hasDirtyDrafts()\` returns true and instead fire a persistent toast (\`"A new version of Relay is ready — click to reload"\`) so we don't wipe unsent text. Added unit tests in \`src/lib/chunkReloadGuard.test.ts\` (5/5 passed).`,
      },
    ],
  },
  {
    key: 'hist-005',
    title: 'mobile safari 100vh bottom bar clip',
    agentId: 'demo-claude',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 14,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "The reply bar at the bottom of `/threads/:id` gets chopped off under Safari's bottom URL bar on iPhone. Can you check `ThreadDetailLayout.tsx`?",
        reply: `In \`src/features/threads/ThreadDetailLayout.tsx\`, the outer shell uses \`h-screen\` (\`height: 100vh\`). On mobile Safari, \`100vh\` equals the large viewport height with the toolbar collapsed, pushing the sticky footer below the visible fold when the URL bar is expanded.

Switched the root container to \`min-h-screen\` with \`sticky bottom-0\` on the composer wrapper.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'nope that broke mobile safari height, try dvh instead',
        reply: `Switched \`ThreadDetailLayout.tsx\` from \`min-h-screen\` to \`h-dvh\` (\`100dvh\`, with \`h-screen\` fallback right before it for older browsers) so the flex column shrinks dynamically as the Safari chrome expands/collapses.`,
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Checked the staging URL inside our `relay-ios` WKWebView share sheet too, the send button sits right on top of the home indicator bar on iPhone 16.',
        reply: `Added \`pb-[max(0.75rem,env(safe-area-inset-bottom))]\` to the composer footer in \`ThreadDetailLayout.tsx\` and set \`viewport-fit=cover\` in \`index.html\` so both standalone Safari and the \`relay-ios\` WKWebView clear the home indicator.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'one thing, now when the iOS software keyboard opens, `h-dvh` jumps awkwardly while scrolling messages',
        reply: `Removed \`h-dvh\` from the inner scroll area and locked the outer shell with \`h-dvh overflow-hidden\` plus \`overscroll-behavior-y: contain\` on the message list, so the page body doesn't rubber-band behind the keyboard.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'verified on physical iphone + simulator, looks clean now. commit-ready?',
        reply: `Ran \`pnpm --filter relay-web typecheck\` and \`pnpm exec playwright test e2e/thread-mobile-layout.spec.ts\` — 4/4 passed across 390x844 and desktop viewports.`,
      },
    ],
  },
  {
    key: 'hist-006',
    title: 'Design tokens for outbound webhook JSON viewer',
    agentId: 'demo-gemini',
    mode: 'fast',
    createdAtOffsetHours: 17,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "We're adding a JSON payload inspector for outbound webhooks in Settings. Any token pairing recs that match our existing Slate/Zinc UI without looking like a generic VS Code theme?",
        reply: `Stick to 4 semantic syntax roles instead of a full rainbow palette so dense JSON stays scannable:

- **Keys**: \`--syntax-key\` (\`zinc-700\` light / \`zinc-300\` dark) — high legibility, low visual noise
- **Strings**: \`--syntax-string\` (\`emerald-700\` light / \`emerald-300\` dark)
- **Numbers / Booleans**: \`--syntax-primitive\` (\`amber-700\` light / \`amber-300\` dark)
- **Punctuation / Null**: \`--syntax-muted\` (\`zinc-400\` light / \`zinc-500\` dark)

Set \`font-variant-ligatures: none\` on the \`<pre>\` block so \`=>\` or \`!=\` inside webhook strings don't morph, and keep the copy button pinned top-right inside a subtle header strip rather than floating over line 1.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'what about long base64 signatures in the JSON? they blow out horizontal scroll',
        reply: `Wrap string values over 120 chars behind an inline \`184 chars · Expand\` pill by default (while keeping the full un-truncated string in the Copy button payload), or toggle \`white-space: pre-wrap; overflow-wrap: anywhere\` on a toolbar wrap button.`,
      },
    ],
  },
  {
    key: 'hist-007',
    title: 'fix dark mode diff gutter contrast',
    agentId: 'demo-codex',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 20,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "Design QA flagged the line numbers in our thread revision diff view, they're barely readable in dark mode (`#3f3f46` on `#18181b`). Can you check our token file and bump them to pass WCAG AA?",
        reply: `Checked \`src/styles/tokens.css\`: \`--diff-gutter-fg\` in \`[data-theme="dark"]\` is \`#3f3f46\` against \`#18181b\`, which is only ~1.9:1 contrast.

Bumped \`--diff-gutter-fg\` to \`#8e8e9a\` (5.4:1 on \`#18181b\`, 4.7:1 on the added-line green tint \`#14291e\`), and updated \`--diff-gutter-border\` to \`#2e2e36\`.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'what about light mode?',
        reply: `Light mode was \`#a1a1aa\` on \`#fafafa\` (~2.5:1), so I bumped \`--diff-gutter-fg\` in \`:root\` to \`#63636e\` (5.7:1). \`pnpm exec vitest run src/components/diff/DiffViewer.test.tsx\` passed (6/6).`,
      },
    ],
  },
  {
    key: 'hist-008',
    title: 'Design review for multi-column inbox routing rules settings layout',
    agentId: 'demo-gemini',
    mode: 'fast',
    createdAtOffsetHours: 23,
    turns: [
      {
        authorId: 'local:rachel-morales',
        authorName: 'Rachel Morales',
        user: "Before Hannah builds the inbox routing rule editor, we're debating a 560px slide-over drawer vs a dedicated `/settings/rules/:id` page. Each rule has 2-3 condition rows, a quiet-hours window, and a Slack/webhook target list. Which fits better?",
        reply: `Go with a dedicated \`/settings/rules/:id\` page (or a wide 880px modal) rather than a 560px slide-over drawer.

Once a condition row has \`Field\` + \`Operator\` + \`Value\` + \`Remove\`, 560px forces each condition to wrap onto two lines, and nested Slack channel pickers clip awkwardly near the right edge. A full settings subpage also gives you room for a live \`"Preview matching threads"\` count column on the right and shareable deep links from audit logs.`,
      },
    ],
  },
  {
    key: 'hist-009',
    title: 'debounce inbox search input without stale results',
    agentId: 'demo-claude',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 26,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'When I type fast in the inbox search bar and then backspace, an older slower response sometimes arrives late and overwrites the newer search results. Can you look at `src/features/inbox/useThreadSearch.ts`?',
        reply: `\`useThreadSearch.ts\` debounces the query string by 200ms with \`setTimeout\`, but the \`fetchThreads(query)\` call inside \`useEffect\` has no \`AbortController\` and doesn't ignore out-of-order responses.

If \`"billing"\` takes 400ms and \`""\` (cleared) takes 40ms, \`"billing"\` resolves last and stomps on the reset list.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'wire up AbortController and skip debounce when clearing to empty string',
        reply: `Updated \`src/features/inbox/useThreadSearch.ts\`:
- Passes \`controller.signal\` into \`fetchThreads(query, { signal })\` and calls \`controller.abort()\` in the effect cleanup.
- Bypasses the 180ms debounce when \`query.trim() === ''\` so clicking Clear resets immediately.
- Keeps a monotonic \`requestSeq\` check before calling \`setResults\` as a second guard.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'run tests',
        reply: `Added a fake-timer test in \`src/features/inbox/useThreadSearch.test.ts\` where the first query resolves after the second; \`pnpm vitest run src/features/inbox/useThreadSearch.test.ts\` passed (7/7).`,
      },
    ],
  },
  {
    key: 'hist-010',
    title: 'tailwind v4 border-color migration',
    agentId: 'demo-codex',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 29,
    turns: [
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: `Half our borders turned bright black/dark gray after upgrading to Tailwind v4, and \`pnpm build\` also warned on a few old config utilities:

▲ [WARNING] Cannot apply unknown utility class \`border-gray-200\` inside \`@apply\`
    src/styles/components.css:14:5`,
        reply: `Tailwind v4 changed two defaults that hit both issues:

1. Bare \`border\` now defaults to \`currentColor\` instead of \`gray-200\`.
2. \`src/styles/components.css\` uses \`@apply\` without \`@reference "./app.css";\`.

Want me to add the v4 \`@layer base { *, ::before, ::after { border-color: var(--color-zinc-200); } }\` compat rule, or update the components explicitly?`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: "try updating the bare `border` classes directly first, I'd rather not carry a global border-color override forever",
        reply: `Ran a codemod across \`src/\` replacing bare \`border\` / \`border-t\` / \`border-b\` classes with explicit \`border-border\` tokens, and added \`@reference\` to \`src/styles/components.css\`.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: `revert that, the codemod mangled dynamic template strings in DataTable and Badges:

- className={\`border \${active ? 'border-blue-500' : ''}\`}
+ className={\`border-border \${active ? 'border-blue-500' : ''}\`} (specificity collision broke active blue ring)`,
        reply: `Reverted the component-wide codemod. Restored clean working tree on \`src/components/\` while keeping only the \`@reference\` fix in \`src/styles/components.css\`.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: "let's use the `@layer base` compat rule for now so dark mode borders also stay intact",
        reply: `Added the scoped \`@layer base\` fallback in \`src/styles/app.css\` using \`var(--border-subtle)\` (which flips cleanly between light and dark themes), so explicit classes like \`border-blue-500\` still win without specificity collisions.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'what about <input> focus rings and divide-y?',
        reply: `Included \`divide-x\` / \`divide-y\` children in the same \`@layer base\` rule (\`--border-subtle\`) and verified \`ring-offset-background\` on inputs in \`src/styles/app.css\`.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'build and run visual smoke tests',
        reply: `\`pnpm --filter relay-web build\` exited 0 with zero CSS warnings, and \`pnpm exec playwright test e2e/theme-borders.spec.ts\` passed (8/8 across light and dark mode).`,
      },
    ],
  },
  {
    key: 'hist-011',
    title: 'fix timezone midnight rollover bug in ThreadTimestamp',
    agentId: 'demo-claude',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 32,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: `Users in US timezones are seeing threads in the inbox grouped under "Yesterday" right after 4pm PT, and \`ThreadTimestamp.tsx\` flips to tomorrow's date before local midnight. Can you check how we're calling \`Intl.DateTimeFormat\`?`,
        reply: `Found the mismatch in \`src/components/ThreadTimestamp.tsx\` and \`src/features/inbox/ThreadList.tsx\`:

1. \`ThreadTimestamp.tsx\` formats the label with \`new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' })\`, while the relative bucket helper checks \`isSameDay(date, new Date())\` in local time.
2. After midnight UTC (4pm PT / 5pm PDT), the formatted UTC date jumps ahead by a day even though the thread is still in today's local \`ThreadList\` section.

We should drop the hardcoded \`timeZone: 'UTC'\` on display formatting so both \`ThreadTimestamp\` and \`ThreadList\` use the browser's resolved local timezone (while still accepting an optional \`timeZone\` prop for deterministic tests).`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "won't labels go stale if someone leaves the inbox tab open past local midnight?",
        reply: `Yes — \`todayKey\` was computed once on mount, so an open tab wouldn't roll "Today" over to "Yesterday" at 00:00. Added a \`useMidnightTick()\` hook that schedules a single \`setTimeout\` to the next local \`00:00:00\` (clamped on \`visibilitychange\` in case the laptop slept) so \`ThreadTimestamp\` and \`ThreadList\` headers flip together cleanly.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'nice, wire that up and add a test for the PT evening rollover and DST',
        reply: `Updated \`src/components/ThreadTimestamp.tsx\` to use a shared \`Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone })\` helper aligned with local calendar day keys, and wired \`useMidnightTick()\`. Added fake-timer tests in \`src/components/ThreadTimestamp.test.tsx\` covering \`America/Los_Angeles\` 17:00 UTC rollover, 23:59 -> 00:00 midnight tick, and DST transition (6/6 passed).`,
      },
    ],
  },
  {
    key: 'hist-012',
    title: 'add tooltip to copy thread link button',
    agentId: 'demo-kimi',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 35,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'can you add a "Copy thread link" tooltip to the link icon button in the thread header? right now hovering it shows nothing',
        reply: `Wrapped the copy link icon button in \`src/features/threads/ThreadHeader.tsx\` with our \`<Tooltip content="Copy thread link" side="bottom">\`.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'make it switch to Copied after clicking too',
        reply: `Updated \`ThreadHeader.tsx\` so clicking swaps the tooltip text to \`"Copied"\` for 1.5s after \`navigator.clipboard.writeText\` resolves, then resets to \`"Copy thread link"\`.`,
      },
    ],
  },
  {
    key: 'hist-013',
    title: 'add arrow-key nav to inbox filter combobox',
    agentId: 'demo-claude',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 38,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "Keyboard users can't ArrowDown through the inbox filter combobox (`Status`, `Priority`, `Assignee`), focus stays trapped in the filter search input. Check `src/features/inbox/FilterCombobox.tsx`.",
        reply: `In \`FilterCombobox.tsx\`, the \`<input>\` captures focus while options live in a separate \`<ul>\`, and there's no \`onKeyDown\` handler for \`ArrowDown\` / \`ArrowUp\` / \`Enter\` or \`aria-activedescendant\`.

Quick question: when pressing \`ArrowDown\` on the last option, should it wrap back to the first option or stop at the bottom?`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'wrap around, and make sure Home/End jump to top and bottom',
        reply: `Added \`ArrowDown\` / \`ArrowUp\` wrap-around, \`Home\` / \`End\`, and \`Enter\` selection in \`FilterCombobox.tsx\`, wired to \`aria-activedescendant\` on the input plus \`scrollIntoView({ block: 'nearest' })\` on the highlighted option.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'what happens if the user filters down to 0 matches and hits Enter?',
        reply: `Guarded \`Enter\` so it's a no-op when \`filteredOptions.length === 0\` (and resets \`activeIndex\` to \`0\` whenever the query changes).`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'run tests',
        reply: `Added keyboard navigation specs in \`src/features/inbox/FilterCombobox.test.tsx\` — 9/9 passed.`,
      },
    ],
  },
  {
    key: 'hist-014',
    title: 'Audit Playwright waitForResponse flakes in CI',
    agentId: 'demo-devin',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 41,
    turns: [
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: `\`threads-bulk-archive.spec.ts\` keeps timing out in CI ~1 out of 5 runs:

1) [chromium] › e2e/threads-bulk-archive.spec.ts:34:5 › archives selected threads
  Test timeout of 30000ms exceeded.
  Error: page.waitForResponse: Test ended.
    at e2e/threads-bulk-archive.spec.ts:41:16`,
        reply: `Looked at \`e2e/threads-bulk-archive.spec.ts\` around line 38:

\`\`\`ts
await page.getByRole('button', { name: 'Archive selected' }).click();
await page.waitForResponse((res) => res.url().includes('/api/threads/bulk') && res.status() === 200);
\`\`\`

Because \`click()\` is awaited before \`waitForResponse()\` is registered, fast API responses in CI resolve before Playwright starts listening. Registering \`const responsePromise = page.waitForResponse(...)\` before \`click()\` and bumping the action timeout should fix it.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: "don't bump the timeout, just fix the listener race and check if any other specs in `e2e/` do the same thing",
        reply: `Kept the default 30s timeout and moved \`waitForResponse\` ahead of \`click()\` with \`Promise.all([page.waitForResponse(...), click()])\`. Grepped \`e2e/\` for \`waitForResponse\` and found two more instances with the same race in \`e2e/saved-views.spec.ts\` and \`e2e/routing-rules.spec.ts\`.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'patch those two as well',
        reply: `Updated \`e2e/saved-views.spec.ts\` and \`e2e/routing-rules.spec.ts\` to register \`waitForResponse\` before clicking.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'run `threads-bulk-archive.spec.ts` with `--repeat-each=10` to make sure',
        reply: `Ran \`pnpm exec playwright test e2e/threads-bulk-archive.spec.ts --repeat-each=10\` — 10/10 failed on run 4? Wait: 9 passed, 1 failed with:

\`Expected status 200, received 409\` on a rapid double-selection test because the previous optimistic mutation was still in flight.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'wait for the initial list load badge to settle before clicking, then re-run',
        reply: `Added \`await expect(page.getByTestId('inbox-syncing')).toBeHidden()\` before bulk-selecting in \`e2e/threads-bulk-archive.spec.ts\`, then re-ran \`--repeat-each=10\` — 10/10 passed, plus \`saved-views.spec.ts\` and \`routing-rules.spec.ts\` passed.`,
      },
    ],
  },
  {
    key: 'hist-015',
    title: 'add optimistic pin toggle to thread sidebar',
    agentId: 'demo-claude',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 44,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "Pinning a thread in `ThreadSidebar.tsx` waits ~300ms for the API response before moving the item, so it feels sluggish. Let's make it optimistic with rollback if the request fails.",
        reply: `Added optimistic state in \`src/features/inbox/usePinThread.ts\` using TanStack Query's \`onMutate\` / \`onError\` rollback:
- Immediately flips \`isPinned\` in the cached thread list and cancels any in-flight \`['threads']\` refetch so stale polling doesn't overwrite it.
- Restores the previous snapshot and shows an error toast if \`PATCH /api/threads/:id/pin\` rejects.`,
      },
      {
        authorId: 'local:rachel-morales',
        authorName: 'Rachel Morales',
        user: 'Quick product check before we merge: if Hannah pins a thread, does it pin just for her or for the whole workspace?',
        reply: `Right now \`PATCH /api/threads/:id/pin\` writes \`pinnedByUser\` scoped to the current user's sidebar preferences, not a shared workspace pin, so teammates' inboxes won't reorder unexpectedly.`,
      },
    ],
  },
  {
    key: 'hist-016',
    title: 'SSE reconnect banner flashes on tab switch',
    agentId: 'demo-codex',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 47,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "Whenever I switch back to Relay after leaving the tab in the background for a few minutes, the yellow 'Reconnecting to live updates...' banner flashes for a second and disappears. Check `src/api/sseClient.ts`.",
        reply: `In \`src/api/sseClient.ts\`, the client starts a 20s heartbeat timer and treats any missed tick (plus \`EventSource.onerror\`) as an immediate \`'reconnecting'\` state. Browsers throttle timers in background tabs, so waking the tab triggers a momentary false disconnect before the socket re-establishes.`,
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'On the server we send `:ping` every 25s, so a 20s client timeout was already tighter than the server heartbeat.',
        reply: `Raised the client stale-heartbeat threshold from 20s to 60s (2x server ping + jitter), paused heartbeat expiry while \`document.hidden === true\`, and added a 1.5s grace delay before surfacing the \`Reconnecting...\` banner on \`onerror\`.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'show me the diff',
        reply: `\`\`\`diff
--- a/src/api/sseClient.ts
+++ b/src/api/sseClient.ts
-const HEARTBEAT_TIMEOUT_MS = 20_000;
+const HEARTBEAT_TIMEOUT_MS = 60_000;
+const BANNER_GRACE_MS = 1_500;
 
 source.onerror = () => {
-  setStatus('reconnecting');
+  if (document.hidden) return;
+  bannerTimer = setTimeout(() => setStatus('reconnecting'), BANNER_GRACE_MS);
 };
\`\`\`
Also cleared \`bannerTimer\` on \`source.onopen\` and reset the heartbeat deadline on \`visibilitychange\` when returning to foreground.`,
      },
    ],
  },
  {
    key: 'hist-017',
    title: 'preserve unsaved reply composer drafts across workspace route changes',
    agentId: 'demo-claude',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 50,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: `If a teammate starts typing a reply on \`/threads/418\`, clicks Settings to check notification prefs, and comes back, the draft is gone. Here's how \`useReplyDraft\` currently works:

\`\`\`ts
export function useReplyDraft(threadId: string) {
  const [text, setText] = useState('');
  useEffect(() => { setText(''); }, [threadId]);
  return [text, setText] as const;
}
\`\`\`

How should we persist drafts per thread without bloating localStorage?`,
        reply: `Keep a bounded LRU map (e.g. last 25 thread IDs) in \`sessionStorage\` under \`relay:reply-drafts\` (or \`localStorage\` if you want drafts to survive tab close), keyed by \`threadId\`. Write on a 250ms debounce and delete the entry inside the submit success handler so sent replies don't reappear.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "use `localStorage` so an accidental tab close doesn't lose a long reply, and cap at 25 entries",
        reply: `Implemented the 25-entry LRU draft store in \`src/components/threads/useReplyDraft.ts\` backed by \`localStorage\`, reading the initial draft synchronously in \`useState(() => readDraft(threadId))\` and syncing when \`threadId\` changes.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: "what if they switch between two workspaces? we don't want thread #12 in workspace A showing up in workspace B",
        reply: `Keyed each entry by \`\${workspaceId}:\${threadId}\` instead of \`threadId\` alone, and ignored \`QuotaExceededError\` in \`try/catch\` if storage is full.`,
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'run tests',
        reply: `Ran \`pnpm vitest run src/components/threads/useReplyDraft.test.ts\` — 8/8 passed (LRU eviction at 26th thread, workspace isolation, and clear-on-send).`,
      },
    ],
  },
  {
    key: 'hist-018',
    title: 'Migrate legacy date range picker away from moment to Intl.DateTimeFormat',
    agentId: 'demo-gemini',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 53,
    turns: [
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Found `moment` + `moment-timezone` still in the bundle solely for `src/features/analytics/DateRangePicker.tsx`. Can we swap those helpers to native `Date` + `Intl.DateTimeFormat` without shifting our `Last 7 days` / `Month to date` boundaries?',
        reply: `Replaced the 4 \`moment\` calls in \`DateRangePicker.tsx\` with pure UTC-day helpers in \`src/lib/dateRange.ts\` and \`Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone })\` for the button label.

Ran \`pnpm --filter relay-web build\` — total client JS bundle dropped by 67.4 KB gzipped once \`moment\` fell out of the graph.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: "check `package.json` and lockfile, plus make sure DST boundaries don't make `Last 7 days` return 6 or 8 days",
        reply: `Removed \`moment\` and \`moment-timezone\` from \`apps/web/package.json\` and used \`Date.UTC(y, m, d - 6)\` arithmetic for day offsets so DST transitions never shift range lengths. \`pnpm vitest run src/lib/dateRange.test.ts\` passed (10/10, including spring-forward and fall-back dates).`,
      },
    ],
  },
  {
    key: 'hist-019',
    title: 'fix tooltip flicker inside scrollable drawer',
    agentId: 'demo-codex',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 56,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'The status badge tooltip inside `ThreadDrawer.tsx` strobes on/off rapidly if my cursor sits near the bottom edge of the badge.',
        reply: `In \`src/components/ui/Tooltip.tsx\`, \`TooltipContent\` didn't have \`pointer-events-none\`, and \`sideOffset\` was \`2px\`. When the tooltip flipped above/below inside the scrollable drawer, it overlapped the cursor, stole hover from the trigger, closed itself, and repeated.

Added \`pointer-events-none\` on \`TooltipContent\` and bumped default \`sideOffset\` to \`6\`.`,
      },
    ],
  },
  {
    key: 'hist-020',
    title: 'Resolve CSP font-src violation for self-hosted Inter variable font',
    agentId: 'demo-claude',
    repoId: 'relay-web',
    mode: 'fast',
    createdAtOffsetHours: 59,
    turns: [
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: `Production is falling back to system fonts because Vite inlined our Inter woff2 as a \`data:\` URL and our CSP blocks it:

Refused to load the font 'data:font/woff2;base64,d09GMgAB...' because it violates the following Content Security Policy directive: "font-src 'self' https://fonts.relay.io".`,
        reply: `In \`vite.config.ts\`, \`build.assetsInlineLimit\` defaults to 4096 bytes — or a subsetted font/icon-font under that limit gets base64-inlined into CSS as \`data:font/woff2\`.

We can pass a function to \`assetsInlineLimit\` that always returns \`false\` for \`.woff2\` / \`.woff\` files so Vite emits them as real hashed files under \`/assets/\` served from \`'self'\`.`,
      },
      {
        authorId: 'local:owen-kowalski',
        authorName: 'Owen Kowalski',
        user: "Definitely don't add `data:` to `font-src` in nginx, keeping fonts as separate files from `'self'` is way better for CDN caching too.",
        reply: `Updated \`vite.config.ts\` with:

\`\`\`ts
build: {
  assetsInlineLimit(filePath) {
    if (/\\.(woff2?|ttf|otf)$/i.test(filePath)) return false;
  },
}
\`\`\`

Verified \`pnpm --filter relay-web build\` emits \`dist/assets/InterVariable-*.woff2\` with zero \`data:font/\` references in the compiled CSS.`,
      },
    ],
  },
];
