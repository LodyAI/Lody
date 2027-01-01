import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SELFTEST_STAMP_VERSION = 1;
export const VALID_SELFTEST_PROFILES = Object.freeze(['debug', 'release']);
export const REQUIRED_SELFTEST_FEATURES = 'lody-app-server/desktop-next,lody-app-server/connected';

const USAGE =
  'Usage: node selftest-profile-stamp.mjs <write|verify> --stamp <path> --profile <debug|release> --target <dir> --electron-dir <dir>';

function executableName(baseName, platform = process.platform) {
  return platform === 'win32' ? `${baseName}.exe` : baseName;
}

export function assertValidSelftestProfile(profile) {
  if (typeof profile !== 'string' || !VALID_SELFTEST_PROFILES.includes(profile)) {
    throw new Error(
      `Invalid LODY_SELFTEST_PROFILE='${String(profile ?? '')}' (expected 'debug' or 'release').`
    );
  }
  return profile;
}

export function assertAllowedSelftestFeatures(features) {
  if (typeof features !== 'string' || features.trim() !== REQUIRED_SELFTEST_FEATURES) {
    throw new Error(
      `Invalid selftest Rust features '${String(features ?? '')}' (expected '${REQUIRED_SELFTEST_FEATURES}' without dev-custody).`
    );
  }
  if (/\bdev-custody\b/u.test(features)) {
    throw new Error('Selftest builds must not enable dev-custody.');
  }
  return features;
}

export function resolveSelftestArtifactPaths({
  targetDir,
  profile,
  electronDir,
  platform = process.platform,
}) {
  assertValidSelftestProfile(profile);
  const resolvedTarget = path.resolve(targetDir);
  const resolvedElectron = path.resolve(electronDir);
  const wasmOutDir = path.join(
    resolvedElectron,
    'src',
    'renderer',
    'src',
    'generated',
    'lody-next-wasm'
  );
  return {
    appServerBin: path.join(resolvedTarget, profile, executableName('lody-app-server', platform)),
    rustCliBin: path.join(resolvedTarget, profile, executableName('lody', platform)),
    wasmSource: path.join(resolvedTarget, 'wasm32-unknown-unknown', profile, 'lody_next_wasm.wasm'),
    wasmBundleJs: path.join(wasmOutDir, 'lody_next_wasm.js'),
    wasmBundleBg: path.join(wasmOutDir, 'lody_next_wasm_bg.wasm'),
    electronMain: path.join(resolvedElectron, 'out', 'main', 'index.js'),
    electronPreload: path.join(resolvedElectron, 'out', 'preload', 'index.js'),
    electronRendererIndex: path.join(resolvedElectron, 'out', 'renderer', 'index.html'),
    e2eBuildStamp: path.join(resolvedElectron, '.cache', 'e2e-build-stamp.json'),
  };
}

function digestArtifact(filePath, fsImpl = fs) {
  let stat;
  try {
    stat = fsImpl.statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size <= 0) {
    return null;
  }
  const hash = createHash('sha256');
  hash.update(fsImpl.readFileSync(filePath));
  return {
    path: path.resolve(filePath),
    size: stat.size,
    sha256: hash.digest('hex'),
  };
}

export function writeSelftestProfileStamp({
  stampPath,
  profile,
  targetDir,
  electronDir,
  features = REQUIRED_SELFTEST_FEATURES,
  platform = process.platform,
  fsImpl = fs,
}) {
  assertValidSelftestProfile(profile);
  assertAllowedSelftestFeatures(features);
  const resolvedTarget = path.resolve(targetDir);
  const expectedPaths = resolveSelftestArtifactPaths({
    targetDir: resolvedTarget,
    profile,
    electronDir,
    platform,
  });
  const artifacts = {};
  for (const [key, artifactPath] of Object.entries(expectedPaths)) {
    const digest = digestArtifact(artifactPath, fsImpl);
    if (!digest) {
      throw new Error(
        `Cannot write selftest build stamp: required '${profile}' artifact '${key}' is missing or empty at ${artifactPath}.`
      );
    }
    artifacts[key] = digest;
  }

  const payload = {
    version: SELFTEST_STAMP_VERSION,
    profile,
    features,
    devCustody: false,
    targetDir: resolvedTarget,
    artifacts,
  };

  const resolvedStamp = path.resolve(stampPath);
  fsImpl.mkdirSync(path.dirname(resolvedStamp), { recursive: true });
  const tmpPath = `${resolvedStamp}.tmp.${process.pid}`;
  fsImpl.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fsImpl.renameSync(tmpPath, resolvedStamp);
  return payload;
}

export function verifySelftestProfileStamp({
  stampPath,
  expectedProfile,
  expectedTargetDir,
  electronDir,
  expectedFeatures = REQUIRED_SELFTEST_FEATURES,
  platform = process.platform,
  fsImpl = fs,
}) {
  assertValidSelftestProfile(expectedProfile);
  assertAllowedSelftestFeatures(expectedFeatures);
  const resolvedStamp = path.resolve(stampPath);
  const resolvedTarget = path.resolve(expectedTargetDir);

  if (!fsImpl.existsSync(resolvedStamp)) {
    throw new Error(
      `Cannot use LODY_SKIP_BUILD=1: selftest build stamp is missing (${resolvedStamp}). Re-run without LODY_SKIP_BUILD=1 to build '${expectedProfile}' artifacts cleanly.`
    );
  }

  let stamp;
  try {
    stamp = JSON.parse(fsImpl.readFileSync(resolvedStamp, 'utf8'));
  } catch (error) {
    throw new Error(
      `Cannot use LODY_SKIP_BUILD=1: selftest build stamp at ${resolvedStamp} is unreadable (${error instanceof Error ? error.message : String(error)}). Re-run without LODY_SKIP_BUILD=1.`
    );
  }

  if (!stamp || typeof stamp !== 'object' || stamp.version !== SELFTEST_STAMP_VERSION) {
    throw new Error(
      `Cannot use LODY_SKIP_BUILD=1: selftest build stamp version mismatch at ${resolvedStamp}. Re-run without LODY_SKIP_BUILD=1.`
    );
  }

  if (stamp.profile !== expectedProfile) {
    throw new Error(
      `Cannot use LODY_SKIP_BUILD=1: profile mismatch — requested LODY_SELFTEST_PROFILE='${expectedProfile}', but existing selftest artifacts were built with profile '${String(stamp.profile ?? 'unknown')}'. Re-run with LODY_SELFTEST_PROFILE=${expectedProfile} without LODY_SKIP_BUILD=1 (or switch to LODY_SELFTEST_PROFILE=${String(stamp.profile ?? 'release')}).`
    );
  }

  if (stamp.devCustody !== false || stamp.features !== expectedFeatures) {
    throw new Error(
      `Cannot use LODY_SKIP_BUILD=1: stamped features ('${String(stamp.features ?? '')}', devCustody=${String(stamp.devCustody)}) do not match required non-dev-custody selftest build ('${expectedFeatures}'). Re-run without LODY_SKIP_BUILD=1.`
    );
  }

  if (typeof stamp.targetDir !== 'string' || path.resolve(stamp.targetDir) !== resolvedTarget) {
    throw new Error(
      `Cannot use LODY_SKIP_BUILD=1: CARGO_TARGET_DIR mismatch — requested '${resolvedTarget}', but existing Electron/Wasm selftest bundle was built against '${String(stamp.targetDir ?? '')}'. Re-run without LODY_SKIP_BUILD=1 to avoid mixing artifacts.`
    );
  }

  const expectedPaths = resolveSelftestArtifactPaths({
    targetDir: resolvedTarget,
    profile: expectedProfile,
    electronDir,
    platform,
  });
  const recordedArtifacts =
    stamp.artifacts && typeof stamp.artifacts === 'object' ? stamp.artifacts : {};

  for (const [key, expectedPath] of Object.entries(expectedPaths)) {
    const expectedRecord = recordedArtifacts[key];
    if (
      !expectedRecord ||
      typeof expectedRecord !== 'object' ||
      typeof expectedRecord.sha256 !== 'string' ||
      typeof expectedRecord.path !== 'string' ||
      path.resolve(expectedRecord.path) !== path.resolve(expectedPath)
    ) {
      throw new Error(
        `Cannot use LODY_SKIP_BUILD=1: selftest build stamp is missing valid metadata for '${key}'. Re-run without LODY_SKIP_BUILD=1.`
      );
    }
    const current = digestArtifact(expectedPath, fsImpl);
    if (!current) {
      throw new Error(
        `Cannot use LODY_SKIP_BUILD=1: expected '${expectedProfile}' artifact '${key}' is missing or empty at ${expectedPath}. Re-run without LODY_SKIP_BUILD=1.`
      );
    }
    if (current.sha256 !== expectedRecord.sha256 || current.size !== expectedRecord.size) {
      throw new Error(
        `Cannot use LODY_SKIP_BUILD=1: artifact '${key}' at ${expectedPath} was modified after the last '${expectedProfile}' selftest build (possible debug/release or dev-custody mix). Re-run without LODY_SKIP_BUILD=1.`
      );
    }
  }

  return stamp;
}

function parseCliArgs(argv) {
  const command = argv[0];
  if (command !== 'write' && command !== 'verify') {
    throw new Error(USAGE);
  }
  const options = {
    command,
    stampPath: '',
    profile: '',
    targetDir: '',
    electronDir: '',
  };
  for (let i = 1; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!value) throw new Error(`Missing value for ${flag}\n${USAGE}`);
    if (flag === '--stamp') options.stampPath = value;
    else if (flag === '--profile') options.profile = value;
    else if (flag === '--target') options.targetDir = value;
    else if (flag === '--electron-dir') options.electronDir = value;
    else throw new Error(`Unknown option: ${flag}\n${USAGE}`);
    i += 1;
  }
  if (!options.stampPath || !options.profile || !options.targetDir || !options.electronDir) {
    throw new Error(USAGE);
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    if (options.command === 'write') {
      writeSelftestProfileStamp({
        stampPath: options.stampPath,
        profile: options.profile,
        targetDir: options.targetDir,
        electronDir: options.electronDir,
      });
    } else {
      verifySelftestProfileStamp({
        stampPath: options.stampPath,
        expectedProfile: options.profile,
        expectedTargetDir: options.targetDir,
        electronDir: options.electronDir,
      });
    }
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
