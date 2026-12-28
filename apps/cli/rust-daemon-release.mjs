// Builds, signs and freezes the experimental single-file Rust `lody` daemon for one native platform.
// `build` compiles without any signing secret; `package` signs, verifies and freezes. The frozen
// directory (`lody.gz`, `manifest.json`) is what `sea-publish.mjs --runtime rust` uploads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { validateNightlyVersion } from '../electron/nightly-version.mjs';
import { notarizeMacExecutable, signMacExecutable, startMacSigning } from './sea-signing.mjs';

export const RUST_DAEMON_DISTRIBUTION = 'lody-rs-daemon';
export const RUST_DAEMON_FILE = 'lody.gz';
export const rustDaemonPlatforms = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];
/** Mirrors `apps/electron/scripts/rust-cli-packaging.mjs`, which owns the glibc floor for Linux. */
const TRIPLES = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'linux-x64': 'x86_64-unknown-linux-gnu',
};
const CLOUD_ENDPOINTS = [
  ['LODY_AUTH_URL', 'LODY_BUILD_AUTH_URL'],
  ['LODY_AUTH_SITE_URL', 'LODY_BUILD_AUTH_SITE_URL'],
  ['LODY_SERVER_URL', 'LODY_BUILD_SERVER_URL'],
];
// Never reach cargo, rustc or any dependency build script.
const SIGNING_SECRETS = [
  'MACOS_CERTIFICATE_P12_BASE64',
  'MACOS_CERTIFICATE_PASSWORD',
  'CSC_NAME',
  'APPLE_API_KEY_P8',
  'APPLE_API_KEY_ID',
  'APPLE_API_ISSUER',
];
// Installer and channel contract: the compressed and extracted executable stay under these.
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_CONTENT_BYTES = 1024 * 1024 * 1024;

const repo = fileURLToPath(new URL('../../', import.meta.url));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Nightly is the only published channel; its version carries the reserved `-nightly.N` suffix. */
export function requireRustDaemonRelease({ channel, version, platform }) {
  if (channel !== 'nightly') throw new Error('The Rust daemon is published on nightly only');
  try {
    validateNightlyVersion(version);
  } catch {
    throw new Error('Version/channel mismatch');
  }
  if (!rustDaemonPlatforms.includes(platform))
    throw new Error(`No Rust daemon is built for ${platform}`);
}

/**
 * The cargo invocation for one platform. Linux links against glibc 2.28 through zig; debug info is
 * dropped at link time (an unstripped Linux release binary is about 340 MiB) and the cloud
 * composition of the build environment is embedded, because a standalone install has none.
 */
export function planRustDaemonBuild({ platform, env, repoRoot = repo }) {
  const triple = TRIPLES[platform];
  if (!triple) throw new Error(`No Rust daemon is built for ${platform}`);
  const linux = platform.startsWith('linux-');
  const buildEnv = {
    ...Object.fromEntries(Object.entries(env).filter(([name]) => !SIGNING_SECRETS.includes(name))),
    CARGO_PROFILE_RELEASE_DEBUG: '0',
    CARGO_PROFILE_RELEASE_STRIP: 'debuginfo',
    CARGO_NET_GIT_FETCH_WITH_CLI: env.CARGO_NET_GIT_FETCH_WITH_CLI || 'true',
    GIT_TERMINAL_PROMPT: env.GIT_TERMINAL_PROMPT || '0',
    LODY_BUILD_PLATFORM: 'cloud',
    ...(env.LODY_DAEMON_VERSION?.trim()
      ? { LODY_BUILD_RELEASE_VERSION: env.LODY_DAEMON_VERSION.trim() }
      : {}),
  };
  for (const [source, target] of CLOUD_ENDPOINTS) {
    if (!env[source]?.trim()) throw new Error(`${source} is required to embed the cloud endpoints`);
    buildEnv[target] = env[source].trim();
  }
  return {
    command: 'cargo',
    args: [
      linux ? 'zigbuild' : 'build',
      '--manifest-path',
      path.join(repoRoot, 'apps/cli-rs/Cargo.toml'),
      '--locked',
      '--release',
      '-p',
      'lody',
      '--features',
      'connected,embedded-js',
      '--target',
      linux ? `${triple}.2.28` : triple,
    ],
    env: buildEnv,
    binary: path.join(repoRoot, 'apps/cli-rs/target', triple, 'release', 'lody'),
  };
}

/** Gzips the signed executable and writes the strict manifest the installer route validates. */
export function freezeRustDaemon({ binary, outputDir, version, channel, platform, source }) {
  requireRustDaemonRelease({ channel, version, platform });
  if (!/^[a-f0-9]{40}$/.test(source ?? '')) throw new Error('Invalid publish identity');
  const content = fs.readFileSync(binary);
  const archive = gzipSync(content, { level: 9 });
  if (
    archive.length > MAX_ARCHIVE_BYTES ||
    content.length > MAX_CONTENT_BYTES ||
    content.length === 0
  )
    throw new Error('The Rust daemon is outside the installable size limits');
  const manifest = {
    format: 1,
    product: 'lody-cloud',
    distribution: RUST_DAEMON_DISTRIBUTION,
    version,
    channel,
    platform,
    source,
    binary: {
      file: RUST_DAEMON_FILE,
      sha256: digest(archive),
      size: archive.length,
      contentSha256: digest(content),
      contentSize: content.length,
    },
  };
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, RUST_DAEMON_FILE), archive);
  fs.writeFileSync(path.join(outputDir, 'manifest.json'), JSON.stringify(manifest));
  return manifest;
}

/** Hardened-runtime signs and notarizes one Mach-O; the keychain never outlives the call. */
export function signRustDaemonForMac({
  file,
  workDir,
  entitlements,
  env = process.env,
  tools = { startMacSigning, signMacExecutable, notarizeMacExecutable },
}) {
  const { keychain, identity, cleanup } = tools.startMacSigning({ env });
  try {
    tools.signMacExecutable({ file, identity, keychain, entitlements });
    tools.notarizeMacExecutable({ file, workDir, env });
  } finally {
    cleanup();
  }
}

const hostPlatform = () => `${process.platform}-${process.arch}`;
const workDirectory = () => path.resolve('daemon-rs-work');
const run = (file, args, options = {}) =>
  execFileSync(file, args, { stdio: 'inherit', ...options });

/** The identity this run publishes; the version is the nightly pipeline's, not the CLI package's. */
function releaseIdentity(env) {
  const identity = {
    channel: env.LODY_DAEMON_CHANNEL,
    version: env.LODY_DAEMON_VERSION,
    platform: hostPlatform(),
  };
  requireRustDaemonRelease(identity);
  return identity;
}

/** Compiles the single-file daemon and stages it. No signing secret is in this process's reach. */
export function buildForThisHost(env = process.env) {
  releaseIdentity(env);
  const plan = planRustDaemonBuild({ platform: hostPlatform(), env });
  fs.rmSync(workDirectory(), { recursive: true, force: true });
  fs.mkdirSync(workDirectory(), { recursive: true });
  run(plan.command, plan.args, { cwd: repo, env: plan.env });
  const staged = path.join(workDirectory(), 'lody');
  fs.copyFileSync(plan.binary, staged);
  fs.chmodSync(staged, 0o755);
}

/** Verifies, signs (macOS) and freezes the staged daemon into `daemon-rs-work/release`. */
export async function packageForThisHost(env = process.env) {
  const identity = releaseIdentity(env);
  const work = workDirectory();
  const staged = path.join(work, 'lody');
  if (!fs.existsSync(staged)) throw new Error('Run the build step first');
  if (identity.platform.startsWith('linux-')) {
    // Reuses the Electron packaging's readelf check so both Rust binaries share one glibc floor.
    const { assertLinuxGlibcFloor } = await import(
      pathToFileURL(path.join(repo, 'apps/electron/scripts/rust-cli-packaging.mjs')).href
    );
    assertLinuxGlibcFloor(staged);
  } else {
    signRustDaemonForMac({
      file: staged,
      workDir: work,
      entitlements: path.join(repo, 'apps/electron/build/entitlements.mac.inherit.plist'),
      env,
    });
  }
  const probeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-rs-probe-'));
  try {
    // The probe sees no credentials and no real Lody data directory.
    run(staged, ['--version'], {
      env: { PATH: env.PATH ?? '', HOME: probeHome, LODY_DATA_DIR: probeHome },
    });
  } finally {
    fs.rmSync(probeHome, { recursive: true, force: true });
  }
  const source = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  return freezeRustDaemon({
    binary: staged,
    outputDir: path.join(work, 'release'),
    ...identity,
    source,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const command = process.argv[2];
  if (command === 'build') buildForThisHost();
  else if (command === 'package') await packageForThisHost();
  else throw new Error('Expected build or package');
}
