# Lody Agent harness surface

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Parent `AGENTS.md` files and the [Settings rules](../settings/AGENTS.md) also apply.

- Settings > Lody Agent renders this surface in the desktop pane: providers,
  models, tools, plugins, permissions, devices and support. The surface draws
  no chrome of its own — the pane owns the page title, close and scrolling, the
  device it is scoped to rides in that header, and the harness navigation is one
  tab row inside the pane.
- Machines join a workspace from their own side — the CLI install command or,
  in an encrypted workspace, the encrypted pairing flow — never from this
  surface. Do not add pairing, install commands or machine provisioning here;
  the devices page lists what joined and manages it.
- Its styling is StyleX: `harness.tokens.stylex.ts` holds the sheet's own ramp,
  `parts.ts` the atoms, and each view its `*.styles.ts`. Its controls are
  `@lody/ui`'s where the design system has one — button, input, select, switch,
  spinner, kbd — and hand-drawn where it does not. Never give it a stylesheet of
  its own.
- The device switcher in the pane header is the surface's only machine selection
  (`harness.select`, keyed by `MachineId`). The Sorbet bridge, the Providers rows and
  every configuration page (Models, Tools, Plugins, Permissions, Support) read and write
  that selected device directly; never add a second machine picker or an "All
  devices" scope switcher.
- Sorbet access follows advertised versions: local capabilities serve the local
  daemon; remote access uses the encrypted `Remote` capabilities or
  `sorbetRemoteRpc` with the operation's ordinary capability. Unsupported access
  stays explicit through `sorbetStoreAccess`.
- Without a supported RPC path, machine Flock `sorbetStore` rows are read-only
  mirrors. Only the daemon publishes them; never merge them with an RPC answer
  or treat an unpublished family as empty.
- Providers, custom endpoints, the model catalog and Host settings are Sorbet's on
  the selected machine, read and written over Machine RPC through TanStack Query
  (`queries/sorbet.ts`, [rationale](../../../../../.agents/notes/implemented/architecture/2026-12-18-tanstack-query-machine-rpc.md)).
  Model, effort and autonomy are the Sorbet Provider's `sessionDefaults`; the local
  harness store (`lody-harness-v1`) keeps only local UI preferences (selection and
  per-device setup progress), never remote RPC snapshots. Every
  visible control must either change what a conversation runs with or be disabled
  and labelled as unsupported; never add one that only writes local state. See
  [session defaults](../settings/README.md#session-defaults).
- Both the desktop settings pane and the narrow `/settings/lody-agent` route render
  this surface; keep it responsive rather than introducing a second settings
  implementation.
