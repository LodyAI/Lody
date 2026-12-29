import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  EXPECTED_UNIFFI_VERSION,
  SCHEMA_VERSION,
  artifactFilenames,
  buildManifest,
  readUniffiVersionFromLockfile,
  resolveGitMetadata,
  resolveReleaseTag,
  verifyManifest,
} from './manifest.mjs';

const MOBILE_SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MOBILE_SCRIPTS_DIR, '../../../..');
const WORKFLOW_PATH = path.join(REPO_ROOT, '.github/workflows/publish-mobile-uniffi.yml');

function createTarGz(outArchivePath, baseDir, entries) {
  execFileSync('tar', ['-C', baseDir, '-czf', outArchivePath, ...entries], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
}

function createMockReleaseBundle(dir, tag) {
  const stage = path.join(dir, 'stage');
  const iosRoot = path.join(stage, 'ios');
  const xcfw = path.join(iosRoot, 'lody_mobile_uniffiFFI.xcframework');
  for (const slice of ['ios-arm64', 'ios-arm64_x86_64-simulator']) {
    mkdirSync(path.join(xcfw, slice, 'Headers'), { recursive: true });
    writeFileSync(path.join(xcfw, slice, 'liblody_mobile_uniffi.a'), `mock-staticlib-${slice}\n`);
    writeFileSync(path.join(xcfw, slice, 'Headers', 'lody_mobile_uniffiFFI.h'), '#pragma once\n');
    writeFileSync(
      path.join(xcfw, slice, 'Headers', 'module.modulemap'),
      'module lody_mobile_uniffiFFI {\n  header "lody_mobile_uniffiFFI.h"\n  export *\n}\n'
    );
  }
  writeFileSync(path.join(xcfw, 'Info.plist'), '<plist><dict><string>liblody_mobile_uniffi.a</string></dict></plist>\n');
  writeFileSync(path.join(iosRoot, 'lody_mobile_uniffi.swift'), 'import lody_mobile_uniffiFFI\n');

  const iosDsymRoot = path.join(stage, 'ios-dsym');
  for (const slice of ['ios-arm64', 'ios-arm64_x86_64-simulator']) {
    const dwarfDir = path.join(iosDsymRoot, slice, 'liblody_mobile_uniffi.dylib.dSYM', 'Contents', 'Resources', 'DWARF');
    mkdirSync(dwarfDir, { recursive: true });
    writeFileSync(path.join(dwarfDir, 'liblody_mobile_uniffi.dylib'), `mock-dwarf-${slice}\n`);
  }

  const androidRoot = path.join(stage, 'android');
  const androidSymRoot = path.join(stage, 'android-symbols');
  for (const abi of ['arm64-v8a', 'armeabi-v7a', 'x86_64']) {
    mkdirSync(path.join(androidRoot, 'jniLibs', abi), { recursive: true });
    mkdirSync(path.join(androidSymRoot, 'jniLibs', abi), { recursive: true });
    writeFileSync(path.join(androidRoot, 'jniLibs', abi, 'liblody_mobile_uniffi.so'), `stripped-${abi}\n`);
    writeFileSync(path.join(androidSymRoot, 'jniLibs', abi, 'liblody_mobile_uniffi.so'), `unstripped-${abi}\n`);
  }
  mkdirSync(path.join(androidRoot, 'uniffi', 'lody_mobile_uniffi'), { recursive: true });
  writeFileSync(
    path.join(androidRoot, 'uniffi', 'lody_mobile_uniffi', 'lody_mobile_uniffi.kt'),
    'package uniffi.lody_mobile_uniffi\n'
  );

  const files = artifactFilenames(tag);
  createTarGz(path.join(dir, files.ios), iosRoot, [
    'lody_mobile_uniffiFFI.xcframework',
    'lody_mobile_uniffi.swift',
  ]);
  createTarGz(path.join(dir, files.iosDsym), iosDsymRoot, [
    'ios-arm64',
    'ios-arm64_x86_64-simulator',
  ]);
  createTarGz(path.join(dir, files.android), androidRoot, ['jniLibs', 'uniffi']);
  createTarGz(path.join(dir, files.androidSymbols), androidSymRoot, ['jniLibs']);
  return files;
}

test('generates and verifies manifest.json with SHA-256, cliRsTreeHash, and archive layouts', () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'mobile-uniffi-manifest-test-'));
  try {
    const artifactsDir = path.join(workDir, 'artifacts');
    mkdirSync(artifactsDir, { recursive: true });

    const { sourceSha, cliRsTreeHash } = resolveGitMetadata(REPO_ROOT);
    const tag = resolveReleaseTag({ sourceSha, repoRoot: REPO_ROOT });
    const uniffiVersion = readUniffiVersionFromLockfile(path.join(REPO_ROOT, 'apps/cli-rs/Cargo.lock'));
    assert.equal(uniffiVersion, EXPECTED_UNIFFI_VERSION);

    const files = createMockReleaseBundle(artifactsDir, tag);
    const manifestPath = path.join(artifactsDir, 'manifest.json');

    execFileSync(
      'bash',
      [
        path.join(MOBILE_SCRIPTS_DIR, 'package-mobile-uniffi.sh'),
        'manifest',
        '--tag',
        tag,
        '--source-sha',
        sourceSha,
        '--tree-hash',
        cliRsTreeHash,
        '--artifacts-dir',
        artifactsDir,
        '--out',
        manifestPath,
      ],
      { encoding: 'utf8' }
    );

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.schemaVersion, SCHEMA_VERSION);
    assert.equal(manifest.tag, tag);
    assert.equal(manifest.sourceSha, sourceSha);
    assert.equal(manifest.cliRsTreeHash, cliRsTreeHash);
    assert.equal(manifest.uniffiVersion, '0.32.2');

    for (const [key, filename] of Object.entries(files)) {
      const bytes = readFileSync(path.join(artifactsDir, filename));
      const expectedSha = createHash('sha256').update(bytes).digest('hex');
      assert.equal(manifest.artifacts[key].file, filename);
      assert.equal(manifest.artifacts[key].bytes, bytes.length);
      assert.equal(manifest.artifacts[key].sha256, expectedSha);
    }

    execFileSync(
      'bash',
      [
        path.join(MOBILE_SCRIPTS_DIR, 'package-mobile-uniffi.sh'),
        'verify',
        '--manifest',
        manifestPath,
        '--artifacts-dir',
        artifactsDir,
        '--expected-tag',
        tag,
        '--expected-source-sha',
        sourceSha,
        '--expected-tree-hash',
        cliRsTreeHash,
        '--verify-git-tree',
        'true',
      ],
      { encoding: 'utf8' }
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('rejects cliRsTreeHash drift, tampered archive bytes, and dSYM inside main iOS XCFramework', () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'mobile-uniffi-drift-test-'));
  try {
    const artifactsDir = path.join(workDir, 'artifacts');
    mkdirSync(artifactsDir, { recursive: true });
    const sourceSha = 'a'.repeat(40);
    const cliRsTreeHash = 'b'.repeat(40);
    const tag = 'mobile-uniffi-test0001';
    const files = createMockReleaseBundle(artifactsDir, tag);

    const manifest = buildManifest({
      tag,
      sourceSha,
      cliRsTreeHash,
      uniffiVersion: EXPECTED_UNIFFI_VERSION,
      artifactsDir,
    });
    const manifestPath = path.join(artifactsDir, 'manifest.json');
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    assert.throws(
      () =>
        verifyManifest({
          manifestPath,
          artifactsDir,
          expectedCliRsTreeHash: 'c'.repeat(40),
        }),
      /cliRsTreeHash drift detected/
    );

    const iosArchivePath = path.join(artifactsDir, files.ios);
    const tamperedDir = path.join(workDir, 'tampered-ios');
    mkdirSync(path.join(tamperedDir, 'lody_mobile_uniffiFFI.xcframework', 'ios-arm64', 'Headers'), {
      recursive: true,
    });
    mkdirSync(
      path.join(tamperedDir, 'lody_mobile_uniffiFFI.xcframework', 'ios-arm64_x86_64-simulator', 'Headers'),
      { recursive: true }
    );
    mkdirSync(path.join(tamperedDir, 'lody_mobile_uniffiFFI.xcframework', 'bad.dSYM'), { recursive: true });
    writeFileSync(
      path.join(tamperedDir, 'lody_mobile_uniffiFFI.xcframework', 'Info.plist'),
      '<plist/>'
    );
    for (const slice of ['ios-arm64', 'ios-arm64_x86_64-simulator']) {
      writeFileSync(
        path.join(tamperedDir, 'lody_mobile_uniffiFFI.xcframework', slice, 'liblody_mobile_uniffi.a'),
        'a'
      );
      writeFileSync(
        path.join(tamperedDir, 'lody_mobile_uniffiFFI.xcframework', slice, 'Headers', 'lody_mobile_uniffiFFI.h'),
        'h'
      );
      writeFileSync(
        path.join(tamperedDir, 'lody_mobile_uniffiFFI.xcframework', slice, 'Headers', 'module.modulemap'),
        'm'
      );
    }
    writeFileSync(path.join(tamperedDir, 'lody_mobile_uniffi.swift'), 's');
    writeFileSync(path.join(tamperedDir, 'lody_mobile_uniffiFFI.xcframework', 'bad.dSYM', 'x'), 'd');
    createTarGz(iosArchivePath, tamperedDir, [
      'lody_mobile_uniffiFFI.xcframework',
      'lody_mobile_uniffi.swift',
    ]);

    assert.throws(
      () => verifyManifest({ manifestPath, artifactsDir }),
      /size mismatch|sha256 mismatch/
    );

    const rebuiltManifest = buildManifest({
      tag,
      sourceSha,
      cliRsTreeHash,
      uniffiVersion: EXPECTED_UNIFFI_VERSION,
      artifactsDir,
    });
    writeFileSync(manifestPath, `${JSON.stringify(rebuiltManifest, null, 2)}\n`);
    assert.throws(
      () => verifyManifest({ manifestPath, artifactsDir }),
      /staticlib-only without dSYMs/
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('publish-mobile-uniffi.yml pins all external Actions to 40-char SHAs and obeys least-privilege permissions', () => {
  const yaml = readFileSync(WORKFLOW_PATH, 'utf8');
  assert.match(yaml, /workflow_dispatch:/);
  assert.match(yaml, /mobile-uniffi-\*/);
  assert.match(yaml, /build-ios:/);
  assert.match(yaml, /build-android:/);
  assert.match(yaml, /publish:/);
  assert.match(yaml, /persist-credentials:\s*false/);
  assert.match(yaml, /dry_run/);
  assert.match(yaml, /gh release create "\$TAG"[\s\S]*--prerelease/);
  assert.match(yaml, /gh release edit "\$TAG" --draft=false --prerelease --latest=false/);

  const usesMatches = [...yaml.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(usesMatches.length >= 6, 'expected external action uses in workflow');
  for (const ref of usesMatches) {
    if (ref.startsWith('./')) continue;
    assert.match(
      ref,
      /^[^@]+@[0-9a-f]{40}$/,
      `Action must be pinned to a full 40-char commit SHA: ${ref}`
    );
  }
});

test('find_android_llvm_strip resolves symlinked llvm-strip and scripts canonicalize relative --out-dir', () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'mobile-uniffi-ndk-symlink-test-'));
  try {
    const binDir = path.join(workDir, 'ndk', 'toolchains', 'llvm', 'prebuilt', 'linux-x86_64', 'bin');
    mkdirSync(binDir, { recursive: true });
    const objcopyPath = path.join(binDir, 'llvm-objcopy');
    const stripSymlinkPath = path.join(binDir, 'llvm-strip');
    writeFileSync(objcopyPath, '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(objcopyPath, 0o755);
    symlinkSync('llvm-objcopy', stripSymlinkPath);

    const scriptPath = path.join(MOBILE_SCRIPTS_DIR, 'package-mobile-uniffi.sh');
    const scriptText = readFileSync(scriptPath, 'utf8');
    const fnMatch = scriptText.match(/find_android_llvm_strip\(\) \{[\s\S]*?\n\}/);
    assert.ok(fnMatch, 'expected find_android_llvm_strip function in package-mobile-uniffi.sh');

    const resolved = execFileSync(
      'bash',
      ['--noprofile', '--norc', '-euo', 'pipefail', '-c', `${fnMatch[0]}\nfind_android_llvm_strip`],
      {
        encoding: 'utf8',
        env: {
          PATH: '/usr/bin:/bin',
          ANDROID_NDK_HOME: path.join(workDir, 'ndk'),
        },
      }
    ).trim();
    assert.equal(resolved, stripSymlinkPath);

    const outDirMatches = scriptText.match(/out_dir="\$\(cd "\$out_dir" && pwd\)"/g) ?? [];
    assert.equal(outDirMatches.length, 2, 'both cmd_ios and cmd_android must canonicalize --out-dir before cd');
    assert.match(scriptText, /--platform "\$min_sdk"/, 'cargo-ndk v4 requires --platform instead of -p');
    assert.doesNotMatch(
      scriptText,
      /^\s*strip\s+-S\b/m,
      'iOS staticlibs must not run strip -S because Xcode 27.2 ld_prime rejects stripped aws-lc-sys unwind relocations'
    );
    assert.match(scriptText, /--package lody-mobile-uniffi/, 'use explicit --package for cargo-ndk v4 compatibility');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
