---
name: lody-connectors
description: Guide Bot owners step-by-step through connecting and troubleshooting Bot connectors (such as Feishu, Discord, and GitHub) using each connector plugin's preset GenUI cards, native credential/pairing sheets, and plugin-specific guides.
---

# Connector Setup & Troubleshooting

Use `lody_bot_connector` together with each connector plugin's bundled guide and preset GenUI step cards to walk the Bot owner through setup in conversation.

## Core Principles

1. **Inspect live state first**: Call `lody_bot_connector({ action: "inspect", pluginId, botId? })` to check whether a connection or auth grant already exists (`state` / `authStatus`), `lastError`, `suggestedRepos`, `triggers`, `boundIdentityCount`, `pendingPairings`, `knownGroups`, and available preset `steps`. Pass `botId` when configuring a connector on another owned Bot on this machine (for example a newly created Specialist Bot from `lody_bot_manage`). Resume from the user's current stage rather than repeating finished steps.
2. **Load the plugin guide on demand**: Read the generated catalog and target plugin guide from this skill bundle:
   - `skill://lody-connectors/references/catalog.json` (generated from registered connector plugins and their preset steps)
   - `skill://lody-connectors/references/<pluginId>/skill.md` (for example `skill://lody-connectors/references/discord/skill.md`, `skill://lody-connectors/references/feishu/skill.md`, or `skill://lody-connectors/references/github/skill.md`)
3. **Prefer preset GenUI step cards**: Call `lody_bot_connector({ action: "present_setup_step", pluginId, stepId, connectionId, botId?, markdown })` to emit the plugin's verified `.genui` card with live non-secret context (`remoteBotId`, `state`, `authStatus`, `suggestedRepos`, `lastError`, `channel`, `knownGroups`, and optional `targetBotId`) injected automatically.
4. **Never collect secrets in chat or GenUI**: Never ask the user to paste a Bot Token, App Secret, or Personal Access Token into chat or a GenUI `<Input>`. For channel plugins, credential entry and 6-digit pairing approval always go through the trusted native dialog triggered by `lody.openConnectorSetup({ pluginId, mode, connectionId, botId? })` (`mode`: `"credentials"` | `"pairing"` | `"manage"`). For trigger plugins (such as GitHub), once the user confirms settings on the trigger card, call `lody_bot_trigger({ action: "propose", ... })` so nothing runs until confirmed.
5. **Apply non-secret channel policy directly when confirmed**: When the user clicks **Apply Channel Policy** on a channel policy card (or confirms DM / `@mention` / thread scope / allowed groups), call `lody_bot_connector({ action: "update_channel_policy", connectionId, botId?, channel })`.
6. **Use custom GenUI only for special cases**: If the user hits an unusual error, needs a custom permission/scope explanation, or wants to compare routing or trigger options outside the preset cards, load `skill://genui/SKILL.md` and emit a read-only / diagnostic ````genui```` block alongside concise Markdown. Keep any credential or pairing button pointed at `lody.openConnectorSetup`.
