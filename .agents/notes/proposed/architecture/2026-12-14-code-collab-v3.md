# Why Code Collab v3 budgets the encoded message

Status: proposed
Translation: current

[中文](2026-12-14-code-collab-v3.zh.md)

## Abstract

Strict separation of listing and content can add two round trips for a small Turn Diff. One uncompressed request per 64 KiB can also inflate traffic. The Rust daemon would serve [Code Collab v3](../../../../specs/code-collab-v3.md) with metadata by default, optional focused inline reads and independently compressed blocks packed within one 256 KiB budget. The TS daemon keeps legacy clients and adds opt-in reads with raw blocks. Offline samples support compression. Network latency and mobile overhead remain unmeasured.

## Why a separate contract

- Keep [paged diff v1](../../implemented/architecture/2026-10-31-remote-diff-transport.md) active. Its remote 512 KiB budget, strict schemas and whole-blob verification still serve installed peers. Reducing one constant leaves uploads, conflict replies and the actual [preview entry](../../../../packages/components/src/lib/code-collab-session-file-provider.ts) untouched. The [Flock budget](../../implemented/bug-fix/2026-11-05-code-collab-file-index-budget.md) independently limits shared hints. A missing row proves nothing about disk.
- Keep [external preview restrictions](../../implemented/feature/2026-11-29-remote-file-preview-sensitive-path-denylist.md) separate. Machine ownership and a grant to read a Session diff confer different rights. A single method that chooses the weaker policy based on a client-supplied source would undermine the closed method table. Share the byte implementation behind separate entry points.
- Address raw bytes. Whole-file gzip impedes seeking. Independent frames preserve it at the cost of resetting compression context. Support raw and gzip reads with optional zstd. Writes upload raw blocks and replace the file for deterministic retries. Never deduplicate by arbitrary caller-supplied hashes across sessions.

## Who can read

Ordinary workspaces share at Session scope. One Session read grant lets Guests read files and live diffs, including uncommitted work in shared directories. Preserve root and sensitive-path restrictions without granting machine access. [History reads](../../../../apps/cli/src/lib/message-handler.ts) already verify credentials. History credentials cannot directly authorize file access. Verify purpose and revocation and account for authorization traffic. Verify write authority separately.

E2EE reuses the [RPC frame signer](../../../../packages/loro-streams-rpc/src/e2ee-client.ts) and [verified device identity](../../../../packages/loro-streams-rpc/src/e2ee-feature-client.ts) without another application signature. The signature identifies the device. [Method policies](../../../../packages/shared/src/e2ee-rpc.ts) and current Session grants determine access.

## FI retirement sequence

At `ff2f401f366ec56d51ad4779bb6e2eb125b3e626`, [the TS provider](../../../../packages/components/src/hooks/use-code-collab-session-file-provider.ts) consumes FI rows and opaque generations. The separate FIS revision contains no path data. Removing its writer saves two explicit sync operations and one flush per successful signal publication. These are calls into the repository, not measured network requests. Opening a named Flock handle does not itself join a live room.

The 2026-12-18 decision stops both daemons writing FI and FIS to remove synchronization costs from saves, watches and Turn completion. TS uses existing on-demand queries and Diff manifests. Local snapshots remain available, but FI-only clients lose live updates. Verify restricted views before rollout and keep authorization unchanged. Legacy reads remain outside the v3 wire guarantee.

## Sizing evidence

For a synthetic 32-hex-digit id, compact JSON of the [Streams envelope](../../../../packages/loro-streams-rpc/src/e2ee-streams.ts) with an empty frame occupies 52 UTF-8 bytes. Each frame byte adds two hex digits. At most 131,046 sealed bytes fit. For padded Base64 data alone in a success page the lower bound is
`52 + 2 × (58 + 8 + 4 × ceil(raw / 3))`, before the outcome JSON structure, sealing and signature. The [body codec](../../../../packages/loro-streams-rpc/src/e2ee-wire.ts) and [page codec](../../../../packages/loro-streams-rpc/src/e2ee-feature-parts.ts) supply 58 and 8.

| Raw bytes | Base64 characters | Lower bound in bytes |
| --------- | ----------------- | -------------------- |
| 65,536    | 87,384            | 174,952              |
| 98,304    | 131,072           | 262,328              |

Thus even 96 KiB uncompressed fails. A 64 KiB block leaves room for bounded metadata subject to actual measurement. A 10 MiB replacement needs 160 block requests plus begin and commit. On the write lane each operation also incurs execution and retained-original costs. Bound concurrency and measure those costs on mobile before deployment.

## Turn Diff read cost

**Migration.** [#4430](https://github.com/LodyAI/Lody/pull/4430) wired ten legacy local methods including v1 manifests and blobs. [#4454](https://github.com/LodyAI/Lody/pull/4454) contains E2EE dispatch. A separate Turn Diff v2 protocol would duplicate authorization, budgeting, invalidation and negotiation. Use Turn as a v3 source. Restricting the Host to Rust would leave Node users behind even after updating all clients. Negotiate reads separately from writes so Node can reuse the read-only Diff store and serve the same clients without a second writer. Target 1.0 with per-capability enablement.

**Reduce disk work first.** [Rust v1](https://github.com/LodyAI/Lody/blob/64cfbc1186c98c00ec63b4180ecf6a850e7867c7/apps/cli-rs/crates/runtime/src/code_collab_rpc/diff.rs#L390-L444) calls describe_file for each manifest item and reads both texts for a Turn. [Blob reads](https://github.com/LodyAI/Lody/blob/64cfbc1186c98c00ec63b4180ecf6a850e7867c7/apps/cli-rs/crates/runtime/src/code_collab_rpc/diff.rs#L483-L531) use gzip and Base64 with a fixed 256-byte wrapper allowance. List records and metadata only in v3 and prepare content for requested paths. Keep [LTD1 schema 2](https://github.com/LodyAI/Lody/blob/64cfbc1186c98c00ec63b4180ecf6a850e7867c7/apps/cli-rs/crates/worktree/src/turn_diff.rs#L24-L35) and its 8/32/128 KiB FastCDC storage boundaries. Locate intersecting storage chunks from the manifest, charge actual decompression and verify chunks before slicing. Encode independent transport blocks of at most 64 KiB. Storage chunks cannot directly authorize network access. Keep SHA-256 verification for complete reconstruction and check retention on every access.

**Reduce round trips.** Listing, loading details and reading a segment cost three serial calls. With known Turn and path an explicit inline hit can take one. Defer other files. For ten small visible files in an existing comparison, one paths request and one reads request suffice if references and bodies each fit one page. Existing references eliminate the first. One slow file can stall a batch. Prioritize visible items, bound work and time and return progress at the limit. Cached keys only suppress duplicate bytes after authorization.

**Defer cross-Turn deltas.** For repeated edits to a 200 KiB file compare full compressed reads, cache hits and patch-only display first. Consider deltaFrom only if full expansion is frequent and still transfers substantial redundant bytes. Dual authorization, two evidence lifetimes and client reconstruction add cost. Optional Local binary avoids Base64 conversion without promising zero-copy. Measure Electron through Rust and keep resource URLs behind handle checks.

### Offline 256 KiB comparison

2026-12-15, Node 26.15.0. Concatenate raw bytes of `apps/cli/src/lib/code-collab/code-collab-v2-service.ts` and `packages/loro-streams-rpc/src/rpc.ts` in that order at the inspected commit and take the first 262,144 bytes. Compress with Node zlib gzip level 6 and zstd level 3, decompress and check byte equality. Apply padded Base64 separately per block. The lower bound above excludes block fields, remaining JSON and sealing overhead. Whole-input gzip is a comparison only.

| Input and encoding       | Bytes before Base64 | Base64 characters | Hypothetical single E2EE response lower bound in bytes |
| ------------------------ | ------------------: | ----------------: | -----------------------------------------------------: |
| Source, whole gzip       |              53,840 |            71,788 |                                                143,760 |
| Source, four raw blocks  |             262,144 |           349,536 |                                                699,256 |
| Source, four gzip blocks |              57,022 |            76,032 |                                                152,248 |
| Source, four zstd blocks |              62,492 |            83,328 |                                                166,840 |

Independent gzip blocks cost 3,182 bytes over whole-input gzip in exchange for seeking. Both compressed samples leave room for packing. For a high-entropy control concatenate binary SHA-256 digests of individual ASCII decimal strings from 0 through 8191. Four gzip and zstd blocks took 262,304 and 262,184 bytes respectively. Fall back to raw in multiple responses. These samples establish neither actual v1 traffic nor general codec rankings or hit rates. Compare v1 and v3 on identical sources, caches, clients and transport. Measure actual encoded bytes, round trips, time to first visible segment, Host reconstruction and memory.

## Five design questions and primary sources

These 42 entries use the version, publication, revision or report date, with access dates where publication dates were not confirmed. Project measurements apply to the original conditions. User reports document observations only. Each entry ends with our interpretation for this proposal.

| Question                                          | Recommendation and cost                                                                                                                                               |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Does a packet bound suffice?                      | Bound decoding, aggregate in-flight work and retries. Delay ordinary reads under load to preserve commit capacity.                                                    |
| Does exhaustion establish completeness?           | Separate termination, omissions and snapshots. Recheck missing live rows at the cost of extra queries.                                                                |
| Can clients seek by line or display a fragment?   | Add resumable line lookup and paged per-file segments. Cold seeks still require scanning.                                                                             |
| Should every save take three steps?               | Use single for one fitting block and bitmap resumption otherwise. Share conditions and receipt logic, preserving an unknown state across the replacement/receipt gap. |
| Do old capabilities or receipts establish access? | Check capabilities and authority separately. Pause on unknown support, hide revoked views and make no promise about reclaiming offline copies.                        |

**Three sizing examples.** At 64 entries per page, 100,000 entries require at least 1,563 pages. A ten-minute absolute lifetime leaves about 384 ms per page including reading pauses. Prefer idle expiry. A 10 MiB upload at 64 KiB takes 160 puts. Two concurrent requests at 100 ms round trip imply about eight seconds of waiting before bandwidth and storage costs. Rebuilding the whole 10 MiB for every block would process 1,600 MiB. These are calculations.

The [legacy TS service](../../../../apps/cli/src/lib/code-collab/code-collab-v2-service.ts) reads a whole Git object or Turn snapshot before slicing on non-disk cache misses. Its cache can reduce repeated work. Writing a temporary file and renaming it cannot transact jointly with a receipt. The [Feature client](../../../../packages/loro-streams-rpc/src/e2ee-feature-client.ts) sets write expiry to 15 minutes plus ten minutes of clock tolerance and can retrieve retained responses. With a proposed ten-minute staging idle expiry an old success receipt cannot prove a block remains.

### 1. Message size and concurrency

- [MQTT 5.0](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html) · 2019-03-07 — Each endpoint limits incoming whole packets, even at the cost of omitting diagnostics. Keep a fixed first profile to avoid another handshake.
- [gRPC-Web](https://github.com/grpc/grpc/blob/master/doc/PROTOCOL-WEB.md) · Accessed 2026-12-14 — Text transport can pad Base64 inside a stream. Preserve original message lengths independently of network batches and parsed objects.
- [QUIC RFC 9000 §4](https://www.rfc-editor.org/rfc/rfc9000.html#section-4) · 2021-05 — Flow control covers streams and connections. Many views can exhaust a Host. Add aggregate caps and commit headroom at the cost of queueing under load.
- [gRPC C++ GHSA-hf3w-6hpw-qp67](https://github.com/grpc/grpc/security/advisories/GHSA-hf3w-6hpw-qp67) · 2026-08-28 — The vendor documents exhaustion from decompression and fragment tracking. Enforce limits before allocation and during decoding in addition to packet size.
- [Kubernetes API streaming](https://kubernetes.io/blog/2024/12/17/kube-apiserver-api-streaming/) · 2024-12-17 — In a team experiment 16 informers listing 400 one-MB Secrets exhausted the test server. Streaming initialization reduces peaks. Prefer bounded pulls for browsing to avoid long-lived subscriptions.

### 2. Directory, index and search

- [NFSv4.1 READDIR](https://www.rfc-editor.org/rfc/rfc8881.html#section-18.23) · 2020-08 — A verifier accompanies cookies. maxcount includes XDR overhead and an unfittable item fails explicitly. Use expirable cursors and continue with a marked omission to preserve access to later rows.
- [Google AIP-158](https://google.aip.dev/158) · 2019-02-18 — Empty nonterminal pages are valid and tokens confer no authority. Retrofitting pagination breaks clients, so add methods. For exact replay keep limit fixed, stricter than this guide.
- [DynamoDB Query](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_Query.html) · Accessed 2026-12-14 — Limits precede filtering, so empty pages can have a successor. Bound cold scanning and stop automatic draining of empty pages.
- [Google Drive files.list](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list) · 2026-07-07 — Continuation and incomplete search are separate. A missing root prevents replacing a complete view even when the last cursor ends.
- [Kubernetes API concepts](https://kubernetes.io/docs/reference/using-api/api-concepts/#retrieving-large-results-sets-in-chunks) · 2026-07-03 — Chunks can share a resource version and expiry can return 410. Snapshots cost retention. Live directory scans provide weaker guarantees.
- [Elastic search_after](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/paginate-search-results) · Accessed 2026-12-14 — A point in time and unique tie-breaker reduce gaps and duplicates from refresh and replica differences. Require common ranking across roots and label cold candidates provisional.
- [Elastic Discuss #286554](https://discuss.elastic.co/t/inconsistent-results-when-search-after-is-used-for-pagination-sorted-by-score-and-id/286554) · 2021-10-12 — A user reports gaps and duplicates despite score and unique ID. A responder recommends a point in time. The report proves no universal cause and snapshots need a lifetime bound.
- [Microsoft Graph paging](https://learn.microsoft.com/en-us/graph/paging) · 2025-04-03 — A retry token can fail on the next page. Simplify clients with bounded replay of the same successor or explicit expiry.
- [GitLab #536395](https://gitlab.com/gitlab-org/gitlab/-/issues/536395) · 2025-04-16 — The report describes working page inputs but missing pagination headers. Treat absent nextCursor as an error and explicit null as terminal.

### 3. File positioning, integrity and Diff

- [VS Code text buffer](https://code.visualstudio.com/blogs/2018/03/23/text-buffer-reimplementation) · 2018-03-23 — The team traced a 35 MB, 13.7-million-line crash to about 600 MB in line objects. Piece buffers and line counts helped. Use sparse preview checkpoints and accept a cold seek scan.
- [GitLab 18.4](https://docs.gitlab.com/api/merge_requests/#list-merge-request-diffs) · Accessed 2026-12-14 — Collapsed diffs are retrievable while too_large diffs are not. Separate deferred, over-limit and unchanged states.
- [Gerrit DiffContent](https://gerrit-review.googlesource.com/Documentation/rest-api-changes.html#diff-content) · Accessed 2026-12-14 — Skip counts describe omitted common lines and intraline edits are separate. Number segments with both coordinates to save context at the cost of client continuation handling.
- [GitHub Files changed](https://github.blog/engineering/architecture-optimization/the-uphill-climb-of-making-diff-lines-performant/) · 2026-04-03 — Progressive loading and virtualization control interaction costs together. Fetch visible segments first and shed expensive highlighting before rendering dominates.
- [Git 2.49 backfill](https://github.blog/open-source/git/highlights-from-git-2-49/) · 2025-03-14 — Partial clones can fetch historical blobs one by one at high round-trip and storage cost. Git adds bulk backfill. Coalesce same-version demand without fetching unrequested history.
- [HTTP RFC 9110 §15.3.7.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.3.7.3) · 2022-06 — Combining ranges requires a shared strong validator. Size and timestamps can invalidate quickly but cannot establish equality.
- [RFC 9530 B.3](https://www.rfc-editor.org/rfc/rfc9530.html#appendix-B.3) · 2024-02 — Partial response and representation digests differ. Block checks serve transfer integrity. Verify whole objects independently for editing and caching.
- [Iroh Bao](https://www.iroh.computer/blog/blob-store-design-challenges) · 2025-03-12 — BLAKE3 trees allow verified ranges at a proof and storage cost. Keep Git and SHA-256 identities and bind patch segments to authorized descriptors. Block digests alone do not prove membership.

### 4. Save, conflicts and recovery

- [tus 1.0](https://tus.io/protocols/resumable-upload) · 2016-03-25 — HEAD returns a contiguous offset, mismatch gives 409 and parallelism needs concatenation. Sequential streams are simpler. A bounded bitmap permits reordered retries.
- [Amazon S3 multipart](https://aws.amazon.com/blogs/aws/amazon-s3-multipart-upload/) · 2010-11-10 — Parallel parts and finalization reduce latency and retransmission but add round trips for small files. Share commit logic with a single-block shortcut.
- [S3 CompleteMultipartUpload](https://docs.aws.amazon.com/AmazonS3/latest/API/API_CompleteMultipartUpload.html) · Accessed 2026-12-14 — HTTP 200 can contain a completion error. Require the verified final outcome before displaying save success.
- [Cloud Storage preconditions](https://docs.cloud.google.com/storage/docs/request-preconditions) · 2026-12-03 — Generation preconditions reject changed objects. Compare edit-time identity and digest together. Local filesystems lack a uniform atomic conditional replacement guarantee.
- [RIFL, SOSP](https://web.stanford.edu/~ouster/cgi-bin/papers/rifl.pdf) · 2015-10 — Completion records need atomic durability with mutations for reliable replay. A separate file and journal can only establish content_matches after some crashes, without attributing the write.
- [PostgreSQL 11.2](https://www.postgresql.org/docs/11/release-11-2.html) · 2019-02-14 — A second fsync can succeed after data was lost on the first failure. Reconcile uncertain post-replacement sync failures.
- [Rebello et al., USENIX ATC](https://www.usenix.org/conference/atc20/presentation/rebello) · 2020-07 — Experiments across three filesystems and five applications found recovery strategies risking data loss. Inject failures separately at file sync, directory sync and receipt persistence.
- [LBFS, SOSP](https://pdos.csail.mit.edu/~benjie/papers/lbfs%3Asosp01.pdf) · 2001-10 — Content-defined boundaries reuse identical regions to reduce network traffic. This can help small repeated edits but needs indexing and access isolation.
- [FastCDC, USENIX ATC](https://www.usenix.org/conference/atc16/technical-sessions/presentation/xia) · 2016-06 — Skipping early cut points and normalizing sizes balance compute and deduplication. Storage chunking still needs independent transport caps. Defer cross-session deduplication.

### 5. Negotiation, replay and revocation

- [Git protocol v2, 2.35.0](https://git-scm.com/docs/protocol-v2/2.35.0) · 2022-01-24 — Advertise capabilities first and ignore unknown keys for additive evolution. Stale snapshots cannot establish support on a new Host.
- [MCP versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) · 2026-07-28 — This revision declares versions per request while older revisions use handshakes. Check instance and generation on v3 calls at a small routing cost and retain legacy handshakes.
- [MCP Python SDK #2618](https://github.com/modelcontextprotocol/python-sdk/issues/2618) · 2026-05-16 — A reporter observed acceptance of contradictory header and body versions. Treat conflicting duplicated routing information as an interoperability failure and refuse execution.
- [NFSv4.1 false retry](https://www.rfc-editor.org/rfc/rfc8881.html#section-2.10.6.1.3.1) · 2020-08 — A reused sequence with different arguments, operation or principal can be a false retry. Retaining identity and intent costs space but prevents inappropriate replay.
- [gRPC retry](https://grpc.io/docs/guides/retry/) · 2025-11-26 — Transparent retries depend on application delivery and stop after response headers. File commit has its own outcome. Reconcile uncertainty first.
- [Zanzibar, USENIX ATC](https://www.usenix.org/system/files/atc19-pang.pdf) · 2019-07 — Content versions constrain authorization freshness so old permissions cannot expose newer content. Bind generations without assuming a global causal clock.
- [Microsoft Graph driveItemVersion](https://learn.microsoft.com/en-us/graph/api/resources/driveitemversion?view=graph-rest-1.0) · 2025-10-22 — Preauthorized URLs ease reads but may outlive withdrawal. Treat handles as locators and pay for per-block authorization.
- [Google Drive changes](https://developers.google.com/workspace/drive/api/reference/rest/v3/changes) · 2025-04-18 — Removed can mean deletion or access loss. Hide unauthorized data without converting access loss to deletion or writeback.
- [Dropbox Remote Wipe](https://help.dropbox.com/delete-restore/delete-dropbox-device) · 2025-04-17 — Remote wiping depends on an online running client and can stall or fail. Test stopping publication separately from local cleanup. Delivered bytes cannot be recalled reliably.
- [Matrix 1.11](https://matrix.org/blog/2024/06/20/matrix-v1.11-release/) · 2024-06-20 — New media endpoints require authentication. Historical links survive a freeze while newer data can return 404 on old endpoints. Preserve legacy contracts without treating 404 as downgrade authority.
- [Element Web #28011](https://github.com/element-hq/element-web/issues/28011) · 2024-09-04 — A user observed old routes despite advertised support. Discussion mentions service worker rewriting. Without presuming cause, verify which method reaches the Host.

## Verification

These are offline codec samples, arithmetic checks and source inspection at `64cfbc1186c98c00ec63b4180ecf6a850e7867c7`. Extend the existing [transport](../../../../packages/loro-streams-rpc/tests/machine-rpc-server.test.ts), [signed RPC](../../../../packages/loro-streams-rpc/tests/e2ee-native.test.ts), [service](../../../../apps/cli/src/lib/code-collab/code-collab-v2-service.test.ts), [provider](../../../../packages/components/tests/code-collab-session-file-provider-v2.test.ts) and [Rust IPC](../../../../apps/cli-rs/crates/entry/tests/assumptions.rs) suites with the draft's acceptance cases. They do not establish v3 interoperability, crash safety or device performance today.
