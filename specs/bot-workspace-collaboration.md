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
| Personal Primary Bot | Yes, with owner identity | Yes, processing requires owner consent | No |
| Private Team Bot | No | No | No |
| Shared Team Bot | Yes | Yes | Yes, including follow-ups |

- **Personal Primary Bot**. A member asks via `@` in their own conversation. The owner sees the requester and the request and can accept or decline. In this POC each approval covers one request. The Bot cannot retrieve data or act for the owner before consent. The answer or rejection returns to the original conversation. The requester cannot enter the owner's private chat.
- **Private Team Bot**. Only the owner can see or use it. Other members cannot discover it through listings, search, mention suggestions or tools, or invoke it by link or ID.
- **Shared Team Bot**. Members can open and continue their own conversations without individual owner approvals for ordinary chat. Sharing does not automatically grant access to other people's transcripts, settings management or additional resources. Returning to private blocks new work from others even through old entry points.

## How one Bot works

A Bot has its own identity, responsibilities, skills, tool connections (MCP), data access and delegation rights. Connectors determine where input comes from and triggers determine when work begins. Adding channels or handling concurrent work does not require another Bot. The system can handle unrelated conversations separately, return results to the requester or configured destination and surface decisions when needed.

Every entry point uses the same Bot memory without per-channel configuration. Contacting a Bot does not expand the requester's data access or action permissions.

- **Work Items** track where work came from, what was requested, progress and results. Work from every channel is queryable. Follow-ups can reference the original item. Unfinished work remains available in a fresh conversation without redelegation.
- **Long-term memory** is mounted on the Bot and holds stable knowledge, decisions and preferences. Equally authorized people asking through different entry points should receive consistent facts. Temporary conversations do not automatically become public.

## Minimum acceptance

Demonstrate the following with two members in one workspace and one shareable sample document.

1. **Request a personal assistant's help.** B can find A's Primary Bot but cannot open a direct chat. B sends two requests via `@`. A declines one and approves the other. B sees one rejection and one authorized answer without access to A's private chat.
2. **Toggle team sharing.** A creates a private Product Bot. B cannot discover or invoke it. After A shares it, B can ask and follow up directly. Once A withdraws sharing, B cannot send again even through an old link.
3. **Continue work across entry points.** Mount one release decision on the same Bot. Both chat and a scheduled or connector-triggered task can use it. The user can keep chatting during the task and later ask for its progress and result without ever selecting a Session.

One trigger and a read-only sample memory suffice for this demonstration. Standing grants, historical data migration, ownership transfer, automatic memory maintenance, offline delivery and rotation algorithms are deferred. Existing access controls still apply.

## Current evidence

[Identity and settings](../packages/shared/src/workspace-bot.ts) already distinguish Primary and Specialist Bot profiles. [Bot catalog lookup](../apps/cli/src/mcp/lody-mcp-server.ts) still filters by current user. The [trigger catalog](../packages/shared/src/bot-triggers.ts) includes schedules and GitHub. The acceptance scenarios are intended behavior and have not been exercised end to end. See the [design rationale](../.agents/notes/proposed/feature/2026-11-11-project-coordinator-mode.md).
