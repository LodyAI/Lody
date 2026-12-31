# Reply excerpts in terminal notifications

Status: implemented
Translation: current

[中文](2026-10-23-notification-reply-preview.zh.md)

## Abstract

Terminal notifications previously showed project, PR and task context without the
agent's result. They now append up to 200 Unicode code points of the completed
assistant turn's last nonempty reply visible to the user. Execution freezes the output entry ID
before releasing ownership, so a later turn cannot supply the excerpt. Mobile
excerpts cross the existing cloud/provider boundary; they are original reply text,
not redacted or model-generated summaries. Native display remains unverified.

## Ownership and trade-offs

This extends the [notification design](../architecture/2026-10-13-agent-native-attention.md)'s
presentation, including its earlier names-only mobile payload decision. The
execution fact carries an optional `assistantTurnId`; it changes no eligibility,
recipient, delivery identity, cancellation or lifecycle behavior. MessageHandler
reads that exact entry after release alongside the existing bounded origin reads.
Missing or unreadable output preserves the old context. Reading the latest reply
would race with successor work; using an original input would select stale output
for an automatic summary. Neither is used.

`resolveNotificationPresentation` uses Session metadata to select the last nonempty
top-level assistant text for ordinary sessions. For Bots, both this selector and
the [Rust dispatcher](../../../../apps/cli-rs/crates/runtime/src/notifications.rs)
take only the body of an [explicit Bot message](2026-12-29-bot-visible-replies.md)
with a nonblank ID. Unknown non-null Bot markers also keep ordinary text private.
Both paths exclude thoughts, tools and child output, collapse whitespace and control
characters, and truncate with an ellipsis. The
optional `presentation.replyPreview` allows 400 UTF-16 units for 200 Unicode code
points. Shared formatting appends it on a new line after existing context, or uses
it alone when context is absent. Permission/question/attention notifications ignore
the field. No extra model call, metadata payload, transcript scan or retry is added.

The interactive Bot protocol asks for a brief private text status when no bubble
is needed. This avoids requesting an empty final response, which Sorbet can reject.
Forwarding that status as a preview would disclose hidden output. An absent preview
alone cannot silence a notification because a card or attachment can require action.
The queue receipt identifies a watchdog wake across restarts. For an unmixed,
successful wake, completion reads the exact assistant entry frozen before release.
It shares `hasBotBubbleBody` with the renderer and checks cards and notices separately.
Only a confirmed private reply suppresses both the alert and new unread. Late ACP
chunks check the original input's receipt in the serialized activity write.

The latest control projection and optional cloud DTO carry the same preview.
Deploy accepting cloud consumers before the new producer; no fallback is added.
Local composition retains zero cloud requests. Reply text can itself contain paths
or code; this change does not claim content redaction. A native Effect migration
is outside this presentation change: it uses the existing backend read and delivery
owners without changing cancellation, handoff or failure recovery.

## Evidence and limits

The shared notification suite covers text selection, Unicode bounds, bilingual
formatting, request exclusion and empty fallback. CLI suites cover exact completed
entry selection with a newer reply present, missing/unreadable output, and frozen
execution identity. The queue-to-completion test also covers mixed input, copied
prompts, failures and interrupted work. Native OS truncation, device delivery and clicks require device
validation; this change is not a deployment.
