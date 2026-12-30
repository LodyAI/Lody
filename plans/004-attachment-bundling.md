# Plan 004: Bundle attachments on Bot cards, questions, and messages

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md` unless a reviewer dispatched you and owns the index.
>
> **Drift check (run first)**: `git diff --stat 09eb2ebb4a..HEAD -- packages/shared/src/bot-inbox.ts packages/shared/src/bot-actions.ts packages/shared/src/message-schemas.ts apps/cli/src/mcp/bot-tools.ts apps/cli/src/bot/bot-inbox-service.ts packages/components/src/components/bot/bot-attachment-list.tsx packages/components/src/components/bot/bot-message-body.tsx packages/components/src/components/bot/bot-action-bar.tsx`
> If any in-scope file changed since this plan was written, compare the "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: L
- **Risk**: MED
- **Depends on**: plans/001-bot-inbox-store.md, plans/002-bot-inbox-daemon.md, plans/003-message-user-contract.md
- **Category**: feature
- **Planned at**: commit `09eb2ebb4a`, 2026-12-30

## Why this matters

Lody already has a strong attachment transport: `SessionInputBlock` supports images/files/local attachments, local/R2 transfer, E2EE manifests, channel media, and the composer's drag/paste/upload flow. What is missing is the **bundle contract**: a Bot card, inline question, or Inbox card cannot carry attachment references, so deliverables and evidence cannot live on the decision the user is being asked to make.

This plan keeps the existing transport backend and rewrites the surface contract: agents pass attachment refs into `lody_bot_inbox` and `lody_bot_send_message` card input; the daemon resolves/validates them against the source session before writing; the card stores bounded refs; chat/card/Inbox share one attachment renderer. Cross-member collab attachment transfer stays out of this plan because that producer rewrite is Plan 007.

## Current state

Read these files before editing:

- `packages/shared/src/bot-inbox.ts` (created by Plan 001) already has `BotInboxAttachment = { label, ref, kind?: 'image'|'file'|'link' }` stored opaquely. This plan adds validation/resolution rules and helpers; do not change the storage location.
- `apps/cli/src/mcp/bot-tools.ts`:
  - `lody_bot_send_message` resolves `output.attachments` through `resolveOrPrepareSessionAttachments({ inputs, cwd: ctx.workdir, containWithin: ctx.workdir, workspaceId, callerSessionId, targetSessionId, sourceMachineId, relay: tryCreateCommandAttachmentTransfer(), readCallerHistory, readDelegatedTurn })` around line 1000, then splits resolved items into `SessionImagePayload[]` and `SessionFilePayload[]`.
  - `BotSendMessageInputSchema` has top-level `attachments?: string[]`; the card input has no attachment field yet.
- `packages/components/src/components/bot/bot-message-body.tsx` renders:
  - markdown via `MarkdownBlock`;
  - images via `ImageGroupBubble` with `SessionImagePayload[]`;
  - files via `SessionFileGroup` with `SessionFilePayload[]`.
- `packages/components/src/components/bot/bot-action-bar.tsx` renders the chat card (`BotProactiveCard`) and has no attachment area.
- `packages/components/src/components/bot/bot-decision-detail-view.tsx` / `offscreen-bot-decision-detail-view.tsx` are the old Inbox decision detail views; Plan 006 replaces them. Do not build new card UI there.
- Existing attachment limits live in `packages/shared/src/message-schemas.ts`: `SESSION_IMAGE_MAX_COUNT`, `SESSION_FILE_MAX_COUNT` (both 8), image/file size limits, and MIME/image sniffing rules; reuse those constants rather than adding new caps.
- `packages/shared/src/bot-requests.ts` — collab request has only `prompt`/`replyText`; Plan 007 rewrites it with structured card/attachments. Do not touch collab transfer here.

Repo conventions:

- Attachment refs must never expose container/machine paths in card copy; use existing session attachment refs (`image:<id>`, `file:<id>`) or safe http(s) links.
- Resolve and validate before persisting a card; a missing/out-of-scope attachment rejects the whole card write. Do not write a card whose attachment fails to resolve.
- Reuse existing renderer leaves (`ImageGroupBubble`, `SessionFileGroup`) and design tokens; do not invent a new file viewer or lightbox.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Shared typecheck | `pnpm --filter @lody/shared typecheck` | exit 0 |
| CLI typecheck | `pnpm --filter lody typecheck` | exit 0 |
| Components typecheck | `pnpm --filter @lody/components typecheck` | exit 0 |
| Shared tests | `pnpm --filter @lody/shared test -- tests/bot-inbox.test.ts` | all pass |
| CLI tests | `pnpm --filter lody test -- src/mcp/daemon-session-tools.test.ts src/bot/bot-inbox-service.test.ts` | all pass |
| Components tests | `pnpm --filter @lody/components test -- tests/bot-attachment-list.test.tsx` (create) | all pass |
| Format | `pnpm exec oxfmt --write <changed ts/tsx files>` | exit 0 |
| Lint | `pnpm lint` | exit 0 |

## Scope

**In scope** (the only files you may modify/create):

- `packages/shared/src/bot-inbox.ts`
- `packages/shared/src/bot-actions.ts` (only if the card input schema needs an attachment ref type)
- `packages/shared/src/message-schemas.ts`
- `packages/shared/tests/bot-inbox.test.ts`
- `apps/cli/src/mcp/bot-tools.ts`
- `apps/cli/src/bot/bot-inbox-service.ts`
- `apps/cli/src/bot/bot-inbox-service.test.ts`
- `apps/cli/src/mcp/daemon-session-tools.test.ts`
- `packages/components/src/components/bot/bot-attachment-list.tsx` (create)
- `packages/components/src/components/bot/bot-message-body.tsx`
- `packages/components/src/components/bot/bot-action-bar.tsx` (only to render card attachments when a legacy/new card has them; Plan 006/007 own overall card redesign)
- `packages/components/tests/bot-attachment-list.test.tsx` (create)
- `packages/components/src/components/bot/AGENTS.md` (add attachment rendering/ref rules)

**Out of scope** (do NOT touch):

- `packages/shared/src/bot-requests.ts`, `bot-collab-request-send.ts`, `bot-collab-approval-banner.tsx` — Plan 007 rewrites collab requests with cards/attachments and cross-member transfer.
- `packages/components/src/inbox/**` — Plan 006 integrates card attachments into the Inbox detail.
- Do not change the existing `SessionInputBlock`, image compression, R2/E2EE transport, or attachment stores.
- Inline question attachment UI belongs to Plan 005; this plan only provides shared card/payload helpers they can reuse if applicable.

## Steps

### Step 1: Define the attachment ref contract and normalizer

In `packages/shared/src/bot-inbox.ts`:
- Keep `BotInboxAttachment` bounded to 8 entries; add `sourceSessionId?: SessionId`? Do NOT add it: the card already has `sourceSessionId`, and the ref must resolve in that session or be a safe http(s) URL.
- Document/encode `ref` forms accepted by normalization:
  - `image:<id>` / `file:<id>` (session attachment refs; `id` non-empty bounded 256),
  - `http://` or `https://` URLs (use existing `isSafeExternalUrl`-style protocol check; reject credentials/userinfo and non-http schemes),
  - no raw filesystem paths, `data:`, `file:`, or container paths.
- Add `normalizeBotInboxAttachments(raw)` that trims labels (defaulting to `Attachment N` if absent? require label for agent input and derive from ref base only for display; keep validation strict: label 1-120, ref 1-2048, at most 8, duplicate refs collapse) and rejects malformed refs.
- Ensure `normalizeBotInboxCardDoc` rejects a card whose `attachments` array has invalid entries instead of silently dropping the whole card? Choose bounded normalization: invalid individual entries are dropped for old persisted rows, but `createAgentInboxCardDoc`/`applyAgentInboxMutation` reject new invalid input with an error. Add tests for both.

**Verify**: `pnpm --filter @lody/shared test -- tests/bot-inbox.test.ts` → all pass.

### Step 2: Resolve/validate attachments when creating or updating inbox cards

In `apps/cli/src/bot/bot-inbox-service.ts`:
- Add a private/public helper `resolveInboxAttachments(args)` used by `manage('create')` and `manage('update')` when `attachments` is provided:
  - Accept `string[]` refs from the tool (an agent can pass `image:<id>`, `file:<id>`, safe https URL, or a workspace path only if Plan 003's `resolveOrPrepareSessionAttachments` pattern supports it — for inbox cards, accept session refs and safe http(s) URLs; workspace file paths must be resolved to a session attachment via the same `resolveOrPrepareSessionAttachments` call used by `lody_bot_send_message` before storing).
  - Call `resolveOrPrepareSessionAttachments` with `targetSessionId = card.sourceSessionId`, `callerSessionId = card.sourceSessionId`, `workspaceId`, `sourceMachineId`, `relay` if available in deps, and the caller's history readers. If `BotInboxServiceDeps` does not have these readers, add them to the deps interface in this plan and pass them from `apps/cli/src/mcp/bot-tools.ts` (use the exact callbacks already passed into `registerBotTools`: `tryCreateCommandAttachmentTransfer`, `readCallerAttachmentHistory`, `readDelegatedAttachmentTurn`).
  - Convert each resolved attachment into `BotInboxAttachment` with `{label, ref}`: if the resolved item is an image, build `ref = image:<imageId>` (or the existing ref format accepted by Lody session attachment renderers); for a file, `file:<fileId>` (use the resolved payload's id fields exactly as `lody_bot_send_message` does; if no id exists, STOP and report rather than inventing a path). Keep safe http(s) URL refs unchanged with their label.
  - If any input fails to resolve, missing, outside scope, over limits, or unsupported, reject the whole create/update before writing the card.
- `manage('update')` with `attachments` replaces the card's attachment list; an omitted field preserves it; an empty array clears it.
- Store labels trimmed to 120 chars; never store absolute local paths or machine/container paths in `BotInboxAttachment.ref` unless the existing session attachment system represents them (it should represent by id/ref, not path).
- Add tests in `apps/cli/src/bot/bot-inbox-service.test.ts`:
  - create with a safe https URL stores it; invalid scheme/path rejects without writing;
  - update replaces/clears attachment list; omitted preserves;
  - resolution failure leaves the existing card unchanged;
  - `forUserId`/card identity remain enforced.

**Verify**: `pnpm --filter lody test -- src/bot/bot-inbox-service.test.ts` → all pass.

### Step 3: Accept card attachments on `lody_bot_send_message` and `lody_bot_inbox`

In `apps/cli/src/mcp/bot-tools.ts`:
- Add `attachments?: string[]` to `BotSendMessageCardInputSchema` (card-level attachments, max `SESSION_FILE_MAX_COUNT`? Use a bounded max 8 in the schema; message-level `attachments` stays separate for the bubble).
- In `applyBotTurnOutput`, when `card` is present, resolve `card.attachments` through the same helper used by `BotInboxService` (export a shared function from `bot-inbox-service.ts` or `bot-inbox.ts` + CLI helper; do not duplicate resolution logic) and pass the resolved `BotInboxAttachment[]` into `createAgentInboxCardDoc` before writing the card.
  - Message bubble attachments (`output.attachments`) keep their existing behavior and are stored on `bot_message.images/files`; card attachments live on `BotInboxCardDoc.attachments`. Both can be present; do not silently merge them unless the agent passes the same refs.
- In `lody_bot_inbox` tool schema, add optional `attachments?: string[]` (max 8) to create/update; pass through to the service.
- In `lody_bot_send_message` card input, validate attachment count <= 8 and reject `pinAttachments`/`dropAttachments` unless this plan also adds their contract; if those fields exist from another change with conflicting semantics, STOP.
- Update `apps/cli/src/mcp/daemon-session-tools.test.ts`:
  - card with a safe https attachment writes `attachments` on the Inbox card;
  - invalid card attachment rejects the whole message without leaving an Inbox card or visible bot_message;
  - `lody_bot_inbox update` replaces/clears attachments.

**Verify**: `pnpm --filter lody test -- src/mcp/daemon-session-tools.test.ts` → all pass.

### Step 4: Add a shared attachment renderer and wire it into messages/cards

Create `packages/components/src/components/bot/bot-attachment-list.tsx`:
- Props: `{ attachments: readonly BotInboxAttachment[]; sessionId: SessionId; onOpenLink?: (href: string, label?: string) => boolean; className?: string; xstyle?: StyleXStyles }`.
- Render each attachment as a compact, quiet attachment strip/card consistent with `bot-message-body.tsx`:
  - labels truncated with existing typography tokens; image/file refs should resolve to existing `SessionImagePayload`/`SessionFilePayload` from the session history when possible (pass resolved payloads in or accept a resolver; if the session history has no matching payload, show the label as a non-clickable chip rather than guessing a path);
  - safe http(s) links open through the existing external link handler (`ExternalLinkHandlerProvider` / `openExternalUrl`), never raw `window.open` with untrusted id;
  - reuse `ImageGroupBubble`/`SessionFileGroup` or their existing thumbnails/size formatting rather than creating a parallel file-card visual system.
- If a payload requires an existing file-open side panel action, use the existing `onFilePathClick`-style callback from the bot conversation context; do not add a new viewer type unless a current component already supports it.

In `packages/components/src/components/bot/bot-message-body.tsx`:
- Keep existing `images`/`files` rendering; add an optional `cardAttachments?: readonly BotInboxAttachment[]` prop or render them separately in the card component (prefer rendering card attachments in `bot-action-bar.tsx` so the action card owns its evidence).
- In `packages/components/src/components/bot/bot-action-bar.tsx`, render `BotAttachmentList` below the card summary/details and above/below the actions row according to the card layout; ensure cards without text still have a body and `hasBotBubbleBody` visibility stays correct (`bot-session.ts` rule: cards render independently; attachments without captions count as body for CLI watchdog).
- Add `packages/components/tests/bot-attachment-list.test.tsx` covering: labels, safe link click handler, image/file chip rendering, no unsafe URL opened, empty list renders nothing.
- Update `packages/components/src/components/bot/AGENTS.md`: attachment refs on cards use `BotInboxAttachment`; resolve via session payloads; never render raw paths; reuse existing attachment renderers.

**Verify**: `pnpm --filter @lody/components typecheck && pnpm --filter @lody/components test -- tests/bot-attachment-list.test.tsx` → exit 0, tests pass.

### Step 5: Final gates

**Verify**:
`pnpm --filter @lody/shared test -- tests/bot-inbox.test.ts && pnpm --filter lody test -- src/bot/bot-inbox-service.test.ts src/mcp/daemon-session-tools.test.ts && pnpm --filter @lody/components test -- tests/bot-attachment-list.test.tsx && pnpm --filter @lody/shared typecheck && pnpm --filter lody typecheck && pnpm --filter @lody/components typecheck && pnpm lint` → exit 0.

## Test plan

- Shared: attachment ref normalization (accepted schemes/refs, duplicate collapse, max 8, invalid entries rejected for input, tolerated for old persisted rows).
- CLI: inbox service resolve/reject/replace/clear; message card attachment persistence and whole-message rollback on unresolved attachment.
- Components: attachment list renders labels/links/chips; safe link path; empty state.
- Pattern: `packages/shared/tests/bot-inbox.test.ts`; CLI `bot-inbox-service.test.ts`; components existing image/file group tests or `packages/views/test/views.test.tsx`.

## Done criteria

- [ ] `BotInboxAttachment` normalizer validates session refs and safe http(s) URLs, never raw paths
- [ ] `lody_bot_inbox` and `lody_bot_send_message` card input accept and resolve attachments before writing; unresolved refs reject the card/message
- [ ] Card attachments persist in `BotInboxCardDoc.attachments`; message bubble attachments remain on `bot_message.images/files`
- [ ] `BotAttachmentList` renders safe card attachments and is covered by tests
- [ ] Focused shared/CLI/components tests + all three typechecks + `pnpm lint` exit 0
- [ ] No out-of-scope files changed; `plans/README.md` updated

## STOP conditions

Stop and report back if:

- `resolveOrPrepareSessionAttachments` cannot resolve a workspace file into a session-ref form usable by the UI without embedding bytes or machine paths in the card; report the actual resolved shape.
- `SessionImagePayload`/`SessionFilePayload` cannot be reconstructed from `image:<id>`/`file:<id>` on the renderer without a new lookup API; do not invent a fake path or embed a base64 blob in the Flock doc.
- Safe external URL validation does not already exist in shared code for this shape; report the existing helper to reuse rather than writing a second URL validator.
- A collab request or inline question path unexpectedly depends on card attachments in this plan's scope; stop and defer to Plan 005/007 instead of touching those files.

## Maintenance notes

- Plan 006 renders `BotAttachmentList` in the Inbox detail; Plan 007 renders it in the unified chat card and adds attachments to collab/question producers. Keep the component prop contract stable.
- `BotInboxAttachment.ref` is a reference, not a storage location. If a new attachment transport is added (e.g. artifact URLs), extend normalization and resolution in this file and its CLI resolver together.
- Card attachment updates replace the list; the card title/summary update never silently inherits old attachments unless the caller leaves `attachments` omitted.