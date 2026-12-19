import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Cause, Effect } from 'effect';
import { runCommandOk, squashProcessFailure, type NodeProcessApi } from '@lody/shared/node/process';
import { platformLayer } from '../../platform/process-options';
import {
  makeNodeE2eeCustody,
  NodeE2eeCustodyError,
  type KekWrapper,
} from '@lody/e2ee-core/adapters/node-custody';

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

// Effect 4.0.2's mapError/result can discard mixed Fail+Die causes. An unresolved
// process tree is a recovery owner, never an ordinary unavailable result.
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

/**
 * Create/open one machine workspace's custody using owner-only file protection (`protection = 'file'`).
 * Legacy on-disk `os-keystore` custody directories fail closed without modifying existing originals.
 * The enclosing Scope owns all private buffers.
 */
export const makeCliE2eeCustody = Effect.fn('CliE2eeCustody.open')(function* (options: {
  readonly directory: string;
  readonly nodeProcess?: NodeProcessApi;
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
        yield* Effect.sleep('100 millis');
      }
    }),
    (db) => Effect.sync(() => db.close())
  );
  const marker = join(directory, 'protection');
  const selected = yield* native(() =>
    readPrivate(marker).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    })
  );

  let protection: KekWrapper['protection'];
  if (selected) {
    protection = selected.toString('utf8') as KekWrapper['protection'];
    if (protection === 'os-keystore') {
      // Legacy CLI OS-keystore custody is no longer supported; fail closed so the machine
      // preserves existing originals until explicitly reset and re-paired.
      return yield* failure('identity-lost');
    }
    if (protection !== 'file') return yield* failure('corrupt');
  } else {
    // A missing selector cannot authorize changing protection of existing originals.
    const originals = yield* native(async () =>
      (await readdir(directory)).some(
        (name) =>
          !/^selection\.sqlite(?:-journal|-wal|-shm)?$/.test(name) &&
          !/^protection\.[a-f0-9]{32}\.tmp$/.test(name)
      )
    );
    if (originals) return yield* failure('identity-lost');
    protection = 'file';
    yield* native(() => publish(marker, protection));
  }

  // Device and credential originals both forbid replacing a missing KEK.
  const missingKek = yield* native(
    async () =>
      !(await exists(join(directory, 'kek.safe-storage'))) &&
      (await readdir(directory)).some(
        (name) => name.endsWith('.device') || name.endsWith('.sealed')
      )
  );
  if (missingKek) return yield* failure('identity-lost');

  const wrapper: KekWrapper = {
    protection: 'file',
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
