# Workspace Bot collaboration POC

Status: draft
Translation: current

[中文](bot-workspace-collaboration.zh.md)

## What we want to learn

A designer wants to confirm release plans with a product manager's personal assistant. Support wants to ask the shared Product Bot directly. Both people should know whom to contact, whose consent they need and where to find the result. Even when automated work arrives at the same time, nobody needs to select or manage background conversations.

This POC tests two questions. Can members distinguish **asking a person through their assistant** from **using a shared Bot directly**? Can the same Bot recall decisions and track commitments across entry points?

## Two kinds of Bot and three ways to interact

Each member has exactly one personal Primary Bot per workspace and may create multiple Team Bots. A Team Bot keeps its identity when switching between private and shared. Owners can always chat directly with their own Bots.

| Other members' perspective | Discover | Request via `@` | Chat directly |
| --- | --- | --- | --- |
| Personal Primary Bot | Yes, with owner identity | Yes, processing requires owner consent | Through requests, each confirmed by the owner |
| Private Team Bot | No | No | No |
| Shared Team Bot | Yes | Yes | Yes, including follow-ups |

- **Personal Primary Bot**. A member asks via `@` anywhere in a message to their own assistant, or in the conversation page they share with that colleague. The owner sees the requester and the request and can accept or decline. In this POC each approval covers one request. The Bot cannot retrieve data or act for the owner before consent. The answer or rejection returns to the requester, and both people see the same exchange from their own side. The requester cannot enter the owner's private chat.
- **Private Team Bot**. Only the owner can see or use it. Other members cannot discover it through listings, search, mention suggestions or tools, or invoke it by link or ID.
- **Shared Team Bot**. Members share a single conversation thread with the Bot without individual owner approvals for ordinary chat. Sharing does not grant settings management, conversation resets, or additional machine/resource permissions. Returning to private blocks new work from others even through old entry points.

### The conversation with a colleague

The page reads like a chat, but every message is one request waiting for a person. A waiting message says so and can be withdrawn; it never looks as if someone is typing. A follow-up may carry the earlier messages of this conversation to the approved run, and the owner sees how many before allowing it.

- The sender chooses between notifying, asking for help and leaving the message to their own assistant, and sees who receives the text before sending.
- Text arrives in full. Files and images can be opened before the owner decides, and a run never starts without one of them unnoticed.
- The owner can decide from any computer or the Web. The run stays on the machine that hosts the Bot. While that machine is offline the request keeps waiting, and nothing is approved later on the owner's behalf.
- Before their assistant starts, the owner can add a note that only the assistant sees, or answer the request personally. The note shapes that one reply and grants nothing more. With a note, reviewing the draft first is the suggested choice, because a generated reply could repeat it.
- A reply written by hand is signed by the person; a generated one by their assistant. The requester never learns that a private draft exists.
- Both people keep the finished exchange after the shared copy expires.

## How one Bot works

A Bot has its own identity, responsibilities, skills, tool connections (MCP), data access and delegation rights. Connectors determine where input comes from and triggers determine when work begins. Adding channels or handling concurrent work does not require another Bot. The system can handle unrelated conversations separately, return results to the requester or configured destination and surface decisions when needed.

Every entry point uses the same Bot memory without per-channel configuration. Contacting a Bot does not expand the requester's data access or action permissions.

- **Work Items** track where work came from, what was requested, progress and results. Work from every channel is queryable. Follow-ups can reference the original item. Unfinished work remains available in a fresh conversation without redelegation.
- **Long-term memory** is mounted on the Bot and holds stable knowledge, decisions and preferences. Equally authorized people asking through different entry points should receive consistent facts. Temporary conversations do not automatically become public.

## Minimum acceptance

Demonstrate the following with two members in one workspace and one shareable sample document.

1. **Request a personal assistant's help.** B can find A's Primary Bot and open the shared conversation, but not A's private chat. B sends two requests via `@`. A declines one and approves the other. B sees one rejection and one authorized answer without access to A's private chat.
2. **Toggle team sharing.** A creates a private Product Bot. B cannot discover or invoke it. After A shares it, B can ask and follow up directly. Once A withdraws sharing, B cannot send again even through an old link.
3. **Continue work across entry points.** Mount one release decision on the same Bot. Both chat and a scheduled or connector-triggered task can use it. The user can keep chatting during the task and later ask for its progress and result without ever selecting a Session.

One trigger and a read-only sample memory suffice for this demonstration. Standing grants, historical data migration, ownership transfer, automatic memory maintenance, offline delivery and rotation algorithms are deferred. Existing access controls still apply.

## Current evidence

[Identity and settings](../packages/shared/src/workspace-bot.ts) already distinguish Primary and Specialist Bot profiles. The [colleague conversation](../packages/components/src/components/bot/colleague-bot-chat.tsx) and [request handling](../apps/cli/src/bot/bot-collab-request-service.ts) implement the request rules above; encrypted workspaces do not carry attachments or long text yet. The [trigger catalog](../packages/shared/src/bot-triggers.ts) includes schedules and GitHub. The acceptance scenarios have not been exercised end to end with two members. See the [design rationale](../.agents/notes/proposed/feature/2026-11-11-project-coordinator-mode.md).
