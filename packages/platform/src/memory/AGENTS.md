# Cloud Memory data plane contracts

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

These rules govern `packages/platform/src/memory/*` (`drive9-proxy-client.ts`,
`cloud-memory-adapter.ts`, and `memory-actions.ts`) and bind callers wiring Cloud
Memory across CLI, Desktop, Web, and Mobile.

## Composition and admission

- Local OSS (`createLocalCloudPort`, `createLocalPlatformProvider`) and E2EE
  compositions keep `memoryStorage` / `cloudMemory` strictly `null`. Never mint
  workspace-root write tokens or probe cloud reachability on local startup.
- Cloud compositions wire `createCloudFsMemoryStoragePort` by default and rely
  on runtime `/cloudfs/status` and confirmed ordinary (`plaintext` v1 or
  server-verified `legacy-unclassified` with zero E2EE evidence) workspace
  admission to keep E2EE and unknown/corrupted modes fail-closed.

## Drive9 proxy transport (`drive9-proxy-client.ts`)

- Route all Cloud Memory operations, including `/v2/uploads/:id/parts/:n`
  multipart relays, through the workspace CloudFS proxy rather than direct
  third-party S3 endpoints so Electron CSP and browser CORS remain strict.
- Reject non-HTTPS remote origins (except loopback for local tests) and
  `https://api.drive9.ai`.
- Pair revisions via `GET`-first reads (`X-Dat9-Revision` from the `GET`
  response), falling back to sequential `HEAD -> GET -> HEAD` verification only
  when `GET` omits the revision header. Never issue parallel `HEAD` + `GET`.
- Require explicit valid integer revisions on writes (`parseWriteRevision`); do
  not fabricate a fallback revision.

## History and domain enforcement (`cloud-memory-adapter.ts`, `memory-actions.ts`)

- Store UTF-8 `tags`, `description`, and monotonic per-file `treeRevisions` in
  CAS-ordered `HEAD.json` snapshots so out-of-order concurrent writers cannot
  regress newer content versions and Drive9 HTTP header limitations never block
  UTF-8 metadata.
- Surface rollback and write-batch errors directly rather than swallowing them.
- `executeMemoryContentAction` enforces `isMemoryRepoAccessibleToUser`,
  `MEMORY.md` protection, and `MEMORY_FILE_MAX_BYTES` across both CLI and UI.
