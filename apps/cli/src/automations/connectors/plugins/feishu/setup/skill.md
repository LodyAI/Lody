# Feishu / Lark Bot Setup Guide

Use `lody_bot_connector` to inspect live connection state and emit Feishu's preset setup cards. Never ask the user to paste an App Secret into chat or a GenUI `<Input>`.

## Step Order

Call `lody_bot_connector({ action: "inspect", pluginId: "feishu" })` first and resume from the user's actual stage:

1. **No connection yet (`state: "not_configured"`) -> `stepId: "portal"`**
   - Call `lody_bot_connector({ action: "present_setup_step", pluginId: "feishu", stepId: "portal" })`.
   - The card switches between Feishu (`open.feishu.cn`) and Lark (`open.larksuite.com`), provides one-click copy for required permission scopes (`im:message.p2p_msg:readonly`, `im:message.group_at_msg:readonly`, `im:message:readonly`, `im:message:send_as_bot`, `im:message.reactions:write_only`, `im:resource`) and events (`im.message.receive_v1`, `card.action.trigger`), reminds the user to enable **Long Connection (长连接)** and publish an app version, and opens Lody's secure credential dialog via `lody.openConnectorSetup`.

2. **Connected (`connectionId` exists) & not yet paired (`boundIdentityCount === 0`) -> `stepId: "pairing"`**
   - Call `lody_bot_connector({ action: "present_setup_step", pluginId: "feishu", stepId: "pairing", connectionId })`.
   - Guides the user to DM the Feishu Bot to get a 6-digit pairing code and approve it in Lody's native pairing sheet (`mode: "pairing"`).

3. **Connected & paired (`boundIdentityCount > 0`) -> `stepId: "policy"`**
   - Call `lody_bot_connector({ action: "present_setup_step", pluginId: "feishu", stepId: "policy", connectionId })`.
   - Lets the user toggle DM / group `@mention`, choose group scope (`per_chat`, `per_thread`, or `per_user`), and select discovered groups (`knownGroups`) for the allowlist.
   - When the user clicks **Apply Channel Policy**, call `lody_bot_connector({ action: "update_channel_policy", connectionId, channel })`.

## Troubleshooting Common Feishu / Lark Errors

- **Invalid credentials / domain mismatch**: Confirm the selected region (`feishu` for China `open.feishu.cn` vs `lark` for International `open.larksuite.com`) matches where the app was created. Have the user update credentials in `lody.openConnectorSetup({ pluginId: "feishu", mode: "credentials", connectionId })`.
- **Bot is connected in Lody but does not receive DMs**:
  1. In Feishu Open Platform -> **Event & Callbacks -> Event Configuration**, subscription mode must be **Receive events through persistent connection (使用长连接接收事件)**, NOT Webhook. Note that Feishu only allows saving Long Connection after Lody has connected once.
  2. Event `im.message.receive_v1` must be subscribed.
  3. **Version Management & Release**: a published version containing the Bot capability, permissions, and event subscription is required.
- **Interactive card buttons do not respond**: Subscribe to **Card action callback** (`card.action.trigger`) under **Event & Callbacks -> Callbacks** using persistent connection mode, then publish a new version.
- **Image/file upload or download fails (`permission_denied`)**: Grant `im:resource` (Read and upload images/files) and publish a new app version.

## When to Use Custom GenUI

Author a custom `genui` block only for non-standard questions outside the preset steps (e.g., Feishu vs Lark domain comparison, interactive checklist for enterprise approval / version publishing, or diagnosing a specific API error code). Always keep App Secret entry and pairing confirmation on `lody.openConnectorSetup`.
