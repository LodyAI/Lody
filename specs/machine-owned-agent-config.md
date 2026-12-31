# Machine-owned Agent configuration

Status: draft
Translation: current

[中文](machine-owned-agent-config.zh.md)

Someone connects a server to a workspace and then, from a browser or another
computer, adds an Agent to it, enters an API key and starts a conversation. Other
members can see that the Agent exists and, where the machine is shared with them, use
it. They cannot change what it runs or read its key.

This applies to end-to-end encrypted and ordinary workspaces. They share the storage, the
request and the interface; they differ in how the machine knows who is asking and in how
existing Agents are taken over.

## Who holds what

The machine keeps each Agent's complete configuration in a file that only its operating
system user can read: command, arguments, environment, base URL, keys, unfinished setups
and the capability data read back at launch. The shared machine document holds a copy
for display: ID, name, description, type, icon, kind of account (no details), prompt,
session defaults, models and setup status.

The machine writes that copy and never reads it back. If another writer changes or adds
a row, the machine restores its own version under a per-workspace debounce and bounded
recovery circuit breaker (preventing infinite overwrite loops if two hosts collide on the
same machine ID). A session request names an Agent by ID; the command, environment and
account always come from the machine's file.

## Who may change it

The machine's owner. On the same computer the app and CLI use local IPC; every route
reaches the same handler, and a change and its result are sealed to one-time keys of the
machine and the requester.

In an encrypted workspace the owner must use a currently authorized device. The machine
checks both itself, so a hidden button is never the protection. A workspace admin who
does not own the machine is refused. There is no plaintext route.

In an ordinary workspace the request uses the existing machine RPC route, which does not
tell the machine who is asking. The app and CLI offer the change only to the owner; the
machine relies on that route's own access control. Signed-in members may manage a cloud
machine that belongs to the workspace, as before.

- The machine must be online and run a version that supports this. Nothing is queued in
  the shared document for later.
- Repeating a request whose answer was lost does not apply it twice.
- An edit names the revision it started from. If another device changed the Agent in
  the meantime, the edit is refused instead of overwriting it. The window that adds an
  Agent can correct it during and after setup under the same rule.
- Environment values are write-only and are never returned over RPC. The owner sees
  which names are set and can replace or remove them.

## Agents that already exist

**Ordinary workspaces.** On its first confirmed sync after the update, the machine takes
over every Agent, unfinished setup and model list without asking, because the previous
version already ran them. Until then it keeps using the shared document, and changes are
refused with a message. A machine without a cloud takes them over at startup.

**Encrypted workspaces.** A row in the shared document does not prove who wrote it. On its
first confirmed sync after the update, the machine keeps an Agent without asking only if it is a built-in
type the machine itself detects and the row adds nothing to it. Every other Agent stays
visible as "needs review" and cannot run until the owner keeps or removes it once.

In both, the machine then removes commands and environment values from the shared document.
Earlier copies can remain in its history, so the owner should replace keys that were
stored there.

## Limits

- The file protects against other members and the server, not against software running
  as the same operating system user.
- The prompt and session defaults in the display copy can differ from the machine's
  version until the machine restores them.
- In an encrypted workspace the file belongs to one device identity. A machine paired again
  with a new identity starts without its custom Agents.
- An older app still writes to the shared document. The machine undoes such an edit.
- A CLI downgraded after the takeover finds Agents without commands or keys.

Evidence: [decision note](../.agents/notes/implemented/architecture/2026-12-10-machine-owned-agent-config.md),
[store tests](../apps/cli/src/lib/machine-agent-store.test.ts),
[launch tests](../apps/cli/src/lib/machine-agent-rows.test.ts) and
[channel tests](../apps/cli/tests/machine-agent-config-rpc.test.ts).
