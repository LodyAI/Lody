import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_MAX_SECRET_BYTES = 1024 * 1024;
const O_NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;

export class PrivateSecretStoreError extends Error {
  constructor(
    readonly code: 'invalid_path' | 'permissions' | 'symlink' | 'corrupt' | 'io',
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = 'PrivateSecretStoreError';
  }
}

/** Deterministic cross-platform filename shared with the Rust daemon (`sha256(key).secret`). */
export function privateSecretFileName(key: string): string {
  const digest = createHash('sha256').update(key, 'utf8').digest('hex');
  return `${digest}.secret`;
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

function assertOwnerOnlyPermissions(mode: number, uid: number, label: string): void {
  if (process.platform === 'win32') return;
  if ((mode & 0o077) !== 0 || uid !== process.getuid?.()) {
    throw new PrivateSecretStoreError(
      'permissions',
      `${label} must be owned by the current user without group/other permissions`
    );
  }
}

async function applyWindowsOwnerAcl(directory: string): Promise<void> {
  if (process.platform !== 'win32') return;
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !path.isAbsolute(systemRoot)) {
    throw new PrivateSecretStoreError('io', 'Windows SystemRoot is unavailable');
  }
  const encoded = Buffer.from(directory, 'utf8').toString('base64');
  const script = `
$ErrorActionPreference = 'Stop'
$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$a = New-Object Security.AccessControl.DirectorySecurity
$a.SetOwner($sid)
$a.SetAccessRuleProtection($true, $false)
$r = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$a.AddAccessRule($r)
Set-Acl -LiteralPath $p -AclObject $a
`;
  const [{ runCommandTextLegacy }, { toShared }] = await Promise.all([
    import('@lody/shared/node/process'),
    import('@/platform/process-options'),
  ]);
  try {
    await runCommandTextLegacy(
      {
        command: path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64'),
        ],
        timeout: 15_000,
        maxOutputBytes: 1024,
        check: 'exit-0',
      },
      toShared()
    );
  } catch (error) {
    throw new PrivateSecretStoreError('permissions', 'Failed to set owner-only Windows ACL', {
      cause: error,
    });
  }
}

async function validateExistingDirectory(directory: string): Promise<boolean> {
  if (!path.isAbsolute(directory)) {
    throw new PrivateSecretStoreError('invalid_path', 'Secret storage directory must be absolute');
  }
  let info;
  try {
    info = await lstat(directory);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return false;
    throw new PrivateSecretStoreError('io', 'Failed to inspect secret storage directory', {
      cause: error,
    });
  }
  if (info.isSymbolicLink()) {
    throw new PrivateSecretStoreError('symlink', 'Secret storage directory cannot be a symlink');
  }
  if (!info.isDirectory()) {
    throw new PrivateSecretStoreError('corrupt', 'Secret storage path is not a directory');
  }
  assertOwnerOnlyPermissions(info.mode, info.uid, 'Secret storage directory');
  return true;
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  if (!path.isAbsolute(directory)) {
    throw new PrivateSecretStoreError('invalid_path', 'Secret storage directory must be absolute');
  }
  const existed = await validateExistingDirectory(directory);
  if (existed) return;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      await chmod(directory, 0o700);
    } else {
      await applyWindowsOwnerAcl(directory);
    }
  } catch (error) {
    if (error instanceof PrivateSecretStoreError) throw error;
    throw new PrivateSecretStoreError('io', 'Failed to create private secret storage directory', {
      cause: error,
    });
  }
  const verified = await validateExistingDirectory(directory);
  if (!verified) {
    throw new PrivateSecretStoreError('io', 'Secret storage directory disappeared after creation');
  }
}

/**
 * Owner-only private file store (`0700` dir, `0600` atomic files, no-symlink checks).
 * Shared by CLI secret vaults (Codex API keys, MCP local credentials, plugin configuration).
 */
export class PrivateSecretStore {
  constructor(
    private readonly resolveDirectory: string | (() => string),
    private readonly maxBytes = DEFAULT_MAX_SECRET_BYTES
  ) {}

  private directory(): string {
    return typeof this.resolveDirectory === 'function'
      ? this.resolveDirectory()
      : this.resolveDirectory;
  }

  async read(key: string): Promise<string | undefined> {
    const dir = this.directory();
    if (!(await validateExistingDirectory(dir))) return undefined;
    const filePath = path.join(dir, privateSecretFileName(key));
    let info;
    try {
      info = await lstat(filePath);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return undefined;
      throw new PrivateSecretStoreError('io', 'Failed to inspect secret file', { cause: error });
    }
    if (info.isSymbolicLink()) {
      throw new PrivateSecretStoreError('symlink', 'Secret file cannot be a symlink');
    }
    if (!info.isFile()) {
      throw new PrivateSecretStoreError('corrupt', 'Secret path is not a regular file');
    }
    assertOwnerOnlyPermissions(info.mode, info.uid, 'Secret file');

    let handle;
    try {
      handle = await open(filePath, constants.O_RDONLY | O_NOFOLLOW_FLAG);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return undefined;
      if (isErrnoCode(error, 'ELOOP')) {
        throw new PrivateSecretStoreError('symlink', 'Secret file cannot be a symlink', {
          cause: error,
        });
      }
      throw new PrivateSecretStoreError('io', 'Failed to open secret file', { cause: error });
    }
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) {
        throw new PrivateSecretStoreError('corrupt', 'Secret path is not a regular file');
      }
      assertOwnerOnlyPermissions(opened.mode, opened.uid, 'Secret file');
      if (opened.size > this.maxBytes) {
        throw new PrivateSecretStoreError('corrupt', 'Secret file exceeds maximum allowed size');
      }
      return await handle.readFile({ encoding: 'utf8' });
    } catch (error) {
      if (error instanceof PrivateSecretStoreError) throw error;
      throw new PrivateSecretStoreError('io', 'Failed to read secret file', { cause: error });
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async write(key: string, value: string): Promise<void> {
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.length > this.maxBytes) {
      throw new PrivateSecretStoreError('corrupt', 'Secret value exceeds maximum allowed size');
    }
    const dir = this.directory();
    await ensurePrivateDirectory(dir);
    const fileName = privateSecretFileName(key);
    const filePath = path.join(dir, fileName);

    try {
      const existing = await lstat(filePath);
      if (existing.isSymbolicLink()) {
        throw new PrivateSecretStoreError('symlink', 'Secret file cannot be a symlink');
      }
      if (!existing.isFile()) {
        throw new PrivateSecretStoreError('corrupt', 'Secret path is not a regular file');
      }
      assertOwnerOnlyPermissions(existing.mode, existing.uid, 'Secret file');
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) {
        if (error instanceof PrivateSecretStoreError) throw error;
        throw new PrivateSecretStoreError('io', 'Failed to inspect target secret file', {
          cause: error,
        });
      }
    }

    const tmpPath = path.join(dir, `${fileName}.${randomBytes(16).toString('hex')}.tmp`);
    let handle;
    try {
      handle = await open(tmpPath, 'wx', 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = undefined;
      if (process.platform !== 'win32') {
        await chmod(tmpPath, 0o600);
      }
      await rename(tmpPath, filePath);
    } catch (error) {
      if (error instanceof PrivateSecretStoreError) throw error;
      throw new PrivateSecretStoreError('io', 'Failed to persist secret file', { cause: error });
    } finally {
      if (handle) await handle.close().catch(() => undefined);
      await unlink(tmpPath).catch(() => undefined);
    }
  }

  async remove(key: string): Promise<boolean> {
    const dir = this.directory();
    if (!(await validateExistingDirectory(dir))) return false;
    const filePath = path.join(dir, privateSecretFileName(key));
    let info;
    try {
      info = await lstat(filePath);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return false;
      throw new PrivateSecretStoreError('io', 'Failed to inspect secret file', { cause: error });
    }
    if (info.isSymbolicLink()) {
      throw new PrivateSecretStoreError('symlink', 'Secret file cannot be a symlink');
    }
    if (!info.isFile()) {
      throw new PrivateSecretStoreError('corrupt', 'Secret path is not a regular file');
    }
    assertOwnerOnlyPermissions(info.mode, info.uid, 'Secret file');
    try {
      await unlink(filePath);
      return true;
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return false;
      throw new PrivateSecretStoreError('io', 'Failed to remove secret file', { cause: error });
    }
  }
}

export function redactedStorageErrorDetails(error: unknown): {
  code?: string;
  errno?: string;
  reason: string;
} {
  if (error instanceof PrivateSecretStoreError) {
    const causeErrno = (error.cause as NodeJS.ErrnoException | undefined)?.code;
    return {
      code: error.code,
      ...(causeErrno ? { errno: causeErrno } : {}),
      reason: error.message,
    };
  }
  const errno = (error as NodeJS.ErrnoException | undefined)?.code;
  return {
    ...(errno ? { errno } : {}),
    reason: error instanceof Error ? error.name : 'UnknownError',
  };
}
