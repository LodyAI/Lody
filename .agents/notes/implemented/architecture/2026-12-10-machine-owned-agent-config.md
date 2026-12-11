# Machine-owned Agent configuration in encrypted workspaces

Status: implemented
Translation: current

[中文](2026-12-10-machine-owned-agent-config.zh.md)

## Abstract

The owner of a machine in an encrypted workspace could not add an Agent to it from
another device, because Agent configuration lived in a document that every member can
write and that therefore cannot say who decided what the machine runs. The machine now
keeps the configuration in an owner-only file, accepts changes only from its owner's
authorized devices, and publishes a display copy it never reads back. Adding an Agent
needs the machine to be online, and most existing Agents need one confirmation.

## Decision

`MachineAgentStore` holds the rows in `MACHINE_AGENT_ROW_FAMILIES`. It exposes the
Machine Flock row interface, so setup, capability and lookup code works on either
source; `openMachineAgentRows` selects it. `applyMachineAgentLaunch` is the last step
before a process starts and replaces every launch field with the stored one, which keeps
the guarantee independent of how a request or its metadata was assembled.

`machine/agent-config` is a `machine`-scope write method. Frames of the encrypted channel
use the workspace epoch key, which every member holds, so operations travel in a
`prepare`/`execute` exchange sealed to one-time keys. Plain operations are accepted only
from same-computer IPC. `machineAgentConfig` v1 is advertised only when a store exists.

Behavior and guarantees: [Spec](../../../../specs/machine-owned-agent-config.md).

## Alternatives

- **Sign rows in the shared document.** The machine could verify the author, but keys
  would still be copied to every member, and replay and deletion would need their own
  protection.
- **Encrypt only the secret values in the document.** A command or base URL decides where
  a key is sent, so protecting the key alone is not enough.
- **Trust existing rows once at upgrade.** Rejected because a row does not carry its
  author. Confirming Agents that add nothing to a detected local type would only be
  noise, so those are kept.
- **Queue changes for an offline machine.** A queue in the shared document brings back
  the problem being removed.

## Consequences

- The capability cache belongs to the store, because its source version takes part in
  launch decisions. Its published copy omits command lines and override paths.
- A damaged store file blocks launches and is never overwritten; the owner restores or
  removes it.
- A machine upgraded while it cannot sync runs no Agents until its first confirmed sync,
  because it cannot yet tell which rows exist.
- Store files are per device identity; re-pairing with a new one starts empty.

## Verification

[Store](../../../../apps/cli/src/lib/machine-agent-store.test.ts) covers revisions,
retries, migration and publication; [rows](../../../../apps/cli/src/lib/machine-agent-rows.test.ts)
covers launch; [channel](../../../../apps/cli/tests/machine-agent-config-rpc.test.ts) covers
who is admitted and what travels in the clear. Windows file protection was not exercised.
