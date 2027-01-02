# Mentions in edit-and-resend

Status: implemented
Translation: current

[中文](2026-09-28-edit-resend-mentions.zh.md)

## Abstract

Editing the last user message previously used a bare `Textarea`, so `@` mentions,
`$` skills, and `/` commands — which the composer already supports — silently did
nothing inside the editor, and any mention text that was already in the sent
message lost its chips and expansion on resend. The inline editor now hosts the
same `CombinedMentionTextarea` as the composer, fed by one shared
`useSessionMentionSource` hook that also drives the composer's source resolution.
The save path runs the identical before-send expansion
(`useMentionPromptExpansion`) so a resent message carries the same rewritten
text and transcript spans a fresh send would.

## Decision and evidence

Two facts made the second composer worth sharing rather than duplicating: the
`mentionSource` precedence (Code Collab provider → local project → GitHub repo)
was hand-built inside `SessionChatInputArea`, and the before-send rewrite list
in `mention-expansion.ts` is the single point where `$skill`, `@session`, and
`@role` tokens become machine-readable text. Reusing both keeps the editor's
`@` resolve set identical to the composer's — a divergence would let the editor
offer files the resend could never expand.

`useSessionMentionSource` (new, in `hooks/`) owns the provider-vs-local-vs-GitHub
derivation; the composer passes `value.includes('@')` to lazily enable the file
index, while the editor passes `true` because it opens with the previous text
already loaded and must resolve its tokens on first paint.

The mounted `UserMessageEditor` expands mentions with `useMentionPromptExpansion`
and reanchors spans after trimming the text. It passes `{ text, mentions, spans }`
to `handleEditLastUser` through the message row. Prompt Shortcuts use the same
`useWorkspaceFeature('shortcuts')` gate as the composer.

The editor supports quote chips even without a project mention source, so it
always renders the [Lexical editor](../architecture/2026-11-10-composer-lexical-editor.md).
CSS lets it grow up to 320px. Temporarily removing that limit to measure the
full text resets the scroll position on each edit.

The inline menu follows the caret with `menuAnchor="caret"`. It keeps
`menuMobileDocked={false}` because the dock assumes a composer above the
keyboard and can place the menu off screen in the middle of a conversation.

One shared-primitive fix surfaced by testing the new caller: `MentionInput`'s
menu-navigation keydown treated every `Enter` as a select — swallowing
Cmd/Ctrl+Enter (the owner's send/save) and Shift+Enter (a literal newline).
Both now bail before `preventDefault`, matching every other Enter modifier the
input already lets through.

## Edit availability correction (2026-10-06)

The mention-expansion wrapper accidentally supplied a callable `onEdit` to the
last user row even when the session owner omitted `onEditLastUser`. Unsupported
providers and other ineligible sessions therefore displayed an editor whose save
returned `false`. The stream now supplies the wrapper only when the owner supplies
the action, preserving the existing eligibility checks and mention expansion.
The first user message remains a deliberate exception to fork requirements: its
replacement uses `session/new`; later messages require an authoritative
`sessionFork` capability and a completed preceding assistant turn with an ACP ID.
This corrects callback propagation without changing edit-and-resend intent.

## Verification

The [editor tests](../../../../packages/components/tests/e2e/composer-submission-focus.spec.ts)
exercise the initial caret and scrolling during insertion, replacement, and paste.
The [menu test](../../../../packages/components/tests/e2e/composer-mention-placement.spec.ts)
checks focus and category selection in the `WithMentions` story.
