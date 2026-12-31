import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  freezeRustDaemon,
  planRustDaemonBuild,
  requireRustDaemonRelease,
  rustDaemonPlatforms,
  signRustDaemonForMac,
} from './rust-daemon-release.mjs';
import { publishDaemonRelease, rustDaemonProfile } from './sea-publish.mjs';

const endpoints = {
  LODY_AUTH_URL: 'https://auth.example.test',
  LODY_AUTH_SITE_URL: 'https://site.example.test',
  LODY_SERVER_URL: 'https://server.example.test',
};
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const source = 'd'.repeat(40);

function workDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lody-rs-release-'));
}

test('Linux builds link glibc 2.28 through zig and macOS builds use plain cargo, both stripped of debug info', () => {
  const linux = planRustDaemonBuild({
    platform: 'linux-arm64',
    env: { ...endpoints, PATH: '/usr/bin' },
    repoRoot: '/repo',
  });
  assert.equal(linux.command, 'cargo');
  assert.deepEqual(linux.args.slice(0, 1), ['zigbuild']);
  assert.equal(linux.args.at(-1), 'aarch64-unknown-linux-gnu.2.28');
  assert.deepEqual(linux.args.slice(linux.args.indexOf('-p'), linux.args.indexOf('-p') + 2), [
    '-p',
    'lody',
  ]);
  assert.equal(linux.args[linux.args.indexOf('--features') + 1], 'connected,embedded-js');
  assert.ok(linux.args.includes('--locked') && linux.args.includes('--release'));
  assert.equal(linux.binary, '/repo/apps/cli-rs/target/aarch64-unknown-linux-gnu/release/lody');
  assert.equal(linux.env.CARGO_PROFILE_RELEASE_DEBUG, '0');
  assert.equal(linux.env.CARGO_PROFILE_RELEASE_STRIP, 'debuginfo');
  assert.equal(linux.env.PATH, '/usr/bin');

  const mac = planRustDaemonBuild({ platform: 'darwin-arm64', env: endpoints, repoRoot: '/repo' });
  assert.equal(mac.args[0], 'build');
  assert.equal(mac.args.at(-1), 'aarch64-apple-darwin');
  assert.equal(mac.binary, '/repo/apps/cli-rs/target/aarch64-apple-darwin/release/lody');
});

test('the build embeds the cloud composition a standalone install cannot supply, and refuses to build without it', () => {
  const plan = planRustDaemonBuild({ platform: 'linux-x64', env: endpoints });
  assert.equal(plan.env.LODY_BUILD_PLATFORM, 'cloud');
  assert.equal(plan.env.LODY_BUILD_AUTH_URL, endpoints.LODY_AUTH_URL);
  assert.equal(plan.env.LODY_BUILD_AUTH_SITE_URL, endpoints.LODY_AUTH_SITE_URL);
  assert.equal(plan.env.LODY_BUILD_SERVER_URL, endpoints.LODY_SERVER_URL);
  assert.equal(
    planRustDaemonBuild({
      platform: 'linux-x64',
      env: { ...endpoints, LODY_DAEMON_VERSION: '0.124.0-nightly.3' },
    }).env.LODY_BUILD_RELEASE_VERSION,
    '0.124.0-nightly.3'
  );
  // Dependency build scripts run with this environment, so no signing credential may be in it.
  const secrets = {
    MACOS_CERTIFICATE_P12_BASE64: 'p12',
    MACOS_CERTIFICATE_PASSWORD: 'password',
    CSC_NAME: 'name',
    APPLE_API_KEY_P8: 'key',
    APPLE_API_KEY_ID: 'id',
    APPLE_API_ISSUER: 'issuer',
  };
  const guarded = planRustDaemonBuild({
    platform: 'darwin-arm64',
    env: { ...endpoints, ...secrets, PATH: '/usr/bin' },
  });
  for (const name of Object.keys(secrets)) assert.equal(name in guarded.env, false, name);
  assert.equal(guarded.env.PATH, '/usr/bin');
  for (const missing of Object.keys(endpoints))
    assert.throws(
      () => planRustDaemonBuild({ platform: 'linux-x64', env: { ...endpoints, [missing]: ' ' } }),
      new RegExp(`${missing} is required`)
    );
  for (const platform of ['darwin-x64', 'win32-x64', 'win32-arm64', 'freebsd-x64'])
    assert.throws(() => planRustDaemonBuild({ platform, env: endpoints }), /No Rust daemon/);
});

test('only nightly, nightly-numbered versions on supported native platforms are packaged', () => {
  const release = { channel: 'nightly', version: '0.124.0-nightly.3', platform: 'linux-x64' };
  requireRustDaemonRelease(release);
  assert.deepEqual(rustDaemonPlatforms, ['darwin-arm64', 'linux-arm64', 'linux-x64']);
  for (const channel of ['stable', 'next', undefined])
    assert.throws(() => requireRustDaemonRelease({ ...release, channel }), /nightly only/);
  for (const version of [
    '0.124.0',
    '0.124.0-rc.1',
    '0.124.0-nightly',
    '0.124.3-nightly.1',
    undefined,
  ])
    assert.throws(() => requireRustDaemonRelease({ ...release, version }), /Version\/channel/);
  assert.throws(() => requireRustDaemonRelease({ ...release, platform: 'win32-x64' }), /No Rust/);
});

test('freezing writes the exact installer contract and bytes the installer can verify', () => {
  const dir = workDirectory();
  try {
    const content = Buffer.from('synthetic single-file lody executable '.repeat(500));
    fs.writeFileSync(path.join(dir, 'lody'), content);
    const manifest = freezeRustDaemon({
      binary: path.join(dir, 'lody'),
      outputDir: path.join(dir, 'release'),
      version: '0.124.0-nightly.1',
      channel: 'nightly',
      platform: 'linux-x64',
      source,
    });
    const written = JSON.parse(fs.readFileSync(path.join(dir, 'release', 'manifest.json'), 'utf8'));
    assert.deepEqual(written, manifest);
    const archive = fs.readFileSync(path.join(dir, 'release', 'lody.gz'));
    assert.deepEqual(written, {
      format: 1,
      product: 'lody-cloud',
      distribution: 'lody-rs-daemon',
      version: '0.124.0-nightly.1',
      channel: 'nightly',
      platform: 'linux-x64',
      source,
      binary: {
        file: 'lody.gz',
        sha256: sha(archive),
        size: archive.length,
        contentSha256: sha(content),
        contentSize: content.length,
      },
    });
    assert.deepEqual(gunzipSync(archive), content);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a frozen Rust daemon is exactly what the publisher accepts', async () => {
  const dir = workDirectory();
  try {
    const objects = new Map();
    const store = {
      async get(key) {
        return objects.get(key) ?? null;
      },
      async put(key, bytes) {
        objects.set(key, { bytes, etag: key });
      },
    };
    for (const platform of rustDaemonPlatforms) {
      fs.writeFileSync(path.join(dir, 'lody'), `executable for ${platform}`);
      freezeRustDaemon({
        binary: path.join(dir, 'lody'),
        outputDir: path.join(dir, 'release', platform),
        version: '0.124.0-nightly.1',
        channel: 'nightly',
        platform,
        source,
      });
    }
    await publishDaemonRelease({
      directory: path.join(dir, 'release'),
      source,
      version: '0.124.0-nightly.1',
      channel: 'nightly',
      store,
      profile: rustDaemonProfile,
    });
    for (const platform of rustDaemonPlatforms) {
      assert.ok(objects.has(`runtimes/lody-rs-daemon/0.124.0-nightly.1/${platform}/lody.gz`));
      assert.ok(objects.has(`runtimes/lody-rs-daemon/channels/${platform}/nightly.json`));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('freezing refuses releases the installer could not install', () => {
  const dir = workDirectory();
  try {
    fs.writeFileSync(path.join(dir, 'lody'), 'executable');
    fs.writeFileSync(path.join(dir, 'empty'), '');
    const base = {
      binary: path.join(dir, 'lody'),
      outputDir: path.join(dir, 'release'),
      version: '0.124.0-nightly.1',
      channel: 'nightly',
      platform: 'linux-x64',
      source,
    };
    for (const change of [
      { channel: 'stable' },
      { version: '0.124.0' },
      { platform: 'win32-x64' },
      { source: 'D'.repeat(40) },
      { source: undefined },
      { binary: path.join(dir, 'empty') },
    ])
      assert.throws(() => freezeRustDaemon({ ...base, ...change }));
    assert.equal(fs.existsSync(path.join(dir, 'release')), false, 'a refusal writes nothing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fakeSigning({ failAt } = {}) {
  const calls = [];
  const step = (name, value) => (args) => {
    calls.push(name);
    if (failAt === name) throw new Error(`${name} failed`);
    return value;
  };
  return {
    calls,
    tools: {
      startMacSigning: () => {
        calls.push('start');
        return {
          keychain: '/synthetic/signing.keychain-db',
          identity: 'IDENTITY',
          cleanup: () => calls.push('cleanup'),
        };
      },
      signMacExecutable: step('sign'),
      notarizeMacExecutable: step('notarize'),
    },
  };
}

test('macOS signing signs before it notarizes and always removes the temporary keychain', () => {
  const ok = fakeSigning();
  signRustDaemonForMac({
    file: '/synthetic/lody',
    workDir: '/synthetic',
    entitlements: '/e',
    tools: ok.tools,
  });
  assert.deepEqual(ok.calls, ['start', 'sign', 'notarize', 'cleanup']);

  const signFails = fakeSigning({ failAt: 'sign' });
  assert.throws(
    () =>
      signRustDaemonForMac({
        file: '/synthetic/lody',
        workDir: '/synthetic',
        entitlements: '/e',
        tools: signFails.tools,
      }),
    /sign failed/
  );
  assert.deepEqual(signFails.calls, ['start', 'sign', 'cleanup'], 'nothing unsigned is notarized');

  const notarizeFails = fakeSigning({ failAt: 'notarize' });
  assert.throws(
    () =>
      signRustDaemonForMac({
        file: '/synthetic/lody',
        workDir: '/synthetic',
        entitlements: '/e',
        tools: notarizeFails.tools,
      }),
    /notarize failed/
  );
  assert.deepEqual(notarizeFails.calls, ['start', 'sign', 'notarize', 'cleanup']);
});

test(
  'the frozen release installs through the real installer on this host',
  {
    skip: process.platform === 'win32' && 'the Rust daemon is not installed on Windows',
  },
  () => {
    const dir = workDirectory();
    try {
      const frozen = path.join(dir, 'release');
      fs.writeFileSync(path.join(dir, 'lody'), '#!/bin/sh\necho "lody synthetic"\n', {
        mode: 0o755,
      });
      freezeRustDaemon({
        binary: path.join(dir, 'lody'),
        outputDir: frozen,
        version: '0.124.0-nightly.1',
        channel: 'nightly',
        platform: `${process.platform}-${process.arch}`,
        source,
      });
      const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL('./install-native-acceptance.mjs', import.meta.url)), frozen],
        { encoding: 'utf8', timeout: 120000 }
      );
      assert.equal(result.status, 0, result.stderr + result.stdout);
      const report = JSON.parse(result.stdout.trim().split('\n').at(-1));
      assert.equal(report.result, 'PASS');
      assert.equal(report.platform, `${process.platform}-${process.arch}`);
      assert.match(result.stdout, /lody synthetic/, 'the installed binary ran');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);
