# Encrypted workspace settings

Parent settings/component rules apply. Edit `AGENTS.md`, not `CLAUDE.md`.

- Public facts and permission hints come from the native verified ledger. Main
  rechecks every action; the renderer never receives keys or arbitrary signing.
- Rotation always follows a person's action: replacing the key, or removing a member or
  revoking a device together with a key replacement. Keep installation/ACK continuation
  visible after the ledger flag clears. Failures retain old sends and local data; never clear queues.
  Every page that replaces the key uses `key-replacement.ts`, which keeps progress and
  failure per account and workspace, so leaving a page never re-enables the action.
- Encrypted workspaces are managed in ordinary Settings: the Encryption tab (devices,
  recovery, security code and change log, workspace key) and the Members tab (members,
  invitations, join requests). Each renders `E2eeWorkspaceConsole`, which owns one control
  reader while mounted (route rules apply). No other settings page opens management ports;
  General and Account only link there, through `openSettings` and its `encryptionSection`.
  Never add a second place to manage members. The only dialog over Settings is the question
  about a join request, which `E2eeJoinRequests` opens on any page of the workspace. It reads
  who waits for Home, the gear and the settings list; only Members reads the list itself,
  because it also needs the invitations and the seat price. Scope probes and late results by
  account/workspace; notify only the corresponding provider after verified refresh.
- Pure panel stories use synthetic states; the hook/wrapper own the real entry.
  [Decision](../../../../../../.agents/notes/implemented/architecture/2026-10-27-e2ee-manual-key-management.md).
- Machine sharing uses only the native read/update ports, scoped by account,
  workspace, machine and verified generation. Render native ownership hints;
  main rechecks authority. Retry an unknown result with its original requestId
  and change; only explicit retry after confirmed conflict creates a new intent.
  Signer revocation preserves accepted grants; review/re-sign is nonblocking and preserves the list.
  [Decision](../../../../../../.agents/notes/implemented/architecture/2026-10-28-e2ee-machine-sharing.md).

- Remote device pages retain the protected sharing panel without a local agent;
  this never enables general machine RPC or ordinary machine-sharing controls. Team management requires the current
  host's verified personal-device role and credential; replacement runtimes must
  qualify again before showing retained management controls.

- The recovery section backs up every workspace this device can open that is not backed up
  yet through the port's `setupWorkspaces` (desktop main's `setupRecoveryForWorkspaces`),
  which unlocks the vault once and reports each
  workspace separately; backing up this workspace alone uses `setupWorkspace`. One failed
  workspace never stops or rolls back the others.
  Only a committed, verified setup counts as done: pending, conflicting, unverified
  or missing results stay unfinished, and a saved but unverified workspace keeps its
  continue action.
  It shows this workspace first, then the ways to open the backup, marked as shared by
  all encrypted workspaces, then a summary of the others that expands to each name and
  status. Only a `verified` status reads as backed up. The account's own recovery device in
  the open workspace's verified ledger reads as unconfirmed, because a replacement made
  elsewhere may not cover this workspace; a missing local record alone never
  reads as not backed up. A `revoked` status reads as not backed up and leads to replacing
  the backup, which can never cover the workspace again.
  Keep at most one primary action in the section, and exactly one whenever this host has
  a next step to offer. Give every failure card one next step that does something,
  with diagnostics secondary.
  Authorizing this device always opens pairing, never the device list.
- The encrypted Home shows a device the person may not know and, below it, one more prompt:
  their own new device, someone who wants to join, a workspace this device cannot open, and
  last the setup card. Each takes the next as its child and holds it back until its own first
  answer. After 5 seconds (`E2eeFirstAnswers`) a read without an
  answer counts as unknown and hides nothing. The setup card reads every row from
  the host, never from what was clicked. An embedded landing shows only the offer to run
  agents.
- `RecoveryVaultSection` runs over `RecoveryPort` (`recovery-port.ts`) in Settings, on
  `/recovery` and on the page for a workspace that cannot be opened. The last one passes
  `restoreOnly`: restoring leads in every state, including an unreadable plan, with no backup
  setup, replacement or other workspaces' backups. When no way this device supports opens
  the backup, it says so and names another device instead of showing nothing.
  `E2eeRecoverySetup` runs over the same port after creating a workspace and from
  Home's setup card. Both create vaults and back up workspaces through
  `create-recovery-vault.ts` and `back-up-workspace.ts`. The setup step counts a replacement as done only when the host names
  its workspace in `proven`. Browser-shaped
  hosts supply a port via `E2eeRecoveryHostContext`; desktop wraps main in
  `recovery-desktop-port.ts`. Never call IPC directly. The port returns outcomes only:
  the host owns unlocks, file pickers, passkey ceremonies and Argon2id password derivation.
  First-time vault creation recommends Passkey when supported, falling back to Password;
  when both Passkey and Password are active, nudge removing the password wrap. Creating
  with a passkey from This workspace passes that workspace to `createWithPasskey`; a host
  that returns `backup` set it up from the vault it just opened, so the person sees two
  passkey prompts instead of three, and the section skips its own setup. Web, mobile and
  desktop main all do this; a `Failed` backup leaves This workspace to back up. The
  naming dialog in Settings and the setup step say how many passkey confirmations follow
  before any system sheet appears.
  If macOS reports that local passkey creation is not configured, keep the target workspace
  when offering a password, a file or a phone. Only open the nearby-device picker on request.
  Dismissing a system prompt must not trigger another.
- A host that cannot create, check or replace a recovery file sets that operation to
  null, and the section hides the action rather than offering one that dead-ends. A
  replacement such a host cannot continue is shown as one to finish on the device that
  started it, while restoring stays available. Restoring leads when no workspace is open
  and something can be restored. A passkey removal that settled keeps its outcome even when the host cannot read
  the list again; the section then drops the stale list instead of reporting a failure. A host-owned `Section` is accepted only
  while hosts move to the port. A host with neither, or with the renderer recovery switch
  off, composes no section: the page says recovery is unavailable on this device
  and offers no recovery shortcut. The section shows loading until
  its first plan answers; a host's `e2ee_recovery_disabled` refusal shows recovery as
  off without actions. The switch never enables main's vault.

- Restore progress is observational: show each adopted result while peers wait, keep
  partial key recovery distinct, and key rows by workspace id because names repeat.
  Scope observers and final results to the originating account, port and operation;
  leaving the section detaches observation, never cancels the producer or its journal.
- After a restore, the lost-access page offers “See who can help” only when the backup does
  not cover this workspace; before one, “None of these” leads there. Deleting is behind it,
  for an Owner only. Nobody can leave an encrypted workspace: members ask an owner or admin
  to remove them and invite them again.
  A `Pending`, `Unconfirmed` or failed row is checked or retried instead. A partial key
  restore of this workspace still opens it, marked partial.
- Settings > Account shows its recovery row only in encrypted workspaces and opens the
  recovery section of the Encryption tab. The desktop `/recovery` page (`RecoveryAccountPage`
  in `recovery-host.tsx`) still works directly without an encrypted workspace.
