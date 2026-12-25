# Fork as text travels as a marked file attachment

Status: implemented
Translation: current

[中文](2026-12-22-fork-as-text-attachment.zh.md)

## Abstract

Continuing a conversation with another Agent, project or machine meant copying its
Markdown by hand. Fork as text attaches that history to a new conversation as an
ordinary file whose MIME type marks it, and each daemon expands the file into prompt
text. No message block type or machine capability was added, so older daemons degrade
to a readable Markdown file. The cost is that both daemons keep the marker, wording
and size limit identical by hand.

## Decision

- `packages/shared/src/forked-conversation.ts` owns the marker
  `text/vnd.lody.forked-conversation+markdown`, the prompt text, the inline limit and
  the replay reference. `apps/cli-rs/crates/runtime/src/loro_prompt_blocks.rs` and
  `agent_switch_handover.rs` render the same values.
- The marker sits in the signed input block. The source name, id and token count sit in
  `inputConfig.forkContext`, which is unsigned and display only. The transcript names a
  source only when the marked file is also present; execution reads the file alone.
- Message text is never trimmed, so an export can exceed any budget. Files up to
  600,000 bytes are inlined; larger or non-UTF-8 files stay a link.
- Cross-agent and failed-resume replays are bounded and skip files. For a marked file
  they add one line with its location instead of its content.

## Alternatives

- **A new block type with a capability gate.** Input schemas are strict, so an older
  daemon would reject the whole message, and every attachment transport (local path,
  relay, encrypted) would need a second implementation.
- **History in the message text.** Titles, search, edit-and-resend and previews all
  read that text; tens of thousands of tokens would drown the user's own words.
- **Replaying the source as rows.** The new Agent would appear to have done the work,
  and rows would carry another conversation's turn identities, diffs and permissions.
- **Paseo's fixed character cap dropping the oldest turns.** The beginning usually
  holds the task, so the export reduces tool output first and warns instead.

## Consequences

- Changing the marker or the text requires both daemons and shared together.
- Native mobile clients show the first message with an ordinary file; they neither
  start such a fork nor name the source yet.
- Sharing the new conversation shares the earlier history with it.

## Verification

`packages/shared/tests/forked-conversation.test.ts`,
`apps/cli/tests/message-handler-image-upload.test.ts`,
`apps/cli/src/lib/replay-prompt-builder.test.ts`,
`packages/components/tests/forked-conversation.test.ts` and the Rust module tests pin
the marker, prompt text, replay line and draft. No real provider run was made with a
history near the inline limit.
