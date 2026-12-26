# Platform composition contracts

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

These rules also bind callers changing platform assembly, capability-gated settings,
telemetry, or managed-runtime downloads, as routed by the root instructions.

## Composition and capabilities

- Settings must represent real platform support: local hides cloud usage
  and omits machine selection when `remoteMachines` is absent. Gate entries and their background work through capabilities rather
  than build-kind or environment checks. Explicitly granted local Automations may
  request ordinary Session archive through the local Host authority; this requires
  no product-cloud port. [Contract](../../apps/cli/src/automations/README.md).
- Shared packages stay platform-neutral. The public Electron composition
  selects `local` explicitly; Web, Capacitor mobile entries and cloud composition
  roots may inject `cloud` without forking those shared packages.
- The default desktop entry is local-only and must not make authenticated product-cloud requests;
  public managed-runtime artifact downloads are the explicit exception.
- An absent platform selector resolves to `local`; cloud builds require an explicit platform selector and deployment values; local builds must
  not accept or discover staging/production deployment presets.
- Local CLI, renderer, and Electron-main telemetry is hard-disabled even when
  unrelated PostHog variables exist in the caller's shell.

- `E2eeRuntimeFactory` synchronously borrows an application-owned runtime port.
  Keep factory calls pure: acquire no custody, perform no I/O, and create no Effect
  runtime during React render. The application retains its Layers/executor through
  confirmed retirement. Its read-only live session is account routing, never device
  approval. Local and Electron compositions retain their existing owners.

## Telemetry privacy

- Cloud surfaces (desktop, web, mobile, and CLI) share product usage events and redacted errors by default and follow one unified account-level usage sharing switch in Settings → About. Honor opt-out before collection and delivery, including queued events, early boot reports, local PostHog storage, CLI daemons, and account-side analytics. Local composition always disables telemetry.

- Disable session replay, DOM autocapture, network recording, pageview/pageleave browsing capture, analytics cookies, and workspace or person profile property updates in every workspace.
- Project analytics at the upload boundary, including queued requests. Application events upload with the properties their callers capture; there is no event-name or per-event property allowlist ([decision](../../.agents/notes/implemented/simplification/2026-12-05-remove-telemetry-allowlist.md)). Every surface removes the keys in the shared `POSTHOG_PROPERTY_DENYLIST` (`@lody/shared/analytics`): credentials, URLs, paths, names, branch and repository names, and error text. Callers must not pass those values under other keys or put conversation content in analytics. SDK-reserved `$` events other than `$identify` and `$exception` are dropped, `$` fields are limited to ingestion and coarse platform/OS/SDK metadata, and exceptions keep fixed categories. User-submitted support reports have a separate delivery path.

## Streams token capability

- Only official cloud composition constructs Streams token ports. Native
  `createTokenProvider` requires the consumer's Scope; dispose those providers
  before disposing the cloud port. Promise consumers retain visible
  `createTokenProviderLegacy` / `LoroStreamsTokenProviderLegacy` names and await
  close. A failed token release retains its owner/Cause and blocks handoff until
  explicit recovery. Contract: [token ownership](../shared/src/loro-streams-token/AGENTS.md).

## Cloud Memory data plane

- Local OSS (`createLocalCloudPort`, `createLocalPlatformProvider`) and E2EE
  compositions keep `memoryStorage` / `cloudMemory` strictly `null`; never mint
  workspace-root write tokens or probe cloud reachability on local startup.
- `createCloudFsMemoryStoragePort` routes all Memory operations through the
  workspace CloudFS proxy (`/api/workspaces/:id/cloudfs/proxy/*`) via
  `drive9-proxy-client.ts`, rejects non-HTTPS remote origins and
  `https://api.drive9.ai`, pairs revisions with bodies via `GET`-first reads
  (falling back to `HEAD -> GET -> HEAD` when GET omits `X-Dat9-Revision`),
  uploads payloads `>= inlineThresholdBytes` (and `202 Accepted` fallbacks) via
  `/v2/uploads/*` without sending Lody auth to presigned S3 URLs, orders
  snapshots through CAS on `HEAD.json` (inlining recent commit summaries for
  1-RTT history), and surfaces rollback errors rather than swallowing them.
- `executeMemoryContentAction` enforces `isMemoryRepoAccessibleToUser`,
  `MEMORY.md` protection, and `MEMORY_FILE_MAX_BYTES` across both CLI and UI.

## Managed runtime channel

- Managed runtime downloads default to the public R2-backed channel owned by
  `packages/platform/src/runtime-artifacts.ts`; local and cloud assembly must use that
  same constant. `LODY_RUNTIME_BASE_URL` is only an explicit mirror override.

## Host identity keys

- `./host-keys` is host-only and remains unconnected until the crypto and host
  adapters are reviewed. CLI assembly receives machine identity only; never grant
  it personal management operations. No generic private export or arbitrary signing.
- Credential-confirmed member removal, and credential-confirmed revocation of this device, are the explicit retention exceptions: match the originating identity, drain only that workspace and erase that identity's local content/keys. Device revocation keeps membership and allows re-pairing; on a CLI machine it erases Roost history and plugin custody, wipes the native engine store when no other local identity is current, and archives the revoked identity when the machine is paired again. Ordinary failures never authorize deletion.
- Failure, scope close, logout and ordinary cache cleanup must not delete identity
  keys. Preserve uncertain failure reasons and writes. Personal devices never use file protection; machine-only custody may select file protection at first creation under the owner-approved M1 policy, never on reopen.
- Native fixtures use random UUIDs and isolated test keychains only. Verify exact
  cleanup; never change user keychains or global settings. See [validation](README.md).

## E2EE workspace control

- `e2eeWorkspaces` is an optional cloud control port; `prepareCreation` exists only
  with persistent host custody. It is separate from the unconnected `./host-keys`
  experiment. The developer preference gates new creation, not existing reads.
- Keep request identity and original genesis across unknown results. Never expose
  private keys, silently replace interrupted preparation, or infer plaintext from
  missing mode fields. A retained encrypted identity rejects mode downgrade.
- A workspace without encrypted evidence may open its local Repo while `describe`
  runs in the background. Unknown mode never authorizes ordinary body egress:
  transports, RPC, attachments, accepted sends and copies wait for authenticated
  classification. Retained immutable account/workspace admission preserves ordinary
  offline access. An encrypted or contradicting answer retires the provisional
  runtime; encrypted evidence still requires admission before opening content.
- Control-only encrypted workspaces must not acquire ordinary content/execution
  transports. Before changing creation, mode admission, cache cleanup or ledger UI,
  read the [bootstrap guide](../../.agents/docs/e2ee-workspace-bootstrap.md).

- Optional `memberProfiles` is a display directory scoped to the live account and
  workspace. Resolve its crypto user IDs through verified ledger members; it cannot
  grant permissions, pin keys, identify the creator, or block ledger availability.
- Never show server-stored device display profiles as device names; names come from
  [device notes](../../specs/e2ee/device-notes.md). Attach owner names only through a
  device's verified ledger member. Report only the current host's metadata. Labels
  cannot alter admission, keys or revocation targets.
- Optional `subscribeLedgerHead` belongs to an open control reader. Its values are
  refresh hints, never verified checkpoints or permission grants; callers fetch
  and verify original suffixes and unsubscribe when their scope closes. Absence or
  failure preserves verified reads and manual refresh, without a new polling loop.
- Account-only machine-policy display reads return opaque ciphertext and untrusted
  metadata. They never replace device-authenticated execution freshness, and a
  server removal tombstone never substitutes for a verified latest-policy pin.

- `e2eeMachineScope` is an explicit single-workspace machine-service composition.
  It has no ordinary Streams/account capabilities or account catalog bootstrap.
  Fleet admits only that encrypted workspace and pinned genesis; device-auth discovery
  and the encrypted runtime own access and protected Streams tokens respectively.
- Optional `runtime.readIdentity` returns only workspace ID/genesis from the expected
  account's retained verified ledger, releasing its temporary read before replying.
  Missing capability fails closed; never fall back to unleased `status`. A server
  answer other than encrypted is admitted only after it reports missing identity.
