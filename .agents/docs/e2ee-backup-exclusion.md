# Encrypted workspaces and system backups

An encrypted workspace's server holds only ciphertext, but this device stores
plaintext: SQLite databases with their `-wal`/`-shm` files, renderer IndexedDB,
and working files. A system backup (Time Machine, an iCloud-synced folder)
copies that plaintext and keeps it after it is deleted here, or after the device
loses access. "Not uploaded" does not hold against a system backup. The owner
decided on 2026-12-05 to keep an encrypted workspace's plaintext stores out of
system backups ([Spec §6](../../specs/native-engine-cloud-e2ee.md)).

## Rules

- **Only encrypted workspaces.** A local (OSS) workspace's data exists only on
  this computer, and its system backup is the only other copy, so it is never
  excluded. An ordinary cloud workspace is not excluded either; see
  [Ordinary cloud workspaces](#ordinary-cloud-workspaces).
- **Per workspace and per directory.** A store is excluded only when its
  directory holds nothing but that workspace's data. A directory shared with
  other data stays backed up until its layout changes.
- **Best effort, never blocking.** Exclusion runs after the store opens. It is
  idempotent and a failure is only reported; opening a workspace never waits on
  it.

## Mechanism

| Platform | How |
| --- | --- |
| macOS | `backup-exclusion.ts` writes the extended attribute `com.apple.metadata:com_apple_backup_excludeItem` with the exact bytes `tmutil addexclusion` (without `-p`) writes: a binary plist of the string `com.apple.backupd`. This is the sticky exclusion `NSURLIsExcludedFromBackupKey` sets. It travels with the directory, covers files created in it later, needs no administrator rights and shows no prompt. It writes and reads with `/usr/bin/xattr`, which takes milliseconds, where `tmutil` was measured at about 11 s. The result is read back from the attribute, never inferred from an exit status. |
| Windows | No system-wide mechanism. File History and third-party tools keep their own exclusion lists. |
| Linux | No system-wide mechanism. Each backup tool has its own exclusion list. |

## Coverage

Where an encrypted workspace's plaintext lands on a desktop (`<lody>` is
`getLodyDataDir()`: `~/.lody` for cloud builds, `~/.lody-oss` for local ones;
`<userData>` is Electron's profile).

**Excluded now (macOS), each a directory that holds only that workspace's data:**

| Store | Directory | Contents | Excluded by |
| --- | --- | --- | --- |
| CLI repository | `<lody>/e2ee/<sha256(account)>/<ws>/content/<genesis>/<signing key>/` | Loro and Flock replicas (`repo.sqlite3` with `-wal`/`-shm`), Roost history, plugin data, execution and RPC journals | `LoroDocumentManager.create` |
| Turn diffs | `<lody>/code-collab-v2/<ws segment>/` | File snapshots and turn diffs (`diff-store.sqlite3`) | `MessageHandler` |
| Decrypted attachments | `<session workspace>/.lody/attachments/` | Attachments materialized for the agent; the worktree itself stays backed up | `MessageHandler.ensureSessionAttachmentsDir` |

**Not written for encrypted workspaces:** `<lody>/session-files/<ws>/`. Local
image and attachment preparation and the local file handoff
(`session/file-send-local`, `encrypted_transfer_required`) all refuse an
encrypted workspace, whose sends use encrypted transfer.

**Not plaintext content, not excluded:** the rest of
`<lody>/e2ee/<sha256(account)>/<ws>/` (custody, ledger, installed keys,
pairing journals) and Electron's `<userData>/e2ee-bootstrap/<sha256(account)>/`
(wrapped keys, ledger and ciphertext journals). Device keys are wrapped by the
OS keychain; whether they belong in backups is a separate decision.

**Plaintext in shared locations, not excluded yet:**

| Store | Location | Why it is shared | Layout change |
| --- | --- | --- | --- |
| Renderer replicas | `<userData>/IndexedDB/file__0.indexeddb.*`, `Local Storage/` | One Chromium store for every database of the app origin: encrypted replicas (`lody-loro-repo-db-<ns>`), Roost history pages, pending inputs, Prompt Shortcuts, plugin storage | See below |
| Schedules | `<lody>/schedules.sqlite` | One ledger for every workspace; payloads hold prompts and messages | One ledger per workspace under that workspace's directory (for encrypted ones, inside the CLI repository directory) |
| Automations | `<lody>/automations/<id>.sqlite` and `automations/runs/<id>/` | Per-workspace file and run folder in a shared parent; the SQLite `-wal`/`-shm` sit beside it | Move both into a per-workspace directory; the automation owner then needs the workspace's content mode |
| Agent transcripts | `<lody>/dsh/providers/<id>`, `<lody>/magpie`, `~/.claude`, `~/.codex`, … | Written by the agent processes for every workspace | Out of Lody's layout; would need per-workspace agent homes |
| Logs | `<lody>/logs/` | Every process and workspace | Logs should not carry content; no change proposed |


## Layout changes for what cannot be excluded yet

**Renderer IndexedDB.** Product windows use Electron's default session, so
every IndexedDB database of the app origin shares one LevelDB directory under
the profile. That covers each workspace's replica, the encrypted namespaces
(`encryptedLocalNamespace`), Prompt Shortcuts and the prefetch caches.
Excluding that directory would also exclude ordinary cloud workspaces, and with
them edits that have not reached the server; so it stays backed up. Two ways to separate it:

1. **Native engine (preferred, already planned).** With the native engine, an
   encrypted workspace's renderer holds no Session replica, and its replica
   documents (schedules, Preview comments, Prompt Shortcuts, Today) live in the
   engine. The engine's cloud data directory (`native-repo/v1` of the cloud
   build) holds only cloud workspaces. Its namespaces share one `namespaces/`
   directory with ordinary cloud workspaces, and a per-file exclusion would not
   follow `-wal`/`-shm`, which SQLite recreates. So the engine should store each
   namespace in its own directory (`namespaces/ns_<hex>/db.sqlite3`), an SDK
   storage layout change. Lody then excludes the encrypted namespaces'
   directories when it attaches them.
2. **Separate session partition.** Open an encrypted workspace's renderer
   storage in a `persist:e2ee-<account hash>` partition; Electron gives each
   partition its own profile directory, which can be excluded. Costs: every
   window of the workspace must use that partition, and existing data needs a
   one-time move. This is larger than option 1 and only covers the legacy path,
   which phase 3 removes.

## To do

These layout changes are planned follow-ups, not part of this change:

1. **Native engine: one directory per namespace.** Move `namespaces/ns_<hex>.sqlite3`
   (with `-wal`/`-shm`) to `namespaces/ns_<hex>/`. Lody then excludes an
   encrypted namespace's directory when it attaches it, which also covers the
   renderer replicas once the native engine is the default. This is an SDK
   storage layout change, recorded as a follow-up in the loro-repo roadmap.
2. **Schedules.** Replace the shared `schedules.sqlite` with one ledger per
   workspace; an encrypted workspace's ledger lives in its repository directory.
3. **Automations.** Move each workspace's ledger and run folder into a
   per-workspace directory, and give the automation owner the workspace's
   content mode.
4. **Agent homes.** Per-workspace agent home directories, so an encrypted
   workspace's agent transcripts can be excluded. This changes how agents are
   launched and needs its own design.

## Ordinary cloud workspaces

Recommendation: keep them backed up (not implemented, as decided).

- **No privacy gain against the server.** The server already stores their
  plaintext, so a backup adds no new reader of the content.
- **Not everything can be re-synced.** Their stores also hold what has not
  reached the server: offline edits, outbox rows, queued input and
  device-local Prompt Shortcut ledgers. After a disk failure, the backup is the
  only copy of those.
- **Revisit** if backup size becomes a complaint. A per-store choice that
  excludes only caches which hold nothing unsent (for example the background
  prefetch snapshot cache) would then be the safe version.

## Limits

- Exclusion does not remove copies an earlier backup already made.
- **Trade-off accepted with the decision.** An encrypted workspace's edits that
  have not reached the server (offline edits, outbox rows) are no longer in any
  backup, so a disk failure before they upload loses them.
- A directory excluded on macOS stays excluded if the workspace later loses its
  encryption, which cannot happen (encryption is fixed at creation).
- The macOS test runs only on macOS; this change was validated on Linux, where
  the platform reports `unsupported`.
