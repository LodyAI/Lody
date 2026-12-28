# Personal cloud host ports

`@lody/client-e2ee` supplies authenticated network ports and durable
storage for the public personal-device host. Mobile injects native custody;
Web may inject browser custody through its own rollout. Neither app is enabled
by importing this package.

`personalCloudHostPorts(options, custody)` creates a lazy Layer. The caller
supplies its existing authenticated Convex client, live account reader, exact
desktop offer, explicit open mode, fixed platform namespace and old-reader drain.
It acquires no resources during React render and owns no executor. The application
must retain the complete Layer through confirmed host retirement.

The package supplies ledger/pins, installation and approval evidence, pairing
originals, per-installation submissions, key journals, RPC originals, Web Locks,
mailbox/epoch adapters and dedicated content/RPC grants. The public host verifies
approval, membership, device and key scope; network projections and local receipts
never authorize access. No additional backend API or ledger format is introduced.

`personalCloudDatabases(scope, 'mobile' | 'web')` defines stable names outside
ordinary replica caches. The platform namespace is a composition constant, never
a recovery option. Reopening retains the ledger/custody mode. Only the approved
installation's submission partition may be created on its first session after
restart. Missing protection requires a new approval or recovery; it never creates a new
identity implicitly. Logout and ordinary cache cleanup retain identity originals.

Optional
features must report unsupported instead of substituting ordinary transports.

Tests cover account changes during I/O, original/scope checks, relay projections,
history pagination, grants and SDK client compatibility. Injected OS-labelled
custody doubles validate host composition. Native Keychain/Keystore and
installed-app acceptance require device testing.
Use test-build for product acceptance; stable publishing is outside this task.

`personalEntry({ run, pins, ports, ledgerRecords })` is the application owner.
Its `createRuntime` returns a synchronous facade; native hosts are acquired lazily
for the captured account/workspace and retained desktop offer. Account changes
retire old entries. Only confirmed drain releases their Scope; a timed-out close
retains the complete public `PersonalCloseIncomplete.owner` until actual settlement.
`awaitRetirements` lets recovery wait for retired entries without blocking unrelated
workspaces. Applications supply their own Effect executor and reuse their existing
authenticated cloud client. On cold load, `recordCreated` waits for session resolution
and checks the captured account before and after recording the creation.
An approved member can check for workspace keys using the saved join request.
A failed read or key installation surfaces its error after releasing the reader.

### Offline open

While the server has neither confirmed nor refused a retained login, the platform session
is `loading` and may carry `localAccountId`. The entry uses that account only for local
work: opening this device's stores, reading status, sealing and opening content. The
runtime still verifies the ledger, the installation and its keys, and refuses a device its
ledger shows as lost. `ports` receives both answers: `localAccount` admits the stores, and
`currentAccount` keeps waiting for the live login before any network call. That wait ends
after 30 seconds as the retryable `unavailable`, never as access loss. Direct machine
calls (`irohReady`, `irohCall`) wait up to 15 seconds for the live login before they dial.

Only a `ready` pin opens this way. A workspace that was never paired here, is still pending
or lost access waits up to 15 seconds for the live login, then fails as `network` without
starting a host. Another account or a confirmed sign-out retires the entry as usual.

`personalEntryPins(databaseName)` retains verified public desktop offers and routing
progress. A ready phase never grants access; the public host rechecks approval and
installation evidence. It rejects a conflicting ready/pending offer rather than
clearing identity or opening another namespace. Explicit lost-identity replacement
UI remains separate work; users must not delete these records to retry pairing.

### Key deletion after confirmed access loss

When an entry's loss is confirmed ([the bar](../../specs/e2ee/client-custody.md#after-confirmed-removal-or-revocation)),
the pin becomes `cancelled` and its `lost` field names the installation whose KEK must go.
Once the entry has drained, the facade deletes that KEK and removes it from the deletion queue. It retries on
the next use of the workspace and once per account at start, without a network call. Until
a new pairing or restore, every use of that workspace answers with the same loss code.
A failed deletion never blocks pairing again.
For a new member invitation, the pending pin retains the confirmed removal code and
installation ID through retries. Older pins kept only the code after deletion.
Only member removal permits replacing an approved join. A cancelled pin alone,
device revocation or an uncertain result does not.

Content calls preserve the public runtime's synchronous snapshot boundary through
the lazy facade: bytes, room and context are captured before lookup. The facade
wipes its own plaintext on success or failure, including failure before the lower
runtime starts. The lower runtime owns its separate buffers through real native
settlement.

`makeClientRecovery` shares the mobile and same-origin Web vault orchestration.
The platform namespace remains a fixed composition choice. Creating a recovery
file creates an empty vault only: the user must save and reimport the exact file
before ciphertext upload. It does not enroll any workspace or authorize a device.
Reads may open a retired vault whose recovery identity is still valid; mutations
require the current vault. Mobile and Web entry points remain thin fixed-namespace wrappers.
Recovery files carry the signed-in site's canonical origin
([`recoveryServiceLocator`](../e2ee-client/README.md#recovery-service-locator)) through the
optional `serviceLocator` option. Omitted, it is the page's HTTP(S) origin, which suits the
hosted and self-hosted Web client; the mobile wrapper passes `VITE_SITE_URL`. Without a usable
origin every command refuses as `disabled`.
Recovery screens receive distinct errors for service outages, local storage
failures, concurrent backup changes and invalid recovery credentials. Web workspace
recovery uses the same error codes as vault recovery.

Cloud, pairing and recovery calls retry explicit HTTP 502, 503 or 504 at most three times,
after up to 100 ms, 300 ms and 800 ms (each randomly shortened by up to half). Each attempt
checks the original account or login before
sending and after settlement. The delay counts against the call's timeout: 90 s for
recovery, 30 s for the rest. Service refusals, canceled operations and other statuses
such as HTTP 560 fail immediately.

`makeRecoveryWorkspaces` is the shared per-workspace setup and restore engine.
The caller passes `platform: 'web' | 'mobile'`, the passkey port, and the closed
`personalEntryRecovery` commands. One vault unlock covers every selected workspace.
Each workspace publishes its own result; a bounded wait reports unconfirmed and
does not cancel the producer, its journal, or a committed submission. Only a
committed and verified setup is recoverable. Pending, conflict, and failure stay
unfinished. Entry pins use `lody-e2ee:<platform>:v1:entry-pins`, derived only from
that platform constant. Passkey PRF and recovery-file secrets stay inside the
scoped operation. Web's `makeWebRecovery` adds the browser passkey port. Mobile's
`makeMobileRecoveryWorkspaces` fixes `platform: 'mobile'`.

Optional account-pairing requester composition reuses each runtime's existing
owned host and retained offer. Relay history is verified by the public host before
the entry pin becomes ready; ready alone never means workspace keys were installed.

Web recovery uses `personalEntryRecovery` on the existing facade. Its setup command
borrows one labelled reader and releases exactly that label; other readers and
independent workspaces remain usable. Restore reuses the original offer/identity,
and only a verified committed outcome makes the entry pin ready.

### Partial restore

A partial restore also makes the entry pin ready, although the current workspace key is
still missing. Its journal stays partial, so restoring that workspace again finishes it.
Until then the recovery plan lists the workspace as uncovered, as on desktop, and
`recoveryWorkspacesPort.restore`, which restores uncovered workspaces, offers it again.

## Transport composition

The facade in [`src/entry.ts`](src/entry.ts) exposes the iroh methods when the
wrapper supplies the native port. Route selection uses those methods to detect
iroh support. The [mobile host test](../../apps/mobile-capacitor/tests/e2ee/mobile-host.test.ts)
exercises the path from the facade to the native plugin boundary.

## Remote CLI machines

Official cloud hosts pass `remoteMachineEndpoints: { deploymentUrl, ingressUrl }`
to `personalEntry` and forward its `ports` input to `personalCloudHostPorts`.
Only then does the facade expose the four platform remote-machine pairing methods.
Mobile supplies its existing build-time deployment/server origins; the private Web
composition must pass the same origins when adopting this revision. Missing or
invalid origins never affect ordinary workspace opens; creating a command refuses them.

The portable workflow in `@lody/e2ee-client/remote-machine` uses core possession,
credential-binding, ledger-command and key-distribution primitives. The authenticated
network adapter calls `e2eeMachinePairing.begin/inspect/authorizeExisting/cancel`
and the existing ledger append action. Location is untrusted display metadata.
A locally retained, verified ledger and active owner/admin/member personal device
are required; guest or lost access cannot start or approve.

The per-installation `:remote-machine:` IndexedDB journal preserves the exact signed
command, claimed public material and admission request before dispatch. Atomic CAS
rejects concurrent stale writers. Retry rechecks retained signatures and current
membership, resubmits the same admission and reads it back from verified local
history before delivering the current epoch key. A terminal server cancellation
archives originals only after verified settlement or its explicit no-reservation
receipt. Closing/logout preserves the journal; reopening Begin returns the same
command and Resume finishes an interrupted delivery.

[Pairing ownership and service boundaries](../../.agents/notes/implemented/feature/2026-10-27-e2ee-remote-machine-pairing.md)
explain why admission and machine-confirmed readiness remain separate. Tests use
real signatures, ledger replay, IndexedDB transactions and HPKE with synthetic
network boundaries; iOS 16.4 device and deployed Web acceptance remain separate.
