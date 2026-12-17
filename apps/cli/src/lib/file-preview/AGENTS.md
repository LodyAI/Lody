# CLI File Preview v3

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and `apps/cli/AGENTS.md` also apply.

Serves the `file/preview` Machine RPC method: read one file, return it. File
responsibilities and the reasoning behind these rules: [README.md](README.md).

## The invariant that justifies this directory existing

**A preview MUST NOT activate Code Collab.** No `ensureWorkspaceWatch`, no
`reconcilePathState`, no All Changes recompute, no Flock publication, no mutation of
any `CodeCollabV2Service` state. Previewing used to ride on `code-collab/open-text`,
which did all of that per click — an O(1) read turned into an O(workspace) job.

If a future feature here needs shared state, it belongs in `CodeCollabV2Service`
instead. Code Collab's `open-text` / `refresh-text` stay on the machine for older
clients (the CLI auto-updates independently of a loaded web bundle) and for the
save path's text reads.

## Invariants

- Encrypted queries resolve existing paths from metadata and already-open project
  catalogs. Never create a chat directory, join/sync a project Flock or repair
  member links to satisfy a read. Refuse Markdown worktree discovery explicitly;
  never start Git or silently return an incomplete candidate set. Ordinary resolution retains its existing policy.

- `file/download-chunk` is a separate `fileDownload` v1 capability. Preserve
  owner-envelope authorization, remote sensitive-path denial, positive paid-workspace
  entitlement on every request, the 100 MiB ceiling and 512 KiB response chunks.
  Billing failures do not grant this larger transfer. Pin file identity/metadata
  across ranges; reject mutation instead of returning a mixed file. No watchers,
  history writes, larger single responses or plaintext cloud fallback.

- `markdownFileLinks` resolution returns identities only and every realpath-distinct
  match; never pick one or widen authorization. Canonical previews never discover.

- Cold ordinary-chat previews resolve the existing default workspace from durable
  Session metadata, using the parent owner for child tabs and `getDefaultSessionWorkdir`.
  Do not create a directory, start an agent, or replace an unavailable project with
  a chat workspace just to preview a file.
- Local preview validates durable Session/machine/child ownership independently of
  workspace availability. An unavailable workspace permits absolute and home-rooted
  local reads only, marked external/readonly; never guess a relative base. Remote
  preview and Code Collab still require their existing workspace resolution.
- `file-preview-service.ts` never throws for a domain failure: every rejection is a
  typed `status: 'error'` response.
- Shared `node/file-preview-path-policy.ts` is the security boundary. Remote `file/preview`
  requests require a resolved session workspace, may read readable regular files inside or
  outside that workspace (marking outside files `external: true` and `readonly: true`), and
  reject global key, credential, browser profile, system authentication, and Lody internal
  secret paths with `path_not_allowed`. Inside `.lody`, `.lody-oss`, and `LODY_DATA_DIR`,
  only `chats/`, `repos/`, `session-files/`, and non-secret session workspace subdirectories
  are readable remotely; `credentials.json`, `broker*.json*`, `run/`, `sorbet/`,
  `codex-profiles/`, `magpie/`, `deepseek-harness/`, `share-delivery-keys/`, `e2ee/`, and
  daemon databases stay blocked. The separate legacy local-only `file/resolve-local` IPC
  method is the desktop user's explicit same-machine capability and resolves any regular file
  for Electron; it returns identity only, never bytes, and is never added to the Loro Streams
  RPC protocol.
- Authorization is checked against the **symlink-resolved** target and matched lexical
  candidate, so a symlink inside the workspace pointing at `~/.ssh/id_rsa` or
  `~/.lody/credentials.json` is rejected.
- **Resolution and authorization are separate steps, and must not be merged.** RESOLUTION
  may walk the path down from the workspace root matching each segment case- and
  NFC/NFD-insensitively (the same `pathSegmentComparisonKey` rule the file index is built
  with), appending either the requested name verbatim or ONE listed entry that folds to it,
  and refusing `.`/`..` so it cannot climb or invent a segment. Session-root classification
  stays case-SENSITIVE on the symlink-resolved path, while sensitive-path denial folds
  segment case so `~/.SSH/id_rsa` cannot bypass `~/.ssh`.
- **Preview reads case-tolerantly; writes stay case-exact.** `save-text` and
  `refresh-text` keep going through the case-intolerant resolver.
- Ambiguity declines, it does not guess: more than one entry folding to the
  requested spelling returns no match. Probe the byte-identical name first.
- Try the verbatim request before the trimmed one: `" notes.md"` is a real
  filename, so trimming first made it permanently unopenable.
- Missing-path classification rejects with `path_not_allowed` whenever ANY candidate
  spelling or its deepest existing symlink-resolved ancestor enters a sensitive path,
  so `file_not_found` vs `path_not_allowed` never becomes an existence oracle for secrets.
- Failed path probes must retain non-missing filesystem errors: EACCES/EPERM are
  permission failures; other non-ENOENT/ENOTDIR errors are I/O failures. Apply the
  sensitive-path check before returning that classification. Diagnostics stay local
  and contain identity/error codes, never file contents.
- Unit-test the fold rule through an injected `FilePreviewDirectoryReader`
  (`file-preview-path-policy.test.ts`), not only against the real filesystem.
- Remote oversize is refused, never truncated. The read takes one byte past the limit so a
  file that grew between `stat` and `read` is caught.
- Binary detection is content-first (NUL sniff, then a failed UTF-8 decode), but known
  audio and raster image extensions force the binary path. An image whose header happens
  to avoid NUL bytes would otherwise ship as mojibake text. Use `isBinaryImagePath`,
  NOT `getImageMimeTypeForPath` — the latter also matches SVG, which is XML text and
  must stay on the text path to keep its source view and its editability.
- Remote `file/preview` returns one complete response. Binary responses above
  2 MiB require positive paid entitlement, even on digest revalidation. Close
  file handles before querying billing. Text budgets stay independent.
  Active viewers may use the separately authorized download ranges on `too_large`.
  Local content never rides that remote response. `file/resolve-local` returns the
  canonical absolute path after owner/path resolution. Electron owns bounded
  content reads and resource lifetime.
  Legacy clients negotiate `localFileResources`. Current Electron resolves and reads
  directly, using its own disk machine identity rather than daemon ownership checks.
- `maxBinaryBytes` stays pinned to `SESSION_IMAGE_MAX_SIZE_BYTES`. Do not raise these
  budgets without measuring against the real gateway, since a non-404 4xx append
  failure is not retried.
- The `path_not_allowed` message must keep the phrase "File path is restricted" — the
  web error surface keys its dedicated restricted-path presentation off that text
  (`session-file-error-state.tsx`), while retaining "outside the workspace" matching
  for older daemons and workspace-only endpoints.
- **Reading is wider than writing, on purpose, and preview grants no write
  capability — do not add one here.** Remote preview serves non-sensitive paths as
  readonly, while Electron's same-machine local preview can inspect
  arbitrary paths. `code-collab/save-text` refuses everything outside the session
  roots (lexical check plus `assertRealPathInsideWorkspace` on the
  symlink-resolved path) and cannot create files at all. The client counterpart: an
  `external: true` result must be marked readonly regardless of the file index, or
  the editor offers a Save the machine is guaranteed to reject and the user loses
  the edit.

Normative contract: `specs/file-preview-v3.md` (private repo). Schemas:
`packages/shared/src/file-preview.ts`.
