# E2EE UI

Parent instructions apply. `CLAUDE.md` is a symlink; edit `AGENTS.md` only.

## Status prototypes

These rules cover `e2ee-status.tsx` and its stories. The other files here are product components.

- Components are presentational: callers supply states, affected scope and action
  callbacks. Never infer authorization, key possession or global failure policy
  from a click or a single failed item.
- Keep examples synthetic and isolated in Storybook. Do not add production entry
  points for them or connect cryptographic, authorization or recovery services to them.
- Recovery evidence belongs to each workspace and a specific key update, not to
  account login or file creation. See [README](README.md) for preview and checks.
- Announce result changes by workspace ID, including its name. Initial/new rows,
  reordering and unchanged results stay silent; announcements must not move focus
  or imply that the whole recovery completed.

## Device names

`e2ee-device-note.tsx` and `useE2eeDeviceNotes` are the only source of device names; keep the device ID beside them. A surface that approves a device calls `rememberE2eeDeviceApproval` with exactly the label it showed, before the approval, and never awaits or branches on it. Format and limits: [device notes](../../../../../specs/e2ee/device-notes.md).

## Local agent approval

The sibling `../e2ee-local-agent-approval.tsx` requires explicit consent and file-custody disclosure. Hide approval without a local credential. Re-prepare on retry; retain consent only for the same session or for a machine that is already admitted, and require fresh consent for any other replacement session. Local status failures must remain retryable. Credentials stay in main; UI consumes availability only. Hide the offer, and stop waiting rechecks, while the live local CLI reports this workspace in its runtime `connectedWorkspaces` (only an activated identity starts an encrypted workspace); approval phase is per mount, so this is what keeps a remount from offering enablement again. The setup card then keeps the line with a tick, read from that report and never from the click. Render nothing until the first CLI state snapshot arrives, and keep the last answer while the agent starts. The offer is a row of the Home setup card and leads Settings, Machines; on Home it shows alone in an embedded landing, where no card is due, or after Hide while a local workspace moves in or no machine can run a chat.
While a local workspace is moving into the open encrypted workspace, the confirmation opens by itself once (`askNow`), because the daemon can encrypt nothing before it. It never admits by itself, and does not ask for a machine that is already admitted.
Each attempt is bounded: an unanswered preparation or admission becomes waiting, never a
permanent busy button, and a late answer cannot overwrite a newer attempt. While waiting,
the view re-prepares on a bounded backoff while visible; that continues only the approved
session. After a confirmed admission the row says only that agents are starting, with no
retry, until those checks are used up (a hidden window pauses them). Then each press makes
one check, and only a failed one suggests a restart. Failures stay retryable at once, but an
automatic check that cannot reach the host only uses up its turn and keeps waiting.
Approval state never crosses workspaces.

Offline workspace UI uses same-account pins and preserves ready lists.

## Local terminal availability

The sibling `../terminal-dock-host.tsx` keeps ordinary running/degraded behavior. Fleet-wide reconnecting may reflect another workspace's failure: allow local terminal creation only when native startup is ready, the enabled agent is running/degraded and desired running, and the active workspace is present in the native runtime snapshot. Keep local-machine and session-readiness checks. This UI evidence grants no authority; backend session authorization and resource ownership remain unchanged.
