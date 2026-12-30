# Why file identity and IPC typing need explicit boundaries

The binding rules for UI file helpers and their callers live in
[components/src/lib/AGENTS.md](../../packages/components/src/lib/AGENTS.md).
This page preserves the rationale and previously recorded gaps that accompanied
those rules; the instruction reorganization did not revalidate runtime behavior.

## Source types without a runtime cycle

Electron renders `@lody/components`, and the UI's IPC client imports the main
registration's service type. Type erasure prevents a runtime cycle, but the type
checker still reads main-process declarations. That explains the components
project's decorator setting and Node type dependency; neither grants shared UI
access to Node at runtime.

A handwritten invoke map previously drifted from `@IpcMethod()` registration and
the preload policy. Deriving signatures from the service classes and constructor
list avoids maintaining a second copy. Push events and one-way sends have a
separate, platform-neutral owner.

## Native launch authority

The renderer sends a launcher id, an absolute target path and its file/directory
kind. `shared/path-launchers` constructs the platform-specific command in main;
launch and probe requests cannot carry commands, arguments or fallback URLs.
Custom preferences in localStorage are proposals: their first use (or command
change) opens a native confirmation showing the exact template. Main stores
only approved templates in its own `path-launchers` settings. Cancelling leaves
that store unchanged. Built-ins keep their existing editor and terminal fallbacks;
custom options stay visible before approval so this confirmation is reachable.
Windows paths containing shell metacharacters exclude only command candidates
that need the shell; native executable and protocol fallbacks remain available.

Default-application opening checks executable suffixes on the filename and macOS
application bundles on ancestor paths, including symlink targets. Execute bits
refuse unknown or extensionless regular files; known documents remain openable
on volumes that mark every file executable. Every other file opens with its
default application, like a double-click in the file manager. Users can still
reveal these files in the file manager or open them in a configured editor.

## Two path origins and two cache keys

A tree or LSP target is already a machine-indexed path. A Markdown link is text
that may encode spaces, line positions, or an absolute host root. Treating both
as links changes valid filenames: `report%20v2.md` becomes a different path,
`2024:30.txt` loses its tail, and `fixtures/worktrees/<uuid>/case.txt` gets rerooted.

For same-machine Electron opens, Markdown normalization only relativizes paths
under the known session workspace; it preserves other worktree roots. The portable
worktree-prefix fallback would otherwise turn an existing local artifact into a
missing or different file in the current workspace. Preview and Markdown menus
use this same option. Tool file entries shorten labels only and pass the original
path to the owning session's open handler.

The machine can also resolve a different case or Unicode spelling than requested.
The returned spelling becomes the save identity, while a viewer keeps requesting
its original spelling because the file index never learns that resolution.
Without both cache keys, either saving says the file was not opened or change
checks/reopens miss their cached entry. Refreshing only one key after save leaves
the other holding the old digest and makes the next check report our own write as
an external edit.

## Leading-slash Windows drive paths and v3 file-read routing

External links and citations can arrive in URL-style Windows drive form
(`/D:/...` or `\D:\...`). One shared helper (`stripLeadingSlashWindowsDrivePath`
in `packages/shared/src/project-path.ts`, mirrored in `lody-ports` for Rust)
strips a single leading slash before `[A-Za-z]:[\\/]`, never touching UNC
`//`/`\\` paths. Host/Node boundaries (`file-preview-path-policy.ts`,
`local-path-launcher-core.ts`, and `cli-rs`) gate this stripping on `win32` so
Unix hosts still treat `/D:/...` as an ordinary POSIX path, and normalize before
sensitive-path checks so denylists cannot be bypassed. Percent-encoded `%3A`
drive colons are decoded only inside `markdown-agent-file-link.ts` so literal
filesystem directory names are never rewritten.

Code Collab v3 `files` queries accept only workspace-relative, non-home paths
(`CodeCollabV3RelativePathSchema` plus an explicit `~` guard). Absolute paths
(including normalized Windows drive paths) and `~/...` paths bypass v3 file
reads and route through File Preview v3.

## Known gaps

These are existing inspection notes, not newly reproduced findings:

- `ai-gui/view.tsx` sends ACP `locations[].path` through `onFilePathClick` and the
  href parser. A third provenance kind would let filesystem paths strip roots
  without URL decoding. This is a proposed repair, not implemented behavior.
- `codeCollabFileTreeValueToSessionFileEntry` maps all `kind: 'skipped'` entries to
  `unsupported-special`. A transient EBUSY/EMFILE or disappearance can therefore
  leave a row unclickable until another full scan. Directory failures use the
  same reasons, and `openFile` retains index `readonly`, so simply allowing more
  skipped reasons can exchange an unopenable file for an uneditable one. The
  binding repair constraints remain in the helper rules.

## Error messages describe different boundaries

The machine's coarse `permission_denied` code covers preview policy rejections
("File path is restricted" or legacy "outside the workspace") and an owner-identity
startup race ("owner session mismatch"). Mapping the code alone would blame filesystem
permissions for both; the message-specific presentation distinguishes policy from a
retryable race.
