# When a Bot sends a reply

Status: implemented
Translation: current

[中文](2026-12-29-bot-visible-replies.zh.md)

## Abstract

The Bot hid ordinary assistant text in chat but exposed it in notification previews and external conversations. A child finishing a turn could also prompt an update before the requested work was ready. Only explicit Bot messages supply reply content. The model decides when a result warrants a message, so fewer interruptions and timely delivery still need evaluation with real conversations.

## Decision

[Ludamn's account of Claude Project](https://x.com/ludamn513/status/2137524128374784121) is a community reconstruction. Its useful distinction here is between receiving a result, addressing a person and notifying them. In synthetic turns on `85761a0ce6`, ordinary text alone reached both a notification excerpt and a simulated Feishu DM despite being invisible in Bot chat. With both kinds of text, chat and Feishu showed the explicit message while the preview showed the hidden text.

The [chat view](../../../../packages/components/src/components/bot/bot-stream-model.ts), [notification excerpt](2026-10-23-notification-reply-preview.md) and [connector](../../../../apps/cli/src/automations/connectors/dispatch.ts) now select content from `bot_message`. A tool name cannot establish that work started or that a follow-up will arrive. Skipping an empty background reply requires no extra tool. A direct channel turn without a reply leaves a blocked work item. Missing trigger output is a read failure, distinct from a successful silent turn. System errors, permission requests, notification eligibility and private colleague drafts have separate owners.

## Reporting guidance approved on 2026-12-29

- [Bot chat](../../../../apps/cli/src/bot/bot-system-prompt.md) answers direct questions and reserves unsolicited messages for a requested result or milestone, a necessary decision or an unresolved blocker.
- [External chat](../../../../apps/cli/src/bot/bot-channel-system-prompt.md) adds one short acknowledgment when longer work begins because the recipient cannot see the desktop dispatch record.
- [Triggers](../../../../apps/cli/src/bot/bot-trigger-system-prompt.md) deliver the requested digest or alert when the owner's condition matches and otherwise stay quiet.

An open PR satisfies “send me the PR link” even with CI pending. “Send the link when CI passes and leave it unmerged” needs a worker or a registered [wait](../../../../apps/cli/src/automations/README.md) to follow up. Parallel waits need distinct keys because registrations in the same slot replace one another. An idle child or a board column cannot establish either condition.

## Evidence and limits

[Notification](../../../../apps/cli/tests/message-handler-terminal-cleanup.test.ts), [channel](../../../../apps/cli/src/automations/connectors/feishu-channel-service.test.ts) and [trigger](../../../../apps/cli/src/automations/connectors/connectors.test.ts) tests exercise stored turns and simulated delivery. They cannot establish model compliance or device delivery. [Open questions](../../proposed/feature/2026-11-11-project-coordinator-mode.md#evaluating-workspace-bot-replies) remain about parallel work and missing direct answers.
