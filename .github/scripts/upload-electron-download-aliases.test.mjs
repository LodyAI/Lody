import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'upload-electron-download-aliases.sh'
);

const ALIAS_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=86400';

const fakeAws = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const store = process.env.MOCK_R2_STORE;
const logPath = process.env.MOCK_R2_LOG;
const failOnceKey = process.env.MOCK_FAIL_ONCE_KEY;
const failMarker = path.join(store, '.failed-once');
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1];
};
const objectPath = (key) => path.join(store, key);
const s3Key = (value) => value.replace(/^s3:\/\/[^/]+\//, '');

if (args[0] === 's3' && args[1] === 'cp') {
  const source = args[2];
  const destination = args[3];
  const key = s3Key(destination);
  if (failOnceKey && key === failOnceKey && !fs.existsSync(failMarker)) {
    fs.writeFileSync(failMarker, '1');
    console.error('simulated transient upload error');
    process.exit(1);
  }
  const target = objectPath(key);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  fs.appendFileSync(
    logPath,
    JSON.stringify({
      key,
      cacheControl: valueAfter('--cache-control'),
      contentType: valueAfter('--content-type'),
    }) + '\n'
  );
  process.exit(0);
}

console.error('unsupported fake aws invocation', args.join(' '));
process.exit(64);
`;

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lody-electron-aliases-'));
  const bin = path.join(root, 'bin');
  const store = path.join(root, 'store');
  const logPath = path.join(root, 'uploads.jsonl');
  await mkdir(path.join(root, 'electron-release-assets'), { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(store, { recursive: true });
  const awsPath = path.join(bin, 'aws');
  await writeFile(awsPath, fakeAws);
  await chmod(awsPath, 0o755);
  return { root, bin, store, logPath };
}

function runUpload(fixture, overrides = {}) {
  return spawnSync('bash', [scriptPath], {
    cwd: fixture.root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${fixture.bin}:${process.env.PATH}`,
      MOCK_R2_STORE: fixture.store,
      MOCK_R2_LOG: fixture.logPath,
      R2_ACCOUNT_ID: 'account',
      R2_BUCKET: 'bucket',
      R2_ELECTRON_UPDATE_PREFIX: '/production/',
      R2_UPLOAD_RETRY_BASE_SECONDS: '0',
      ...overrides,
    },
  });
}

async function readUploadLog(logPath) {
  const raw = await readFile(logPath, 'utf8');
  return raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

void test('uploads binary installer aliases with edge-cacheable TTL before publishing no-cache version.json', async () => {
  const fixture = await createFixture();
  const assetsDir = path.join(fixture.root, 'electron-release-assets');
  await writeFile(
    path.join(assetsDir, 'latest-mac.yml'),
    "version: 0.124.0\nreleaseDate: '2026-12-22'\n"
  );

  const versionedAssets = [
    ['Lody-0.124.0-arm64.dmg', 'Lody-latest-arm64.dmg'],
    ['Lody-0.124.0-x64.dmg', 'Lody-latest-x64.dmg'],
    ['Lody-0.124.0-x64-setup.exe', 'Lody-latest-x64-setup.exe'],
    ['Lody-0.124.0-x86_64.AppImage', 'Lody-latest-x86_64.AppImage'],
    ['Lody-0.124.0-arm64.AppImage', 'Lody-latest-arm64.AppImage'],
    ['Lody-0.124.0-amd64.deb', 'Lody-latest-amd64.deb'],
    ['Lody-0.124.0-arm64.deb', 'Lody-latest-arm64.deb'],
    ['Lody-0.124.0-amd64.snap', 'Lody-latest-amd64.snap'],
  ];
  for (const [filename] of versionedAssets) {
    await writeFile(path.join(assetsDir, filename), `bytes:${filename}`);
  }

  const result = runUpload(fixture);
  assert.equal(result.status, 0, result.stderr);

  const uploads = await readUploadLog(fixture.logPath);
  assert.equal(uploads.length, versionedAssets.length + 1);

  // version.json must be published last with no-cache and JSON content-type.
  const lastUpload = uploads.at(-1);
  assert.deepEqual(lastUpload, {
    key: 'production/version.json',
    cacheControl: 'no-cache',
    contentType: 'application/json',
  });

  // Every binary alias (including .deb, .AppImage, .snap, .dmg, .exe) must be edge-cacheable.
  const aliasUploads = uploads.slice(0, -1);
  assert.equal(aliasUploads.length, versionedAssets.length);
  for (const upload of aliasUploads) {
    assert.equal(upload.cacheControl, ALIAS_CACHE_CONTROL, upload.key);
  }

  for (const [versioned, alias] of versionedAssets) {
    const storedAlias = path.join(fixture.store, 'production', alias);
    assert.equal(await readFile(storedAlias, 'utf8'), `bytes:${versioned}`);
  }

  const manifest = JSON.parse(
    await readFile(path.join(fixture.store, 'production', 'version.json'), 'utf8')
  );
  assert.equal(manifest.version, '0.124.0');
  assert.equal(manifest.releaseDate, '2026-12-22');
  for (const [versioned, alias] of versionedAssets) {
    assert.equal(manifest.downloads[alias], versioned);
    assert.ok(manifest.files.includes(alias));
  }
});

void test('retries transient aws s3 cp failures when uploading installer aliases', async () => {
  const fixture = await createFixture();
  const assetsDir = path.join(fixture.root, 'electron-release-assets');
  await writeFile(
    path.join(assetsDir, 'latest.yml'),
    "version: 0.124.0\nreleaseDate: '2026-12-22'\n"
  );
  await writeFile(path.join(assetsDir, 'Lody-0.124.0-arm64.deb'), 'deb-bytes');

  const result = runUpload(fixture, { MOCK_FAIL_ONCE_KEY: 'production/Lody-latest-arm64.deb' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /retrying/u);
  assert.equal(
    await readFile(path.join(fixture.store, 'production', 'Lody-latest-arm64.deb'), 'utf8'),
    'deb-bytes'
  );
});

void test('skips cleanly when no updater metadata YAML is present', async () => {
  const fixture = await createFixture();
  const result = runUpload(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skipping download aliases/u);
});
