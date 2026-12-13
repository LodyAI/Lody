import { createHash, randomBytes } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

function resolveTsRootFromArgsOrEnv(): string {
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg === '--ts-root') {
      const next = process.argv[i + 1];
      if (!next) {
        throw new Error('--ts-root requires a prepared 3878436b5 TS worktree path');
      }
      return next;
    }
    if (arg.startsWith('--ts-root=')) {
      const val = arg.slice('--ts-root='.length);
      if (!val) {
        throw new Error('--ts-root= requires a prepared 3878436b5 TS worktree path');
      }
      return val;
    }
  }
  const fromEnv = process.env.E2EE_INTEROP_TS_WORKTREE;
  if (!fromEnv) {
    throw new Error(
      'Missing --ts-root / E2EE_INTEROP_TS_WORKTREE; refusing to load unpinned workspace TS modules'
    );
  }
  return fromEnv;
}

const RAW_TS_ROOT = resolveTsRootFromArgsOrEnv();
if (!fsSync.existsSync(RAW_TS_ROOT)) {
  throw new Error(`TS baseline root does not exist: ${RAW_TS_ROOT}`);
}
const TS_ROOT = fsSync.realpathSync(RAW_TS_ROOT);
const TS_SOURCE_ROOT = process.env.E2EE_INTEROP_TS_SOURCE_DIR
  ? fsSync.realpathSync(process.env.E2EE_INTEROP_TS_SOURCE_DIR)
  : null;
const RUST_REPO_ROOT = process.env.E2EE_INTEROP_RUST_REPO_ROOT
  ? fsSync.realpathSync(process.env.E2EE_INTEROP_RUST_REPO_ROOT)
  : null;

if (RUST_REPO_ROOT && TS_ROOT === RUST_REPO_ROOT) {
  throw new Error(
    `Refusing to load TS modules from Rust checkout (${RUST_REPO_ROOT}); pass detached 3878436b5 worktree`
  );
}

function isInsideDir(candidatePath: string, rootDir: string): boolean {
  return candidatePath === rootDir || candidatePath.startsWith(rootDir + path.sep);
}

function assertWorkspacePathProvenance(resolvedFile: string, label: string): string {
  const real = fsSync.realpathSync(resolvedFile);
  if (!isInsideDir(real, TS_ROOT)) {
    throw new Error(`Workspace module ${label} resolved outside TS baseline root: ${real}`);
  }
  if (RUST_REPO_ROOT && isInsideDir(real, RUST_REPO_ROOT)) {
    throw new Error(`Workspace module ${label} leaked from Rust checkout: ${real}`);
  }
  return real;
}

function assertDependencyPathProvenance(resolvedFile: string, label: string): string {
  const real = fsSync.realpathSync(resolvedFile);
  const allowedByWorktree = isInsideDir(real, TS_ROOT);
  const allowedBySource = TS_SOURCE_ROOT ? isInsideDir(real, TS_SOURCE_ROOT) : false;
  if (!allowedByWorktree && !allowedBySource) {
    throw new Error(
      `Dependency ${label} resolved outside prepared 3878436b5 TS baseline (${TS_ROOT}${
        TS_SOURCE_ROOT ? `, ${TS_SOURCE_ROOT}` : ''
      }): ${real}`
    );
  }
  if (RUST_REPO_ROOT && isInsideDir(real, RUST_REPO_ROOT)) {
    throw new Error(`Dependency ${label} leaked from Rust checkout: ${real}`);
  }
  return real;
}

function findEnclosingPackageVersion(entryPath: string, expectedName: string): string {
  let dir = path.dirname(entryPath);
  for (;;) {
    const pkgJsonPath = path.join(dir, 'package.json');
    if (fsSync.existsSync(pkgJsonPath)) {
      const pkg = JSON.parse(fsSync.readFileSync(pkgJsonPath, 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === expectedName && pkg.version) {
        return pkg.version;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`Could not locate package.json for ${expectedName} above ${entryPath}`);
    }
    dir = parent;
  }
}

const sharedPkgUrl = pathToFileURL(
  assertWorkspacePathProvenance(
    path.join(TS_ROOT, 'packages/shared/package.json'),
    'packages/shared/package.json'
  )
).href;
const e2eeCorePkgUrl = pathToFileURL(
  assertWorkspacePathProvenance(
    path.join(TS_ROOT, 'packages/e2ee-core/package.json'),
    'packages/e2ee-core/package.json'
  )
).href;
const clientE2eePkgUrl = pathToFileURL(
  assertWorkspacePathProvenance(
    path.join(TS_ROOT, 'packages/client-e2ee/package.json'),
    'packages/client-e2ee/package.json'
  )
).href;

const resolvedWorkspaceModules: Record<string, string> = {};
const resolvedPackages: Record<string, string> = {};

const importFromTsBaseline = (relPath: string) => {
  const realPath = assertWorkspacePathProvenance(path.join(TS_ROOT, relPath), relPath);
  resolvedWorkspaceModules[relPath] = realPath;
  return import(pathToFileURL(realPath).href);
};
const resolveEsmPkg = (parentUrl: string, specifier: string) =>
  assertDependencyPathProvenance(fileURLToPath(import.meta.resolve(specifier, parentUrl)), specifier);
const importPkg = (parentUrl: string, specifier: string) => {
  const realPath = resolveEsmPkg(parentUrl, specifier);
  resolvedPackages[specifier] = realPath;
  return import(pathToFileURL(realPath).href);
};

const streamsClientEntry = resolveEsmPkg(e2eeCorePkgUrl, '@loro-dev/streams-client');
const streamsClientVersion = findEnclosingPackageVersion(streamsClientEntry, '@loro-dev/streams-client');
if (streamsClientVersion !== '0.17.2') {
  throw new Error(
    `@loro-dev/streams-client version mismatch: got ${streamsClientVersion}, expected 0.17.2 per 3878436b5`
  );
}
const riverrunEntry = resolveEsmPkg(sharedPkgUrl, '@loro-dev/sqlite-riverrun');
const sqliteRiverrunVersion = findEnclosingPackageVersion(riverrunEntry, '@loro-dev/sqlite-riverrun');
if (sqliteRiverrunVersion !== '0.5.0') {
  throw new Error(
    `@loro-dev/sqlite-riverrun version mismatch: got ${sqliteRiverrunVersion}, expected 0.5.0 per 3878436b5`
  );
}

const [
  effectMod,
  convexServerMod,
  loroCrdtMod,
  loroRepoClientMod,
  loroRepoEngineMod,
  riverrunMod,
  cloudApiMod,
  e2eeCoreProto,
  e2eeCoreServices,
  e2eeCoreNodeSqlite,
  e2eeCoreBrowserCrypto,
  e2eeCorePqWasm,
  e2eeClientMod,
  e2eeClientAccountPairing,
  e2eeClientAccountRequester,
  clientE2eeNetwork,
  clientE2eeAccountPairing,
  nativeRepoMod,
  nativeEncryptedMod,
  nativeDocsMod,
] = await Promise.all([
  importPkg(sharedPkgUrl, 'effect'),
  importPkg(clientE2eePkgUrl, 'convex/server'),
  importPkg(sharedPkgUrl, 'loro-crdt'),
  importPkg(sharedPkgUrl, '@loro-dev/loro-repo-client'),
  importPkg(sharedPkgUrl, '@loro-dev/loro-repo-engine'),
  importPkg(sharedPkgUrl, '@loro-dev/sqlite-riverrun'),
  importFromTsBaseline('packages/cloud-api/src/index.ts'),
  importFromTsBaseline('packages/e2ee-core/src/protocol/index.ts'),
  importFromTsBaseline('packages/e2ee-core/src/services/index.ts'),
  importFromTsBaseline('packages/e2ee-core/src/adapters/node-sqlite/index.ts'),
  importFromTsBaseline('packages/e2ee-core/src/adapters/browser-crypto/index.ts'),
  importFromTsBaseline('packages/e2ee-core/src/internal/crypto/pq-signature-wasm.ts'),
  importFromTsBaseline('packages/e2ee-client/src/index.ts'),
  importFromTsBaseline('packages/e2ee-client/src/account-pairing.ts'),
  importFromTsBaseline('packages/e2ee-client/src/account-requester.ts'),
  importFromTsBaseline('packages/client-e2ee/src/network.ts'),
  importFromTsBaseline('packages/client-e2ee/src/account-pairing.ts'),
  importFromTsBaseline('packages/shared/src/node/native-repo.ts'),
  importFromTsBaseline('packages/shared/src/node/native-encrypted-workspace.ts'),
  importFromTsBaseline('packages/shared/src/node/native-docs.ts'),
]);

const { Context, Effect, Exit, Layer, Result, Scope } = effectMod;
const { getFunctionName } = convexServerMod;
const { LoroDoc, LoroList, LoroMap, LoroText } = loroCrdtMod;
const { META_ROOM } = loroRepoClientMod;
const { spawnDetachedHost } = loroRepoEngineMod as {
  spawnDetachedHost: (command: string, args: string[], opts: { env: Record<string, string> }) => number;
};
const { startDevServer } = riverrunMod;
const { api } = cloudApiMod;
const {
  Bytes,
  accountUserId,
  commitEpochKey,
  decodeRecord,
  isEpochPublication,
  prepareDeviceAdmission,
  signDeviceCredentialBinding,
  signGenesisRecord,
  verifyLedger,
  hashRecordBytes,
  deviceIdHex,
  transportKeyHex,
} = e2eeCoreProto;
const {
  CLIENT_IDENTITY_PURPOSES,
  ClientApprovalEvidenceStore,
  ClientCustodyWriter,
  ClientIdentityOriginals,
  ClientInstallationStore,
  ClientKeyCustody,
  ClientPairingOriginalStore,
  LedgerFeedStore,
  LocalStoreError,
  WorkspaceScope,
} = e2eeCoreServices;
const {
  sqliteDeliveryOutbox,
  sqliteDistributionJournal,
  sqliteEpochCandidateStore,
  sqliteInstalledKeyStore,
  sqliteLedgerFeedStore,
  sqliteLedgerPinStore,
  sqliteReceiveJournal,
  sqliteRepairJournal,
  sqliteSubmissionJournal,
} = e2eeCoreNodeSqlite;
const { importBrowserDevice } = e2eeCoreBrowserCrypto;
const { wasmP384Key } = e2eeCorePqWasm;
const {
  accountPairingOffer,
  credentialPacket,
  makeOwnedPersonalDeviceHost,
  makePersonalWorkspaceRuntime,
  openLedgerSigner,
  personalLedgerControl,
} = e2eeClientMod;
const { makeAccountPairing } = e2eeClientAccountPairing;
const { makePortableAccountPairingApprover } = e2eeClientAccountRequester;
const { makePersonalCloudNetwork } = clientE2eeNetwork;
const { makePersonalCloudAccountPairingPorts } = clientE2eeAccountPairing;
const { connectNativeRepo, nativeWriteOptions } = nativeRepoMod;
const {
  NATIVE_CONTENT_REMOTE_ID,
  attachNativeEncryptedWorkspace,
  nativeLocalIdentities,
  nativePendingWipeMarker,
} = nativeEncryptedMod;
const { commitDocUpdates, createDocRoom, createNativeRemoteHistoryPort } = nativeDocsMod;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const unhex = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, 'hex'));
const sha256Hex = (value: Uint8Array | string): string =>
  createHash('sha256').update(value).digest('hex');

const nativeRepoHostLauncher = () => {
  const hookPath = assertWorkspacePathProvenance(
    path.join(TS_ROOT, 'apps/electron/scripts/node-test-ts-resolve.mjs'),
    'apps/electron/scripts/node-test-ts-resolve.mjs'
  );
  const hostPath = assertWorkspacePathProvenance(
    path.join(TS_ROOT, 'packages/shared/tests/fixtures/native-repo-host.mjs'),
    'packages/shared/tests/fixtures/native-repo-host.mjs'
  );
  return {
    command: process.execPath,
    args: [
      '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
      '--experimental-strip-types',
      '--import',
      hookPath,
      hostPath,
    ],
    spawn: (command: string, args: string[], env: Record<string, string>) => {
      const pid = spawnDetachedHost(command, args, { env });
      if (Number.isInteger(pid) && pid > 0) {
        state.detachedHostPids.add(pid);
      }
      return pid;
    },
  };
};

function createLoopbackConvexClient(origin: string, bearerToken: string) {
  const invoke = async (kind: 'query' | 'mutation' | 'action', ref: unknown, args: unknown) => {
    const fnName = getFunctionName(ref as Parameters<typeof getFunctionName>[0]);
    const resp = await fetch(`${origin}/api/${kind}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify({ path: fnName, args: args ?? {} }),
    });
    const text = await resp.text();
    let payload: {
      status?: string;
      value?: unknown;
      errorMessage?: string;
      errorData?: unknown;
    };
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`convex_${kind}_${fnName}_bad_json_${resp.status}: ${text}`);
    }
    if (!resp.ok || payload.status !== 'success') {
      const err = Object.assign(
        new Error(payload.errorMessage ?? `convex ${kind} ${fnName} failed (${resp.status})`),
        {
          ...(payload.errorData !== undefined ? { data: payload.errorData } : {}),
        }
      );
      throw err;
    }
    return payload.value;
  };
  return {
    query: (ref: unknown, args: unknown) => invoke('query', ref, args),
    mutation: (ref: unknown, args: unknown) => invoke('mutation', ref, args),
    action: (ref: unknown, args: unknown) => invoke('action', ref, args),
  };
}

function makeTestAesCustody() {
  let kek: CryptoKey | null = null;
  const originals = new Map<string, Uint8Array>();

  const aadBytes = (installationId: string, purpose: string) =>
    new TextEncoder().encode(`${installationId}:${purpose}`);

  return (binding: { readonly installationId: string }) =>
    Layer.mergeAll(
      Layer.succeed(ClientKeyCustody, {
        binding,
        status: () => Effect.sync(() => (kek ? ('available' as const) : ('missing' as const))),
        create: () =>
          Effect.promise(async () => {
            kek ??= await crypto.subtle.generateKey(
              { name: 'AES-GCM', length: 256 },
              false,
              ['encrypt', 'decrypt']
            );
          }),
        wrap: (purpose: string, body: Uint8Array) =>
          Effect.promise(async () => {
            if (!kek) throw new Error('e2ee_missing_kek');
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const ct = new Uint8Array(
              await crypto.subtle.encrypt(
                { name: 'AES-GCM', iv, additionalData: aadBytes(binding.installationId, purpose) },
                kek,
                new Uint8Array(body)
              )
            );
            const blob = new Uint8Array(1 + iv.length + ct.length);
            blob[0] = 1;
            blob.set(iv, 1);
            blob.set(ct, 1 + iv.length);
            if (
              (CLIENT_IDENTITY_PURPOSES as readonly string[]).includes(purpose) &&
              !originals.has(purpose)
            ) {
              originals.set(purpose, new Uint8Array(blob));
            }
            return blob;
          }),
        unwrap: (purpose: string, blob: Uint8Array) =>
          Effect.promise(async () => {
            if (!kek) throw new Error('e2ee_missing_kek');
            const iv = blob.subarray(1, 13);
            const ct = blob.subarray(13);
            return new Uint8Array(
              await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv, additionalData: aadBytes(binding.installationId, purpose) },
                kek,
                new Uint8Array(ct)
              )
            );
          }),
        delete: () =>
          Effect.sync(() => {
            kek = null;
          }),
      }),
      Layer.succeed(ClientIdentityOriginals, {
        binding,
        read: () =>
          Effect.sync(() =>
            [...originals.entries()].map(([purpose, blob]) => ({
              purpose,
              blob: new Uint8Array(blob),
            }))
          ),
      })
    );
}

function makeMemoryAccountPairingStore() {
  const terminal = new Map<string, string>();
  const requests: unknown[] = [];
  const joined = new Map<string, Set<string>>();
  const approved = new Map<string, { request: Uint8Array; requestTag: string }>();
  const admissions = new Map<string, Record<string, unknown>>();
  const key = (wsId: string, signingKey: string) => `${wsId}\u0000${signingKey}`;
  return {
    terminal: (id: string) => Effect.sync(() => terminal.get(id) ?? null),
    settle: (id: string, _role: string, state: string) =>
      Effect.sync(() => {
        if (!terminal.has(id)) terminal.set(id, state);
      }),
    latestRequest: () => Effect.sync(() => requests.at(-1) ?? null),
    hasRequest: (id: string) =>
      Effect.sync(() => requests.some((item: { lookupId?: string }) => item.lookupId === id)),
    insertRequest: (record: unknown) =>
      Effect.sync(() => {
        requests.push(record);
      }),
    joined: (id: string) => Effect.sync(() => new Set(joined.get(id) ?? [])),
    addJoined: (id: string, wsId: string) =>
      Effect.sync(() => void joined.set(id, new Set([...(joined.get(id) ?? []), wsId]))),
    approvedRequest: (id: string) => Effect.sync(() => approved.get(id) ?? null),
    putApprovedRequest: (id: string, request: Uint8Array, requestTag: string) =>
      Effect.sync(() => {
        if (!approved.has(id)) approved.set(id, { request, requestTag });
      }),
    admission: (wsId: string, signingKey: string) =>
      Effect.sync(() => admissions.get(key(wsId, signingKey)) ?? null),
    insertAdmission: (record: { workspaceId: string; signingKey: string }) =>
      Effect.sync(() => {
        admissions.set(key(record.workspaceId, record.signingKey), record);
      }),
    deleteAdmission: (wsId: string, signingKey: string, requestId: string) =>
      Effect.sync(() => {
        const cur = admissions.get(key(wsId, signingKey)) as { requestId?: string } | undefined;
        if (cur?.requestId === requestId) admissions.delete(key(wsId, signingKey));
      }),
    admissionCount: (lookupId: string) =>
      Effect.sync(
        () => [...admissions.values()].filter((r: { lookupId?: string }) => r.lookupId === lookupId).length
      ),
  };
}

interface State {
  streamsServer: { baseUrl: string; close(): Promise<void> } | null;
  nativeConn: { client: unknown; close(): Promise<void> } | null;
  nativeHandle: { refresh(): Promise<void>; close(): void } | null;
  runtime: {
    open: (...args: unknown[]) => Promise<unknown>;
    close: (...args: unknown[]) => Promise<void>;
    refresh: (...args: unknown[]) => Promise<unknown>;
    ledgerView: (id: string) => Promise<{ status: unknown; recordsHex: string[] }>;
    revokeDeviceAndRotate: (id: string, transportKeyHex: string) => Promise<void>;
    contentStreamsToken: (id: string, rejected?: string) => Promise<{
      token: string;
      bucketId: string;
      gatewayBaseUrl: string;
      expiresIn: number;
    }>;
    accountApproval: () => Promise<{
      release: () => Promise<void>;
      device: string;
      deviceId: string;
      sign: (row: { possessionEvidence: Uint8Array }) => Promise<unknown>;
      settle: (record: Uint8Array, refresh?: boolean) => Promise<unknown>;
      original?: (row: { possessionEvidence: Uint8Array }) => Promise<Uint8Array | null>;
      checkpoint?: () => Promise<{ headHash: string; length: number; position?: string }>;
      ingest?: (page: unknown) => Promise<void>;
      prepareDelivery?: (recipient: string) => Promise<{ id: string; frameHex: string } | null>;
      access: () => Promise<{ workspaceId: string; credential: string }>;
      refresh: () => Promise<void>;
      keyRound: (mode?: 'full' | 'distribute', recipients?: readonly string[]) => Promise<void>;
      keyDeliveryEvidence: (device: string) => Promise<unknown>;
    }>;
  } | null;
  accountPairing: {
    inspectAccountPairing: (code: string) => unknown;
    approveAccountPairing: (opts: {
      pairingString: string;
      requestId: string;
      workspaceIds: string[];
    }) => unknown;
  } | null;
  peerScope: unknown | null;
  runtimeScope: unknown | null;
  detachedHostPids: Set<number>;
  secretBuffers: Uint8Array[];
  nowMs: number;
  repoDir: string;
  workspaceId: string;
  genesisHash: string;
  genesis: unknown | null;
  accountId: string;
  tsDeviceId: string;
  tsSigningPublicKey: string;
  deviceId: { toBytes(): Uint8Array } | null;
  signatureSeed: Uint8Array | null;
  epoch0Key: Uint8Array | null;
  fatalErrors: string[];
  approveDiagnostics: string[];
  closeAll: (() => Promise<void>) | null;
}

const state: State = {
  streamsServer: null,
  nativeConn: null,
  nativeHandle: null,
  runtime: null,
  accountPairing: null,
  peerScope: null,
  runtimeScope: null,
  detachedHostPids: new Set(),
  secretBuffers: [],
  nowMs: 0,
  repoDir: '',
  workspaceId: '',
  genesisHash: '',
  genesis: null,
  accountId: '',
  tsDeviceId: '',
  tsSigningPublicKey: '',
  deviceId: null,
  signatureSeed: null,
  epoch0Key: null,
  fatalErrors: [],
  approveDiagnostics: [],
  closeAll: null,
};

async function terminateOwnedDetachedHosts(): Promise<void> {
  const pids = [...state.detachedHostPids];
  state.detachedHostPids.clear();
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Ignore ESRCH if the host already exited.
    }
  }
}

function zeroSecretBuffers(): void {
  for (const buf of state.secretBuffers) {
    buf.fill(0);
  }
  state.secretBuffers.length = 0;
  state.signatureSeed = null;
  state.epoch0Key = null;
}

function registerEarlyCleanup(): void {
  if (state.closeAll) return;
  state.closeAll = async () => {
    const handle = state.nativeHandle;
    state.nativeHandle = null;
    handle?.close();

    const conn = state.nativeConn;
    state.nativeConn = null;
    await conn?.close().catch(() => {});

    await terminateOwnedDetachedHosts();

    const rt = state.runtime;
    state.runtime = null;
    if (rt && state.workspaceId && state.accountId) {
      await rt.close(state.workspaceId, state.accountId, 'ts-approver').catch(() => {});
    }

    const rScope = state.runtimeScope;
    state.runtimeScope = null;
    if (rScope) {
      await Effect.runPromise(Scope.close(rScope as never, Exit.void)).catch(() => {});
    }

    const pScope = state.peerScope;
    state.peerScope = null;
    if (pScope) {
      await Effect.runPromise(Scope.close(pScope as never, Exit.void)).catch(() => {});
    }

    const srv = state.streamsServer;
    state.streamsServer = null;
    await srv?.close().catch(() => {});

    zeroSecretBuffers();
  };
}

async function handleInit(params: {
  tempDir: string;
  convexOrigin: string;
  bearerToken: string;
  accountId: string;
  workspaceId: string;
  workspaceName: string;
  bucketId: string;
  nowMs: number;
}) {
  const {
    tempDir,
    convexOrigin,
    bearerToken,
    accountId,
    workspaceId,
    workspaceName,
    bucketId,
    nowMs,
  } = params;
  if (!Number.isFinite(nowMs) || nowMs <= 0) {
    throw new Error(`handleInit requires finite positive nowMs, got ${String(nowMs)}`);
  }

  // Register teardown before allocating any sockets, scopes, or keys so init failures clean up too.
  registerEarlyCleanup();
  state.nowMs = nowMs;
  state.workspaceId = workspaceId;
  state.accountId = accountId;

  const sqliteDir = path.join(tempDir, 'ts-e2ee-sqlite');
  const repoDir = path.join(tempDir, 'ts-native-repo');
  const riverrunDir = path.join(tempDir, 'ts-riverrun');
  state.repoDir = repoDir;
  await fs.mkdir(sqliteDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(repoDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(riverrunDir, { recursive: true, mode: 0o700 });

  const streamsServer = await startDevServer({
    host: '127.0.0.1',
    port: 0,
    dbPath: path.join(riverrunDir, 'riverrun.sqlite'),
    protocol: 'http1',
  });
  state.streamsServer = streamsServer;
  const bucketResp = await fetch(`${streamsServer.baseUrl}/ds/${bucketId}`, { method: 'PUT' });
  if (!bucketResp.ok && bucketResp.status !== 204 && bucketResp.status !== 409) {
    throw new Error(`failed to create Durable Streams bucket ${bucketId}: ${bucketResp.status}`);
  }

  const signatureSeed = randomBytes(32);
  const signingPrivate = randomBytes(32);
  const encryptionPrivate = randomBytes(32);
  const epoch0Key = randomBytes(32);
  const credentialBytes = randomBytes(32);
  const membershipIdBytes = randomBytes(16);
  state.secretBuffers.push(
    signatureSeed,
    signingPrivate,
    encryptionPrivate,
    epoch0Key,
    credentialBytes
  );
  state.signatureSeed = signatureSeed;
  state.epoch0Key = epoch0Key;

  const peerScope = Effect.runSync(Scope.make());
  state.peerScope = peerScope;

  const userId = Result.getOrThrow(accountUserId(accountId));
  const browserDevice = await Effect.runPromise(
    importBrowserDevice({
      signingPrivate,
      encryptionPrivate,
    }).pipe(Scope.provide(peerScope))
  );
  const ledgerSigner = await Effect.runPromise(
    openLedgerSigner(signatureSeed, browserDevice).pipe(Scope.provide(peerScope))
  );
  const deviceId = Result.getOrThrow(Bytes.deviceId(ledgerSigner.deviceId));
  state.deviceId = deviceId;
  const signedGenesis = await Effect.runPromise(
    signGenesisRecord({
      signer: ledgerSigner,
      initialKey: Result.getOrThrow(Bytes.epochKey(epoch0Key)),
      userId,
      membershipId: Result.getOrThrow(Bytes.membershipId(membershipIdBytes)),
    })
  );

  const genesis = signedGenesis.genesis;
  const genesisHash = hex(genesis.toBytes());
  const genesisRecordHex = hex(signedGenesis.record);
  const membershipIdHex = hex(membershipIdBytes);
  const tsDeviceId = hex(deviceId.toBytes());
  const tsSigningPublicKey = hex(browserDevice.publicKey.toBytes());
  const credentialHex = hex(credentialBytes);
  const credentialHash = sha256Hex(credentialBytes);

  const convexClient = createLoopbackConvexClient(convexOrigin, bearerToken);
  const createReply = (await convexClient.action(api.e2eeWorkspaces.create, {
    workspaceId,
    name: workspaceName,
    slug: workspaceId,
    requestId: `create-${workspaceId}`,
    genesisRecordHex,
    genesisHash,
    membershipId: membershipIdHex,
    deviceId: tsDeviceId,
    credentialHash,
  })) as { workspaceId: string; genesisHash: string };

  if (createReply.workspaceId !== workspaceId || createReply.genesisHash !== genesisHash) {
    throw new Error('loopback e2eeWorkspaces:create returned mismatched binding');
  }

  const scopeBinding = {
    accountId,
    workspaceId,
    genesis,
    device: browserDevice.publicKey,
    deviceId,
    installationId: sha256Hex(`lody-e2ee/interop/v1\0${accountId}\0${workspaceId}`),
  };

  const offer = accountPairingOffer(
    { workspaceId, genesis },
    { genesisRecordHex, membershipId: membershipIdHex }
  );

  const aesCustody = makeTestAesCustody();
  const wsScopeLayer = Layer.succeed(WorkspaceScope, { genesis });
  const keyStoresLayer = Layer.mergeAll(
    sqliteInstalledKeyStore({ path: path.join(sqliteDir, 'installed-keys.sqlite'), mode: 'create-or-open' }),
    sqliteReceiveJournal({ path: path.join(sqliteDir, 'receive.sqlite'), mode: 'create-or-open' }),
    sqliteRepairJournal({ path: path.join(sqliteDir, 'repair.sqlite'), mode: 'create-or-open' }),
    sqliteDistributionJournal({ path: path.join(sqliteDir, 'distribution.sqlite'), mode: 'create-or-open' }),
    sqliteDeliveryOutbox({ path: path.join(sqliteDir, 'outbox.sqlite'), mode: 'create-or-open' }),
    sqliteEpochCandidateStore({ path: path.join(sqliteDir, 'epoch-candidates.sqlite'), mode: 'create-or-open' })
  ).pipe(Layer.provide(wsScopeLayer));

  let currentInstallation: Record<string, unknown> | null = null;
  const retiredInstallations: Record<string, unknown>[] = [];
  const installationStoreLayer = Layer.succeed(ClientInstallationStore, {
    scope: { accountId, workspaceId, genesis },
    read: () => Effect.sync(() => currentInstallation),
    readRetired: (b: { installationId: string; device: { equals(x: unknown): boolean } }) =>
      Effect.sync(
        () =>
          retiredInstallations.find(
            (row: { binding: { installationId: string; device: unknown } }) =>
              row.binding.installationId === b.installationId && row.binding.device.equals(b.device)
          ) ?? null
      ),
    compareAndSet: (expected: number | null, next: Record<string, unknown>) =>
      Effect.sync(() => {
        const curRev = (currentInstallation as { revision?: number } | null)?.revision ?? null;
        if (curRev !== expected) throw new Error('installation_cas_conflict');
        currentInstallation = next;
      }),
    replace: (expected: number, next: Record<string, unknown>) =>
      Effect.sync(() => {
        const curRev = (currentInstallation as { revision?: number } | null)?.revision;
        if (curRev !== expected || !currentInstallation) throw new Error('installation_cas_conflict');
        retiredInstallations.push({ ...currentInstallation, phase: 'retired' });
        currentInstallation = next;
      }),
  });

  const writerLayer = Layer.succeed(ClientCustodyWriter, {
    scope: { accountId, workspaceId, genesis },
    run: (work: unknown) => work,
  });

  const pairingOriginals = new Map<string, { key: unknown; value: unknown }>();
  const pairingKeyStr = (k: {
    accountId: string;
    workspaceId: string;
    pairingSessionId: string;
    purpose: string;
  }) => `${k.accountId}:${k.workspaceId}:${k.pairingSessionId}:${k.purpose}`;
  const pairingOrigLayer = Layer.succeed(ClientPairingOriginalStore, {
    load: (k: Parameters<typeof pairingKeyStr>[0]) =>
      Effect.sync(() => pairingOriginals.get(pairingKeyStr(k))?.value ?? null),
    compareAndSet: (
      k: Parameters<typeof pairingKeyStr>[0],
      expectedRev: number | null,
      next: { revision: number; original: Uint8Array; receipt: Uint8Array | null }
    ) =>
      Effect.sync(() => {
        const id = pairingKeyStr(k);
        const cur = (pairingOriginals.get(id)?.value as { revision?: number } | undefined) ?? null;
        if ((cur?.revision ?? null) !== expectedRev) throw new Error('pairing_orig_cas_conflict');
        pairingOriginals.set(id, { key: k, value: next });
      }),
    list: () => Effect.sync(() => ({ entries: [...pairingOriginals.values()], next: null })),
  });

  const evidencePages = new Map<string, readonly Uint8Array[]>();

  const network = makePersonalCloudNetwork({
    client: convexClient,
    currentAccount: () => Effect.succeed(accountId),
    scope: { accountId, workspaceId, genesis },
  });

  const baseSqliteStores = Layer.mergeAll(
    sqliteLedgerFeedStore({ path: path.join(sqliteDir, 'ledger-feed.sqlite'), mode: 'create-or-open' }),
    sqliteLedgerPinStore({ path: path.join(sqliteDir, 'ledger-pin.sqlite'), mode: 'create-or-open' }),
    sqliteSubmissionJournal({ path: path.join(sqliteDir, 'submissions.sqlite') })
  ).pipe(Layer.provideMerge(wsScopeLayer));

  // Prepare the initial installation, credential packet, pairing original, and sealed epoch 0 key.
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const storesLayer = Layer.mergeAll(installationStoreLayer, writerLayer, pairingOrigLayer);
        const storesCtx = yield* Layer.build(storesLayer);
        const custodyCtx = yield* Layer.build(
          aesCustody(scopeBinding).pipe(Layer.provide(Layer.succeedContext(storesCtx)))
        );
        const custody = Context.get(custodyCtx, ClientKeyCustody);
        yield* custody.create();
        const packet = yield* Effect.fromResult(
          credentialPacket(scopeBinding, offer, credentialBytes)
        );
        const wrapped = [
          {
            purpose: 'signature-seed',
            blob: yield* custody.wrap('signature-seed', signatureSeed),
          },
          {
            purpose: 'transport-private-key',
            blob: yield* custody.wrap('transport-private-key', signingPrivate),
          },
          {
            purpose: 'encryption-private-key',
            blob: yield* custody.wrap('encryption-private-key', encryptionPrivate),
          },
          {
            purpose: 'device-credential',
            blob: yield* custody.wrap('device-credential', packet),
          },
        ];
        const installations = Context.get(storesCtx, ClientInstallationStore);
        yield* installations.compareAndSet(null, {
          binding: scopeBinding,
          revision: 0,
          phase: 'ready',
          wrapped,
        });

        const proof = yield* prepareDeviceAdmission({
          genesis,
          membershipId: Result.getOrThrow(Bytes.membershipId(membershipIdBytes)),
          kind: 'personal',
          signer: ledgerSigner,
        });
        const bound = yield* signDeviceCredentialBinding({
          genesis,
          pairingSessionId: unhex(offer.pairingSessionId),
          credentialHash: unhex(credentialHash),
          signer: ledgerSigner,
        });
        const requestHex = hex(
          new TextEncoder().encode(
            JSON.stringify({
              ...offer,
              deviceId: tsDeviceId,
              signingPublicKey: tsSigningPublicKey,
              encryptionPublicKey: hex(browserDevice.enc.toBytes()),
              credentialHash,
              possessionEvidence: hex(proof.evidence),
              bindingSignature: hex(bound),
              protection: 'web-crypto',
            })
          )
        );
        const pairings = Context.get(storesCtx, ClientPairingOriginalStore);
        yield* pairings.compareAndSet(
          {
            ...scopeBinding,
            pairingSessionId: offer.pairingSessionId,
            purpose: 'request',
          },
          null,
          {
            revision: 1,
            original: new TextEncoder().encode(
              JSON.stringify({
                version: 1,
                binding: {
                  accountId,
                  workspaceId,
                  genesis: genesisHash,
                  device: tsSigningPublicKey,
                  deviceId: tsDeviceId,
                  installationId: scopeBinding.installationId,
                },
                offer,
                requestHex,
                replacing: null,
              })
            ),
            receipt: null,
          }
        );

        const purpose = new TextEncoder().encode('lody-e2ee/local-epoch-key/v1\0');
        const commitment = Result.getOrThrow(
          commitEpochKey(genesis, 0, Result.getOrThrow(Bytes.epochKey(epoch0Key)))
        );
        const body = new Uint8Array(purpose.length + 32 + 32 + 4 + 32 + 32);
        body.set(purpose);
        body.set(genesis.toBytes(), purpose.length);
        body.set(deviceId.toBytes(), purpose.length + 32);
        new DataView(body.buffer).setUint32(purpose.length + 64, 0);
        body.set(commitment.toBytes(), purpose.length + 68);
        body.set(epoch0Key, purpose.length + 100);
        const epochBlob = yield* custody.wrap('installed-epoch-key', body);
        body.fill(0);

        const initialKeyStoreLayer = sqliteInstalledKeyStore({
          path: path.join(sqliteDir, 'installed-keys.sqlite'),
          mode: 'create-or-open',
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              wsScopeLayer,
              Layer.succeed(e2eeCoreServices.DeviceIdentity, {
                signer: browserDevice,
                ledgerSigner,
                encryptionKeyPair: browserDevice.encryption,
              })
            )
          )
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const keyCtx = yield* Layer.build(initialKeyStoreLayer);
            const installedKeyStore = Context.get(keyCtx, e2eeCoreServices.InstalledKeyStore);
            yield* installedKeyStore.insertIfAbsent(0, epochBlob);
          })
        );
      })
    )
  );

  const platformLayer = Layer.succeed(e2eeClientMod.PersonalHostPlatform, {
    scope: { accountId, workspaceId, genesis },
    protection: 'web-crypto',
    custody: (b: { readonly installationId: string }) => aesCustody(b),
    control: (_b: unknown, credentialBytesArg: Uint8Array, approval: unknown) => {
      const ledgerPorts = network.ledger(hex(credentialBytesArg));
      return personalLedgerControl({ approval }).pipe(
        Layer.provide(
          Layer.mergeAll(
            wsScopeLayer,
            baseSqliteStores,
            Layer.succeed(e2eeCoreServices.LedgerFeedSource, ledgerPorts.source),
            Layer.succeed(e2eeCoreServices.LedgerLog, ledgerPorts.log)
          )
        )
      );
    },
    keys: (_b: unknown, credArg: Uint8Array) => {
      const credHexArg = hex(credArg);
      return Layer.mergeAll(
        keyStoresLayer,
        Layer.succeed(e2eeCoreServices.KeyMailbox, network.mailbox(credHexArg)),
        Layer.succeed(e2eeCoreServices.EpochStagingStore, network.staging(credHexArg)),
        Layer.succeed(e2eeCoreServices.EpochPublicationSource, {
          current: (verified: {
            genesis: { equals(x: unknown): boolean };
            length: number;
            inspectState(): { epoch: { number: number } };
          }) =>
            Effect.scoped(
              Effect.gen(function* () {
                if (!verified.genesis.equals(genesis)) {
                  return yield* new LocalStoreError({
                    store: 'EpochPublicationSource',
                    reason: 'corrupt',
                  });
                }
                const epoch = verified.inspectState().epoch.number;
                if (epoch === 0) return new Uint8Array(signedGenesis.record);
                const feedCtx = yield* Layer.build(
                  sqliteLedgerFeedStore({
                    path: path.join(sqliteDir, 'ledger-feed.sqlite'),
                    mode: 'open',
                  }).pipe(Layer.provide(wsScopeLayer))
                );
                const stored = yield* Context.get(feedCtx, LedgerFeedStore).load(16384);
                if (!stored) return null;
                for (let i = stored.records.length - 1; i >= 0; i--) {
                  if (stored.originCount + i >= verified.length) continue;
                  const parsed = yield* Effect.fromResult(decodeRecord(stored.records[i])).pipe(
                    Effect.mapError(
                      () =>
                        new LocalStoreError({
                          store: 'EpochPublicationSource',
                          reason: 'corrupt',
                        })
                    )
                  );
                  if (
                    parsed.body.type === 'ordinary' &&
                    isEpochPublication(parsed.body.operation) &&
                    parsed.body.operation.epoch === epoch
                  ) {
                    return new Uint8Array(stored.records[i]);
                  }
                }
                return null;
              })
            ),
        })
      );
    },
    evidence: () =>
      Layer.succeed(ClientApprovalEvidenceStore, {
        load: (sessionId: string) => Effect.sync(() => evidencePages.get(sessionId) ?? null),
        retain: (sessionId: string, pages: readonly Uint8Array[]) =>
          Effect.sync(() => {
            const copy = pages.map((page) => new Uint8Array(page));
            evidencePages.set(sessionId, copy);
            return copy;
          }),
      }),
    contentToken: (_binding: unknown, credArg: Uint8Array, req: { rejectedToken?: string }) =>
      network.contentToken(hex(credArg), req),
  });

  const remoteLayer = Layer.succeed(e2eeClientMod.PersonalHostRemote, {
    accountId,
    exchange: network.remote.exchange,
    joinSource: network.remote.joinSource,
  });

  const hostPorts = Layer.mergeAll(
    platformLayer,
    remoteLayer,
    installationStoreLayer,
    writerLayer,
    pairingOrigLayer
  );

  // Accept the workspace history into the host once before opening the workspace runtime.
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* makeOwnedPersonalDeviceHost(hostPorts);
        yield* host.acceptAccountHistory({
          genesisRecordHex,
          membershipId: membershipIdHex,
          pages: [
            {
              workspaceId,
              genesisHash,
              checkpoint: { length: 1, headHash: genesisHash },
              startIndex: 0,
              recordsHex: [genesisRecordHex],
              position: 'genesis',
              nextCursor: null,
            },
          ],
        });
        yield* host.close();
      })
    )
  );

  const runtimeScope = Effect.runSync(Scope.make());
  state.runtimeScope = runtimeScope;
  const runtime = await Effect.runPromise(
    makePersonalWorkspaceRuntime({
      accountId,
      workspaceId,
      genesisHash,
      ports: hostPorts,
      retainedOffer: () => Effect.succeed(offer),
      account: () => Effect.succeed({ userId: accountId, source: 'network' as const }),
      ledgerRecords: (view: { length: number }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const feedCtx = yield* Layer.build(
              sqliteLedgerFeedStore({
                path: path.join(sqliteDir, 'ledger-feed.sqlite'),
                mode: 'open',
              }).pipe(Layer.provide(wsScopeLayer))
            );
            const contents = yield* Context.get(feedCtx, LedgerFeedStore).load(16384);
            return (
              contents?.records
                .map((record: Uint8Array, index: number) => ({
                  record,
                  position: contents.originCount + index,
                }))
                .filter((row: { position: number }) => row.position < view.length) ?? []
            );
          })
        ),
      run: (program: unknown) => Effect.runPromise(program as never),
    }).pipe(Scope.provide(runtimeScope))
  );
  state.runtime = runtime as State['runtime'];
  await state.runtime!.open(workspaceId, undefined, accountId, 'ts-approver');

  const pairingPorts = makePersonalCloudAccountPairingPorts({
    client: convexClient,
    currentAccount: () => Effect.succeed(accountId),
  });
  const approverWorkspaces = makePortableAccountPairingApprover({
    workspaces: () => [{ workspaceId, name: workspaceName, genesisHash }],
    session: (wsId: string) =>
      wsId === workspaceId
        ? Effect.tryPromise({
            try: async () => {
              const approval = await state.runtime!.accountApproval();
              const promise = <A>(work: () => Promise<A>) =>
                Effect.tryPromise({ try: work, catch: (cause) => cause });
              return {
                binding: {
                  device: { toBytes: () => unhex(approval.device) },
                  deviceId: { toBytes: () => unhex(approval.deviceId) },
                },
                accountApproval: {
                  sign: (row: { possessionEvidence: Uint8Array }) =>
                    promise(() => approval.sign(row)),
                  settle: (bytes: Uint8Array, refresh?: boolean) =>
                    promise(() => approval.settle(bytes, refresh)),
                  ...(approval.original
                    ? {
                        original: (row: { possessionEvidence: Uint8Array }) =>
                          promise(() => approval.original!(row)),
                      }
                    : {}),
                  ...(approval.checkpoint
                    ? { checkpoint: () => promise(() => approval.checkpoint!()) }
                    : {}),
                  ...(approval.ingest
                    ? {
                        ingest: (page: unknown) => promise(() => approval.ingest!(page)),
                      }
                    : {}),
                  ...(approval.prepareDelivery
                    ? {
                        prepareDelivery: (recipient: string) =>
                          promise(() => approval.prepareDelivery!(recipient)),
                      }
                    : {}),
                  access: () => promise(() => approval.access()),
                },
                refresh: () => promise(() => approval.refresh()),
                keyRound: (mode?: 'full' | 'distribute', recipients?: readonly string[]) =>
                  promise(() => approval.keyRound(mode, recipients)),
                release: () => promise(() => approval.release()),
                keyDeliveryEvidence: (device: string) =>
                  promise(() => approval.keyDeliveryEvidence(device)),
              };
            },
            catch: (cause) => cause,
          })
        : Effect.succeed(null),
    appendRecord: (req: unknown) => Effect.tryPromise(() => pairingPorts.appendRecord(req)),
    historyBatch: (items: unknown) => Effect.tryPromise(() => pairingPorts.historyBatch(items)),
    appendRecordsBatch: (items: unknown) =>
      Effect.tryPromise(() => pairingPorts.appendRecordsBatch(items)),
    diagnostics: recordSanitizedDiag,
  });
  state.accountPairing = makeAccountPairing({
    store: makeMemoryAccountPairingStore(),
    now: () => state.nowMs,
    account: accountId,
    deviceName: 'TS Creator Device',
    relay: pairingPorts.relay,
    approverWorkspaces,
    requesterWorkspaces: () => Effect.succeed([]),
    diagnostics: recordSanitizedDiag,
  });

  state.genesis = genesis;
  state.genesisHash = genesisHash;
  state.tsDeviceId = tsDeviceId;
  state.tsSigningPublicKey = tsSigningPublicKey;

  return {
    workspaceId,
    genesisHash,
    memberId: membershipIdHex,
    userIdHex: hex(userId.toBytes()),
    tsDeviceId,
    tsSigningPublicKey,
    streamsBaseUrl: streamsServer.baseUrl,
    bucketId,
    loadedFrom: {
      tsRoot: TS_ROOT,
      tsSourceRoot: TS_SOURCE_ROOT,
      streamsClientVersion,
      sqliteRiverrunVersion,
      workspaceModules: resolvedWorkspaceModules,
      packages: resolvedPackages,
    },
  };
}

async function handleAttachWorkspace() {
  if (!state.runtime || !state.repoDir || !state.genesis || !state.deviceId || !state.signatureSeed || !state.epoch0Key) {
    throw new Error('peer not initialized before attach_workspace');
  }
  const { workspaceId, genesisHash, genesis, deviceId, signatureSeed, epoch0Key, repoDir, tsSigningPublicKey } = state;

  // Connect TS native repo engine and attach the encrypted workspace AFTER loopback Convex knows streamsBaseUrl.
  const nativeConn = await connectNativeRepo({ launcher: nativeRepoHostLauncher, dataDir: repoDir });
  state.nativeConn = nativeConn;
  const repoClient = nativeConn.client as {
    keyringConfigure: (ws: string, genesisBytes: Uint8Array, opts: { contentVersion: number }) => Promise<void>;
    keyringAdmitDevices: (ws: string, devices: { deviceId: Uint8Array; publicKey: Uint8Array }[]) => Promise<void>;
    keyringInstallEpoch: (ws: string, epoch: number, key: Uint8Array) => Promise<void>;
    keyringSetDeviceSigner: (ws: string, writer: string, devId: Uint8Array, pkcs8: Uint8Array) => Promise<void>;
    keyringSetSealEpoch: (ws: string, epoch: number) => Promise<void>;
    flockBatch: (ws: string, room: unknown, ops: unknown[], opts: unknown) => Promise<unknown>;
    syncNamespace: (ws: string, remoteId: string) => Promise<{ blockedRooms: number; pushedFrames: number }>;
  };

  const p384DeviceKey = wasmP384Key(signatureSeed, 'device');
  if (!p384DeviceKey) {
    throw new Error('e2ee_wasm_p384_device_key_unavailable');
  }
  const writer = `personal:${tsSigningPublicKey}`;
  const nativeHandle = await attachNativeEncryptedWorkspace({
    client: nativeConn.client,
    workspaceId,
    genesisHash,
    writer,
    contentToken: (rejectedToken?: string) => state.runtime!.contentStreamsToken(workspaceId, rejectedToken),
    syncKeyring: async () => {
      const lv = await state.runtime!.ledgerView(workspaceId);
      const records = lv.recordsHex.map(unhex);
      const view = Result.getOrThrow(
        verifyLedger({
          anchor: genesis,
          records,
          checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length },
        })
      );
      const ledgerState = view.inspectState();
      const admittedDevices = [...ledgerState.devices.values()].map((entry: {
        deviceId: { toBytes(): Uint8Array };
        keyBundle: { signingPublicKey: Uint8Array };
      }) => ({
        deviceId: entry.deviceId.toBytes(),
        publicKey: new Uint8Array(entry.keyBundle.signingPublicKey),
      }));
      await repoClient.keyringConfigure(workspaceId, (genesis as { toBytes(): Uint8Array }).toBytes(), { contentVersion: 1 });
      await repoClient.keyringAdmitDevices(workspaceId, admittedDevices);
      await repoClient.keyringInstallEpoch(workspaceId, 0, epoch0Key);
      await repoClient.keyringSetDeviceSigner(workspaceId, writer, deviceId.toBytes(), p384DeviceKey.pkcs8);
      await repoClient.keyringSetSealEpoch(workspaceId, 0);
      return { mayWrite: true };
    },
    onInstallFailure: (error: unknown) => {
      state.fatalErrors.push(
        `install: ${error instanceof Error ? error.message : String(error)}`
      );
    },
    onRemoteConfigureFailure: (error: unknown) => {
      state.fatalErrors.push(
        `remoteConfigure: ${error instanceof Error ? error.message : String(error)}`
      );
    },
    pendingWipe: nativePendingWipeMarker(repoDir, workspaceId),
    identities: nativeLocalIdentities(repoDir, workspaceId),
    webSocket: false,
  });
  if (state.fatalErrors.length > 0) {
    throw new Error(`TS native encrypted workspace attach failed: ${state.fatalErrors.join('; ')}`);
  }
  state.nativeHandle = nativeHandle;
  return { attached: true };
}

type ApproveStage = 'inspect' | 'approve' | 'refresh' | 'native_refresh';

const KNOWN_APPROVE_STAGES: ReadonlySet<string> = new Set([
  'inspect',
  'approve',
  'refresh',
  'native_refresh',
]);
const KNOWN_ERROR_NAMES: ReadonlySet<string> = new Set([
  'Error',
  'BackendError',
  'BackendRefusal',
  'E2eeAccessRefusal',
  'MemberInvitationRefusedError',
  'LedgerFeedError',
  'LedgerLogError',
  'AccountPairingError',
  'E2eeError',
]);
const KNOWN_ERROR_REASONS: ReadonlySet<string> = new Set([
  'invalid-response',
  'unavailable',
  'unauthorized',
  'invalid-input',
  'corrupt',
  'conflict',
  'closed',
  'scope-mismatch',
  'unsupported',
  'storage',
]);
const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set([
  'e2ee_pairing_relay_failed',
  'e2ee_pairing-unavailable',
  'e2ee_pairing-rate-limited',
  'e2ee_pairing-used',
  'e2ee_pairing-expired',
  'e2ee_pairing-tampered',
  'e2ee_key_not_sent',
  'e2ee_unauthorized',
  'e2ee_invalid_credential',
  'pairing-unavailable',
  'pairing-rate-limited',
  'pairing-used',
  'pairing-expired',
  'pairing-tampered',
  'native-unavailable',
  'read-too-large',
  'invalid-frame',
  'conflict',
  'storage',
  'corrupt',
  'invalid-input',
  'unauthorized',
  'unavailable',
  'not-admitted',
  'awaiting-delivery',
  'inspect_null',
  'preview_missing_workspace',
]);

const KNOWN_PAIRING_DIAG_TAGS: ReadonlySet<string> = new Set([
  'account-pairing-identity',
  'account-pairing-approver',
  'account-pairing-store',
  'account-pairing-refresh',
  'account-pairing-original',
  'account-pairing-sign',
  'account-pairing-prepare-delivery',
  'account-pairing-key-delivery',
  'account-pairing-activate',
  'account-pairing-release',
]);
const KNOWN_OUTCOMES: ReadonlySet<string> = new Set([
  'admitted',
  'not-admitted',
  'awaiting-delivery',
]);

function pickKnown(value: unknown, allowlist: ReadonlySet<string>): string {
  return typeof value === 'string' && allowlist.has(value) ? value : 'Unknown';
}

function recordSanitizedDiag(tag: string, cause: unknown): void {
  const errObj = cause as { name?: unknown; reason?: unknown; code?: unknown } | null;
  const safeTag = pickKnown(tag, KNOWN_PAIRING_DIAG_TAGS);
  const safeName = pickKnown(errObj?.name, KNOWN_ERROR_NAMES);
  const safeReason =
    errObj?.reason === undefined ? 'none' : pickKnown(errObj.reason, KNOWN_ERROR_REASONS);
  const safeCode =
    errObj?.code === undefined ? 'none' : pickKnown(errObj.code, KNOWN_ERROR_CODES);
  if (state.approveDiagnostics.length < 16) {
    state.approveDiagnostics.push(`${safeTag}:${safeName}:${safeReason}:${safeCode}`);
  }
}

function formatSanitizedStageError(stage: ApproveStage, err: unknown): Error {
  const errObj = err as { name?: unknown; reason?: unknown; code?: unknown } | null;
  const safeStage = pickKnown(stage, KNOWN_APPROVE_STAGES);
  const errName = pickKnown(errObj?.name, KNOWN_ERROR_NAMES);
  const reason =
    errObj?.reason === undefined ? 'none' : pickKnown(errObj.reason, KNOWN_ERROR_REASONS);
  const code = errObj?.code === undefined ? 'none' : pickKnown(errObj.code, KNOWN_ERROR_CODES);
  const diags = state.approveDiagnostics.join(',');
  return new Error(
    `approve_pairing stage=${safeStage} failed (name=${errName}, reason=${reason}, code=${code}, diags=[${diags}])`
  );
}

async function handleApprovePairing(params: { pairingCode: string; workspaceId: string }) {
  if (!state.accountPairing || !state.runtime) throw new Error('peer not initialized');
  state.approveDiagnostics.length = 0;
  let stage: ApproveStage = 'inspect';
  try {
    const preview = (await Effect.runPromise(
      state.accountPairing.inspectAccountPairing(params.pairingCode) as never
    )) as {
      requestId: string;
      workspaces: { workspaceId: string; name: string }[];
    } | null;
    if (!preview) {
      throw Object.assign(new Error('inspect_null'), { code: 'inspect_null' });
    }
    if (!preview.workspaces.some((w) => w.workspaceId === params.workspaceId)) {
      throw Object.assign(new Error('preview_missing_workspace'), {
        code: 'preview_missing_workspace',
      });
    }
    stage = 'approve';
    const approval = (await Effect.runPromise(
      state.accountPairing.approveAccountPairing({
        pairingString: params.pairingCode,
        requestId: preview.requestId,
        workspaceIds: [params.workspaceId],
      }) as never
    )) as { workspaces?: { workspaceId: string; outcome: string }[] };
    const wsOutcome = approval?.workspaces?.find((w) => w.workspaceId === params.workspaceId)?.outcome;
    if (wsOutcome !== 'admitted') {
      throw Object.assign(new Error('approval_outcome_rejected'), {
        code: pickKnown(wsOutcome, KNOWN_OUTCOMES),
      });
    }
    stage = 'refresh';
    await state.runtime.refresh(params.workspaceId, { keyMode: 'distribute' });
    stage = 'native_refresh';
    await state.nativeHandle?.refresh();
    state.approveDiagnostics.length = 0;
    return {
      requestId: preview.requestId,
      approval,
    };
  } catch (err) {
    throw formatSanitizedStageError(stage, err);
  }
}

async function verifyWorkspaceLedger(workspaceId: string) {
  if (!state.runtime) throw new Error('peer not initialized');
  await state.runtime.refresh(workspaceId);
  const lv = await state.runtime.ledgerView(workspaceId);
  const genesis = Result.getOrThrow(Bytes.genesisHash(unhex(state.genesisHash)));
  const records = lv.recordsHex.map(unhex);
  const view = Result.getOrThrow(
    verifyLedger({
      anchor: genesis,
      records,
      checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length },
    })
  );
  return {
    records,
    view,
    inspected: view.inspectState() as {
      epoch: { number: number };
      devices: { values(): Iterable<{ deviceId: unknown }> };
    },
  };
}

async function handleVerifyLedger(params: { workspaceId: string; expectedRustDeviceId: string }) {
  const { records, inspected } = await verifyWorkspaceLedger(params.workspaceId);
  const activeDeviceIds = [...inspected.devices.values()].map((d: { deviceId: unknown }) =>
    deviceIdHex(d.deviceId)
  );
  if (!activeDeviceIds.includes(state.tsDeviceId)) {
    throw new Error('TS device missing from TS verified ledger');
  }
  if (!activeDeviceIds.includes(params.expectedRustDeviceId)) {
    throw new Error('expected Rust device missing from TS verified ledger');
  }
  return {
    recordCount: records.length,
    activeDeviceIds,
  };
}

async function handleRevokeDevice(params: { workspaceId: string; targetDeviceId: string }) {
  if (!state.runtime) throw new Error('peer not initialized');
  const before = await verifyWorkspaceLedger(params.workspaceId);
  const beforeEpoch = before.inspected.epoch.number;
  if (beforeEpoch !== 0) {
    throw new Error(`expected epoch 0 before TS device revocation, got ${beforeEpoch}`);
  }
  const beforeDevices = [...before.inspected.devices.values()];
  const beforeDeviceIds = beforeDevices.map((d) => deviceIdHex(d.deviceId));
  const target = beforeDevices.find((d) => deviceIdHex(d.deviceId) === params.targetDeviceId);
  if (!target) {
    throw new Error(
      `target Rust device ${params.targetDeviceId} missing from active ledger before revocation`
    );
  }
  const targetTransportKey = transportKeyHex(target);
  await state.runtime.revokeDeviceAndRotate(params.workspaceId, targetTransportKey);
  await state.runtime.refresh(params.workspaceId, { keyMode: 'distribute' });

  const after = await verifyWorkspaceLedger(params.workspaceId);
  const afterEpoch = after.inspected.epoch.number;
  const afterDeviceIds = [...after.inspected.devices.values()].map((d) => deviceIdHex(d.deviceId));
  if (afterEpoch !== beforeEpoch + 1 || afterEpoch !== 1) {
    throw new Error(
      `expected TS ledger epoch to advance from 0 to 1 after revocation, got ${beforeEpoch} -> ${afterEpoch}`
    );
  }
  if (afterDeviceIds.length !== 1 || afterDeviceIds[0] !== state.tsDeviceId) {
    throw new Error(
      `expected TS verified active devices to contain only TS device ${state.tsDeviceId}, got ${JSON.stringify(afterDeviceIds)}`
    );
  }
  if (afterDeviceIds.includes(params.targetDeviceId)) {
    throw new Error(
      `revoked Rust device ${params.targetDeviceId} remained active in TS verified ledger`
    );
  }
  if (after.records.length <= before.records.length) {
    throw new Error(
      `expected revocation to append to ledger (before=${before.records.length}, after=${after.records.length})`
    );
  }
  return {
    beforeEpoch,
    afterEpoch,
    beforeRecordCount: before.records.length,
    afterRecordCount: after.records.length,
    beforeDeviceIds,
    afterDeviceIds,
  };
}

async function handlePublishDoc(params: {
  workspaceId: string;
  sessionId: string;
  title: string;
  messageText: string;
}) {
  if (!state.nativeConn) throw new Error('native connection not initialized');
  const repoClient = state.nativeConn.client as {
    flockBatch: (ws: string, room: unknown, ops: unknown[], opts: unknown) => Promise<unknown>;
    syncNamespace: (ws: string, remoteId: string) => Promise<{ blockedRooms: number; pushedFrames: number }>;
  };
  const { workspaceId, sessionId, title, messageText } = params;
  const roomId = `session-${sessionId}`;

  await repoClient.flockBatch(
    workspaceId,
    META_ROOM,
    [
      { op: 'put', key: ['e', roomId], value: true },
      { op: 'put', key: ['m', roomId, 'id'], value: sessionId },
      { op: 'put', key: ['m', roomId, 'title'], value: title },
    ],
    nativeWriteOptions(repoClient, workspaceId)
  );

  await createDocRoom(repoClient, workspaceId, roomId);
  const doc = new LoroDoc();
  const sessionMap = doc.getMap('session');
  sessionMap.set('id', sessionId);
  sessionMap.set('note', messageText);
  const history = doc.getList('history');
  const turn = history.pushContainer(new LoroMap());
  turn.set('id', 'u_ts_1');
  turn.set('role', 'user');
  turn.set('timestamp', '2026-12-13T00:00:00.000Z');
  const items = turn.setContainer('items', new LoroList());
  const textItem = items.pushContainer(new LoroMap());
  textItem.set('type', 'text');
  const text = textItem.setContainer('text', new LoroText());
  text.insert(0, messageText);
  doc.commit();

  await commitDocUpdates(repoClient, workspaceId, roomId, [doc.export({ mode: 'update' })]);
  if (state.fatalErrors.length > 0) {
    throw new Error(`TS native encrypted workspace failed: ${state.fatalErrors.join('; ')}`);
  }
  const report = await repoClient.syncNamespace(workspaceId, NATIVE_CONTENT_REMOTE_ID);
  if (state.fatalErrors.length > 0) {
    throw new Error(`TS native encrypted workspace failed: ${state.fatalErrors.join('; ')}`);
  }
  if (report.blockedRooms !== 0) {
    throw new Error(`TS encrypted sync left blockedRooms=${report.blockedRooms}`);
  }
  return {
    sessionId,
    roomId,
    pushedFrames: report.pushedFrames,
  };
}

async function handleVerifyRustWriteback(params: {
  workspaceId: string;
  sessionId: string;
  expectedTitle: string;
  expectedTurnId: string;
  expectedPrompt: string;
}) {
  if (!state.nativeConn) throw new Error('native connection not initialized');
  const repoClient = state.nativeConn.client as {
    flockReadMany: (
      ws: string,
      room: unknown,
      selectors: readonly (
        | { kind: 'key'; key: readonly unknown[] }
        | { kind: 'prefix'; prefix: readonly unknown[] }
      )[],
      budget: { maxRows: number; maxBytes: number }
    ) => Promise<{
      txId: string;
      roomTxId: string;
      results: readonly (readonly { key: readonly unknown[]; deleted: boolean; value: unknown }[])[];
      readSet: string;
    }>;
    syncNamespace: (
      ws: string,
      remoteId: string
    ) => Promise<{ blockedRooms: number; pulledFrames: number; pushedFrames: number }>;
  };
  const { workspaceId, sessionId, expectedTitle, expectedTurnId, expectedPrompt } = params;
  const roomId = `session-${sessionId}`;

  const metaReport = await repoClient.syncNamespace(workspaceId, NATIVE_CONTENT_REMOTE_ID);
  if (state.fatalErrors.length > 0) {
    throw new Error(`TS native encrypted workspace failed: ${state.fatalErrors.join('; ')}`);
  }
  if (metaReport.blockedRooms !== 0) {
    throw new Error(`TS encrypted writeback meta sync left blockedRooms=${metaReport.blockedRooms}`);
  }

  const metaRead = await repoClient.flockReadMany(
    workspaceId,
    META_ROOM,
    [
      { kind: 'key', key: ['e', roomId] },
      { kind: 'prefix', prefix: ['m', roomId] },
    ],
    { maxRows: 4096, maxBytes: 1024 * 1024 }
  );
  if (!Array.isArray(metaRead.results) || metaRead.results.length !== 2) {
    throw new Error(`Unexpected Meta Flock readMany results shape for ${roomId}`);
  }
  const [existsRows, metaRows] = metaRead.results;
  const existsEntry = existsRows.find(
    (row) => row.key.length === 2 && row.key[0] === 'e' && row.key[1] === roomId
  );
  if (!existsEntry || existsEntry.deleted || existsEntry.value !== true) {
    throw new Error(`TS decrypted Meta Flock missing live existence entry for ${roomId}`);
  }
  const titleEntry = metaRows.find(
    (row) => row.key.length === 3 && row.key[0] === 'm' && row.key[1] === roomId && row.key[2] === 'title'
  );
  if (!titleEntry || titleEntry.deleted || titleEntry.value !== expectedTitle) {
    throw new Error(
      `TS decrypted Meta Flock missing or mismatched title for ${roomId} (found=${Boolean(titleEntry)}, deleted=${titleEntry?.deleted ?? false})`
    );
  }

  const historyPort = createNativeRemoteHistoryPort(state.nativeConn.client, workspaceId, roomId);
  const mqValue = await historyPort.readPath(['mq']);
  if (!Array.isArray(mqValue)) {
    throw new Error(`Expected array mq in Rust writeback session doc ${roomId}, got: ${typeof mqValue}`);
  }
  if (mqValue.length !== 1) {
    throw new Error(
      `Expected exactly 1 message in Rust writeback session doc ${roomId} mq, got ${mqValue.length}`
    );
  }
  const matchedTurn = mqValue[0];
  if (
    !matchedTurn ||
    typeof matchedTurn !== 'object' ||
    (matchedTurn as { turnId?: unknown }).turnId !== expectedTurnId ||
    (matchedTurn as { prompt?: unknown }).prompt !== expectedPrompt
  ) {
    throw new Error(
      `TS decrypted LoroDoc mq entry mismatch in ${roomId} (turnId_match=${Boolean(matchedTurn && typeof matchedTurn === 'object' && (matchedTurn as { turnId?: unknown }).turnId === expectedTurnId)})`
    );
  }
  if (state.fatalErrors.length > 0) {
    throw new Error(`TS native encrypted workspace failed: ${state.fatalErrors.join('; ')}`);
  }
  return {
    verified: true,
    roomId,
    metaBlockedRooms: metaReport.blockedRooms,
    metaPulledFrames: metaReport.pulledFrames,
    mqCount: mqValue.length,
    title: titleEntry.value,
    matchedTurn,
  };
}

let exitPromise: Promise<never> | null = null;
let closeStarted = false;

function closePeerResources(): Promise<void> {
  if (closeStarted) return Promise.resolve();
  closeStarted = true;
  const closeFn = state.closeAll;
  state.closeAll = null;
  if (!closeFn) return Promise.resolve();
  return Promise.race([
    closeFn().catch(() => {}),
    new Promise<void>((resolveTimer) => {
      const timer = setTimeout(resolveTimer, 3_000);
      timer.unref();
    }),
  ]);
}

function cleanupAndExit(code: number): Promise<never> {
  if (exitPromise) return exitPromise;
  exitPromise = (async () => {
    await closePeerResources();
    process.exit(code);
  })();
  return exitPromise;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.once('close', () => {
  void cleanupAndExit(0);
});
process.stdin.once('end', () => {
  void cleanupAndExit(0);
});
process.once('SIGTERM', () => {
  void cleanupAndExit(0);
});
process.once('SIGINT', () => {
  void cleanupAndExit(0);
});

let exitCode = 0;
try {
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req: { id: number; op: string; params?: Record<string, unknown> };
    try {
      req = JSON.parse(trimmed);
    } catch (err) {
      process.stdout.write(JSON.stringify({ id: 0, ok: false, error: String(err) }) + '\n');
      continue;
    }
    try {
      let result: unknown;
      if (req.op === 'init') result = await handleInit(req.params as Parameters<typeof handleInit>[0]);
      else if (req.op === 'attach_workspace') result = await handleAttachWorkspace();
      else if (req.op === 'approve_pairing')
        result = await handleApprovePairing(req.params as Parameters<typeof handleApprovePairing>[0]);
      else if (req.op === 'verify_ledger')
        result = await handleVerifyLedger(req.params as Parameters<typeof handleVerifyLedger>[0]);
      else if (req.op === 'revoke_device')
        result = await handleRevokeDevice(req.params as Parameters<typeof handleRevokeDevice>[0]);
      else if (req.op === 'publish_doc')
        result = await handlePublishDoc(req.params as Parameters<typeof handlePublishDoc>[0]);
      else if (req.op === 'verify_rust_writeback')
        result = await handleVerifyRustWriteback(
          req.params as Parameters<typeof handleVerifyRustWriteback>[0]
        );
      else if (req.op === 'shutdown') {
        await closePeerResources();
        await new Promise<void>((resolveWrite) => {
          process.stdout.write(
            JSON.stringify({ id: req.id, ok: true, result: { stopped: true } }) + '\n',
            () => resolveWrite()
          );
        });
        rl.close();
        await cleanupAndExit(0);
      } else {
        throw new Error(`unknown op: ${req.op}`);
      }
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + '\n');
    } catch (err) {
      const message = err instanceof Error ? err.stack || err.message : String(err);
      process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: message }) + '\n');
    }
  }
} catch (err) {
  exitCode = 1;
  process.stderr.write(`ts_e2ee_peer fatal loop error: ${String(err)}\n`);
} finally {
  await cleanupAndExit(exitCode);
}
