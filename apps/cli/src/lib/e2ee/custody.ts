import { getCliNodeExecutable } from '@/lib/managed-daemon-release';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readdir, link, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { constants } from 'node:fs';
import { Cause, Deferred, Effect, Exit, Result } from 'effect';
import { runCommandOk, squashProcessFailure, type NodeProcessApi } from '@lody/shared/node/process';
import { platformLayer } from '../../platform/process-options';
import {
  makeNodeE2eeCustody,
  NodeE2eeCustodyError,
  type KekWrapper,
} from '@lody/e2ee-core/adapters/node-custody';

/** Native boundary used by the machine-only custody; missing and failed reads stay distinct. */
export interface MachineKeyringEntry {
  getPassword(): Promise<string | undefined>;
  setPassword(value: string): Promise<void>;
  deleteCredential(): Promise<unknown>;
}
/** The entry factory is lazy: ordinary daemon startup never accesses a keyring. */
export type MachineKeyring = (account: string) => Promise<MachineKeyringEntry>;
// Native keyring prompts cannot be cancelled in-process. The official process
// owner terminates and joins this helper before a timeout can select file custody.
// One helper process performs the whole read or read-or-create, so a slow keyring
// costs one bounded wait per open instead of one per native call.
const keyringHelper = `
let input = '';
for await (const chunk of process.stdin) input += chunk;
try {
  const { moduleUrl, account, operation, value } = JSON.parse(input);
  const loaded = await import(moduleUrl);
  const { AsyncEntry } = loaded.default ?? loaded;
  const entry = new AsyncEntry('Lody E2EE Machine Custody', account, { linux: { store: 'secret-service' } });
  let result = (await entry.getPassword()) ?? null;
  if (operation === 'get-or-create' && result === null) {
    await entry.setPassword(value);
    result = (await entry.getPassword()) ?? null;
    if (result !== value) throw new Error('mismatch');
  } else if (operation !== 'get' && operation !== 'get-or-create') throw new Error('invalid');
  process.stdout.write(JSON.stringify(result));
} catch {
  process.stderr.write('e2ee_keyring_unavailable');
  process.exitCode = 1;
}
`;
/** One bounded native helper; caller supplies the official process Layer. With `create`,
 * a missing entry is written and read back; an existing entry is never replaced. */
const machineKeyringOperation = (account: string, create?: string) =>
  Effect.gen(function* () {
    const moduleUrl = yield* Effect.try({
      try: () => pathToFileURL(createRequire(import.meta.url).resolve('@napi-rs/keyring')).href,
      catch: () => failure('unavailable'),
    });
    const output = yield* runCommandOk({
      command: getCliNodeExecutable(),
      args: ['--input-type=module', '-e', keyringHelper],
      env: { ...process.env },
      input: JSON.stringify({
        moduleUrl,
        account,
        operation: create === undefined ? 'get' : 'get-or-create',
        value: create,
      }),
      timeout: 10_000,
      maxOutputBytes: 8192,
    }).pipe(Effect.catchCause(processFailure));
    return yield* Effect.try({
      try: () => {
        const result: unknown = JSON.parse(output.stdout.toString('utf8'));
        if (result !== null && typeof result !== 'string') throw failure('corrupt');
        return result === null ? undefined : result;
      },
      catch: () => failure('corrupt'),
    });
  });
// Process-wide memory of KEK entries the default native helper has read, keyed by the
// custody account. The entry is never replaced once written, so a read value stays the
// entry's value; every open still checks its directory, selector and wrapped KEK on disk.
// Only valid KEK values are kept: absence and failures are never remembered. Concurrent
// opens join one in-flight helper instead of each starting a process.
const keyringValues = new Map<string, string>();
type KeyringRead = ReturnType<typeof machineKeyringOperation>;
const keyringReads = new Map<
  string,
  Deferred.Deferred<Effect.Success<KeyringRead>, Effect.Error<KeyringRead>>
>();
const KEK_HEX = /^[0-9a-f]{64}$/;
/** Forget the remembered KEK entry of one custody directory, for identity reset or erase. */
export const clearCachedCliE2eeKeyring = (directory: string) => {
  keyringValues.delete(createHash('sha256').update(directory).digest('hex'));
};
const cachedMachineKeyringOperation = (account: string, create?: string): KeyringRead =>
  Effect.gen(function* () {
    const known = keyringValues.get(account);
    if (known !== undefined) return known;
    const joined = keyringReads.get(account);
    if (joined) {
      const exit = yield* Effect.exit(Deferred.await(joined));
      // An interrupted owner says nothing about the entry: this caller reads on its own.
      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
        return yield* cachedMachineKeyringOperation(account, create);
      const value = yield* exit;
      // A joined plain read can find no entry; creation then runs its own helper.
      if (value !== undefined || create === undefined) return value;
      return yield* cachedMachineKeyringOperation(account, create);
    }
    const read = Deferred.makeUnsafe<Effect.Success<KeyringRead>, Effect.Error<KeyringRead>>();
    keyringReads.set(account, read);
    return yield* machineKeyringOperation(account, create).pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          if (keyringReads.get(account) === read) keyringReads.delete(account);
          if (Exit.isSuccess(exit) && exit.value !== undefined && KEK_HEX.test(exit.value))
            keyringValues.set(account, exit.value);
          yield* Deferred.done(read, exit);
        })
      )
    );
  });
// Decode directly into owned memory; Buffer.from(hex, 'hex') uses the shared slab.
const decodeHex = (value: string): Uint8Array => {
  if (!/^(?:[0-9a-f]{2})*$/.test(value)) throw failure('corrupt');
  const bytes = new Uint8Array(value.length / 2);
  const nibble = (code: number) => (code <= 57 ? code - 48 : code - 87);
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = (nibble(value.charCodeAt(i * 2)) << 4) | nibble(value.charCodeAt(i * 2 + 1));
  return bytes;
};
const failure = (code: NodeE2eeCustodyError['code']) => new NodeE2eeCustodyError({ code });
const randomSecretHex = () => {
  const bytes = randomBytes(32);
  try {
    return bytes.toString('hex');
  } finally {
    bytes.fill(0);
  }
};
// Effect 4.0.2's mapError/result can discard mixed Fail+Die causes. An unresolved
// process tree is a recovery owner, never an ordinary keyring-unavailable result.
const processFailure = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(Cause.isDieReason)
    ? Effect.die(squashProcessFailure(cause))
    : cause.reasons.some(Cause.isInterruptReason)
      ? Effect.interrupt
      : Effect.fail(failure('unavailable'));

const native = <A>(work: () => Promise<A>) =>
  Effect.uninterruptible(
    Effect.tryPromise({
      try: work,
      catch: (error) =>
        error instanceof NodeE2eeCustodyError
          ? error
          : ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException)?.code ?? '')
            ? failure('permissions')
            : failure('unavailable'),
    })
  );
// Windows mode bits do not restrict a DACL. Protect a newly created directory
// before publishing secrets; verify existing ACLs without silently repairing them.
function windowsAcl(path: string, create = false, nodeProcess?: NodeProcessApi) {
  if (process.platform !== 'win32') return Effect.void;
  const encoded = Buffer.from(path, 'utf8').toString('base64');
  const script = `
$ErrorActionPreference = 'Stop'
$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
${
  create
    ? `
$a = New-Object Security.AccessControl.DirectorySecurity
$a.SetOwner($sid)
$a.SetAccessRuleProtection($true, $false)
$r = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$a.AddAccessRule($r)
Set-Acl -LiteralPath $p -AclObject $a`
    : ''
}
$paths = @($p) + @(Get-ChildItem -LiteralPath $p -Force | ForEach-Object { $_.FullName })
foreach ($path in $paths) {
if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
$a = Get-Acl -LiteralPath $path
if ($a.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'owner' }
foreach ($r in $a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
  if ($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -ne $sid.Value) { throw 'access' }
}
}
`;
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) return Effect.fail(failure('unavailable'));
  return runCommandOk({
    command: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    maxOutputBytes: 1024,
    timeout: 15_000,
  }).pipe(
    Effect.provide(platformLayer({ nodeProcess })),
    Effect.asVoid,
    Effect.catchCause(processFailure)
  );
}
async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
async function publish(path: string, value: string) {
  const temporary = `${path}.${randomBytes(16).toString('hex')}.tmp`;
  const file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(value);
    await file.sync();
    await file.close();
    await link(temporary, path);
  } finally {
    await file.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
  }
}
async function privatePath(path: string, directory = false) {
  const info = await lstat(path);
  if (
    process.platform !== 'win32' &&
    ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
  )
    throw failure('permissions');
  if (
    info.isSymbolicLink() ||
    (directory ? !info.isDirectory() : !info.isFile()) ||
    (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))
  )
    throw failure('corrupt');
}
async function readPrivate(path: string) {
  await privatePath(path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (
      info.size < 1 ||
      info.size > 8192 ||
      (process.platform !== 'win32' &&
        ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))
    )
      throw failure('corrupt');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

/** Create/open one machine workspace's custody. First creation selects protection permanently;
 * later keyring errors never select file protection. The enclosing Scope owns all private buffers.
 */
export const makeCliE2eeCustody = Effect.fn('CliE2eeCustody.open')(function* (options: {
  readonly directory: string;
  readonly requireOsProtection?: boolean;
  readonly keyring?: MachineKeyring;
  readonly nodeProcess?: NodeProcessApi;
  /** Reuse a KEK entry the native helper already read in this process. Defaults to on
   * for the production helper only: injected keyrings or process tables stay uncached. */
  readonly rememberKeyring?: boolean;
  /** Native DACL boundary; tests can model interrupted initialization on any OS. */
  readonly directoryAcl?: (
    directory: string,
    initialize: boolean
  ) => Effect.Effect<void, NodeE2eeCustodyError>;
}) {
  const directory = options.directory;
  if (!isAbsolute(directory)) return yield* failure('invalid-input');
  const initializeDirectory = yield* native(async () => {
    const created = !(await exists(directory));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await privatePath(directory, true);
    // An interruption before the first ACL publication leaves an empty directory.
    // It has no originals to expose or reinterpret, so the next open can finish
    // initialization. Once anything exists, ACL changes must never repair access.
    return created || (await readdir(directory)).length === 0;
  });
  yield* options.directoryAcl
    ? options.directoryAcl(directory, initializeDirectory)
    : windowsAcl(directory, initializeDirectory, options.nodeProcess);
  const lockPath = join(directory, 'selection.sqlite');
  const mutex = yield* Effect.acquireRelease(
    Effect.gen(function* () {
      for (let attempt = 0; ; attempt++) {
        const db = yield* native(async () => {
          try {
            const file = await open(lockPath, 'wx', 0o600);
            await file.close();
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          }
          await privatePath(lockPath);
          const connection = new DatabaseSync(lockPath);
          try {
            connection.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
            return connection;
          } catch (error) {
            connection.close();
            if ([5, 6].includes((error as { errcode?: number }).errcode ?? -1)) return undefined;
            throw error;
          }
        });
        if (db) return db;
        if (attempt >= 600) return yield* failure('unavailable');
        // Yield the JS thread: another opener may be awaiting the native keyring.
        yield* Effect.sleep('100 millis');
      }
    }),
    (db) => Effect.sync(() => db.close())
  );
  const marker = join(directory, 'protection');
  const account = createHash('sha256').update(directory).digest('hex');
  // Read this custody's KEK entry; with `create`, write it when missing and read it back.
  // An existing entry is never replaced: an archived custody may still depend on it.
  const readKeyring = (create?: string) =>
    options.keyring
      ? native(async () => {
          const entry = await options.keyring!(account);
          const existing = await entry.getPassword();
          if (existing !== undefined || create === undefined) return existing;
          await entry.setPassword(create);
          if ((await entry.getPassword()) !== create) throw failure('unavailable');
          return create;
        })
      : (options.rememberKeyring ?? options.nodeProcess === undefined)
        ? cachedMachineKeyringOperation(account, create).pipe(
            Effect.provide(platformLayer({ nodeProcess: options.nodeProcess }))
          )
        : machineKeyringOperation(account, create).pipe(
            Effect.provide(platformLayer({ nodeProcess: options.nodeProcess }))
          );
  // Preserve the v1 hex password format so older CLI versions can still reopen it.
  let encoded: string | undefined;

  let protection: KekWrapper['protection'];
  let selected: Buffer | undefined;
  selected = yield* native(() =>
    readPrivate(marker).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    })
  );
  // Read absence without converting an existing keyring failure into creation.
  if (selected) protection = selected.toString('utf8') as KekWrapper['protection'];
  else protection = 'file';
  // The helper below preserves ENOENT while all other file failures refuse.
  if (!selected) {
    // A missing selector cannot authorize changing protection of existing originals.
    const originals = yield* native(async () =>
      (await readdir(directory)).some(
        (name) =>
          !/^selection\.sqlite(?:-journal|-wal|-shm)?$/.test(name) &&
          !/^protection\.[a-f0-9]{32}\.tmp$/.test(name)
      )
    );
    if (originals) return yield* failure('identity-lost');
    // Creating the KEK entry is the write/read probe: one bounded helper both decides
    // protection and supplies the key, keeping first-time setup within one timeout.
    // A process-release defect bypasses this fallback; do not start another helper
    // or publish file protection while the previous tree is unresolved.
    const probed = yield* Effect.result(readKeyring(randomSecretHex()));
    const available = Result.isSuccess(probed) && probed.success !== undefined;
    if (!available && options.requireOsProtection) return yield* failure('unavailable');
    protection = available ? 'os-keystore' : 'file';
    if (Result.isSuccess(probed)) encoded = probed.success;
    yield* native(() => publish(marker, protection));
  }
  if (protection !== 'file' && protection !== 'os-keystore') return yield* failure('corrupt');
  // Device and credential originals both forbid replacing a missing KEK.
  const missingKek = yield* native(
    async () =>
      !(await exists(join(directory, 'kek.safe-storage'))) &&
      (await readdir(directory)).some(
        (name) => name.endsWith('.device') || name.endsWith('.sealed')
      )
  );
  if (missingKek) return yield* failure('identity-lost');
  let key: Uint8Array | undefined;
  yield* Effect.addFinalizer(() => Effect.sync(() => key?.fill(0)));
  if (protection === 'os-keystore') {
    if (encoded === undefined) {
      // A wrapped KEK without its keyring entry is lost identity, never a new key.
      const wrapped = yield* native(() => exists(join(directory, 'kek.safe-storage')));
      encoded = yield* readKeyring(wrapped ? undefined : randomSecretHex());
      if (encoded === undefined) return yield* failure('identity-lost');
    }
    if (!KEK_HEX.test(encoded)) return yield* failure('corrupt');
    key = decodeHex(encoded);
  }

  const wrappingKey = key;
  if (protection === 'os-keystore' && !wrappingKey) return yield* failure('unavailable');
  const aad = new TextEncoder().encode('lody-e2ee/cli-kek-wrapper/v1\0');
  const wrapper: KekWrapper =
    protection === 'file'
      ? {
          protection,
          wrap: async (value) => decodeHex(value),
          unwrap: async (blob) => {
            await privatePath(directory, true);
            await privatePath(join(directory, 'kek.safe-storage'));
            if (blob.length !== 32) throw failure('corrupt');
            return {
              result: Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength).toString('hex'),
              shouldReEncrypt: false,
            };
          },
        }
      : {
          protection,
          wrap: async (value) => {
            const nonce = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', wrappingKey ?? new Uint8Array(), nonce);
            cipher.setAAD(aad);
            const plaintext = decodeHex(value);
            try {
              const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
              return new Uint8Array(Buffer.concat([nonce, cipher.getAuthTag(), body]));
            } finally {
              plaintext.fill(0);
            }
          },
          unwrap: async (blob) => {
            if (blob.length !== 60) throw failure('corrupt');
            const cipher = createDecipheriv(
              'aes-256-gcm',
              wrappingKey ?? new Uint8Array(),
              blob.subarray(0, 12)
            );
            cipher.setAAD(aad);
            cipher.setAuthTag(blob.subarray(12, 28));
            const plaintext = cipher.update(blob.subarray(28));
            let final: Buffer | undefined;
            try {
              final = cipher.final();
              return {
                result: plaintext.toString('hex') + final.toString('hex'),
                shouldReEncrypt: false,
              };
            } finally {
              plaintext.fill(0);
              final?.fill(0);
            }
          },
        };
  const custody = yield* makeNodeE2eeCustody({ directory, wrapper });
  // Release the initialization lock after the underlying custody has opened, retaining its Scope.
  yield* Effect.sync(() => mutex.exec('ROLLBACK'));
  return Object.freeze({
    protection,
    prepareDevice: () => custody.prepareDevice('machine'),
    retainDevice: custody.retainDevice,
    discardDevice: custody.discardDevice,
    forgetDevice: (
      genesis: Parameters<typeof custody.forgetDevice>[0],
      signingKey: Parameters<typeof custody.forgetDevice>[1]
    ) => custody.forgetDevice(genesis, signingKey, 'machine'),
    createDevice: (genesis: Parameters<typeof custody.createDevice>[0]) =>
      custody.createDevice(genesis, 'machine'),
    openDevice: (genesis: Parameters<typeof custody.openDevice>[0]) =>
      custody.openDevice(genesis, 'machine'),
    /** Machine seed for the iroh endpoint only; see node custody `withTransportSeed`. */
    withTransportSeed: <A>(
      genesis: Parameters<typeof custody.withTransportSeed>[0],
      signingKey: Parameters<typeof custody.withTransportSeed>[1],
      open: (seed: Uint8Array) => Promise<A>
    ) => custody.withTransportSeed(genesis, signingKey, open, 'machine'),
    /** Machine P-384 device key for the native engine keyring's writer only; see node custody `withEngineDeviceKey`. */
    withEngineDeviceKey: <A>(
      genesis: Parameters<typeof custody.withEngineDeviceKey>[0],
      signingKey: Parameters<typeof custody.withEngineDeviceKey>[1],
      install: Parameters<typeof custody.withEngineDeviceKey<A>>[2]
    ) => custody.withEngineDeviceKey(genesis, signingKey, install, 'machine'),
    prepareDeviceCredential: custody.prepareDeviceCredential,
    deviceCredential: custody.deviceCredential,
    installed: custody.installed,
    candidate: custody.candidate,
    stop: custody.stop,
    close: custody.close,
  });
});
