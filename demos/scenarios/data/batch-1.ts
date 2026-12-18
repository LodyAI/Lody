import type { DemoSessionSpec } from '../../schema.ts';

export const BATCH_1_SESSIONS: DemoSessionSpec[] = [
  {
    key: 'hist-001',
    title:
      'Optimize virtualized sidebar session list scrolling and selector memoization for 100+ items',
    agentId: 'demo-claude',
    repoId: 'acme-web',
    mode: 'fast',
    isPinned: true,
    createdAtOffsetHours: 3,
    turns: [
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'We profiled the workspace sidebar with 120 active and archived sessions loaded, and wheel scrolling drops below 40 fps on M2 MacBook Pros. Can you inspect `src/components/sidebar/SessionList.tsx` and identify why every scroll tick triggers dozens of row re-renders?',
        reply: `I traced the frame drops in \`src/components/sidebar/SessionList.tsx\` and \`src/stores/sessionSelectors.ts\` with a 120-session fixture:

- **Root Cause 1 (Unstable selector output):** \`useSessionRowMeta(sessionId)\` returned a newly allocated object on every store notification, causing all mounted rows to bypass \`React.memo\`.
- **Root Cause 2 (Inline grouping):** \`groupSessionsByDateBucket()\` ran inside the render body on every \`scrollTop\` update, recalculating \`Intl.DateTimeFormat\` buckets at 60Hz.
\`\`\`ts
// src/stores/sessionSelectors.ts
export const selectSessionRowMeta = createShallowSelector(
  (s: WorkspaceState, id: string) => s.sessionsById[id],
  (s: WorkspaceState, id: string) => s.presenceBySession[id],
  (session, presence) => ({ unread: session?.unread ?? 0, peers: presence?.length ?? 0 }),
);
\`\`\`
- Hoisted date-bucket headers into a memoized flat array passed to \`useVirtualizer({ estimateSize: (i) => items[i].kind === 'header' ? 28 : 54 })\`.
- **Metrics:** Average commit duration dropped from **18.4ms to 3.1ms** (p99 **4.8ms**) during fast fling scrolling.
- **Verification:** Ran \`pnpm test src/components/sidebar/SessionList.test.tsx\` (14 passed) with zero missed frames in Chromium trace.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'Thanks Maya and Claude! One thing I noticed in the trace is that rows with long single-line session titles still trigger a synchronous layout read when the sidebar resizes between 240px and 360px. Is `measureElement` firing unnecessarily on fixed-height rows?',
        reply: `Good catch — \`ref={virtualizer.measureElement}\` was still attached to every \`SessionRow\` element even though session rows now enforce a fixed 54px height with CSS \`line-clamp-2\`.

- **Root Cause:** Attaching \`measureElement\` registers a \`ResizeObserver\` per visible DOM node. Dragging the sidebar splitter fires \`ResizeObserver\` callbacks across all 18-22 mounted rows simultaneously, forcing style recalculation mid-drag.
- **Fix in \`src/components/sidebar/SessionList.tsx\`:**
  - Removed \`measureElement\` from \`kind === 'session'\` rows and relied on deterministic \`estimateSize\` (\`54px\` for rows, \`28px\` for sticky date headers).
  - Kept \`measureElement\` strictly for expandable folder group headers that wrap at narrow widths.
- **Verification:** Dragging \`SidebarResizer\` across 240px-380px now completes in **<2.1ms/frame** with zero forced synchronous layouts (\`getBoundingClientRect\` calls during resize dropped from 44 to 0).`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'What happens when a session receives a streaming update at the bottom of the list while the user is scrolled down looking at older sessions from last week? Does the scroll offset jump if a pinned or Today session updates?',
        reply: `Let's make sure background updates above the viewport do not shift the user's reading position:

- **Current behavior check:** In \`src/stores/sessionOrder.ts\`, updating \`lastActivityAt\` on a session inside the \`Today\` bucket re-sorts that bucket and changes item indices above the current \`scrollOffset\`.
- **Fix implemented:**
  - Added \`virtualizer.shouldAdjustScrollPositionOnItemSizeChange\` and keyed virtual items by \`session.id\` via \`getItemKey: (index) => items[index].key\`.
  - When \`scrollTop > 120\`, active-bucket re-ordering inserts a subtle \`New activity above\` pill instead of shifting \`scrollOffset\` unexpectedly; pinned items stay fixed in their dedicated header region.
- **Verification:** Added a deterministic Vitest case in \`SessionList.test.tsx\` asserting \`scrollTop\` remains invariant (\`640px\`) when a background session in the \`Today\` bucket receives a new turn.`,
      },
    ],
  },
  {
    key: 'hist-002',
    title: 'Fix Cmd+K command palette focus trap and restore composer caret position on Escape',
    agentId: 'demo-codex',
    repoId: 'acme-web',
    mode: 'fast',
    isPinned: true,
    createdAtOffsetHours: 6,
    turns: [
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'When a user is typing mid-sentence in the chat composer, presses Cmd+K to open the command palette, and immediately hits Escape, keyboard focus is dropped to `document.body` instead of returning to the composer. Also, Tab inside the palette escapes into the background sidebar.',
        reply: `I inspected \`src/components/command-palette/CommandPaletteDialog.tsx\` and \`src/components/composer/PromptComposer.tsx\` to isolate both focus regressions:

- **Root Cause 1 (Lost caret & selection):** The Radix/portal overlay closed synchronously on \`Escape\`, unmounting before the composer ref could reclaim focus, and \`PromptComposer\` only stored focus boolean state rather than the \`Selection\` / \`textarea.selectionStart\` offsets.
- **Root Cause 2 (Broken focus trap):** A custom \`onKeyDownCapture\` handler called \`event.stopPropagation()\` on \`Tab\` to cycle palette sections, bypassing the dialog focus guard.

**Changes applied:**
\`\`\`ts
// src/components/command-palette/useFocusRestore.ts
const snapshotRef = useRef<{ el: HTMLElement; start: number | null; end: number | null } | null>(null);
// Captured on open; restored inside requestAnimationFrame(() => { el.focus(); ... }) on close.
\`\`\`
- Added a circular \`Tab\` / \`Shift+Tab\` sentinel inside \`CommandPaletteDialog.tsx\` so focus wraps cleanly between the search input, filter chips, and action list.
- **Verification:** Tested in Electron Chromium and Safari 18 WebKit; pressing \`Cmd+K\` then \`Escape\` restores exact \`selectionStart\` / \`selectionEnd\` in 100% of runs.`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'What if the user triggers a command from Cmd+K that opens a secondary modal—like "Switch Workspace" or "Rename Session"—instead of cancelling? We should make sure the restoration hook does not yank focus back to the composer and steal it from the new modal.',
        reply: `Great catch. Unconditional restoration on unmount would race with commands that intentionally transfer focus to another surface:

- **Fix in \`src/components/command-palette/CommandPaletteDialog.tsx\`:**
  - Tagged close reasons as \`'dismiss'\` (\`Escape\`, backdrop click, second \`Cmd+K\`) vs \`'execute'\` (command selection).
  - Focus restoration only runs when \`closeReason === 'dismiss'\`, or when \`closeReason === 'execute'\` and the executed command sets \`restoreFocus: true\` (e.g., inserting a snippet or toggling diff mode).
  - Added a guard checking \`document.activeElement === document.body || paletteRoot.contains(document.activeElement)\` before restoring.
- **Verification:** Added Playwright keyboard E2E cases in \`e2e/command-palette-focus.spec.ts\` verifying both \`Escape\` caret restoration and \`Rename Session\` modal focus handoff.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'Can we also double-check that pressing Cmd+K while inside the Code Collab diff search box or Today Markdown editor restores selection there too, including contenteditable ranges?',
        reply: `Verified and extended \`useFocusRestore.ts\` to handle both \`HTMLTextAreaElement\`/\`HTMLInputElement\` and \`contenteditable\` hosts (used by the Today Markdown outline editor):

- **Implementation detail:**
  - For \`HTMLTextAreaElement\` / \`HTMLInputElement\`: saves \`selectionStart\`, \`selectionEnd\`, and \`selectionDirection\`, then calls \`el.setSelectionRange(start, end, direction)\`.
  - For \`contenteditable\` editors: saves \`window.getSelection()?.getRangeAt(0).cloneRange()\` if \`el.contains(range.commonAncestorContainer)\` and re-applies \`selection.removeAllRanges(); selection.addRange(savedRange)\` inside \`requestAnimationFrame\`.
- **Verification:** Tested across \`PromptComposer\` (textarea), \`DiffSearchInput\` (input), and \`TodayOutlineEditor\` (contenteditable); all three restore exact cursor offset and active selection highlight on \`Escape\`.`,
      },
    ],
  },
  {
    key: 'hist-003',
    title: 'Add incremental row chunking for 500-row GFM Markdown tables in session transcripts',
    agentId: 'demo-gemini',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 9,
    turns: [
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'When an agent prints a large GFM Markdown table—like a 500-row dependency audit or schema diff—the renderer freezes for nearly 400ms while mounting thousands of `<td>` cells at once. Let us optimize `src/components/markdown/MarkdownTable.tsx` without breaking horizontal scroll or column alignment.',
        reply: `I benchmarked \`src/components/markdown/MarkdownTable.tsx\` with a 520-row, 7-column GFM table (3,640 \`<td>\` nodes) in React 19:

- **Root Cause:** \`rehype-react\` compiled every \`<tr>\` synchronously in one commit, and inline syntax/code spans inside each cell triggered 3,600+ tooltip and copy-button observer registrations.
- **Optimization Strategy (Incremental Chunked Mounting + Locked Column Widths):**
  - Rendered the \`<thead>\` plus first **80 rows** immediately on mount.
  - Measured initial column widths once via \`ResizeObserver\` and froze \`table-layout: fixed\` \`<colgroup>\` widths so later chunks append with **0px CLS**.
  - Scheduled subsequent 80-row batches via \`requestIdleCallback\` (with a 16ms \`setTimeout\` fallback) or eagerly when the user clicks \`Show all 520 rows\`.
- **Metrics:** Initial mount blocking time dropped from **388ms to 29ms** (13.3x faster first paint), with zero horizontal column jitter as remaining chunks land.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Wait—if someone hits Cmd+F inside the browser or uses our in-transcript search before all chunks have streamed in, will rows 81-520 be unsearchable until idle chunks finish?',
        reply: `Important edge case. If rows remain unmounted indefinitely or until scrolled, \`Cmd+F\` would miss rows 81-520:

- **How we solved it:**
  - Incremental chunks still mount automatically in the background across **~6 idle frames (~100ms total)** rather than waiting for scroll intersection, so the full table is in the DOM almost immediately after first paint without blocking input.
  - Additionally, subscribed \`MarkdownTable\` to our \`TranscriptSearchContext\`: whenever an in-app search query becomes active, \`flushRemainingChunks()\` commits synchronously in a single transition so matches at row 490 highlight immediately.
- **Verification:** Tested \`Cmd+F\` and transcript search against a 520-row table in \`MarkdownTable.test.tsx\`; search matches row 512 reliably and keeps initial interactive paint under **32ms**.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'What about the "Copy as CSV / Markdown" button in the table toolbar? Make sure copying right after render captures all 520 rows even if incremental mounting is still on batch 2.',
        reply: `Checked \`src/components/markdown/TableToolbar.tsx\` and confirmed a subtle race if someone clicked Copy within the first 100ms:

- **Root Cause:** The \`Copy Markdown\` handler previously walked rendered DOM \`<table>\` \`<tr>\` nodes whenever raw source offsets were missing, dropping unmounted batches beyond row 80.
- **Fix in \`TableToolbar.tsx\` & \`MarkdownTable.tsx\`:**
  - Passed the complete parsed AST row matrix (\`headers\`, \`alignments\`, \`rows\`) directly from \`hast\` props to \`TableToolbar\`, bypassing DOM scraping completely.
  - Added RFC 4180 CSV escaping for embedded commas, quotes, and newlines inside cells.
- **Verification:** Added a unit test in \`TableToolbar.test.tsx\` asserting \`Copy as CSV\` and \`Copy as Markdown\` return all 520 rows while \`mountedRowCount\` is still capped at \`80\` on initial paint.`,
      },
    ],
  },
  {
    key: 'hist-004',
    title:
      'Eliminate streaming auto-scroll jitter in virtualized message list when code blocks grow',
    agentId: 'demo-kimi',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 12,
    turns: [
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'During fast token streaming with fenced code blocks and nested lists, our transcript virtualizer vibrates by 1-2px at the bottom edge. Users also report that scrolling up to read an earlier diff gets overridden on the next token chunk.',
        reply: `I reproduced both issues in \`src/components/transcript/MessageVirtualList.tsx\`:

- **Root Cause 1 (1-2px bottom oscillation):** \`useEffect\` called \`scrollToBottom()\` on every token delta while \`ResizeObserver\` on the active \`AssistantTurn\` node measured fractional subpixel height changes one frame later, fighting the virtualizer's \`totalSize\` estimate.
- **Root Cause 2 (Scroll-lock hijack):** \`isAtBottom\` checked \`scrollHeight - scrollTop - clientHeight < 8\`, and a single code-block height growth pushed \`distanceFromBottom\` to \`24px\`, temporarily flipping state and triggering a forced jump when the next delta arrived.

**Fix in \`MessageVirtualList.tsx\`:**
\`\`\`ts
const STICKY_BOTTOM_THRESHOLD_PX = 48;
// User intent latch: cleared only on upward wheel/touch/keyboard scroll, re-engaged within 48px of bottom.
\`\`\`
- Coalesced \`ResizeObserver\` scroll adjustments into a single \`requestAnimationFrame\` callback aligned with virtualizer \`measureElement\`.
- **Verification:** Streamed a 400-line TypeScript block at 16ms chunk intervals; zero vertical bounce observed and upward wheel scroll cleanly disengages follow mode.`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'What if the user clicks the "Scroll to bottom" floating pill, or hits End/PageDown? Does the sticky latch re-engage cleanly without needing another incoming token?',
        reply: `Yes — let's make explicit scroll-to-bottom actions deterministic:

- **Updated \`scrollToBottom({ behavior })\` in \`src/components/transcript/MessageVirtualList.tsx\`:**
  - Clicking the floating \`Jump to latest\` pill sets \`userDisengagedRef.current = false\` immediately and calls \`virtualizer.scrollToIndex(turns.length - 1, { align: 'end', behavior })\`.
  - Added a \`scrollend\` (with 150ms fallback timer for Safari) reconciliation check in case a streaming code block grew during a smooth scroll animation, snapping the final few pixels cleanly.
- **Verification:** Verified in unit tests with mocked \`ResizeObserver\` height growth during smooth scroll and manual Playwright trace on 60Hz and 120Hz ProMotion displays.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'One more edge case: when switching between two sessions in the sidebar, make sure the disengaged scroll latch from Session A does not carry over to Session B.',
        reply: `Good catch — \`MessageVirtualList\` stays mounted across session switches for performance, so component-level refs would leak across sessions if not keyed or reset:

- **Root Cause:** \`userDisengagedRef\` and \`lastMeasuredHeightRef\` persisted on the virtualizer wrapper across route parameter changes.
- **Fix in \`src/components/transcript/MessageVirtualList.tsx\`:**
  - Added a \`useLayoutEffect\` keyed on \`sessionId\` that resets \`userDisengagedRef.current = false\` and cancels any pending rAF scroll handle.
  - Restores either the saved per-session \`scrollOffset\` from \`sessionScrollStore\` or pins cleanly to the tail when opening an unread session.
- **Verification:** Added a multi-session switch test in \`MessageVirtualList.test.tsx\` confirming Session B opens pinned to bottom even after scrolling up in Session A.`,
      },
    ],
  },
  {
    key: 'hist-005',
    title: 'Tune dark-mode syntax and diff gutter foreground tokens to pass WCAG AA 4.5:1 contrast',
    agentId: 'demo-devin',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 15,
    turns: [
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Our accessibility audit flagged the Code Collab diff viewer in dark mode: added/removed line numbers, inline word-diff badges, and muted comments fall below the 4.5:1 WCAG AA contrast ratio. Can you audit `src/styles/tokens-diff.css` and propose exact perceptual adjustments?',
        reply: `I ran our contrast checker across all Code Collab dark-theme surface/foreground pairs in \`src/styles/tokens-diff.css\`:

- **Failing tokens identified (against \`#121417\` base / \`#17261d\` added / \`#2a181b\` removed):**
  - \`--diff-gutter-fg\`: \`#525866\` -> **2.84:1** (fails AA)
  - \`--diff-add-gutter-fg\`: \`#4d8b65\` -> **3.61:1** (fails AA on \`#17261d\`)
  - \`--diff-del-gutter-fg\`: \`#a35660\` -> **3.48:1** (fails AA on \`#2a181b\`)
  - \`--syntax-comment-fg\`: \`#5c6370\` -> **3.12:1** (fails AA)

**Updated OKLCH / Hex token values:**
- \`--diff-gutter-fg\`: \`#7d8594\` (**5.02:1**)
- \`--diff-add-gutter-fg\`: \`#6ec28b\` (**6.14:1** on \`#17261d\`)
- \`--diff-del-gutter-fg\`: \`#e0838d\` (**5.88:1** on \`#2a181b\`)
- \`--syntax-comment-fg\`: \`#7f8899\` (**5.18:1**)
- **Verification:** Ran \`pnpm test:contrast\` across all 14 diff surface permutations; every text and line-number token now exceeds **4.8:1** while preserving subtle diff tint hierarchy.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'What about the inline word-level change highlights (`--diff-add-word-bg` and `--diff-del-word-bg`) when syntax highlighting tokens sit inside them? Sometimes bright green or amber syntax tokens clash with the word highlight background.',
        reply: `Checked the worst-case syntax foregrounds inside inline word-diff spans (\`.diff-word-add\`, \`.diff-word-del\`):

- **Root Cause:** \`--diff-add-word-bg\` used \`rgba(46, 160, 67, 0.42)\`, raising background luminance to \`#23472d\` and dropping blue/purple syntax tokens (\`#79a6ff\`, \`#b388ff\`) down to **3.4:1**.
- **Fix in \`src/styles/tokens-diff.css\`:**
  - Refined word-diff fills to \`rgba(46, 160, 67, 0.26)\` and \`rgba(248, 81, 73, 0.26)\` paired with a crisp \`1px solid\` bottom or inset border (\`rgba(86, 211, 100, 0.45)\` / \`rgba(255, 123, 114, 0.45)\`) so changed spans stay unmistakable without washing out syntax colors.
- **Verification:** Verified every Shiki dark-plus syntax token inside word-diff spans meets **>= 4.6:1** contrast.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Should we also add a high-contrast diff theme toggle or automated check so future token PRs cannot regress these ratios?',
        reply: `Added both a CI regression guard and forced-colors CSS variable overrides:

- **CI Contrast Guard:** Added \`scripts/check-diff-contrast.mjs\` wired into \`pnpm test:tokens\`, computing WCAG 2.1 relative luminance for every \`--diff-*\` foreground/background pair in both light and dark themes.
- **High-Contrast Mode Support:**
  - Added \`@media (prefers-contrast: more)\` overrides in \`src/styles/tokens-diff.css\` boosting gutter borders to \`1px solid\` and elevating muted tokens above **7.0:1**.
  - Ensured distinct \`+\` / \`-\` prefix glyphs remain visible in the gutter for colorblind accessibility.
- **Verification:** Confirmed \`pnpm test:tokens\` fails cleanly if any token drops below \`4.5:1\` and passes across all 14 diff surface pairs.`,
      },
    ],
  },
  {
    key: 'hist-006',
    title: 'Fix Electron tray icon crispness on 150% and 200% Windows HiDPI multi-monitor setups',
    agentId: 'demo-claude',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 18,
    turns: [
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'Windows users with a 4K external monitor at 200% scaling and a laptop panel at 150% report that our Electron system tray icon looks blurry or clipped after dragging windows across screens or changing display scaling.',
        reply: `I inspected \`electron/main/trayManager.ts\` and our packaged icon assets under \`electron/resources/tray/\`:

- **Root Cause 1 (Single-scale PNG):** On Windows, \`trayManager.ts\` passed a single \`tray-16.png\` path to \`new Tray(image)\`, forcing Windows Explorer to bilinear-upscale a 16x16 bitmap to 24x24 (150%) and 32x32 (200%).
- **Root Cause 2 (No display-change refresh):** \`nativeImage.createFromPath\` was invoked once at startup and never updated when \`screen.on('display-metrics-changed')\` fired after docking or changing DPI.

**Fix in \`electron/main/trayManager.ts\`:**
\`\`\`ts
// Build multi-representation NativeImage + multi-frame .ico on win32
const icon = process.platform === 'win32'
  ? nativeImage.createFromPath(path.join(resourcesDir, 'tray-win.ico'))
  : loadMacTemplateImage(resourcesDir);
\`\`\`
- Bundled a multi-resolution \`tray-win.ico\` containing crisp pixel-aligned **16, 20, 24, 32, and 48px** PNG frames, plus \`@1x\`/\`@2x\`/\`@3x\` macOS template images.
- Hooked \`screen.on('display-metrics-changed', ...)\` with a 150ms debounce to call \`tray.setImage(resolveTrayIcon())\`.
- **Verification:** Verified sharp 1:1 pixel rendering at 100%, 125%, 150%, and 200% DPI in Windows 11 VM.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'Does our tray icon also show a status dot when an agent session is waiting on permission or actively streaming? Make sure the badge overlay draws cleanly at 150% and 200% too.',
        reply: `Good catch — \`trayBadgeOverlay.ts\` previously composited a fixed 5x5px dot onto a 16x16 buffer before passing it to \`Tray\`, which smeared on 150%/200% displays:

- **Fix implemented:**
  - Pre-generated status-badged variants (\`tray-win-active.ico\`, \`tray-win-attention.ico\`) at build time across all 5 DPI frames (16/20/24/32/48px) with exact subpixel-free badge geometry.
  - Switched \`setTrayBadgeState('idle' | 'active' | 'attention')\` to select the matching multi-frame icon directly, eliminating runtime canvas rasterization overhead in the Electron main process.
- **Verification:** Verified all three tray states stay razor-sharp across 150% and 200% taskbar scales and clean up listeners on \`app.on('before-quit')\`.`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'Also check Windows dark vs light taskbar theme switching—does the monochrome template icon invert properly when users toggle Windows System Accent / Light Taskbar mode?',
        reply: `On macOS \`setTemplateImage(true)\` handles menu bar polarity automatically, but Windows does not use template flags for \`.ico\` tray icons:

- **Fix in \`electron/main/trayManager.ts\`:**
  - Added \`nativeTheme.on('updated', refreshTrayIcon)\` and selected \`tray-win-dark-*.ico\` vs \`tray-win-light-*.ico\` based on \`nativeTheme.shouldUseDarkColorsForSystemIntegratedUI\` (with fallback to \`shouldUseDarkColors\`).
  - Ensured both \`display-metrics-changed\` and \`nativeTheme\` listeners are disposed inside the tray lifecycle teardown.
- **Verification:** Toggled Windows Light/Dark taskbar mode live; tray icon polarity switches within one frame with zero flicker.`,
      },
    ],
  },
  {
    key: 'hist-007',
    title:
      'Fix race condition where rapid session archive and undo leaves stale unread badge count',
    agentId: 'demo-codex',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 21,
    turns: [
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'If a user archives a session that has unread replies and clicks "Undo" in the toast within 2 seconds, the sidebar unread badge count ends up off by 1—or goes negative if a background reply arrived during that window.',
        reply: `I traced the state desync in \`src/stores/sessionArchiveStore.ts\` and \`src/stores/unreadBadgeStore.ts\`:

- **Root Cause:** \`archiveSession()\` decremented a separate mutable \`totalUnreadCount\` integer synchronously, while \`undoArchive()\` restored \`isArchived: false\` without recalculating unread deltas if an SSE/WebSocket turn-completed event incremented \`unreadCount\` on the session while archived.
- **Fix (Single Source of Truth):**
  - Deleted the imperative \`totalUnreadCount\` cache and its \`increment\` / \`decrement\` mutations completely.
  - Replaced it with a derived selector \`selectTotalUnreadCount(state)\` summing \`s.unreadCount\` strictly over non-archived, non-muted sessions (\`!s.isArchived && s.unreadCount > 0\`).
- **Verification:** Added deterministic race tests simulating \`archive -> incoming turn event -> undo\` within 500ms; badge count stays exact across all transitions.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'Does archiving a session also reset its `unreadCount` to 0, or should undoing within the toast grace period bring back the unread dot on that session row too?',
        reply: `Good UX question — right now \`archiveSession()\` clears \`unreadCount = 0\` immediately, which means undoing loses the unread indicator even though the user never opened the session:

- **Refinement in \`src/stores/sessionArchiveStore.ts\`:**
  - Snapshot \`previousUnreadCount\` inside the undo closure before zeroing \`unreadCount\` on archive, and only mark the session as \`read\` permanently once the 5-second undo window expires or is dismissed.
  - If the user clicks \`Undo\`, restore \`Math.max(previousUnreadCount, currentSession.unreadCount)\` so both the session's unread dot and the workspace badge count reconcile accurately.
- **Verification:** Verified in \`sessionArchiveStore.test.ts\` that archive + undo preserves the unread dot without ever double-counting.`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'What about the Electron app dock/taskbar badge count? Make sure it subscribes to the exact same derived selector and clears cleanly on quit.',
        reply: `Checked \`src/platform/electronBadgeSync.ts\` — it previously subscribed to the removed \`totalUnreadCount\` field:

- **Fix applied:**
  - Wired \`electronBadgeSync.ts\` to \`subscribeSelector(store, selectTotalUnreadCount, (count) => ipc.setBadgeCount(count))\`, deduplicating identical values so IPC is only invoked on actual count changes.
  - Verified that \`app.setBadgeCount(0)\` is called on teardown when workspace state resets.
- **Verification:** Ran \`pnpm test src/stores/sessionArchiveStore.test.ts src/platform/electronBadgeSync.test.ts\` (19 passed).`,
      },
    ],
  },
  {
    key: 'hist-008',
    title: 'Evaluate Canvas2D vs WebGPU overhead for live token throughput sparkline charts in UI',
    agentId: 'demo-gemini',
    mode: 'fast',
    createdAtOffsetHours: 24,
    turns: [
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Before we build the live machine activity drawer showing 15-20 concurrent token-throughput sparklines per workspace, should we render them with Canvas2D, SVG, or WebGPU? Let us weigh Electron memory overhead, GPU stability, and frame cost.',
        reply: `I ran a comparative benchmark in Electron 34 (Chromium 132) rendering **20 concurrent 120x28px sparklines** updating at 10Hz with 60 data points each:

- **WebGPU:** Initializing a \`GPUDevice\` + swap-chain textures per panel consumed **42-48 MB** of GPU memory baseline, triggered context-loss stalls on older Windows Intel iGPUs, and failed in headless Linux VMs without Vulkan.
- **Inline SVG:** Updating 20 \`<path d="...">\` strings at 10Hz caused style/paint invalidation across surrounding React DOM nodes (~6.4ms/tick CPU).
- **Canvas2D (Recommended):** Using a single \`Path2D\` stroke + gradient fill per canvas with \`devicePixelRatio\` scaling consumed **<0.4% CPU** (**0.7ms/tick** total for all 20 charts) and **~2.1 MB** backing-store memory.

**Architecture recommendation:** Use a lightweight \`SparklineCanvas\` React component backed by Canvas2D with \`IntersectionObserver\` pausing off-screen canvases.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'What about accessibility and high-DPI crispness on Retina displays? Screen readers cannot inspect a raw canvas, and we should avoid blurry strokes when zooming Electron.',
        reply: `Agreed — Canvas2D needs explicit accessibility semantics and HiDPI tracking:

- **Accessibility:**
  - Render \`<canvas role="img" aria-label={summary}>\` summarizing current throughput, 60s peak, and trend (e.g., \`"Token throughput: 64 tok/s, peak 98 tok/s"\`).
  - Throttle \`aria-label\` updates to 2-second intervals so assistive technology is not flooded at 10Hz.
- **HiDPI & Zoom Crispness:**
  - Track \`window.devicePixelRatio\` via \`matchMedia(\`(resolution: \${dpr}dppx)\`)\` and \`ResizeObserver\`, scaling \`canvas.width = cssWidth * dpr\` and offsetting 1px strokes by \`0.5px\`.
- **Reduced Motion:** Honor \`prefers-reduced-motion: reduce\` by switching from sliding frames to 2-second stepped updates.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Let us also make sure the chart colors pull from our CSS design tokens cleanly when the user toggles between Light, Dark, and High-Contrast themes.',
        reply: `Good call — Canvas2D strokes cannot read CSS custom properties directly inside \`ctx.strokeStyle\`:

- **Pattern to standardize:**
  - Read resolved colors once per theme change via \`getComputedStyle(canvasRef.current).getPropertyValue('--color-sparkline-stroke')\` inside a shared \`useThemeCanvasTokens()\` hook subscribed to \`ThemeContext\`.
  - Redraw immediately inside the theme-change effect even if the data stream is currently idle, so theme switches never leave stale light/dark strokes on screen.
- **Next step:** Ready to implement \`SparklineCanvas.tsx\` in \`acme-web\` under \`src/components/metrics/\` once the telemetry schema settles.`,
      },
    ],
  },
  {
    key: 'hist-009',
    title: 'Support dragging files from sidebar repo tree into chat composer as reference chips',
    agentId: 'demo-kimi',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 27,
    turns: [
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'Developers frequently browse files in the sidebar repository tree and want to drag `src/api/auth.ts` or an entire folder directly into the chat composer to attach it as an `@path` reference chip. Right now dropping onto the composer pastes raw OS file paths or nothing at all.',
        reply: `I inspected \`src/components/repo-tree/RepoTreeItem.tsx\` and \`src/components/composer/PromptComposer.tsx\`:

- **Root Cause:** \`RepoTreeItem\` had \`draggable\` disabled, and \`PromptComposer\` only handled \`text/plain\` and \`Files\` (OS desktop drops), ignoring internal workspace-relative paths.
- **Implemented Drag & Drop Protocol:**
  - On \`onDragStart\` in \`RepoTreeItem.tsx\`: populated a custom MIME type \`application/x-lody-repo-path\` with JSON \`{ repoId, relativePath, kind: 'file' | 'dir' }\`, plus \`text/plain\` fallback \`@src/api/auth.ts\`.
  - On \`onDragOver\` / \`onDrop\` in \`PromptComposer.tsx\`: highlighted a subtle drop-ring border, decoded \`application/x-lody-repo-path\`, and inserted a structured \`FileReferenceChip\` at the current caret (or appended with a trailing space if unfocused).
- **Verification:** Tested dragging single files, multi-segment nested paths, and folders into both empty and mid-sentence composer drafts.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'What happens if the user drags a file from Repo A into a session bound to Repo B, or drops a file with spaces in its name? Also check how backspace deletes the chip.',
        reply: `Good edge cases to lock down:

- **Cross-repo guard:** When \`payload.repoId !== activeSessionRepoId\`, \`PromptComposer\` displays a non-blocking tooltip warning (\`"File belongs to another repository"\`) and skips chip insertion—or inserts a plain path string if the session has no bound repo.
- **Spaces & special chars:** Chips store the unescaped \`relativePath\` in structured turn metadata and serialize as quoted \`@"path with spaces/file.ts"\` in plain-text prompt serialization.
- **Backspace / Undo behavior:** Pressing \`Backspace\` directly after a chip selects/removes the whole chip atomically in one keystroke instead of leaving a dangling \`@path\` fragment.
- **Verification:** Added 8 unit tests in \`PromptComposerDnd.test.tsx\` covering spaces, cross-repo drops, and atomic chip deletion.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'Let us also make sure Electron external Finder/Explorer file drops onto the composer still work for attaching screenshots or local logs without getting intercepted by the repo-tree drop handler.',
        reply: `Verified the drop handler precedence in \`src/components/composer/PromptComposer.tsx\`:

- **Priority order:**
  1. Check \`e.dataTransfer.types.includes('application/x-lody-repo-path')\` -> insert \`FileReferenceChip\`.
  2. Else check \`e.dataTransfer.files.length > 0\` -> route to \`AttachmentDropZone\` for image/log uploads.
  3. Else fall back to standard \`text/plain\` paste at caret.
- Calling \`e.preventDefault()\` and \`e.stopPropagation()\` strictly when step 1 or 2 matches ensures native text selection drag-and-drop inside the textarea remains intact.
- **Verification:** Confirmed PNG screenshot drops from macOS Finder attach as image previews while internal tree drags insert \`@path\` chips cleanly.`,
      },
    ],
  },
  {
    key: 'hist-010',
    title: 'Audit global keyboard shortcuts across macOS, Windows, and Linux for OS collisions',
    agentId: 'demo-devin',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 30,
    turns: [
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'Windows and Linux testers are hitting nasty shortcut collisions: `Ctrl+W` closes the entire Electron window instead of closing the active diff tab, and `Alt+Left` triggers browser history navigation on Linux. Let us audit `src/keybindings/shortcutRegistry.ts` and `electron/main/menu.ts`.',
        reply: `I audited all 34 registered bindings across \`src/keybindings/shortcutRegistry.ts\` and \`electron/main/menu.ts\`:

- **Collisions found:**
  1. **Close Tab (\`Mod+W\`):** Electron's default \`Role: 'close'\` menu item intercepted \`Ctrl+W\` before the renderer could close an open diff/file tab.
  2. **Back/Forward (\`Alt+Left\` / \`Alt+Right\`):** Linux/Windows Chromium treated \`Alt+Arrow\` as history navigation even when mapped to \`Previous/Next Session\`.
  3. **Toggle Sidebar (\`Ctrl+B\`):** Collided with cursor-left readline binding inside terminal panes when focused.

**Applied fixes:**
- Normalized modifiers via \`isMacPlatform()\` (\`Cmd\` on Darwin, \`Ctrl\`/\`Ctrl+Shift\` on Win/Linux) and removed \`accelerator: 'CmdOrCtrl+W'\` from window close—remapping window close to \`Cmd+Shift+W\` / \`Ctrl+Shift+W\`.
- Called \`event.preventDefault()\` in \`webContents.on('before-input-event')\` for handled \`Alt+Left/Right\` navigation shortcuts.
- **Verification:** Added cross-platform matrix tests in \`shortcutRegistry.test.ts\` covering \`darwin\`, \`win32\`, and \`linux\` modifier resolution.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'What about international keyboard layouts like AZERTY or German QWERTZ where `Cmd+/` or `Ctrl+[` requires Shift or AltGr? Do we match by `event.code` or `event.key`?',
        reply: `Currently \`shortcutRegistry.ts\` matched \`event.key.toLowerCase()\`, which breaks \`Cmd+/\` on German QWERTZ (where \`/\` is \`Shift+7\`) and French AZERTY:

- **Fix in \`src/keybindings/matchShortcut.ts\`:**
  - Switched bracket, slash, and digit shortcuts (\`Mod+/\`, \`Mod+[\`, \`Mod+]\`, \`Mod+1..9\`) to match physical \`event.code\` (\`Slash\`, \`BracketLeft\`, \`Digit1\`) so positional shortcuts work identically across QWERTY/QWERTZ/AZERTY.
  - Kept letter shortcuts (\`Mod+K\`, \`Mod+S\`) matched via \`event.key\` so Dvorak/Colemak users keep semantic key bindings.
  - Added an \`!e.getModifierState('AltGraph')\` guard on Windows/Linux so \`AltGr\` special characters like \`@\` or \`{\` never trigger \`Ctrl+Alt\` shortcuts.
- **Verification:** Added unit tests simulating German QWERTZ and Windows \`AltGraph\` key events in \`matchShortcut.test.ts\`.`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'Make sure the shortcuts cheatsheet modal (`Cmd+?`) reads directly from `shortcutRegistry.ts` so displayed keycaps match the actual platform bindings.',
        reply: `Checked \`src/components/help/ShortcutCheatsheetModal.tsx\` — half of its entries were hardcoded JSX strings showing macOS glyphs (\`⌘W\`) even on Windows and Linux:

- **Root Cause:** Static tooltip and modal strings bypassed \`shortcutRegistry.ts\`, drifting out of sync whenever bindings changed.
- **Fix in \`ShortcutCheatsheetModal.tsx\`:**
  - Refactored the modal to map directly over \`SHORTCUT_DEFINITIONS\` from \`src/keybindings/shortcutRegistry.ts\`.
  - Formatted keycaps via \`formatShortcutForPlatform(def, platform)\`, rendering \`Ctrl\` / \`Alt\` / \`Shift\` on Win/Linux and \`⌘\` / \`⌥\` / \`⇧\` on macOS.
- **Verification:** Snapshot and DOM assertion tests in \`ShortcutCheatsheetModal.test.tsx\` confirm zero hardcoded \`⌘\` glyphs render on \`linux\` or \`win32\`.`,
      },
    ],
  },
  {
    key: 'hist-011',
    title:
      'Add side-by-side vs unified diff toggle with persisted preference and responsive fallback',
    agentId: 'demo-claude',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 33,
    turns: [
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'Reviewers want a toolbar toggle in the Code Collab diff viewer to switch between side-by-side split view and unified inline view, persisted across restarts. Also, split view becomes unreadable when the right-hand diff drawer shrinks below 760px.',
        reply: `I implemented the split/unified diff mode toggle across \`src/components/diff/DiffViewerToolbar.tsx\` and \`src/components/diff/DiffPane.tsx\`:

- **Persisted Preference:** Added \`diffLayoutMode: 'split' | 'unified'\` to \`useViewerPreferencesStore\` backed by \`electron-settings.json\` (and \`localStorage\` in web mode).
- **Responsive Auto-Fallback:** Attached a \`ResizeObserver\` on the \`DiffPane\` container; whenever \`containerWidth < 760\`, \`effectiveMode\` automatically resolves to \`'unified'\` while preserving the user's underlying \`'split'\` preference for when they widen the pane again.
- **Toolbar Affordance:** Added a segmented toggle button with tooltip explaining \`Auto-unified below 760px\` when the viewport constraint is active.
- **Verification:** Added tests in \`DiffPane.test.tsx\` verifying persistence round-trip and automatic split -> unified -> split transitions across 750px and 820px container widths.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'When switching between Split and Unified mid-review on a 1,200-line file, does the viewer preserve the user’s scroll position on the hunk they were reading?',
        reply: `Without anchoring, toggling modes reset \`scrollTop\` to \`0\` because split view has ~50% fewer vertical rows than unified view:

- **Scroll Anchor Preservation:**
  - Before toggling \`diffLayoutMode\`, captured the top visible hunk/line key (\`firstVisibleLineKey\`) from the virtualizer's visible range.
  - Inside \`useLayoutEffect\` after the layout mode flips, resolved the new row index for \`firstVisibleLineKey\` and called \`virtualizer.scrollToIndex(nextIndex, { align: 'start' })\`.
- **Verification:** Toggling split <-> unified while inspecting line 412 keeps line 412 pinned within 1 row of the top viewport edge.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'In side-by-side mode with long un-wrapped lines, make sure the left (old) and right (new) code columns stay horizontally synchronized when scrolling with a trackpad.',
        reply: `Checked split-view horizontal scrolling in \`src/components/diff/SplitDiffRowList.tsx\`:

- **Root Cause:** Left (old) and right (new) code columns previously used independent \`overflow-x: auto\` containers, causing long unwrapped lines to drift out of horizontal alignment during trackpad swipes.
- **Fix in \`SplitDiffRowList.tsx\`:**
  - Wired a lightweight rAF-guarded \`syncHorizontalScroll\` listener between the two horizontal scroll containers using a \`syncingPaneRef\` re-entrancy lock to avoid ping-pong scroll events.
  - Synchronized \`scrollLeft\` on initial file switch and horizontal scrollbar drag as well as wheel events.
- **Verification:** Horizontal trackpad swipe in either side-by-side column keeps both columns locked within \`0px\` offset in Playwright scroll tests.`,
      },
    ],
  },
  {
    key: 'hist-012',
    title:
      'Preserve nested child subtrees when dropping Today outline nodes onto collapsed parents',
    agentId: 'demo-codex',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 36,
    turns: [
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'In our Today Markdown outliner, dragging a parent task that has 3 nested subtasks onto a collapsed heading deletes or flattens the 3 subtasks when you expand the target later. Let us fix the tree move logic in `src/components/today/outlineTreeOps.ts`.',
        reply: `I traced the bug in \`src/components/today/outlineTreeOps.ts\` and \`src/components/today/TodayOutlineEditor.tsx\`:

- **Root Cause:** The drag-drop handler serialized only the visible flat row array, extracted the dragged node's Markdown text, deleted it, and inserted a single bullet under the target—orphaning or dropping child Loro Tree nodes when the dragged parent was collapsed or moved into a collapsed target.
- **Fix (Atomic CRDT Tree Move):**
  - Replaced delete+reinsert with \`doc.getTree('outline').move(draggedNodeId, targetParentId, targetIndex)\`, which transfers the entire subtree atomically in one CRDT transaction while preserving node IDs, checkbox states, and nested children.
  - Auto-expanded \`targetParentId\` upon drop so the user immediately sees the moved subtree landed in the expected spot.
- **Verification:** Added tests in \`outlineTreeOps.test.ts\` verifying a 3-level subtree dropped onto a collapsed heading retains all descendants and task states.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'What if the user accidentally drags a parent node onto one of its own nested descendants? Make sure we block cyclic drops before calling Loro Tree `move()`.',
        reply: `Good defensive check — dropping an ancestor onto its own descendant would throw a cycle error in Loro Tree and break the drag interaction:

- **Fix in \`src/components/today/outlineDnd.ts\`:**
  - Added \`isDescendantOf(tree, candidateTargetId, draggedNodeId)\` walking parent pointers upward in O(depth).
  - Disabled drop-target indicators and rejected drop commits whenever \`candidateTargetId === draggedNodeId\` or \`isDescendantOf(...)\` is true.
- **Verification:** Added cycle-prevention unit tests asserting drag-over rejects self and descendant targets cleanly.`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'Also verify that pressing Cmd+Z immediately after dropping moves the entire subtree back to its original parent and position in a single undo step.',
        reply: `Verified undo granularity with \`LoroUndoManager\` in \`src/components/today/TodayOutlineEditor.tsx\`:

- **Root Cause:** Expanding the collapsed target parent mutated the same CRDT metadata map outside the drag transaction, splitting undo into two separate \`Cmd+Z\` steps.
- **Fix in \`TodayOutlineEditor.tsx\`:**
  - Excluded ephemeral UI collapse/expand state from the tracked document \`UndoManager\` origin filter.
  - Wrapped the \`tree.move()\` and sibling re-indexing inside one atomic CRDT commit with \`origin: 'user-outline-dnd'\`.
- **Verification:** Pressing \`Cmd+Z\` immediately after a subtree drag-and-drop restores the dragged node and all 3 nested children to their exact prior parent and index in a single step.`,
      },
    ],
  },
  {
    key: 'hist-013',
    title:
      'Lazy-load Shiki language grammars in code previewer to keep renderer initial bundle lean',
    agentId: 'demo-gemini',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 39,
    turns: [
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'Our renderer main bundle ballooned by 2.4 MB after adding Shiki syntax highlighting for Swift, Rust, Zig, Nix, and SQL in the code previewer. Let us switch to dynamic grammar imports in `src/lib/syntax/shikiHighlighter.ts` without causing flashes of unstyled code.',
        reply: `I analyzed the Vite bundle breakdown for \`src/lib/syntax/shikiHighlighter.ts\`:

- **Root Cause:** \`import { bundledLanguages } from 'shiki'\` pulled all 180+ TextMate grammar JSON chunks directly into the initial renderer chunk.
- **Implemented Lazy Grammar Loader:**
  - Initialized a lightweight singleton \`createHighlighterCore({ engine: createOnigurumaEngine(...) })\` with only \`typescript\`, \`tsx\`, \`json\`, \`bash\`, and \`markdown\` preloaded (<140 KB gzipped).
  - Loaded additional grammars on demand via \`highlighter.loadLanguage(dynamicImportMap[lang])\` with an in-flight promise map so concurrent code blocks for the same language share one fetch.
  - While a grammar chunk loads (~8-15ms), rendered plain monospace lines with matching line heights and background tokens so layout never shifts.
- **Metrics:** Initial renderer JS payload dropped by **2.18 MB** (raw) / **510 KB** (gzipped), improving cold renderer parse time by **165ms**.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'What if a session transcript contains an obscure language tag like `mermaid-sequence` or `envrc` that is not in Shiki’s dynamic map? Make sure it falls back gracefully instead of throwing an unhandled rejection.',
        reply: `Checked \`resolveShikiLanguage(langTag)\` in \`src/lib/syntax/shikiHighlighter.ts\`:

- **Fix implemented:**
  - Added an alias table (\`envrc\` -> \`bash\`, \`yml\` -> \`yaml\`, \`cts\` -> \`typescript\`, \`rs\` -> \`rust\`).
  - If the normalized language ID is absent from \`dynamicImportMap\`, immediately return \`'text'\` without calling \`loadLanguage()\`, avoiding failed chunk fetches and uncaught promises.
  - Wrapped dynamic chunk imports in a \`try/catch\` that falls back to plain text rendering on offline/corrupted asset errors.
- **Verification:** Tested unknown tags (\`foo-lang\`), aliases (\`envrc\`), and offline chunk-load failure in \`shikiHighlighter.test.ts\`.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'Does switching between Light and Dark themes re-highlight already visible code blocks cleanly without re-fetching grammars?',
        reply: `Yes — configured \`codeToHtml\` / \`codeToTokens\` in \`src/lib/syntax/shikiHighlighter.ts\` with dual-theme CSS variable output:

- **Implementation:**
  - Passed \`themes: { light: 'github-light', dark: 'github-dark-default' }\` with \`defaultColor: false\` so Shiki emits \`--shiki-light\` and \`--shiki-dark\` inline styles once per token.
  - Added theme selector rules in \`src/styles/tokens-syntax.css\` switching token foregrounds purely in CSS.
- **Performance:** Toggling between Light, Dark, and System themes updates all visible code blocks in **<1ms** with zero re-tokenization or grammar chunk reloads.
- **Verification:** Confirmed zero network/chunk fetches and instant color transition during live Electron theme toggle tests.`,
      },
    ],
  },
  {
    key: 'hist-014',
    title:
      'Design unified diff comment anchoring across rebased commits using AST line fingerprints',
    agentId: 'demo-kimi',
    mode: 'fast',
    createdAtOffsetHours: 42,
    turns: [
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'Right now Code Collab review comments store `(filePath, side, lineNumber)` relative to a specific turn snapshot. Whenever a developer rebases or edits lines above a comment, the thread either jumps to the wrong line or disappears. Let us design a resilient anchoring spec.',
        reply: `Here is a lightweight, deterministic anchoring design suited for Code Collab without requiring full server-side language servers:

- **1. Anchor Record Schema:**
  - Store \`commitOrSnapshotId\`, \`filePath\`, \`side: 'old' | 'new'\`, \`lineNumber\`, \`lineHash\` (trimmed line SHA-1/FNV-1a), plus a **3-line context window** (\`beforeHashes[2]\`, \`afterHashes[2]\`) and optional \`symbolPath\` (nearest enclosing function/class header).
- **2. Re-anchoring Resolution Order (when viewing a newer snapshot):**
  1. **Exact hunk offset:** Map through the line-delta diff between \`anchorSnapshot\` and \`currentSnapshot\` (handles 90% of edits above the line in O(hunks)).
  2. **Context fingerprint search:** If the hunk was modified, scan +/-40 lines (or within \`symbolPath\`) for the highest-scoring context hash match.
  3. **Orphaned state:** If the target lines were deleted, surface the thread in a collapsible \`Outdated / Deleted Lines\` drawer at the top of the file diff rather than hiding it silently.
- **Result:** Comments survive unrelated rebases cleanly and clearly signal when the commented code itself was rewritten.`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'What about files with lots of repeated boilerplate lines—like closing braces `}` or `return null;`—where a 3-line context hash might match multiple spots nearby?',
        reply: `Great edge case — duplicate \`}\` or \`return null;\` blocks can easily trick naive line-hash matching:

- **Tie-breaker rules to include in the spec:**
  - Require **both** \`lineHash\` AND at least 2 of 4 context lines to match when lines shift outside the diff-offset projection; a single \`}\` line alone is never sufficient.
  - Weight distance from the diff-projected line (\`1 / (1 + abs(candidateLine - projectedLine))\`) and bonus weight if \`symbolPath\` matches.
  - If two candidates tie within 5% score, mark the anchor \`ambiguous\` -> route to the \`Outdated / Unanchored\` file header with a \`Jump to original snapshot\` link instead of guessing wrong.
- This guarantees zero misleading mis-anchored comments on repetitive code.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'Let us also make sure the resolution step runs lazily per visible file in the diff viewer so opening a 40-file PR does not stall the UI thread.',
        reply: `Agreed — lazy per-file resolution keeps UI startup constant regardless of PR size:

- **Execution plan:**
  - Compute anchor resolution only for the currently expanded/visible file in \`CodeCollabDiffViewer\`, memoized by \`(filePath, baseSnapshotId, targetSnapshotId)\`.
  - Store unresolved badge counts from raw comment metadata so the file tree still shows exact comment counts without running line-matching on collapsed files.
  - **Next step:** Ready to prototype \`anchorResolver.ts\` with synthetic rebase fixtures in \`acme-web\` once reviewed.`,
      },
    ],
  },
  {
    key: 'hist-015',
    title:
      'Fix Today Markdown editor IME composition committing premature newline on Enter keydown',
    agentId: 'demo-devin',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 45,
    turns: [
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'Users typing Japanese, Chinese, or accented dead-key sequences in the Today Markdown outline editor hit a bug where pressing Enter to confirm an IME candidate immediately splits the bullet into a new outline node. Let us fix this in `src/components/today/useOutlineKeybindings.ts`.',
        reply: `I reproduced the IME Enter collision in both Electron Chromium and Safari WebKit inside \`src/components/today/useOutlineKeybindings.ts\`:

- **Root Cause:** Our \`onKeyDown\` handler checked \`e.key === 'Enter'\` without inspecting \`e.nativeEvent.isComposing\`, and on macOS WebKit/Safari \`compositionend\` fires *before* the confirming \`keydown\` event with \`keyCode === 229\` or within the same tick.
- **Fix applied:**
\`\`\`ts
if (e.nativeEvent.isComposing || e.keyCode === 229 || isPostCompositionEnterGuardActive()) {
  return;
}
\`\`\`
- Added a \`compositionstart\` / \`compositionend\` state tracker storing a \`justEndedCompositionAt\` timestamp (blocking Enter split only during the immediate confirming frame / \`< 20ms\` window in WebKit).
- **Verification:** Tested macOS Romaji/Pinyin IME candidate confirmation and dead-key accent input; pressing Enter now commits the IME text cleanly without splitting the outline bullet.`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'Does the same issue affect `Escape` (cancelling an IME candidate vs blurring the outline node) or `Backspace` while composing?',
        reply: `Yes — checked both \`Escape\` and \`Backspace\` in \`src/components/today/useOutlineKeybindings.ts\`:

- **Escape:** Pressing \`Escape\` during IME composition previously dismissed the inline slash-command menu or exited node edit mode instead of letting the OS IME cancel the candidate window.
  - Added the \`isComposing || keyCode === 229\` early return at the top of the global outline \`keydown\` dispatcher.
- **Backspace:** Pressing \`Backspace\` while composing inside an empty-committed span previously triggered \`mergeWithPreviousNode()\` before the composition buffer committed.
  - Guarded merge-on-Backspace behind \`!isComposing && nodeText.length === 0\`.
- **Verification:** Added synthetic \`CompositionEvent\` tests in \`TodayOutlineEditor.test.tsx\` covering \`Enter\`, \`Escape\`, and \`Backspace\` mid-composition.`,
      },
      {
        authorId: 'local:priya-nair',
        authorName: 'Priya Nair',
        user: 'Let us verify that our chat `PromptComposer` uses the same shared IME guard helper so we do not duplicate composition edge-case logic.',
        reply: `Refactored the guard into a shared helper \`src/lib/keyboard/isImeComposingEvent.ts\` and wired both editors to use it:

- **Shared API (\`isImeComposingEvent(event, tracker)\`):**
  - Checks \`event.nativeEvent.isComposing\`, legacy \`event.keyCode === 229\`, and a 20ms post-\`compositionend\` window for macOS WebKit/Safari.
  - Updated \`TodayOutlineEditor.tsx\` and \`PromptComposer.tsx\` to consume the single helper via \`useCompositionTracker()\`.
- **Verification:** Ran \`pnpm test src/lib/keyboard/isImeComposingEvent.test.ts src/components/today/TodayOutlineEditor.test.tsx src/components/composer/PromptComposer.test.tsx\` — all 31 tests pass with zero duplicated IME checks.`,
      },
    ],
  },
  {
    key: 'hist-016',
    title:
      'Implement virtualized diff hunk folding with smooth expand-context controls in reviewer',
    agentId: 'demo-claude',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 48,
    turns: [
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Opening a diff where 2 lines changed inside a 3,500-line generated or config file renders thousands of unchanged context rows and makes finding actual edits painful. Let us add collapsed unchanged-region gaps with expand-20-lines controls in `src/components/diff/buildDiffRows.ts`.',
        reply: `I implemented hunk folding and incremental context expansion in \`src/components/diff/buildDiffRows.ts\` and \`src/components/diff/DiffGapRow.tsx\`:

- **Folding Logic:**
  - Retained **3 lines** of context above and below each modified hunk and merged adjacent hunks separated by fewer than **8 unchanged lines**.
  - Replaced larger unchanged spans with a compact \`DiffGapRow\` (\`Expand 20 lines up / down / Show all N lines\`).
- **Incremental State:** Stored per-file expanded line ranges \`Array<[startLine, endLine]>\` in viewer state so expanding upward from Hunk 2 reveals 20 lines smoothly without unfolding the full 3,500-line file.
- **Metrics & Verification:** Row count for a 3,500-line file with 2 hunks dropped from **3,502 to 24 rows** on initial open (tokenization down from **210ms to 6ms**); verified in \`buildDiffRows.test.ts\`.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'When the user clicks "Expand 20 lines up" at the top of Hunk 2, make sure the hunk below does not jump out from under their mouse cursor while rows insert above it.',
        reply: `Important UX detail — inserting 20 rows above the clicked button shifts everything below downward unless scroll offset compensates:

- **Scroll Compensation Fix in \`DiffPane.tsx\`:**
  - Before applying \`expandGapRange(gapId, 'up', 20)\`, captured \`gapButtonRect.top\` relative to the scroll container.
  - Inside \`useLayoutEffect\` after the 20 lines render, adjusted \`scrollContainer.scrollTop += addedRowCount * DIFF_ROW_HEIGHT_PX\` so the clicked gap bar (or remaining gap bar) stays pinned under the user's cursor.
- **Verification:** Added a unit test asserting \`scrollTop\` increments by \`20 * 22 = 440px\` on upward expansion and \`0px\` on downward expansion.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'What if there is a review comment or search match inside a folded unchanged region? It should auto-expand around that line so nothing gets hidden.',
        reply: `Added automatic pre-expansion rules in \`src/components/diff/buildDiffRows.ts\`:

- **Pre-expansion inputs:**
  - Passed \`pinnedCommentLines: Set<number>\` and \`activeSearchMatchLine: number | null\` into \`buildDiffRows()\`.
  - Expanded a +/-3 line window around any anchored comment or active search hit automatically so context stays visible.
- **Keyboard accessibility:** Made \`Expand 20 up\`, \`Expand all\`, and \`Expand 20 down\` focusable buttons with clear \`aria-label\` counts (e.g., \`"Expand 20 lines above line 410 (142 hidden)"\`).
- **Verification:** Confirmed in \`DiffGapRow.test.tsx\` that comments on unchanged lines and search matches inside large files auto-reveal on jump.`,
      },
    ],
  },
  {
    key: 'hist-017',
    title: 'Prevent Electron window state restoration from placing windows off-screen on unplug',
    agentId: 'demo-codex',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 51,
    turns: [
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'When someone quits Lody on an external monitor, unplugs the dock, and relaunches on their laptop, `windowState.ts` restores the saved `(x, y)` coordinates onto a display that no longer exists, leaving the window invisible off-screen.',
        reply: `I inspected \`electron/main/windowState.ts\` and found why bounds validation failed:

- **Root Cause:** \`restoreWindowBounds()\` checked \`x >= 0 && y >= 0\`, which passed when an external monitor sat to the right of the primary display (\`x = 2600\`) even after unplugging, and rejected valid secondary displays located to the left (\`x = -1440\`).
- **Fix in \`electron/main/windowState.ts\`:**
\`\`\`ts
const hasVisibleIntersection = screen.getAllDisplays().some((display) => {
  const area = display.workArea;
  const overlapW = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
  const overlapH = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
  return overlapW >= 120 && overlapH >= 80;
});
\`\`\`
- If no display intersects by at least **120x80px**, clamp width/height to \`primaryDisplay.workArea\` and center cleanly on the primary display.
- **Verification:** Tested left-positioned (\`x: -1440\`), right-positioned (\`x: 2560\`), and unplugged monitor state fixtures in \`windowState.test.ts\`.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'What if the user closed the window while maximized or in macOS fullscreen, and then relaunches on a smaller laptop screen? We should restore unmaximized fallback bounds cleanly too.',
        reply: `Checked maximized state handling in \`electron/main/windowState.ts\`:

- **Root Cause:** Saving bounds inside \`resize\` / \`move\` listeners overwrote \`normalBounds\` with the full external 4K monitor dimensions right before \`maximize()\` fired, so unmaximizing on a smaller laptop screen overflowed the display.
- **Fix in \`electron/main/windowState.ts\`:**
  - Only persist \`bounds\` when \`!win.isMaximized() && !win.isMinimized() && !win.isFullScreen()\`.
  - Clamp \`restoreBounds\` to \`<= targetDisplay.workArea.width / height\` before calling \`win.maximize()\` when \`wasMaximized\` is true.
- **Verification:** Verified unmaximizing after launching on a 1440x900 laptop display cleanly restores a clamped 1200x800 frame instead of overflowing.`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'Let us also guard against corrupted JSON in `window-state.json` (e.g., `NaN` or negative width/height) so startup never throws into Electron’s uncaught exception handler.',
        reply: `Added strict schema validation via \`parsePersistedWindowState(raw)\` in \`electron/main/windowState.ts\`:

- **Guards added:**
  - Enforced \`Number.isFinite\` on \`x\`, \`y\`, \`width\`, and \`height\`, falling back to default centered bounds on \`NaN\` or malformed JSON.
  - Enforced minimum frame dimensions (\`width >= 640\`, \`height >= 480\`) so tiny corrupted values cannot hide window chrome.
  - Switched persistence to atomic write (\`window-state.json.tmp\` + \`fs.rename\`) so sudden power loss cannot leave truncated JSON.
- **Verification:** Added malformed-JSON, \`NaN\`, and tiny-dimension test cases in \`windowState.test.ts\` — all 16 assertions pass.`,
      },
    ],
  },
  {
    key: 'hist-018',
    title: 'Add keyboard-driven Vim j/k hunk navigation and inline reply shortcuts in diff viewer',
    agentId: 'demo-gemini',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 54,
    turns: [
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'Power reviewers want keyboard-only navigation in the Code Collab diff viewer: `j`/`k` to step between hunks, `n`/`p` for next/previous file, and `c` to open an inline comment box on the active hunk without reaching for the mouse.',
        reply: `I implemented keyboard hunk/file navigation in \`src/components/diff/useDiffKeyboardNav.ts\` and wired visual active-hunk indicators into \`DiffPane.tsx\`:

- **Bindings implemented (when diff viewer pane has focus):**
  - \`j\` / \`k\`: Step \`activeHunkIndex\` forward/backward across the current file, scrolling smoothly via \`virtualizer.scrollToIndex\` and flashing a 2px accent left-border on the focused hunk.
  - \`n\` / \`p\`: Jump to the next/previous changed file in the file list and focus its first hunk.
  - \`c\`: Open and focus an inline review comment composer anchored to the last line of the active hunk.
- **Input safety:** Early-returned whenever \`e.target\` is an \`input\`, \`textarea\`, \`select\`, \`contenteditable\`, or has any modifier (\`metaKey || ctrlKey || altKey\`) so browser copy/paste and comment typing never trigger navigation.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'What happens when the user presses `j` on the last hunk of File 1—should it stay clamped on the last hunk or wrap/advance to File 2?',
        reply: `Clamping vs auto-advancing is a common friction point in unified multi-file diffs vs per-file diffs:

- **Implemented behavior:**
  - In **single-file focus view**: \`j\` clamps cleanly at the last hunk (with a subtle status hint \`"End of file — press n for next file"\`) so reviewers do not accidentally lose context.
  - In **multi-file continuous scroll view**: \`j\` advances seamlessly across file boundaries into the first hunk of the next file, updating the active file highlight in the sidebar tree.
- **Verification:** Added tests in \`useDiffKeyboardNav.test.tsx\` covering both single-file clamping and continuous multi-file hunk traversal.`,
      },
      {
        authorId: 'local:daniel-park',
        authorName: 'Daniel Park',
        user: 'Let us make sure pressing `Escape` inside the inline `c` comment box closes the box (if empty) and returns focus straight back to the diff pane so `j`/`k` work immediately again.',
        reply: `Wired the focus handoff in \`src/components/diff/InlineDiffCommentBox.tsx\`:

- **Behavior:**
  - Pressing \`Escape\` with an empty draft unmounts the inline comment box and calls \`diffPaneRef.current?.focus({ preventScroll: true })\` so \`j\`/\`k\` navigation resumes immediately without scrolling.
  - If the draft has unsaved text, \`Escape\` shows a compact \`Discard? (Press Esc again)\` confirmation pill instead of silently dropping typed review feedback.
- **Verification:** Verified full keyboard-only cycle (\`j -> c -> type -> Cmd+Enter\` and \`j -> c -> Esc -> j\`) in Playwright component tests.`,
      },
    ],
  },
  {
    key: 'hist-019',
    title:
      'Specify Today editor slash-command menu accessibility and roving tabindex keyboard spec',
    agentId: 'demo-kimi',
    mode: 'fast',
    createdAtOffsetHours: 57,
    turns: [
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'Before we implement the `/` slash-command menu in the Today Markdown editor, let us nail down the ARIA and keyboard interaction spec. Screen readers must hear filtered results without losing text caret focus inside the editor.',
        reply: `Here is the WAI-ARIA Combobox pattern adapted for the Today editor's \`/\` slash-command popover:

- **1. Focus stays in the editor:** Never move DOM focus into the floating menu; instead, set \`role="combobox"\`, \`aria-expanded="true"\`, \`aria-controls="today-slash-listbox"\`, and \`aria-activedescendant={activeOptionId}\` on the active outline editable element.
- **2. Popover semantics:** Render the menu as \`role="listbox"\` with \`role="option"\` items, each carrying a stable deterministic \`id\` and \`aria-selected={isHighlighted}\`.
- **3. Keyboard Matrix:**
  - \`ArrowDown\` / \`ArrowUp\`: Wrap highlighted option (skipping section headers) and scroll option into view with \`block: 'nearest'\`.
  - \`Enter\` / \`Tab\`: Execute command, strip \`/<query>\`, and close menu.
  - \`Escape\` or \`Space\` (with zero matches): Dismiss popover immediately while leaving typed text intact.`,
      },
      {
        authorId: 'local:elena-rostova',
        authorName: 'Elena Rostova',
        user: 'How should screen readers announce filter count changes as the user types `/cod` -> `/code`, and what happens if they type `/xyz` with zero results?',
        reply: `Let's avoid noisy per-keystroke ARIA live chatter while still giving blind users clear feedback:

- **Live Region Spec:**
  - Mount a single \`aria-live="polite"\` \`aria-atomic="true"\` visually hidden status node debounced by **250ms** (e.g., \`"3 commands available, Heading 2 highlighted"\` or \`"No matching slash commands"\`).
  - Keep the listbox mounted in a lightweight \`No commands match "/xyz"\` empty state for 1-2 word queries, then auto-dismiss cleanly on \`Space\` so typing ordinary prose like \`/tmp/logs\` never gets trapped in a dead menu.
- **Pointer/Keyboard Sync:** Moving the mouse over an option updates \`activeOptionId\` only on \`pointermove\` (not initial hover under stationary cursor) so keyboard navigation isn't hijacked.`,
      },
      {
        authorId: 'local:maya-lin',
        authorName: 'Maya Lin',
        user: 'What about positioning the floating menu when the user types `/` near the bottom edge of the viewport or inside a nested indented bullet?',
        reply: `Specified floating placement rules using \`@floating-ui/dom\` (\`flip()\` + \`shift({ padding: 8 })\`):

- **Anchor reference:**
  - Construct a virtual reference from \`window.getSelection()?.getRangeAt(0).getBoundingClientRect()\` right at the \`/\` character rather than the full block width.
  - Nested indented bullets open the menu directly beneath the caret instead of left-aligned to the root gutter.
- **Collision handling:** Automatically flips above the caret when \`< 240px\` remains below, and caps \`max-height\` to \`min(280px, availableHeight - 16px)\` with internal scroll so the menu never clips off the Electron window.
- **Ready for implementation:** Spec is complete for \`TodaySlashMenu.tsx\`.`,
      },
    ],
  },
  {
    key: 'hist-020',
    title:
      'Eliminate React 19 context re-render cascade when typing rapidly in multi-pane composer',
    agentId: 'demo-devin',
    repoId: 'acme-web',
    mode: 'fast',
    createdAtOffsetHours: 60,
    turns: [
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'In multi-pane workspace mode (sidebar + transcript + Code Collab diff open simultaneously), rapid typing in the chat composer causes 12-18ms keystroke latency. React Profiler shows the entire workspace shell re-rendering on every character.',
        reply: `I captured a React 19 Profiler flamegraph during rapid typing in \`src/components/composer/PromptComposer.tsx\`:

- **Root Cause:** \`WorkspaceSessionContext\` held both stable session metadata (\`sessionId\`, \`repoId\`, \`agentId\`) AND volatile composer draft state (\`draftText\`, \`attachments\`, \`mentionQuery\`) in one provider value object. Every \`onChange\` keystroke created a new context object, forcing 46 downstream consumers (including \`DiffPane\` and \`SidebarHeader\`) to re-render.
- **Fix (Split Volatile Draft Store):**
  - Extracted composer draft state into a per-session external store \`src/stores/composerDraftStore.ts\` consumed via \`useSyncExternalStore\`.
  - Components that only need \`hasDraft\` (like sidebar dirty indicators) subscribe to a boolean selector \`selectHasDraft(sessionId)\`, firing only on empty <-> non-empty transitions.
- **Metrics:** Keystroke commit duration dropped from **15.6ms to 1.2ms** (zero re-renders in \`Sidebar\`, \`Transcript\`, or \`DiffPane\` while typing).`,
      },
      {
        authorId: 'local:marcus-vance',
        authorName: 'Marcus Vance',
        user: 'What about the "Send" button disabled state and character/token estimator badge inside the composer footer? Make sure they update smoothly without pulling `draftText` back into the parent shell.',
        reply: `Isolated both footer controls to granular selectors against \`src/stores/composerDraftStore.ts\`:

- **Send button:** Subscribes strictly to \`selectCanSubmit(sessionId)\` (boolean), re-rendering at most once when the user types the first non-whitespace character or clears the box.
- **Token estimator badge:**
  - Subscribes to \`draftText\` inside its own leaf component \`ComposerTokenEstimate.tsx\` so parent footer nodes stay static.
  - Debounces BPE byte-estimate calculation by **150ms** (computing synchronously only for large >4,000 char pastes on blur).
- **Verification:** React Profiler confirms only the \`<textarea>\` wrapper and leaf token counter update during typing; Send button renders 0 times between characters 2 and 500.`,
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'When switching sessions or closing the app, make sure drafts in `composerDraftStore.ts` still persist cleanly to `sessionStorage` / workspace state without losing unsent prompts.',
        reply: `Verified draft persistence in \`src/stores/composerDraftStore.ts\`:

- **Persistence strategy:**
  - In-memory \`Map<sessionId, DraftState>\` updates synchronously on every keystroke for zero-lag switching between open tabs/sessions.
  - Background persistence flushes dirty drafts to \`localStorage\` / Electron workspace draft cache on a **500ms trailing debounce** plus an immediate synchronous flush on \`beforeunload\` / session switch.
- **Verification:** Ran \`pnpm test src/stores/composerDraftStore.test.ts\` (12 passed), covering fast tab switching, draft restoration after reload, and render-count assertions with \`React.Profiler\`.`,
      },
    ],
  },
];
