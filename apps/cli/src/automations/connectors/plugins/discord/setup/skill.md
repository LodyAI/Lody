# Discord Bot Setup Guide

Use `lody_bot_connector` to inspect live connection state and emit Discord's preset setup cards. Never ask the user to paste a Bot Token into chat or a GenUI `<Input>`.

## Step Order

Call `lody_bot_connector({ action: "inspect", pluginId: "discord" })` first and resume from the user's actual stage:

1. **No connection yet (`state: "not_configured"`) -> `stepId: "portal"`**
   - Call `lody_bot_connector({ action: "present_setup_step", pluginId: "discord", stepId: "portal" })`.
   - The card opens the Discord Developer Portal, walks through creating the Application + Bot + copying the Bot Token, and provides a button (`lody.openConnectorSetup`) that opens Lody's secure native credential dialog.
   - Wait for the native dialog completion receipt (`connectionId`, `remoteBotId`, `remoteBotName`).

2. **Connected (`connectionId` exists) & not yet paired (`boundIdentityCount === 0`) -> `stepId: "invite"`**
   - Call `lody_bot_connector({ action: "present_setup_step", pluginId: "discord", stepId: "invite", connectionId })`.
   - The card reads `remoteBotId` automatically to build a 1-click OAuth2 invite URL with customizable channel/thread permissions, and includes a button to open the native pairing dialog (`mode: "pairing"`).
   - Once the user adds the Bot to a server (or DMs it), they DM the Bot to get a 6-digit pairing code and approve it in the native pairing sheet.

3. **Connected & paired (`boundIdentityCount > 0`) -> `stepId: "policy"`**
   - Call `lody_bot_connector({ action: "present_setup_step", pluginId: "discord", stepId: "policy", connectionId })`.
   - Lets the user toggle DM / `@mention` in channels, choose thread isolation (`per_thread` default on Discord, `per_chat`, or `per_user`), and select discovered channels (`knownGroups`) for the allowlist.
   - When the user clicks **Apply Channel Policy** in the card, call `lody_bot_connector({ action: "update_channel_policy", connectionId, channel })` with the selected non-secret settings.

## Troubleshooting Common Discord Errors

- **`4004 Authentication failed` / HTTP `401`**: Bot Token is invalid, revoked, or copied with extra whitespace. Have the user re-open the secure credential sheet (`lody.openConnectorSetup({ pluginId: "discord", mode: "credentials", connectionId })`) and paste a freshly reset token from **Bot -> Reset Token**.
- **`4014 Disallowed intent(s)`**: `enableMessageContentIntent` is turned on in Lody, but **Message Content Intent** is still disabled in Discord Developer Portal (**Bot -> Privileged Gateway Intents**). Either enable the toggle in Discord Portal or turn `enableMessageContentIntent` off in Lody's credentials sheet (`@mention` and DM still work without it).
- **Bot is online but does not see `@mention` in a channel**: Check that the Bot was invited with `View Channels`, `Send Messages`, `Send Messages in Threads`, and `Read Message History`, and has role access to private channels. If the user is not the paired owner, that channel (or its parent channel for threads) must be in `allowedGroupIds`.
- **Media upload fails (`403` / `413`)**: `403` means missing `Attach Files` / `Embed Links` permission in that channel; `413` means the attachment exceeds Discord's 10 MiB standard bot upload cap.

## When to Use Custom GenUI

Author a custom `genui` block only for non-standard questions outside the preset steps (e.g., comparing `per_thread` vs `per_chat` vs `per_user` isolation for a team server, or walking through a specific Discord role/permission override matrix). Always keep credential entry and pairing confirmation on `lody.openConnectorSetup`.
