const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getInstallationProfile, getLodyDataDir } = require('./installation-profile.cjs');
const { resolveUnixSocketPath } = require('./local-socket-paths.cjs');

// Keep this file in sync with local-terminal.ts (which delegates to
// local-ipc.ts getLocalDaemonSocketPath — mirrored here because no CommonJS
// build of local-ipc exists). Electron main consumes this CommonJS export
// while the CLI daemon consumes the TypeScript module.

function getUserSocketSuffix() {
  if (typeof process.getuid === 'function') {
    return String(process.getuid());
  }
  const userInfo = os.userInfo();
  return crypto
    .createHash('sha256')
    .update(`${userInfo.uid}:${userInfo.username}:${os.homedir()}`)
    .digest('hex')
    .slice(0, 16);
}

function getLocalTerminalSocketPath(platform) {
  const basename = `${getInstallationProfile(platform).namespace}-terminal`;
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\${basename}-${getUserSocketSuffix()}`;
  }

  // Same 0700 run dir (or S1 private short dir) as the control/probe sockets —
  // never a world-writable shared tmpdir (S1).
  return resolveUnixSocketPath(getLodyDataDir(platform), `${basename}.sock`, 't.sock');
}

function resolveLocalTerminalSocketPath(
  platform,
  runFilePath = path.join(getLodyDataDir(platform), 'run', 'daemon.json')
) {
  try {
    const raw = fs.readFileSync(runFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.terminalSocketPath === 'string' &&
      parsed.terminalSocketPath.trim().length > 0
    ) {
      return parsed.terminalSocketPath.trim();
    }
  } catch {
    // Missing/unreadable run file or older Node run file without terminalSocketPath.
  }
  return getLocalTerminalSocketPath(platform);
}

module.exports = {
  getLocalTerminalSocketPath,
  resolveLocalTerminalSocketPath,
};
