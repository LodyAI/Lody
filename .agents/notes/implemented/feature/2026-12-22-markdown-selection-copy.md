# Unified native Markdown selection copy

Status: implemented
Translation: current
Supersedes: [math selection copy](../../archived/feature/2026-10-16-math-selection-copy.md), [markdown test import drain](../../archived/testing/2026-10-25-markdown-test-import-drain.md), [PR-tab lazy import lifetime](../../archived/testing/2026-10-27-pr-tab-lazy-import-lifetime.md)

[中文](2026-12-22-markdown-selection-copy.zh.md)

## Abstract

Selecting rendered Markdown in Lody and pasting into rich-text editors such as Slack previously shattered list items around GitHub reference chips, leaked visually-hidden `Issue`/`PR` text, and dropped heading bold formatting. Native Markdown selection copying is now owned by a single DOM-free-on-import module (`markdown-selection-copy.ts`) that replaces KaTeX's bundled `copy-tex` extension, cleans cloned HTML fragments in place and delegates plain text to native offscreen `innerText`, and leaves message and code copy buttons on their raw source paths. Existing renderer tests verify GitHub chip rendering (`aria-label` + `owner/repo#123`), while jsdom synthetic `copy` tests were removed; live macOS Slack Desktop paste remains unverified.

## Decision and ownership

- **One copy owner, no `katex/contrib/copy-tex`:** `markdown-selection-copy.ts` attaches one ref-counted bubble-phase `copy` listener per `ownerDocument` via `acquireMarkdownSelectionCopy(doc)` using `@lody/ui/dom-realm` guards. Replacing `katex/contrib/copy-tex` removes the uncancellable lazy `import('./markdown-math-copy')` (which previously caused jsdom-teardown rejections in CI), fixes detached popup windows where global `document`/`instanceof Node` failed, avoids mutating the live `Selection` range, and prevents `copy-tex` from overwriting normalized HTML when formulas appear alongside chips or headings.
- **Heading emphasis (`style="font-weight: 700"`, no `<strong>`):** Lody renders headings at `fontWeight: 600` (`500` in compact prose), which falls below Slack's Quill `matchStyles` threshold (`>= 700` or `bold`) when flattened from `h1`–`h6`. Emitting `<h1–h6 style="font-weight: 700">` preserves bold in Slack while letting HTML-to-Markdown converters (Turndown/Obsidian) and block editors (Notion) keep clean headings instead of producing `### **Heading**`. Partial selections inside a heading stay on browser default copy.
- **Structural `aria-label` on GitHub chips:** `useGitHubReferenceChip` pairs the private chip body (`owner/repo#123`, standard GitHub shorthand) with the outer `<a>`'s localized `aria-label` (`PR`/`Issue`). Removing the inline visually-hidden text node eliminates `Issue`/`PR` leaks across native copy, table copy, and message quoting without relying on callers to remember a manual `aria-label`.
- **In-place fragment cleanup + native offscreen `innerText`:** Because `range.cloneContents()` carries no computed inline CSS (`display: inline-flex`, `font-weight: 600`), `markdown-selection-copy.ts` cleans cloned fragments in place (removing chrome/decorative nodes outside `.katex`, unwrapping chip/layout shells, materializing `<pre>` line breaks, stripping noisy attributes, and setting heading bold) rather than maintaining an HTML tag allowlist. Plain text replaces `.katex` nodes with TeX delimiters on a clone and reads browser-native `innerText` from a temporary offscreen node instead of hand-writing a plain-text serializer.
- **Shared DOM contract and event ordering:** `markdown-selection-copy.ts` owns `MARKDOWN_DOM` markers (including self-contained `data-markdown-copy-chrome` on toolbars/buttons and `data-markdown-diff-line` alongside `data-markdown-code-line`) and pure DOM range/fragment helpers shared by `message-quote-markdown.ts`, `message-quote-navigation.ts`, and `markdown-table.tsx`. The bubble listener runs strictly after `useConversationTextSelection`'s capture-phase guard (`preventDefault` + `stopImmediatePropagation` for unhydrated rows) and ignores `defaultPrevented` events, editable controls, and ordinary prose without chips, headings, chrome, or formulas. Message and code-block copy buttons stay raw Markdown/source text.

## Rejected alternatives

- **Wrapping copied headings in `<h3><strong>...</strong></h3>`:** Guaranteed bold in Slack, but causes Turndown/Obsidian and Notion Markdown export to emit double-bold `### **Heading**` and adds redundant bold marks on heading blocks.
- **Keeping `katex/contrib/copy-tex` alongside a second copy handler:** `copy-tex` ignores `event.defaultPrevented`, mutates the live `Selection` range, hardcodes global `document`/`window`, and required `documentElement` preemption plus `stopPropagation()` and test-suite dynamic-import drains.
- **Using Effect TS for the copy listener:** A browser `copy` listener must inspect `Selection` and write `clipboardData` synchronously inside the event tick; `packages/components` uses synchronous `(doc: Document) => () => void` installers for document listeners rather than Effect fibers.

## Verification and limits

- Existing [renderer tests](../../../../packages/components/tests/markdown-streaming-reparse.test.ts) verify GitHub chip rendering (`aria-label` + `owner/repo#123` text), and [selection tests](../../../../packages/components/tests/conversation-text-selection.test.tsx) verify quoting and selection retention without `katex/contrib/copy-tex`.
- Synthetic jsdom `copy` clipboard tests were removed because jsdom lacks layout-aware `innerText` and synthetic clipboard fidelity; native Chromium/Electron and macOS Slack Desktop paste acceptance remain unverified.
