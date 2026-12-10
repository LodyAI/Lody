# Machine-owned Agent configuration

Status: draft
Translation: current

[中文](machine-owned-agent-config.zh.md)

Someone pairs a server with an encrypted workspace and then, from a browser or another
computer, adds an Agent to it, enters an API key and starts a conversation. Other
members can see that the Agent exists and, where the machine is shared with them, use
it. They cannot change what it runs or read its key.

This Spec covers end-to-end encrypted workspaces. Ordinary workspaces keep their
configuration in the shared machine document.

## Who holds what

The machine keeps each Agent's complete configuration in a file that only its operating
system user can read: command, arguments, environment, base URL, keys, unfinished setups
and the capability data read back at launch. The shared machine document holds a copy
for display: ID, name, description, type, icon, kind of account (no details), prompt,
session defaults, models and setup status.

The machine writes that copy and never reads it back. If another writer changes or adds
a row, the machine restores its own version. A session request names an Agent by ID;
the command, environment and account always come from the machine's file.

## Who may change it

Only the machine's owner, from a currently authorized device. The machine checks both
itself, so a hidden button is never the protection. A workspace admin who does not own
the machine is refused. The owner's app and CLI use the encrypted channel, or local IPC
on the same computer; both reach the same handler. There is no plaintext route.

Every member holds the workspace key, so a change and its result are additionally sealed
to one-time keys of the machine and the requesting device.

- The machine must be online and run a version that supports this. Nothing is queued in
  the shared document for later.
- Repeating a request whose answer was lost does not apply it twice.
- An edit names the revision it started from. If another device changed the Agent in
  the meantime, the edit is refused instead of overwriting it. The window that adds an
  Agent can correct it during and after setup under the same rule.
- Environment values are write-only. The owner sees that a value is set and can replace
  or remove it. A base URL that cannot carry a credential is shown.

## Agents that already exist

A row in the shared document does not prove who wrote it. On its first confirmed sync
after the update, the machine keeps an Agent without asking only if it is a built-in
type the machine itself detects and the row adds nothing to it. Every other Agent stays
visible as "needs review" and cannot run until the owner keeps or removes it once.

The machine then removes commands and environment values from the shared document.
Earlier copies can remain in its history, so the owner should replace keys that were
stored there.

## Limits

- The file protects against other members and the server, not against software running
  as the same operating system user.
- The prompt and session defaults in the display copy can differ from the machine's
  version until the machine restores them.
- The file belongs to one device identity. A machine paired again with a new identity
  starts without its custom Agents.

Evidence: [decision note](../.agents/notes/implemented/architecture/2026-12-10-machine-owned-agent-config.md),
[store tests](../apps/cli/src/lib/machine-agent-store.test.ts),
[launch tests](../apps/cli/src/lib/machine-agent-rows.test.ts) and
[channel tests](../apps/cli/tests/machine-agent-config-rpc.test.ts).
