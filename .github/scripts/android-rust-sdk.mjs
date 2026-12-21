import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  appendFile,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';

// The Nightly APK ships the pinned Rust SDK for this one ABI only (owner decision).
export const ANDROID_RUST_ABI = 'arm64-v8a';
const LIBRARY = 'liblody_mobile_uniffi.so';
const SDK_LIBRARY = `jniLibs/${ANDROID_RUST_ABI}/${LIBRARY}`;
const SDK_BINDINGS = 'uniffi/lody_mobile_uniffi/lody_mobile_uniffi.kt';
const APK_LIBRARY = `lib/${ANDROID_RUST_ABI}/${LIBRARY}`;
const DEX_BINDINGS = [
  'Luniffi/lody_mobile_uniffi/MobileLodyClient;',
  'Luniffi/lody_mobile_uniffi/Lody_mobile_uniffiKt;',
];
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const DOWNLOAD_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [2000, 6000];
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readLock(androidRoot) {
  return readFile(path.join(androidRoot, 'rust-uniffi.lock.json'), 'utf8').then((text) => {
    const lock = JSON.parse(text);
    assert.match(lock.repo ?? '', /^[\w.-]+\/[\w.-]+$/u, 'Invalid Rust SDK lock repo');
    assert.match(lock.tag ?? '', /^[\w.-]+$/u, 'Invalid Rust SDK lock tag');
    assert.match(
      lock.androidArchiveSha256 ?? '',
      /^[0-9a-f]{64}$/u,
      'Invalid Rust SDK lock digest'
    );
    assert.ok(
      Number.isSafeInteger(lock.androidArchiveBytes) && lock.androidArchiveBytes > 0,
      'Invalid Rust SDK lock size'
    );
    return lock;
  });
}

class PermanentDownloadError extends Error {}

async function downloadOnce(url, destination, maxBytes, fetchImpl) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) {
    const failure = `Rust SDK download failed: HTTP ${response.status}`;
    throw response.status === 429 || response.status >= 500
      ? new Error(failure)
      : new PermanentDownloadError(failure);
  }
  assert.ok(response.body, 'Rust SDK download has no body');
  let received = 0;
  const limit = new Transform({
    transform(chunk, _encoding, done) {
      received += chunk.length;
      done(
        received > maxBytes
          ? new PermanentDownloadError('Rust SDK download exceeds the pinned size')
          : null,
        chunk
      );
    },
  });
  await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(destination));
}

/**
 * Download with up to three attempts. Only transport failures (network errors, timeouts, broken
 * bodies, HTTP 429 and 5xx) are retried; other HTTP errors and an oversized body fail at once.
 * Integrity (size and SHA-256) is checked by the caller after the download and is never retried.
 */
export async function downloadArchive(
  url,
  destination,
  maxBytes,
  { fetchImpl = fetch, sleep = defaultSleep, log = console.warn } = {}
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await downloadOnce(url, destination, maxBytes, fetchImpl);
    } catch (error) {
      await rm(destination, { force: true });
      if (error instanceof PermanentDownloadError || attempt === DOWNLOAD_ATTEMPTS) throw error;
      log(`Rust SDK download attempt ${attempt} of ${DOWNLOAD_ATTEMPTS} failed: ${error.message}`);
      await sleep(RETRY_BACKOFF_MS[attempt - 1]);
    }
  }
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Fetch the Rust SDK archive pinned by `rust-uniffi.lock.json`, verify its byte count and SHA-256,
 * and extract only the arm64-v8a library and the Kotlin bindings into `directory`. The result is the
 * value of Gradle's `-Plody.releaseRustSdk`. Any failure throws and leaves nothing to package.
 */
export async function stageAndroidRustSdk({
  androidRoot,
  directory,
  archive,
  download = downloadArchive,
}) {
  const lock = await readLock(androidRoot);
  const file = `lody-mobile-uniffi-android-${lock.tag}.tar.gz`;
  const target = path.resolve(directory);
  await mkdir(target, { recursive: true });
  assert.equal((await readdir(target)).length, 0, 'Rust SDK directory must be empty');

  const work = await mkdtemp(path.join(os.tmpdir(), 'lody-android-rust-sdk-'));
  try {
    const downloaded = path.join(work, file);
    if (archive) await copyFile(path.resolve(archive), downloaded);
    else
      await download(
        `https://github.com/${lock.repo}/releases/download/${lock.tag}/${file}`,
        downloaded,
        lock.androidArchiveBytes
      );
    assert.equal(
      (await lstat(downloaded)).size,
      lock.androidArchiveBytes,
      'Rust SDK size mismatch'
    );
    assert.equal(await sha256(downloaded), lock.androidArchiveSha256, 'Rust SDK SHA-256 mismatch');
    execFileSync('tar', ['-xzf', downloaded, '-C', target, SDK_LIBRARY, SDK_BINDINGS]);
    for (const entry of [SDK_LIBRARY, SDK_BINDINGS]) {
      const info = await lstat(path.join(target, entry));
      assert.ok(info.isFile() && info.size > 0, `Missing Rust SDK component ${entry}`);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return { directory: target, tag: lock.tag };
}

function zipEntries(zip) {
  let end = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (zip.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  assert.ok(end >= 0, 'Not a ZIP archive');
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  assert.ok(count !== 0xffff && at !== 0xffffffff, 'ZIP64 archives are not supported');
  const entries = [];
  for (let index = 0; index < count; index++) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50, 'Corrupt ZIP directory');
    const nameLength = zip.readUInt16LE(at + 28);
    entries.push({
      name: zip.toString('utf8', at + 46, at + 46 + nameLength),
      method: zip.readUInt16LE(at + 10),
      compressedSize: zip.readUInt32LE(at + 20),
      size: zip.readUInt32LE(at + 24),
      localOffset: zip.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return entries;
}

function zipData(zip, entry) {
  assert.equal(zip.readUInt32LE(entry.localOffset), 0x04034b50, 'Corrupt ZIP entry');
  const start =
    entry.localOffset +
    30 +
    zip.readUInt16LE(entry.localOffset + 26) +
    zip.readUInt16LE(entry.localOffset + 28);
  const data = zip.subarray(start, start + entry.compressedSize);
  assert.ok(entry.method === 0 || entry.method === 8, `Unsupported ZIP method for ${entry.name}`);
  return entry.method === 0 ? data : inflateRawSync(data);
}

/**
 * The Nightly APK must carry the Rust SDK: the arm64-v8a library, the UniFFI Kotlin classes in DEX,
 * and no other ABI's copy of the library. A build that silently drops Rust fails here.
 */
export async function verifyAndroidRustApk(apk) {
  const zip = await readFile(apk);
  const entries = zipEntries(zip);
  const libraries = entries
    .filter((entry) => path.posix.basename(entry.name) === LIBRARY)
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(
    libraries,
    [APK_LIBRARY],
    `Nightly Android APK must ship ${APK_LIBRARY} and no other ABI's copy; found: ${JSON.stringify(libraries)}`
  );
  assert.ok(entries.find((entry) => entry.name === APK_LIBRARY).size > 0, `Empty ${APK_LIBRARY}`);
  const dex = entries.filter((entry) => /^classes\d*\.dex$/u.test(entry.name));
  const found = new Set();
  for (const entry of dex) {
    const data = zipData(zip, entry);
    for (const descriptor of DEX_BINDINGS) if (data.includes(descriptor)) found.add(descriptor);
  }
  assert.deepEqual(
    [...found].sort(),
    [...DEX_BINDINGS].sort(),
    'Nightly Android APK is missing the UniFFI Kotlin classes'
  );
  return { libraries, bindings: [...found] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'stage' && args.length >= 2 && args.length <= 3) {
    const [androidRoot, directory, archive] = args;
    const staged = await stageAndroidRustSdk({ androidRoot, directory, archive });
    if (process.env.GITHUB_ENV) {
      await appendFile(process.env.GITHUB_ENV, `LODY_RELEASE_RUST_SDK=${staged.directory}\n`);
    }
    console.log(
      `Verified Rust SDK ${staged.tag} (${ANDROID_RUST_ABI}) staged in ${staged.directory}`
    );
  } else if (command === 'verify-apk' && args.length === 1) {
    const found = await verifyAndroidRustApk(args[0]);
    console.log(`APK ships ${found.libraries.join(', ')} and the UniFFI Kotlin classes`);
  } else {
    throw new Error(
      'Usage: android-rust-sdk.mjs stage <android-root> <directory> [archive] | verify-apk <apk>'
    );
  }
}
