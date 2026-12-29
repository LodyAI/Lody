# Preserve every dropped directory mention

Status: implemented
Translation: current

[中文](2026-09-09-folder-drop-review.zh.md)

## Abstract

A single drop of multiple folders could overwrite earlier insertions because each
insertion read the same controlled textarea value before React rendered again.
The composer now submits one batch that produces the complete text and committed
ranges together. Path normalization and insertion also preserve POSIX and Windows
drive roots. The preload exposes a dedicated path bridge for dropped files.

## Evidence and decision

[PR #312](https://github.com/LodyAI/Lody/pull/312) has three review findings:

- Multiple folders: reproduced with two synchronous inserts after an existing
  mention. Only the second new folder survived in the text. Both landing and
  in-session drop handlers now call `insertPathMentions` once; the shared primitive
  accepts a batch and applies its splices against successive text/range results.
  It updates the controlled text and final caret once, preserving existing ranges.
  Per-folder flushes or scheduled rerenders were unnecessary.
- Filesystem roots: reproduced `/` being rejected and `C:/` becoming the
  drive-relative `C:`. The shared normalizer preserves roots, and insertion reuses
  it rather than stripping slashes again. Directory range payloads do not append
  another slash when the normalized root already ends in one.
- Missing bridge: at review time the toolkit `electronAPI` exposed as
  `window.electron` already carried `webUtils.getPathForFile`. Correction:
  [PR #2630](https://github.com/LodyAI/Lody/pull/2630) later removed that raw API
  from the preload, which silently made every dropped path null on desktop.
  `apps/electron/src/preload/index.ts` now exposes only
  `__LODY_WEB_UTILS__.getPathForFile` in both context-isolation branches, and the
  preload test asserts it, so the renderer never depends on toolkit `window.electron`.

The product intent remains absolute-path directory mentions, with regular files
still attached and unavailable browser/mobile paths ignored. No cloud or IPC
capability changes are introduced.

## Verification

Regression tests reproduce the original multi-folder and root failures. Composer
coverage checks all inserted text/ranges, an existing range, paths with spaces,
focus and final caret, and empty batches. Normalization covers POSIX and Windows
roots. Manual native drag-and-drop has not been exercised.

The path bridge is pinned by the preload assertion in
`apps/electron/src/main/ipc/ipc-channel-list.test.mjs` and the dropped-file send
in `packages/components/tests/session-attachment-preparation.test.ts`.
