# Bot group chats and Channel view

Status: draft
Translation: pending

## Scenario

An owner creates a Bot for release coordination and wants to bring teammates into a shared conversation with that Bot without spinning up a separate "Team Bot" kernel or giving everyone the owner's private `activeSessionId`. At the same time, unrelated topics inside the same group should run in isolated threads so concurrent tasks do not mix.

This spec covers **one Bot plus multiple workspace members** per group chat, with both **Normal (`bubbles`)** and **Channel (`rows`)** sidebar views. Existing `Team Bots` (`kind: 'specialist' && visibility: 'workspace'`) remain unchanged and coexist with group chats.

## Data model and ownership

Each group chat is represented as a lightweight Bot chat record (`BotChatDoc`) stored in a lazy Flock stream under the workspace (distinct from `SessionBotMarker.contextKind: 'channel'`, which remains reserved for external IM connectors such as Feishu):

- `chatId`: stable identifier for the chat room.
- `botId`: the single owning Bot for this chat (`1 Bot + N members` in v1; multi-Bot rooms are deferred).
- `sessionId`: the backing Lody Session where turns and thread replies live.
- `mainChatOf`: set to `botId` only for the Bot's owner main chat; omitted/null for created group chats and channels.
- `memberUserIds`: explicit list of authorized workspace member user IDs.
- `title`: optional user-set title (max 80 chars); blank falls back deterministically.
- `createdBy`: user ID of the chat creator.
- `createdAt`, `updatedAt`, `latestMessagePreview`.

Per-user state (`pinnedChatIds`, `lastOpenChatIdByWorkspace`, `chatLayout: 'bubbles' | 'rows'`, `channelViewIntroSeen`) stays user-scoped so switching layout or pinning never mutates another member's sidebar. Unread state tracks both attention (`unseenAskChatIds`) and ordinary unread (`isUnread`), with attention taking priority.

`WorkspaceBot.activeSessionId` continues to point to the owner's 1:1 main chat. Group chats do not overwrite it and do not widen `WorkspaceBot` visibility rules.

## Access and permission guarantees

- **Owner-only creation in v1**: only the Bot owner (`bot.ownerUserId === callerUserId`) can create a group chat/channel for that Bot.
- **Membership-gated access**: reading, sending, opening threads, or adding members requires the caller to be in `memberUserIds` (or be the Bot owner for `mainChatOf`). Archived or unverified Bots fail closed for every chat entry point.
- **No privilege escalation**: executing a turn initiated by a non-owner inside a group chat runs on the Bot owner's existing `machineId` daemon under `MEMBER_BOT_TOOLS`, never granting owner settings, conversation reset, or extra machine/resource permissions. Owner-initiated turns keep owner scope.
- **No silent removal of others in v1**: `addMember` requires the target user to be an active workspace member with access to the workspace. Removing *another* member is deferred; `leave` operates only on the caller's own membership.
- **Unchanged Team Bots**: existing `isSharedTeamBot` / `isSharedTeamBotThread` behavior stays intact while group chats roll out side by side.

## Navigation and interaction contract

Users switch freely between two sidebar views from the Chats overflow menu (one product, two layouts):

- **Normal view (`bubbles`, default)**: flat list grouped into `Pinned` -> `Your Bots` -> `Team's Bots`. Solo non-main chats are hidden. Creating a chat uses an inline `To:` picker enforcing one Bot plus people; if an exact `(botId, otherMemberUserIds)` chat already exists, the UI opens it instead of creating a duplicate.
- **Channel view (`rows`)**: top list shows one row per Bot (aggregating unread and attention dots across all of that Bot's chats). Selecting a Bot reveals `Main chat` plus a `Channels` section (with `+` create modal) and folded thread rows underneath each channel. When a channel has more than 5 threads, show the 4 most recent plus the currently open thread and a `Show N more` toggle. First opt-in shows a concise intro modal and sets `channelViewIntroSeen`.

Naming, unread, and menu rules:

- **Naming fallback**: `mainChatOf` renders `"Main chat"`; non-empty `title` wins; otherwise join other member display names; if none remain, fall back to the first-message summary or `"Untitled channel"`.
- **Unread dot**: attention dot overrides ordinary unread dot. Desktop hides the dot on row hover when the `⋯` menu appears; mobile keeps both visible. Opening and leaving a chat marks it read.
- **Context menu order**: `Pin to top` -> `Rename` (non-main only) -> `Mark as read` (when unread) -> `Copy link` -> `Chat/Channel settings` -> `Bot settings` -> `Leave` / `Delete`.
- **Threads**: reuse Lody's existing `bot-threads.ts` (`turn:` / `bubble:` anchors and `threadRoots` scalar), forwarding `showSenderIdentity` and `botMentionScope` into `BotThreadPanel` so multi-member attribution and `@bot` mentions work inside threads.

## Leave and delete semantics

- **Main chat, owner/creator**: cannot leave (menu item hidden).
- **Main chat, non-owner**: leaving removes the chat/Bot from the caller's sidebar; re-adding rejoins it.
- **Group chat / channel, other members remain**: leaving removes only the caller's `memberUserId` (`deleteChat: false`); remaining members can add them back.
- **Group chat / channel, caller is the last member**: confirmation switches to `"Delete <name>?"` and leaving deletes the chat record (`deleteChat: true`).

If an open chat is deleted or loses access after sync, the client redirects cleanly to the Bot directory/landing route instead of keeping a stale composer.

## Out of scope and open questions

Deferred from v1:

- Multiple Bots inside one chat (`botIds[]` and cross-`machineId` `@bot` routing plus `bot_message.botId` attribution).
- Removing other members / admin roles / per-channel notification mute.
- Migrating or merging existing `Team Bots` into group chats.
- Auto-naming channels via LLM after the first message (v1 falls back to a deterministic preview or `"Untitled channel"`).

## Decisions resolved

1. **Flock stream placement**: dedicated workspace-wide lazy Flock **`{workspaceId}:bc`** (matching `{workspaceId}:br` and `{workspaceId}:ba` in [loro-streams-user-space.md](../.agents/docs/loro-streams-user-space.md)), keeping owner-private operational state inside `{workspaceId}:bot:{botKey}` isolated from multi-member room listings.
2. **Rename permission**: **Bot owner or chat creator only** in v1.
3. **Add-member transcript notice**: **emit a quiet system notice** (e.g. `Alice added Bob`) when adding a member.

## Evidence

- Lody reusable primitives inspected: [`bot-threads.ts`](../packages/shared/src/bot-threads.ts), [`bot-thread-model.ts`](../packages/components/src/components/bot/bot-thread-model.ts), [`bot-thread-panel.tsx`](../packages/components/src/components/bot/bot-thread-panel.tsx), [`bot-chat-surface.tsx`](../packages/components/src/components/bot/bot-chat-surface.tsx), [`mention-bot-source.ts`](../packages/components/src/components/mentions/mention-bot-source.ts), [`workspace-bot.ts`](../packages/shared/src/workspace-bot.ts), [`bot-tools-policy.ts`](../apps/cli/src/bot/bot-tools-policy.ts).
- Existing coexisting spec: [`bot-workspace-collaboration.md`](bot-workspace-collaboration.md).
- Reference UX inspected from Devin UI bundle export (`ChatsPage-e1UYR6wb.js`, `BotsLayout-DZJ_9Hng.js`, `app-initial-QPpd35Bm.js`, `app-initial-m6hgAZBm.js`).
- No runtime implementation or tests for `BotChatDoc` exist yet.
