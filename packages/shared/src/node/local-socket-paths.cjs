const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Keep this file 100% in sync with `local-socket-paths.ts` and Rust
// `apps/cli-rs/crates/entry/src/socket_paths.rs`.
const MAX_UNIX_SOCKET_PATH_BYTES = 103;

function hasParentDirSegment(p) {
  return p.split('/').includes('..');
}

function normalizeNoTrailingSlash(p) {
  const normalized = path.posix.normalize(p);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function currentUid() {
  if (typeof process.geteuid === 'function') {
    return process.geteuid();
  }
  if (typeof process.getuid === 'function') {
    return process.getuid();
  }
  return null;
}

function shortDataDirHash(dataDir) {
  const normalized = normalizeNoTrailingSlash(dataDir);
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12);
}

function ensurePrivateDirEntry(dir) {
  const normalized = normalizeNoTrailingSlash(dir);
  let exists = true;
  try {
    fs.lstatSync(normalized);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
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

function isSafeUserOwnedRoot(root, strictPrivate) {
  if (!path.posix.isAbsolute(root) || hasParentDirSegment(root)) {
    return false;
  }
  const normalized = normalizeNoTrailingSlash(root);
  let stat;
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

function getDefaultShortSocketRoots() {
  const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim() || null;
  // Match Rust `std::env::temp_dir()` on Unix: `TMPDIR` when set, else `/tmp`.
  const tempDir = process.env.TMPDIR || '/tmp';
  // Match Rust `lody_env::home_dir()`: `HOME`, then `USERPROFILE`.
  const homeDir = process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || null;
  return { runtimeDir, tempDir, homeDir };
}

function resolvePrivateShortSocketDir(
  dataDir,
  socketFilename,
  roots = getDefaultShortSocketRoots()
) {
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

function resolveUnixSocketPath(dataDir, primaryFilename, shortFilename = primaryFilename, roots) {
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

module.exports = {
  MAX_UNIX_SOCKET_PATH_BYTES,
  shortDataDirHash,
  ensurePrivateDirEntry,
  resolvePrivateShortSocketDir,
  resolveUnixSocketPath,
};
