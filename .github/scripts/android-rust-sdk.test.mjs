import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { downloadArchive, stageAndroidRustSdk, verifyAndroidRustApk } from './android-rust-sdk.mjs';

const script = fileURLToPath(new URL('./android-rust-sdk.mjs', import.meta.url));
const ABIS = ['arm64-v8a', 'armeabi-v7a', 'x86_64'];
const LIBRARY = 'liblody_mobile_uniffi.so';
const BINDINGS = [
  'Luniffi/lody_mobile_uniffi/MobileLodyClient;',
  'Luniffi/lody_mobile_uniffi/Lody_mobile_uniffiKt;',
];

async function scratch(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'android-rust-sdk-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

// A pinned SDK archive with all three ABIs, like the real release asset, plus its lock file.
async function pinnedSdk(root, { omitArm64 = false } = {}) {
  const tree = path.join(root, 'tree');
  for (const abi of ABIS) {
    if (omitArm64 && abi === 'arm64-v8a') continue;
    await mkdir(path.join(tree, 'jniLibs', abi), { recursive: true });
    await writeFile(path.join(tree, 'jniLibs', abi, LIBRARY), `native ${abi}`);
  }
  await mkdir(path.join(tree, 'uniffi/lody_mobile_uniffi'), { recursive: true });
  await writeFile(
    path.join(tree, 'uniffi/lody_mobile_uniffi/lody_mobile_uniffi.kt'),
    'package uniffi'
  );
  const archive = path.join(root, 'sdk.tar.gz');
  // Members carry no leading ./, exactly like the published release asset.
  execFileSync('tar', ['-czf', archive, '-C', tree, 'jniLibs', 'uniffi']);
  const bytes = await readFile(archive);
  const android = path.join(root, 'android');
  await mkdir(android);
  await writeFile(
    path.join(android, 'rust-uniffi.lock.json'),
    JSON.stringify({
      repo: 'LodyAI/Lody',
      tag: 'mobile-uniffi-test-1',
      androidArchiveSha256: createHash('sha256').update(bytes).digest('hex'),
      androidArchiveBytes: bytes.length,
    })
  );
  return { android, archive, bytes };
}

async function list(directory, prefix = '') {
  const found = [];
  for (const entry of await readdir(path.join(directory, prefix), { withFileTypes: true })) {
    const name = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) found.push(...(await list(directory, name)));
    else found.push(name);
  }
  return found.sort();
}

function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content, method = 8] of entries) {
    const raw = Buffer.from(content);
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const label = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(label.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    local.copy(directory, 6, 4, 30);
    directory.writeUInt16LE(label.length, 28);
    directory.writeUInt32LE(offset, 42);
    locals.push(local, label, data);
    central.push(directory, label);
    offset += local.length + label.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

async function apk(root, { abis = ['arm64-v8a'], bindings = BINDINGS, name = 'app.apk' } = {}) {
  const file = path.join(root, name);
  await writeFile(
    file,
    zip([
      ['AndroidManifest.xml', 'manifest'],
      ['classes.dex', `dex\0${bindings.join('\0')}\0`],
      ['classes2.dex', 'dex\0unrelated'],
      ['lib/x86_64/libjnidispatch.so', 'third-party'],
      ...abis.map((abi) => [`lib/${abi}/${LIBRARY}`, `native ${abi}`, 0]),
    ])
  );
  return file;
}

test('stages only the arm64-v8a Rust library and Kotlin bindings from the verified pinned archive', async (t) => {
  const root = await scratch(t);
  const sdk = await pinnedSdk(root);
  const directory = path.join(root, 'staged');
  const staged = await stageAndroidRustSdk({
    androidRoot: sdk.android,
    directory,
    archive: sdk.archive,
  });
  assert.equal(staged.directory, directory);
  assert.deepEqual(await list(directory), [
    `jniLibs/arm64-v8a/${LIBRARY}`,
    'uniffi/lody_mobile_uniffi/lody_mobile_uniffi.kt',
  ]);
  assert.equal(
    await readFile(path.join(directory, 'jniLibs/arm64-v8a', LIBRARY), 'utf8'),
    'native arm64-v8a'
  );
});

test('downloads the lock-pinned release asset when no local archive is given', async (t) => {
  const root = await scratch(t);
  const sdk = await pinnedSdk(root);
  const directory = path.join(root, 'staged');
  const requests = [];
  await stageAndroidRustSdk({
    androidRoot: sdk.android,
    directory,
    download: async (url, destination, maxBytes) => {
      requests.push({ url, maxBytes });
      await writeFile(destination, sdk.bytes);
    },
  });
  assert.deepEqual(requests, [
    {
      url: 'https://github.com/LodyAI/Lody/releases/download/mobile-uniffi-test-1/lody-mobile-uniffi-android-mobile-uniffi-test-1.tar.gz',
      maxBytes: sdk.bytes.length,
    },
  ]);
  assert.equal((await list(directory)).length, 2);
});

test('assumes Nightly must ship Rust: a failed SDK download fails the build and stages nothing', async (t) => {
  const root = await scratch(t);
  const sdk = await pinnedSdk(root);
  const directory = path.join(root, 'staged');
  await assert.rejects(
    stageAndroidRustSdk({
      androidRoot: sdk.android,
      directory,
      download: async () => {
        throw new Error('Rust SDK download failed: HTTP 503');
      },
    }),
    /HTTP 503/u
  );
  assert.deepEqual(await readdir(directory), []);
  const cli = spawnSync(
    process.execPath,
    [script, 'stage', sdk.android, path.join(root, 'cli'), path.join(root, 'missing.tar.gz')],
    {
      encoding: 'utf8',
    }
  );
  assert.notEqual(cli.status, 0);
});

test('assumes Nightly must ship Rust: an archive that differs from the pinned SHA-256 or size is rejected', async (t) => {
  const root = await scratch(t);
  const sdk = await pinnedSdk(root);
  const sameSize = Buffer.from(sdk.bytes);
  sameSize[sameSize.length - 1] ^= 0xff;
  const tampered = path.join(root, 'tampered.tar.gz');
  await writeFile(tampered, sameSize);
  await assert.rejects(
    stageAndroidRustSdk({
      androidRoot: sdk.android,
      directory: path.join(root, 'a'),
      archive: tampered,
    }),
    /SHA-256 mismatch/u
  );
  const truncated = path.join(root, 'truncated.tar.gz');
  await writeFile(truncated, sdk.bytes.subarray(0, sdk.bytes.length - 1));
  await assert.rejects(
    stageAndroidRustSdk({
      androidRoot: sdk.android,
      directory: path.join(root, 'b'),
      archive: truncated,
    }),
    /size mismatch/u
  );
});

test('assumes Nightly must ship Rust: a pinned archive without the arm64-v8a library is rejected', async (t) => {
  const root = await scratch(t);
  const sdk = await pinnedSdk(root, { omitArm64: true });
  await assert.rejects(
    stageAndroidRustSdk({
      androidRoot: sdk.android,
      directory: path.join(root, 'staged'),
      archive: sdk.archive,
    }),
    /Not found in archive/u
  );
});

test('accepts an APK with the arm64-v8a Rust library and the UniFFI Kotlin classes', async (t) => {
  const root = await scratch(t);
  const found = await verifyAndroidRustApk(await apk(root));
  assert.deepEqual(found.libraries, [`lib/arm64-v8a/${LIBRARY}`]);
  assert.deepEqual(found.bindings.sort(), [...BINDINGS].sort());
});

test('assumes Nightly must ship Rust: an APK built without the Rust SDK is rejected', async (t) => {
  const root = await scratch(t);
  await assert.rejects(
    verifyAndroidRustApk(await apk(root, { abis: [], bindings: [] })),
    /must ship lib\/arm64-v8a\/liblody_mobile_uniffi\.so/u
  );
});

test('assumes Nightly must ship Rust: an APK with the library but without the Kotlin classes is rejected', async (t) => {
  const root = await scratch(t);
  await assert.rejects(
    verifyAndroidRustApk(await apk(root, { bindings: [BINDINGS[0]] })),
    /missing the UniFFI Kotlin classes/u
  );
});

test('rejects an APK that also ships another ABI copy of the Rust library', async (t) => {
  const root = await scratch(t);
  await assert.rejects(
    verifyAndroidRustApk(await apk(root, { abis: ABIS })),
    /no other ABI's copy.*armeabi-v7a.*x86_64/su
  );
  await assert.rejects(
    verifyAndroidRustApk(await apk(root, { abis: ['x86_64'], name: 'x86.apk' })),
    /no other ABI's copy/u
  );
});

// downloadArchive retries only transient failures. Fakes replace fetch and the clock, so no test waits.
function downloader(...responses) {
  const calls = [];
  const sleeps = [];
  return {
    calls,
    sleeps,
    options: {
      fetchImpl: async (url) => {
        calls.push(url);
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return next();
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: () => {},
    },
  };
}

const ok = (content) => () => new Response(content);
const status = (code) => () => new Response('nope', { status: code });

test('retries a transient network failure and then downloads the archive', async (t) => {
  const root = await scratch(t);
  const destination = path.join(root, 'sdk.tar.gz');
  const fake = downloader(new TypeError('fetch failed'), ok('archive bytes'));
  await downloadArchive('https://example.test/sdk', destination, 1024, fake.options);
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.sleeps.length, 1);
  assert.equal(await readFile(destination, 'utf8'), 'archive bytes');
});

test('retries a body that fails mid-stream and keeps none of the partial bytes', async (t) => {
  const root = await scratch(t);
  const destination = path.join(root, 'sdk.tar.gz');
  const broken = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial'));
          controller.error(new Error('connection reset'));
        },
      })
    );
  const fake = downloader(broken, ok('complete archive'));
  await downloadArchive('https://example.test/sdk', destination, 1024, fake.options);
  assert.equal(await readFile(destination, 'utf8'), 'complete archive');
});

test('retries HTTP 429 and 5xx, with at most three attempts', async (t) => {
  const root = await scratch(t);
  const destination = path.join(root, 'sdk.tar.gz');
  const recovering = downloader(status(503), status(429), ok('archive'));
  await downloadArchive('https://example.test/sdk', destination, 1024, recovering.options);
  assert.equal(recovering.calls.length, 3);
  assert.equal(recovering.sleeps.length, 2);
  assert.ok(recovering.sleeps.every((ms) => ms > 0));

  const failing = downloader(status(502), status(503), status(500), ok('never requested'));
  await assert.rejects(
    downloadArchive('https://example.test/sdk', destination, 1024, failing.options),
    /HTTP 500/u
  );
  assert.equal(failing.calls.length, 3);
});

test('does not retry a permanent HTTP error or a download larger than the pinned size', async (t) => {
  const root = await scratch(t);
  const destination = path.join(root, 'sdk.tar.gz');
  const missing = downloader(status(404), ok('never requested'));
  await assert.rejects(
    downloadArchive('https://example.test/sdk', destination, 1024, missing.options),
    /HTTP 404/u
  );
  assert.equal(missing.calls.length, 1);
  const oversized = downloader(ok('x'.repeat(2048)), ok('never requested'));
  await assert.rejects(
    downloadArchive('https://example.test/sdk', destination, 1024, oversized.options),
    /exceeds the pinned size/u
  );
  assert.equal(oversized.calls.length, 1);
});

test('assumes Nightly must ship Rust: a digest or size mismatch is fatal at once and never retried', async (t) => {
  const root = await scratch(t);
  const sdk = await pinnedSdk(root);
  const tampered = Buffer.from(sdk.bytes);
  tampered[tampered.length - 1] ^= 0xff;
  for (const [index, [bytes, expected]] of [
    [tampered, /SHA-256 mismatch/u],
    [sdk.bytes.subarray(0, sdk.bytes.length - 1), /size mismatch/u],
  ].entries()) {
    let downloads = 0;
    await assert.rejects(
      stageAndroidRustSdk({
        androidRoot: sdk.android,
        directory: path.join(root, `staged-${index}`),
        download: async (_url, destination) => {
          downloads += 1;
          await writeFile(destination, bytes);
        },
      }),
      expected
    );
    assert.equal(downloads, 1);
  }
});
