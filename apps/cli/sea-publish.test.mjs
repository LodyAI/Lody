import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import {
  platforms,
  publishDaemonRelease,
  rustDaemonProfile,
  rustPlatforms,
} from './sea-publish.mjs';
import { selectDaemonBuildArtifact, SEA_FREEZE_STEP } from './sea-retry.mjs';
import {
  makeMacSigningKeychainSearchable,
  notarizeMacExecutable,
  requireAcceptedNotarization,
  selectMacSigningIdentity,
  signMacExecutable,
  startMacSigning,
} from './sea-signing.mjs';

test('macOS daemon signing accepts the Electron certificate qualifier and signs by its P12 fingerprint', () => {
  const fingerprint = 'a'.repeat(40);
  const identities = `  1) ${fingerprint} "Developer ID Application: Example Company (TEAM123456)"\n     1 valid identities found\n`;
  assert.equal(
    selectMacSigningIdentity(identities, ' Example Company (TEAM123456)\n'),
    fingerprint.toUpperCase()
  );
  assert.equal(selectMacSigningIdentity(identities, fingerprint), fingerprint.toUpperCase());
});

test('macOS daemon publication rejects missing, ambiguous or development-only signing identities', () => {
  const first = `  1) ${'a'.repeat(40)} "Developer ID Application: Example Company (TEAM123456)"\n`;
  const second = `  2) ${'b'.repeat(40)} "Developer ID Application: Example Company (TEAM123456)"\n`;
  const development = `  1) ${'c'.repeat(40)} "Apple Development: Example Company (TEAM123456)"\n`;
  for (const identities of ['', development, first + second])
    assert.throws(
      () => selectMacSigningIdentity(identities, 'Example Company'),
      /exactly one valid Developer ID Application/
    );
  assert.throws(
    () => selectMacSigningIdentity(first, 'Another Company'),
    /exactly one valid Developer ID Application/
  );
});
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
function fixture(version = '1.2.3-nightly.2') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-sea-publish-'));
  const source = 'a'.repeat(40),
    channel = 'nightly';
  for (const platform of platforms) {
    const dir = path.join(directory, platform);
    fs.mkdirSync(dir);
    const raw = Buffer.from('synthetic frozen executable'),
      bytes = gzipSync(raw);
    fs.writeFileSync(path.join(dir, 'daemon.gz'), bytes);
    fs.writeFileSync(path.join(dir, 'node.gz'), bytes);
    const artifact = {
      file: 'daemon.gz',
      sha256: sha(bytes),
      size: bytes.length,
      contentSha256: sha(raw),
      contentSize: raw.length,
    };
    const manifest = {
      format: 1,
      product: 'lody-cloud',
      distribution: 'lody-cloud-daemon',
      version,
      channel,
      platform,
      source,
      serviceProtocol: 1,
      dataFormat: 1,
      capsule: artifact,
      node: { ...artifact, file: 'node.gz' },
    };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  }
  const objects = new Map();
  let revision = 0;
  const store = {
    async get(key) {
      return objects.get(key) ?? null;
    },
    async put(key, bytes, condition) {
      const current = objects.get(key);
      if (condition.absent && current) throw new Error('PreconditionFailed');
      if (condition.etag && condition.etag !== current?.etag) throw new Error('PreconditionFailed');
      objects.set(key, { bytes, etag: String(++revision) });
    },
  };
  return { directory, source, channel, version, store, objects };
}
test('unsigned Windows artifacts publish with the full matrix, immutable retries preserve bytes, older nightly cannot downgrade', async () => {
  const f = fixture(),
    old = fixture('1.2.3-nightly.1');
  try {
    await publishDaemonRelease(f);
    assert.equal(f.objects.size, 24);
    const frozen = new Map(f.objects);
    await publishDaemonRelease(f);
    assert.deepEqual(f.objects, frozen);
    await publishDaemonRelease({ ...old, store: f.store });
    for (const platform of platforms)
      assert.equal(
        JSON.parse(
          f.objects.get(`runtimes/lody-cloud-daemon/channels/${platform}/nightly.json`).bytes
        ).version,
        f.version
      );
  } finally {
    fs.rmSync(f.directory, { recursive: true, force: true });
    fs.rmSync(old.directory, { recursive: true, force: true });
  }
});
test('an incomplete matrix or failed upload never advances a channel', async () => {
  const f = fixture();
  try {
    const put = f.store.put;
    f.store.put = async (key, ...args) => {
      if (key.includes('linux-x64/node.gz')) throw new Error('upload failed');
      return put(key, ...args);
    };
    await assert.rejects(publishDaemonRelease(f), /upload failed/);
    assert.equal(
      [...f.objects.keys()].some((key) => key.includes('/channels/')),
      false
    );
    fs.rmSync(path.join(f.directory, 'win32-arm64', 'manifest.json'));
    await assert.rejects(publishDaemonRelease(f));
    assert.equal(
      [...f.objects.keys()].some((key) => key.includes('/channels/')),
      false
    );
  } finally {
    fs.rmSync(f.directory, { recursive: true, force: true });
  }
});
test('tampered frozen files and same-version conflicts cannot overwrite released bytes', async () => {
  const f = fixture();
  try {
    await publishDaemonRelease(f);
    const key = `runtimes/lody-cloud-daemon/${f.version}/darwin-arm64/daemon.gz`,
      original = f.objects.get(key).bytes;
    fs.writeFileSync(path.join(f.directory, 'darwin-arm64', 'daemon.gz'), 'different');
    await assert.rejects(publishDaemonRelease(f), /Frozen artifact/);
    assert.deepEqual(f.objects.get(key).bytes, original);
  } finally {
    fs.rmSync(f.directory, { recursive: true, force: true });
  }
});

test('a transient pre-freeze failure can retry without rebuilding an existing frozen platform', () => {
  const input = {
    artifacts: [],
    jobs: [],
    artifactName: 'daemon-sea-1-linux-x64',
    jobName: 'SEA build linux-x64',
    runAttempt: 1,
  };
  assert.equal(selectDaemonBuildArtifact(input), 0);
  const jobs = [
    {
      name: 'publish-daemon / SEA build linux-x64',
      run_attempt: 1,
      conclusion: 'failure',
      steps: [
        {
          name: 'Build exact cloud composition and stage complete runtime closure',
          conclusion: 'failure',
        },
        { name: SEA_FREEZE_STEP, conclusion: 'skipped' },
      ],
    },
  ];
  assert.equal(selectDaemonBuildArtifact({ ...input, jobs, runAttempt: 2 }), 0);
  assert.equal(
    selectDaemonBuildArtifact({
      ...input,
      jobs: [{ name: 'validate', run_attempt: 1, conclusion: 'failure', steps: [] }],
      runAttempt: 2,
    }),
    0
  );
  const artifacts = [{ name: input.artifactName, id: 101, expired: false }];
  assert.equal(selectDaemonBuildArtifact({ ...input, artifacts, jobs, runAttempt: 2 }), 101);
});

test('lost frozen bytes and unprovable freeze history never authorize a same-version rebuild', () => {
  const input = {
    artifacts: [],
    jobs: [],
    artifactName: 'daemon-sea-1-linux-x64',
    jobName: 'SEA build linux-x64',
    runAttempt: 2,
  };
  const frozen = {
    name: input.jobName,
    run_attempt: 1,
    conclusion: 'failure',
    steps: [{ name: SEA_FREEZE_STEP, conclusion: 'success' }],
  };
  assert.throws(() => selectDaemonBuildArtifact({ ...input, jobs: [frozen] }), /Previously frozen/);
  assert.throws(
    () =>
      selectDaemonBuildArtifact({
        ...input,
        jobs: [{ ...frozen, conclusion: 'success', steps: [] }],
      }),
    /Previously frozen/
  );
  assert.throws(() => selectDaemonBuildArtifact(input), /unavailable/);
  assert.throws(
    () =>
      selectDaemonBuildArtifact({
        ...input,
        jobs: [{ name: input.jobName, run_attempt: 1, conclusion: 'failure' }],
      }),
    /Incomplete/
  );
  const artifact = { name: input.artifactName, id: 101, expired: false };
  assert.throws(
    () => selectDaemonBuildArtifact({ ...input, artifacts: [{ ...artifact, expired: true }] }),
    /expired/
  );
  assert.throws(
    () => selectDaemonBuildArtifact({ ...input, artifacts: [artifact, { ...artifact, id: 102 }] }),
    /Ambiguous/
  );
});

test('macOS daemon publication requires Apple Accepted status even when notarytool exits successfully', () => {
  requireAcceptedNotarization(JSON.stringify({ id: 'synthetic-submission', status: 'Accepted' }));
  for (const status of ['Invalid', 'Rejected', 'In Progress', undefined])
    assert.throws(() => requireAcceptedNotarization(JSON.stringify({ status })), /not accepted/);
  assert.throws(() => requireAcceptedNotarization('not JSON'));
});

test('macOS daemon signing exposes its temporary keychain and cleanup preserves other search entries', () => {
  const existing = '/synthetic/login.keychain-db';
  const own = '/synthetic/temporary signing.keychain-db';
  let search = [existing];
  const security = (args) => {
    if (args.includes('-s')) search = args.slice(args.indexOf('-s') + 1);
    return search.map((item) => `    ${JSON.stringify(item)}`).join('\n') + '\n';
  };
  const cleanup = makeMacSigningKeychainSearchable(own, security);
  assert.deepEqual(search, [own, existing]);
  search.push('/synthetic/another-task.keychain-db');
  cleanup();
  assert.deepEqual(search, [existing, '/synthetic/another-task.keychain-db']);
  cleanup();
  assert.deepEqual(search, [existing, '/synthetic/another-task.keychain-db']);
});

function memoryStore() {
  const objects = new Map();
  let revision = 0;
  return {
    objects,
    async get(key) {
      return objects.get(key) ?? null;
    },
    async put(key, bytes, condition) {
      const current = objects.get(key);
      if (condition.absent && current) throw new Error('PreconditionFailed');
      if (condition.etag && condition.etag !== current?.etag) throw new Error('PreconditionFailed');
      objects.set(key, { bytes, etag: String(++revision) });
    },
  };
}

/** The frozen layout `rust-daemon-release.mjs` writes: `<platform>/{lody.gz,manifest.json}`. */
function rustFixture(version = '0.124.0-nightly.2', content = 'synthetic lody executable') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-rs-publish-'));
  const source = 'b'.repeat(40);
  for (const platform of rustPlatforms) {
    const dir = path.join(directory, platform);
    fs.mkdirSync(dir);
    const raw = Buffer.from(`${content} ${platform}`),
      bytes = gzipSync(raw);
    fs.writeFileSync(path.join(dir, 'lody.gz'), bytes);
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        format: 1,
        product: 'lody-cloud',
        distribution: 'lody-rs-daemon',
        version,
        channel: 'nightly',
        platform,
        source,
        binary: {
          file: 'lody.gz',
          sha256: sha(bytes),
          size: bytes.length,
          contentSha256: sha(raw),
          contentSize: raw.length,
        },
      })
    );
  }
  const store = memoryStore();
  return {
    directory,
    source,
    channel: 'nightly',
    version,
    store,
    objects: store.objects,
    profile: rustDaemonProfile,
  };
}
const rewriteManifest = (f, platform, change) => {
  const file = path.join(f.directory, platform, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  change(manifest);
  fs.writeFileSync(file, JSON.stringify(manifest));
};

test('the Rust daemon publishes four platforms under its own immutable keys and channel pointers', async () => {
  const f = rustFixture(),
    older = rustFixture('0.124.0-nightly.1');
  try {
    await publishDaemonRelease(f);
    assert.deepEqual(rustPlatforms, ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']);
    assert.equal(f.objects.size, 12);
    for (const platform of rustPlatforms) {
      const frozen = fs.readFileSync(path.join(f.directory, platform, 'manifest.json'));
      const prefix = `runtimes/lody-rs-daemon/${f.version}/${platform}`;
      assert.deepEqual(
        f.objects.get(`${prefix}/lody.gz`).bytes,
        fs.readFileSync(path.join(f.directory, platform, 'lody.gz'))
      );
      assert.deepEqual(f.objects.get(`${prefix}/manifest.json`).bytes, frozen);
      // The route validates the pointer with the same strict shape, so it is the frozen manifest.
      assert.deepEqual(
        f.objects.get(`runtimes/lody-rs-daemon/channels/${platform}/nightly.json`).bytes,
        frozen
      );
    }
    assert.equal(
      [...f.objects.keys()].some(
        (key) => key.includes('lody-cloud-daemon') || key.includes('node.gz')
      ),
      false
    );
    const frozen = new Map(f.objects);
    await publishDaemonRelease(f);
    assert.deepEqual(f.objects, frozen);
    await publishDaemonRelease({ ...older, store: f.store });
    for (const platform of rustPlatforms)
      assert.equal(
        JSON.parse(f.objects.get(`runtimes/lody-rs-daemon/channels/${platform}/nightly.json`).bytes)
          .version,
        f.version
      );
    assert.equal(
      [...f.objects.keys()].some((key) => key.includes('0.124.0-nightly.1')),
      true,
      'the older version still lands immutably'
    );
  } finally {
    fs.rmSync(f.directory, { recursive: true, force: true });
    fs.rmSync(older.directory, { recursive: true, force: true });
  }
});

test('the Rust daemon moves a channel pointer forward and publishes only the nightly channel', async () => {
  const older = rustFixture('0.124.0-nightly.1'),
    newer = rustFixture('0.124.0-nightly.2');
  try {
    await publishDaemonRelease(older);
    await publishDaemonRelease({ ...newer, store: older.store });
    for (const platform of rustPlatforms)
      assert.equal(
        JSON.parse(
          older.objects.get(`runtimes/lody-rs-daemon/channels/${platform}/nightly.json`).bytes
        ).version,
        '0.124.0-nightly.2'
      );
    for (const channel of ['stable', 'next'])
      await assert.rejects(
        publishDaemonRelease({ ...newer, channel, store: memoryStore() }),
        /Invalid publish identity/
      );
  } finally {
    fs.rmSync(older.directory, { recursive: true, force: true });
    fs.rmSync(newer.directory, { recursive: true, force: true });
  }
});

test('an incomplete Rust matrix or failed upload never advances a channel', async () => {
  const f = rustFixture();
  try {
    const put = f.store.put;
    f.store.put = async (key, ...args) => {
      if (key.endsWith('linux-x64/lody.gz')) throw new Error('upload failed');
      return put(key, ...args);
    };
    await assert.rejects(publishDaemonRelease(f), /upload failed/);
    assert.equal(
      [...f.objects.keys()].some((key) => key.includes('/channels/')),
      false
    );
    f.store.put = put;
    fs.rmSync(path.join(f.directory, 'linux-arm64', 'manifest.json'));
    await assert.rejects(publishDaemonRelease(f));
    assert.equal(
      [...f.objects.keys()].some((key) => key.includes('/channels/')),
      false
    );
  } finally {
    fs.rmSync(f.directory, { recursive: true, force: true });
  }
});

test('the Rust daemon refuses a manifest that is not the exact frozen contract', async () => {
  const edits = {
    'an extra top-level key': (m) => (m.serviceProtocol = 1),
    'an extra binary key': (m) => (m.binary.mode = 'executable'),
    'the Node distribution': (m) => (m.distribution = 'lody-cloud-daemon'),
    'another product': (m) => (m.product = 'lody'),
    'a different source': (m) => (m.source = 'c'.repeat(40)),
    'a different version': (m) => (m.version = '0.124.0-nightly.9'),
    'a stable channel': (m) => (m.channel = 'stable'),
    'another platform': (m) => (m.platform = 'linux-arm64'),
    'the Node file name': (m) => (m.binary.file = 'daemon.gz'),
    'a Node-shaped capsule': (m) => {
      m.capsule = m.binary;
      delete m.binary;
    },
    'an uppercase digest': (m) => (m.binary.sha256 = m.binary.sha256.toUpperCase()),
    'a zero size': (m) => (m.binary.size = 0),
  };
  for (const [name, change] of Object.entries(edits)) {
    const f = rustFixture();
    try {
      rewriteManifest(f, 'darwin-arm64', change);
      await assert.rejects(publishDaemonRelease(f), /Frozen daemon identity mismatch/, name);
      assert.equal(f.objects.size, 0, `${name} must not upload anything`);
    } finally {
      fs.rmSync(f.directory, { recursive: true, force: true });
    }
  }
});

test('tampered Rust bytes and same-version conflicts cannot overwrite released bytes', async () => {
  const f = rustFixture(),
    conflicting = rustFixture(f.version, 'a different build');
  try {
    await publishDaemonRelease(f);
    const key = `runtimes/lody-rs-daemon/${f.version}/darwin-arm64/lody.gz`,
      original = f.objects.get(key).bytes;
    await assert.rejects(
      publishDaemonRelease({ ...conflicting, store: f.store }),
      /Immutable artifact conflict/
    );
    assert.deepEqual(f.objects.get(key).bytes, original);
    fs.writeFileSync(path.join(f.directory, 'darwin-arm64', 'lody.gz'), 'different');
    await assert.rejects(publishDaemonRelease(f), /Frozen artifact/);
    assert.deepEqual(f.objects.get(key).bytes, original);
    const content = rustFixture();
    try {
      // Same compressed bytes, but the manifest claims another unpacked digest.
      rewriteManifest(content, 'linux-x64', (m) => (m.binary.contentSha256 = '0'.repeat(64)));
      await assert.rejects(publishDaemonRelease(content), /content mismatch/);
      assert.equal(content.objects.size, 0);
    } finally {
      fs.rmSync(content.directory, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(f.directory, { recursive: true, force: true });
    fs.rmSync(conflicting.directory, { recursive: true, force: true });
  }
});

const signingEnv = {
  MACOS_CERTIFICATE_P12_BASE64: Buffer.from('synthetic p12').toString('base64'),
  MACOS_CERTIFICATE_PASSWORD: 'synthetic-password',
  CSC_NAME: 'Example Company (TEAM123456)',
  APPLE_API_KEY_P8: 'synthetic key',
  APPLE_API_KEY_ID: 'KEYID',
  APPLE_API_ISSUER: 'issuer',
};
function fakeSecurity(identities) {
  const calls = [];
  let search = ['/synthetic/login.keychain-db'];
  const exec = (file, args) => {
    calls.push(args);
    if (args[0] === 'list-keychains') {
      if (args.includes('-s')) search = args.slice(args.indexOf('-s') + 1);
      return search.map((item) => `    ${JSON.stringify(item)}`).join('\n') + '\n';
    }
    return args[0] === 'find-identity' ? identities : '';
  };
  return { calls, exec, search: () => search };
}
const developerId = (fingerprint) =>
  `  1) ${fingerprint} "Developer ID Application: Example Company (TEAM123456)"\n`;

test('macOS signing imports the certificate into a disposable keychain and removes it again', () => {
  const security = fakeSecurity(developerId('a'.repeat(40)));
  const signing = startMacSigning({ env: signingEnv, exec: security.exec });
  assert.equal(signing.identity, 'A'.repeat(40));
  assert.equal(security.search()[0], signing.keychain, 'codesign can find the keychain');
  assert.ok(
    security.calls.some((args) => args[0] === 'import' && args.includes('/usr/bin/codesign'))
  );
  const directory = path.dirname(signing.keychain);
  signing.cleanup();
  assert.deepEqual(security.search(), ['/synthetic/login.keychain-db']);
  assert.ok(security.calls.some((args) => args[0] === 'delete-keychain'));
  assert.equal(fs.existsSync(directory), false);
});

test('macOS signing that cannot start leaves no keychain, certificate or search entry behind', () => {
  const missing = fakeSecurity(developerId('a'.repeat(40)));
  assert.throws(
    () => startMacSigning({ env: { ...signingEnv, APPLE_API_ISSUER: '' }, exec: missing.exec }),
    /APPLE_API_ISSUER is required/
  );
  assert.equal(
    missing.calls.some((args) => args[0] === 'create-keychain'),
    false,
    'a missing secret fails before any keychain is created'
  );
  const ambiguous = fakeSecurity(developerId('a'.repeat(40)) + developerId('b'.repeat(40)));
  assert.throws(
    () => startMacSigning({ env: signingEnv, exec: ambiguous.exec }),
    /exactly one valid Developer ID Application/
  );
  assert.deepEqual(ambiguous.search(), ['/synthetic/login.keychain-db']);
  assert.ok(ambiguous.calls.some((args) => args[0] === 'delete-keychain'));
});

test('a standalone executable is signed with the hardened runtime and then verified against Apple', () => {
  const calls = [];
  signMacExecutable({
    file: '/synthetic/lody',
    identity: 'IDENTITY',
    keychain: '/synthetic/sign.keychain-db',
    entitlements: '/synthetic/entitlements.plist',
    run: (file, args) => calls.push([file, ...args]),
  });
  const [sign, verify] = calls;
  assert.equal(calls.length, 2);
  assert.deepEqual(sign.slice(0, 3), ['codesign', '--force', '--timestamp']);
  assert.equal(sign[sign.indexOf('--options') + 1], 'runtime');
  assert.equal(sign[sign.indexOf('--entitlements') + 1], '/synthetic/entitlements.plist');
  assert.equal(sign[sign.indexOf('--sign') + 1], 'IDENTITY');
  assert.equal(sign.at(-1), '/synthetic/lody');
  assert.deepEqual(verify, [
    'codesign',
    '--verify',
    '--strict',
    '-R=anchor apple generic',
    '/synthetic/lody',
  ]);
});

test('notarization writes the API key only for the submission and requires an Accepted status', () => {
  for (const [status, accepted] of [
    ['Accepted', true],
    ['Invalid', false],
  ]) {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-notary-'));
    try {
      let keyMode;
      const run = (file, args) => {
        if (file === 'xcrun') {
          const key = args[args.indexOf('--key') + 1];
          keyMode = fs.statSync(key).mode & 0o777;
          assert.equal(fs.readFileSync(key, 'utf8'), signingEnv.APPLE_API_KEY_P8);
          return JSON.stringify({ status });
        }
      };
      const notarize = () =>
        notarizeMacExecutable({ file: '/synthetic/lody', workDir, env: signingEnv, run });
      if (accepted) notarize();
      else assert.throws(notarize, /not accepted/);
      assert.equal(keyMode, 0o600);
      assert.deepEqual(
        fs.readdirSync(workDir),
        [],
        'neither the key nor the archive stays on disk'
      );
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
});
