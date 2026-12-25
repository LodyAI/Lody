const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLOUD_PROFILE = Object.freeze({
  platform: 'cloud',
  namespace: 'lody',
  dataDirectoryName: '.lody',
  desktopProtocol: 'lody',
  desktopProductName: 'Lody',
  desktopAppId: 'ai.lody.desktop',
  localCliHostPort: 17788,
});

const LOCAL_PROFILE = Object.freeze({
  platform: 'local',
  namespace: 'lody-oss',
  dataDirectoryName: '.lody-oss',
  desktopProtocol: 'lody-oss',
  desktopProductName: 'Lody OSS',
  desktopAppId: 'dev.loro.lody.oss',
  localCliHostPort: 17789,
});

function resolvePlatformKind(raw) {
  const value = raw?.trim();
  if (!value) return 'local';
  if (value === 'local' || value === 'cloud') return value;
  throw new Error(
    `Unrecognized LODY_PLATFORM value: ${JSON.stringify(raw)} (expected "local" or "cloud")`
  );
}

function getInstallationProfile(platform = resolvePlatformKind(process.env.LODY_PLATFORM)) {
  return platform === 'local' ? LOCAL_PROFILE : CLOUD_PROFILE;
}

function getLodyDataDir(platform, homeDir = os.homedir()) {
  const override = process.env.LODY_DATA_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(homeDir, getInstallationProfile(platform).dataDirectoryName);
}

function getLocalDaemonRunDir(platform) {
  return path.join(getLodyDataDir(platform), 'run');
}

function ensureLocalDaemonRunDir(runDir = getLocalDaemonRunDir()) {
  const existed = fs.existsSync(runDir);
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32' && (!existed || runDir === getLocalDaemonRunDir())) {
    fs.chmodSync(runDir, 0o700);
    if (typeof process.getuid === 'function') {
      const stat = fs.statSync(runDir);
      const uid = process.getuid();
      if (stat.uid !== uid) {
        throw new Error(`local_ipc_run_dir_not_owned:${runDir}:uid=${stat.uid}:expected=${uid}`);
      }
    }
  }
}

module.exports = {
  getInstallationProfile,
  getLodyDataDir,
  getLocalDaemonRunDir,
  ensureLocalDaemonRunDir,
};
