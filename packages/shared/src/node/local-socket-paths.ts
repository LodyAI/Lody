import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * `sockaddr_un.sun_path` is 104 bytes on macOS and 108 on Linux including the
 * trailing NUL byte, so keep all Unix domain socket paths within 103 bytes.
 * Must stay 100% in sync with `local-socket-paths.cjs` and Rust
 * `apps/cli-rs/crates/entry/src/socket_paths.rs`.
 */
export const MAX_UNIX_SOCKET_PATH_BYTES = 103;

export type PrivateShortSocketRoots = {
  runtimeDir?: string | null;
  tempDir?: string | null;
  homeDir?: string | null;
};

function hasParentDirSegment(p: string): boolean {
  return p.split('/').includes('..');
}

function normalizeNoTrailingSlash(p: string): string {
  const normalized = path.posix.normalize(p);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function currentUid(): number | null {
  if (typeof process.geteuid === 'function') {
    return process.geteuid();
  }
  if (typeof process.getuid === 'function') {
    return process.getuid();
  }
  return null;
}

/**
 * Computes the deterministic 12-hex-char (first 6 bytes of SHA-256) hash of
 * `dataDir` matching Rust `socket_paths::short_data_dir_hash`.
 */
export function shortDataDirHash(dataDir: string): string {
  const normalized = normalizeNoTrailingSlash(dataDir);
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12);
}

/**
 * Ensures `dir` exists as a regular, non-symlink directory owned by the
 * current effective UID with strict `0700` permissions (S1).
 */
export function ensurePrivateDirEntry(dir: string): void {
  const normalized = normalizeNoTrailingSlash(dir);
  let exists = true;
  try {
    fs.lstatSync(normalized);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      exists = false;
    } else {
      throw error;
    }
  }
  if (!exists) {
    fs.mkdirSync(normalized, { recursive: true, mode: 0o700 });
  }
  const stat = fs.lstatSync(normalized);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`private directory path is not a regular directory: ${normalized}`);
  }
  const expectedUid = currentUid();
  if (expectedUid === null || stat.uid !== expectedUid) {
    throw new Error(
      `private directory not owned by current user (uid=${stat.uid}, expected=${String(expectedUid)}): ${normalized}`
    );
  }
  if ((stat.mode & 0o777) !== 0o700) {
    fs.chmodSync(normalized, 0o700);
  }
}

/**
 * Checks whether `root` is an existing, non-symlink directory owned by the
 * current effective UID without `..` traversal. When `strictPrivate` is true,
 * requires `0700` (no group/other access — rejects shared world-writable `/tmp`);
 * otherwise rejects group or world writability (`mode & 0o022 === 0`, suitable
 * for `$HOME`).
 */
function isSafeUserOwnedRoot(root: string, strictPrivate: boolean): boolean {
  if (!path.posix.isAbsolute(root) || hasParentDirSegment(root)) {
    return false;
  }
  const normalized = normalizeNoTrailingSlash(root);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(normalized);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return false;
  }
  const expectedUid = currentUid();
  if (expectedUid === null || stat.uid !== expectedUid) {
    return false;
  }
  const mode = stat.mode & 0o777;
  return strictPrivate ? (mode & 0o077) === 0 : (mode & 0o022) === 0;
}

function getDefaultShortSocketRoots(): PrivateShortSocketRoots {
  const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim() || null;
  // Match Rust `std::env::temp_dir()` on Unix: `TMPDIR` when set, else `/tmp`.
  const tempDir = process.env.TMPDIR || '/tmp';
  // Match Rust `lody_env::home_dir()`: `HOME`, then `USERPROFILE`.
  const homeDir = process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || null;
  return { runtimeDir, tempDir, homeDir };
}

/**
 * Resolves a short, user-private (`0700`) directory for Unix domain sockets
 * when `<dataDir>/run/<socketFilename>` exceeds the `sun_path` limit (S1).
 *
 * Mirrors Rust `lody_entry::resolve_private_short_socket_dir` 1:1 so Node CLI,
 * Electron main, and Rust `cli-rs` derive the exact same socket path:
 * 1. `$XDG_RUNTIME_DIR/ld-<hash>` when strictly user-private (`0700`, owned by current UID)
 * 2. Per-user private temp dir (e.g. macOS `/var/folders/.../T/ld-<hash>`) ONLY when strictly `0700` and owned by current UID
 * 3. `$HOME/.lody-run/ld-<hash>` when `$HOME` is owned by current UID and not group/world-writable (`0700` parent + subdir)
 * 4. Fails closed with `local_ipc_socket_path_too_long` if no private root fits within 103 bytes.
 */
export function resolvePrivateShortSocketDir(
  dataDir: string,
  socketFilename: string,
  roots: PrivateShortSocketRoots = getDefaultShortSocketRoots()
): string {
  const normalizedDataDir = normalizeNoTrailingSlash(dataDir);
  const hash = shortDataDirHash(normalizedDataDir);
  const leaf = `ld-${hash}`;

  for (const root of [roots.runtimeDir, roots.tempDir]) {
    if (!root || !isSafeUserOwnedRoot(root, true)) {
      continue;
    }
    const dir = path.posix.join(normalizeNoTrailingSlash(root), leaf);
    if (
      Buffer.byteLength(path.posix.join(dir, socketFilename), 'utf8') > MAX_UNIX_SOCKET_PATH_BYTES
    ) {
      continue;
    }
    try {
      ensurePrivateDirEntry(dir);
      return dir;
    } catch {
      continue;
    }
  }

  if (roots.homeDir && isSafeUserOwnedRoot(roots.homeDir, false)) {
    const base = path.posix.join(normalizeNoTrailingSlash(roots.homeDir), '.lody-run');
    const dir = path.posix.join(base, leaf);
    if (
      Buffer.byteLength(path.posix.join(dir, socketFilename), 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES
    ) {
      try {
        ensurePrivateDirEntry(base);
        ensurePrivateDirEntry(dir);
        return dir;
      } catch {
        // Fall through to fail closed.
      }
    }
  }

  throw new Error(
    `local_ipc_socket_path_too_long:${path.posix.join(normalizedDataDir, 'run', socketFilename)}`
  );
}

/**
 * Resolves a POSIX Unix domain socket path with zero breaking change for short
 * `LODY_DATA_DIR` values and S1-compliant private short-dir fallback for deep
 * directories:
 * 1. `<dataDir>/run/<primaryFilename>` when `<= 103` bytes
 * 2. `<dataDir>/run/<shortFilename>` when `<= 103` bytes (if distinct)
 * 3. `<privateShortDir>/<shortFilename>` via `resolvePrivateShortSocketDir`
 */
export function resolveUnixSocketPath(
  dataDir: string,
  primaryFilename: string,
  shortFilename: string = primaryFilename,
  roots?: PrivateShortSocketRoots
): string {
  const runDir = path.join(dataDir, 'run');
  const primary = path.join(runDir, primaryFilename);
  if (Buffer.byteLength(primary, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return primary;
  }

  if (shortFilename !== primaryFilename) {
    const shortInRun = path.join(runDir, shortFilename);
    if (Buffer.byteLength(shortInRun, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES) {
      return shortInRun;
    }
  }

  const shortDir = resolvePrivateShortSocketDir(dataDir, shortFilename, roots);
  return path.posix.join(shortDir, shortFilename);
}
