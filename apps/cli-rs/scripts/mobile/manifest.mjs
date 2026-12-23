#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SCHEMA_VERSION = 1;
export const EXPECTED_UNIFFI_VERSION = '0.32.2';
export const TAG_PATTERN = /^mobile-uniffi-[A-Za-z0-9._-]+$/;
export const HEX_40_PATTERN = /^[0-9a-f]{40}$/;

const REQUIRED_ANDROID_ABIS = Object.freeze(['arm64-v8a', 'armeabi-v7a', 'x86_64']);

/**
 * Resolve the immutable artifact filename map for a given mobile-uniffi release tag.
 */
export function artifactFilenames(tag) {
  assertTag(tag);
  return {
    ios: `lody-mobile-uniffi-ios-${tag}.tar.gz`,
    iosDsym: `lody-mobile-uniffi-ios-dsym-${tag}.tar.gz`,
    android: `lody-mobile-uniffi-android-${tag}.tar.gz`,
    androidSymbols: `lody-mobile-uniffi-android-symbols-${tag}.tar.gz`,
  };
}

/**
 * Validate release tag format to keep archive names and git refs safe and consistent.
 */
export function assertTag(tag) {
  assert.equal(typeof tag, 'string', 'tag must be a string');
  assert.match(tag, TAG_PATTERN, `invalid mobile-uniffi release tag: ${tag}`);
}

/**
 * Compute SHA-256 hex digest and byte length for an archive file.
 */
export function digestFile(filePath) {
  const stat = statSync(filePath);
  assert.ok(stat.isFile(), `artifact is not a regular file: ${filePath}`);
  assert.ok(stat.size > 0, `artifact file is empty: ${filePath}`);
  const contents = readFileSync(filePath);
  const sha256 = createHash('sha256').update(contents).digest('hex');
  return { sha256, bytes: stat.size };
}

/**
 * Extract the locked uniffi crate version from Cargo.lock and assert it matches 0.32.2.
 */
export function readUniffiVersionFromLockfile(cargoLockPath) {
  const text = readFileSync(cargoLockPath, 'utf8');
  const match = text.match(/\[\[package\]\]\s+name\s*=\s*"uniffi"\s+version\s*=\s*"([^"]+)"/);
  assert.ok(match, `unable to locate uniffi package in ${cargoLockPath}`);
  const version = match[1];
  assert.equal(
    version,
    EXPECTED_UNIFFI_VERSION,
    `Cargo.lock uniffi version mismatch: expected ${EXPECTED_UNIFFI_VERSION}, got ${version}`
  );
  return version;
}

/**
 * Resolve sourceSha and cliRsTreeHash from a git checkout.
 */
export function resolveGitMetadata(repoRoot, { sourceSha = '', cliRsTreeHash = '' } = {}) {
  const resolvedSourceSha =
    sourceSha || execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  assert.match(resolvedSourceSha, HEX_40_PATTERN, `invalid sourceSha: ${resolvedSourceSha}`);

  const resolvedTreeHash =
    cliRsTreeHash ||
    execFileSync('git', ['rev-parse', `${resolvedSourceSha}:apps/cli-rs`], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
  assert.match(resolvedTreeHash, HEX_40_PATTERN, `invalid cliRsTreeHash: ${resolvedTreeHash}`);

  return { sourceSha: resolvedSourceSha, cliRsTreeHash: resolvedTreeHash };
}

/**
 * Resolve default tag mobile-uniffi-<shortsha> when no explicit tag is provided.
 */
export function resolveReleaseTag({ tag = '', sourceSha, repoRoot }) {
  if (tag) {
    assertTag(tag);
    return tag;
  }
  assert.match(sourceSha, HEX_40_PATTERN, `invalid sourceSha: ${sourceSha}`);
  const shortSha = repoRoot
    ? execFileSync('git', ['rev-parse', '--short=12', sourceSha], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim()
    : sourceSha.slice(0, 12);
  const resolved = `mobile-uniffi-${shortSha}`;
  assertTag(resolved);
  return resolved;
}

/**
 * Build deterministic manifest.json payload from the four staged release archives.
 */
export function buildManifest({ tag, sourceSha, cliRsTreeHash, uniffiVersion, artifactsDir }) {
  assertTag(tag);
  assert.match(sourceSha, HEX_40_PATTERN, `invalid sourceSha: ${sourceSha}`);
  assert.match(cliRsTreeHash, HEX_40_PATTERN, `invalid cliRsTreeHash: ${cliRsTreeHash}`);
  assert.equal(
    uniffiVersion,
    EXPECTED_UNIFFI_VERSION,
    `unexpected uniffiVersion: ${uniffiVersion}`
  );

  const files = artifactFilenames(tag);
  const artifacts = {};
  for (const key of ['ios', 'iosDsym', 'android', 'androidSymbols']) {
    const file = files[key];
    const fullPath = path.join(artifactsDir, file);
    const { sha256, bytes } = digestFile(fullPath);
    artifacts[key] = { file, sha256, bytes };
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    tag,
    sourceSha,
    cliRsTreeHash,
    uniffiVersion,
    artifacts,
  };
}

function listTarEntries(archivePath) {
  const output = execFileSync('tar', ['-tzf', archivePath], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return output
    .split('\n')
    .map((line) => line.replace(/^\.\//, '').replace(/\/$/, ''))
    .filter(Boolean);
}

/**
 * Verify archive directory entries match the frozen D1=A1 iOS and Android layouts.
 */
export function verifyArchiveLayout(kind, archivePath) {
  const entries = new Set(listTarEntries(archivePath));
  const entryList = [...entries];

  if (kind === 'ios') {
    const required = [
      'lody_mobile_uniffiFFI.xcframework/Info.plist',
      'lody_mobile_uniffiFFI.xcframework/ios-arm64/liblody_mobile_uniffi.a',
      'lody_mobile_uniffiFFI.xcframework/ios-arm64/Headers/lody_mobile_uniffiFFI.h',
      'lody_mobile_uniffiFFI.xcframework/ios-arm64/Headers/module.modulemap',
      'lody_mobile_uniffiFFI.xcframework/ios-arm64_x86_64-simulator/liblody_mobile_uniffi.a',
      'lody_mobile_uniffiFFI.xcframework/ios-arm64_x86_64-simulator/Headers/lody_mobile_uniffiFFI.h',
      'lody_mobile_uniffiFFI.xcframework/ios-arm64_x86_64-simulator/Headers/module.modulemap',
      'lody_mobile_uniffi.swift',
    ];
    for (const rel of required) {
      assert.ok(entries.has(rel), `iOS archive ${archivePath} missing expected entry: ${rel}`);
    }
    const forbidden = entryList.filter(
      (item) => item.includes('.dSYM') || item.endsWith('.dylib') || item.includes('.framework/')
    );
    assert.deepEqual(
      forbidden,
      [],
      `iOS main archive must be staticlib-only without dSYMs or frameworks, found: ${forbidden.join(', ')}`
    );
    return;
  }

  if (kind === 'iosDsym') {
    for (const slice of ['ios-arm64', 'ios-arm64_x86_64-simulator']) {
      const prefix = `${slice}/liblody_mobile_uniffi.dylib.dSYM/Contents/Resources/DWARF/`;
      assert.ok(
        entryList.some((item) => item.startsWith(prefix)),
        `iOS dSYM archive ${archivePath} missing DWARF payload under ${prefix}`
      );
    }
    return;
  }

  if (kind === 'android') {
    for (const abi of REQUIRED_ANDROID_ABIS) {
      const soPath = `jniLibs/${abi}/liblody_mobile_uniffi.so`;
      assert.ok(entries.has(soPath), `Android archive ${archivePath} missing ${soPath}`);
    }
    const ktPath = 'uniffi/lody_mobile_uniffi/lody_mobile_uniffi.kt';
    assert.ok(entries.has(ktPath), `Android archive ${archivePath} missing ${ktPath}`);
    return;
  }

  if (kind === 'androidSymbols') {
    for (const abi of REQUIRED_ANDROID_ABIS) {
      const soPath = `jniLibs/${abi}/liblody_mobile_uniffi.so`;
      assert.ok(entries.has(soPath), `Android symbols archive ${archivePath} missing ${soPath}`);
    }
    return;
  }

  throw new Error(`Unknown artifact kind: ${kind}`);
}

/**
 * Verify manifest.json schema, SHA-256 digests, byte counts, anti-drift hashes, and archive layouts.
 */
export function verifyManifest({
  manifestPath,
  artifactsDir,
  expectedTag = '',
  expectedSourceSha = '',
  expectedCliRsTreeHash = '',
  inspectArchives = true,
}) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.schemaVersion, SCHEMA_VERSION, 'invalid manifest schemaVersion');
  assertTag(manifest.tag);
  if (expectedTag) {
    assert.equal(manifest.tag, expectedTag, 'manifest tag mismatch');
  }
  assert.match(manifest.sourceSha, HEX_40_PATTERN, 'invalid manifest sourceSha');
  if (expectedSourceSha) {
    assert.equal(manifest.sourceSha, expectedSourceSha, 'manifest sourceSha mismatch');
  }
  assert.match(manifest.cliRsTreeHash, HEX_40_PATTERN, 'invalid manifest cliRsTreeHash');
  if (expectedCliRsTreeHash) {
    assert.equal(manifest.cliRsTreeHash, expectedCliRsTreeHash, 'manifest cliRsTreeHash drift detected');
  }
  assert.equal(
    manifest.uniffiVersion,
    EXPECTED_UNIFFI_VERSION,
    'manifest uniffiVersion mismatch'
  );

  const expectedFiles = artifactFilenames(manifest.tag);
  assert.ok(manifest.artifacts && typeof manifest.artifacts === 'object', 'missing artifacts object');
  assert.deepEqual(
    Object.keys(manifest.artifacts).sort(),
    ['android', 'androidSymbols', 'ios', 'iosDsym'],
    'manifest artifacts keys mismatch'
  );

  for (const [key, expectedFile] of Object.entries(expectedFiles)) {
    const entry = manifest.artifacts[key];
    assert.ok(entry && typeof entry === 'object', `missing artifact entry: ${key}`);
    assert.equal(entry.file, expectedFile, `artifact filename mismatch for ${key}`);
    const archivePath = path.join(artifactsDir, entry.file);
    const { sha256, bytes } = digestFile(archivePath);
    assert.equal(entry.bytes, bytes, `byte size mismatch for ${entry.file}`);
    assert.equal(entry.sha256, sha256, `sha256 mismatch for ${entry.file}`);
    if (inspectArchives) {
      verifyArchiveLayout(key, archivePath);
    }
  }

  return manifest;
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    const key = token.slice(2);
    if (key === 'no-inspect-archives') {
      flags[key] = true;
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for --${key}`);
    }
    flags[key] = value;
    i += 1;
  }
  return { command, flags };
}

function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  const repoRoot = flags['repo-root'] ? path.resolve(flags['repo-root']) : defaultRepoRoot;

  if (command === 'generate') {
    const artifactsDir = path.resolve(flags['artifacts-dir'] ?? '.');
    const outPath = path.resolve(flags.out ?? path.join(artifactsDir, 'manifest.json'));
    const { sourceSha, cliRsTreeHash } = resolveGitMetadata(repoRoot, {
      sourceSha: flags['source-sha'] ?? '',
      cliRsTreeHash: flags['tree-hash'] ?? '',
    });
    const tag = resolveReleaseTag({
      tag: flags.tag ?? '',
      sourceSha,
      repoRoot: flags['source-sha'] ? '' : repoRoot,
    });
    const cargoLockPath = flags['cargo-lock']
      ? path.resolve(flags['cargo-lock'])
      : path.join(repoRoot, 'apps/cli-rs/Cargo.lock');
    const uniffiVersion = readUniffiVersionFromLockfile(cargoLockPath);
    const manifest = buildManifest({
      tag,
      sourceSha,
      cliRsTreeHash,
      uniffiVersion,
      artifactsDir,
    });
    writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`);
    process.stdout.write(`Wrote ${outPath}\n`);
    return;
  }

  if (command === 'verify') {
    const artifactsDir = path.resolve(flags['artifacts-dir'] ?? '.');
    const manifestPath = path.resolve(flags.manifest ?? path.join(artifactsDir, 'manifest.json'));
    let expectedSourceSha = flags['expected-source-sha'] ?? '';
    let expectedCliRsTreeHash = flags['expected-tree-hash'] ?? '';
    if (flags['verify-git-tree'] === 'true') {
      const gitMeta = resolveGitMetadata(repoRoot, {
        sourceSha: expectedSourceSha,
        cliRsTreeHash: expectedCliRsTreeHash,
      });
      expectedSourceSha = gitMeta.sourceSha;
      expectedCliRsTreeHash = gitMeta.cliRsTreeHash;
    }
    const manifest = verifyManifest({
      manifestPath,
      artifactsDir,
      expectedTag: flags['expected-tag'] ?? '',
      expectedSourceSha,
      expectedCliRsTreeHash,
      inspectArchives: !flags['no-inspect-archives'],
    });
    process.stdout.write(
      `Verified manifest.json (tag=${manifest.tag}, cliRsTreeHash=${manifest.cliRsTreeHash})\n`
    );
    return;
  }

  throw new Error('Usage: manifest.mjs <generate|verify> [options]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
