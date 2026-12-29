import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const inheritRun = (file, args, options = {}) =>
  execFileSync(file, args, { stdio: 'inherit', ...options });

/** CSC_NAME is the same certificate-name qualifier consumed by Electron Builder. */
export function selectMacSigningIdentity(identities, configuredName) {
  const selector = configuredName?.trim();
  if (!selector) throw new Error('A macOS signing identity is required');
  const matches = [...identities.matchAll(/^\s*\d+\)\s+([\da-f]{40})\s+"([^"]+)"\s*$/gim)]
    .map(([, hash, name]) => ({ hash: hash.toUpperCase(), name }))
    .filter(
      ({ hash, name }) =>
        name.startsWith('Developer ID Application:') &&
        (hash === selector.toUpperCase() || name.includes(selector))
    );
  if (matches.length !== 1)
    throw new Error(
      'The imported P12 must contain exactly one valid Developer ID Application identity matching CSC_NAME'
    );
  return matches[0].hash;
}

/** A successful notarytool invocation may still contain a rejected submission. */
export function requireAcceptedNotarization(output) {
  const result = JSON.parse(output);
  if (result.status !== 'Accepted')
    throw new Error(
      `macOS daemon notarization was not accepted: ${result.status ?? 'missing status'}`
    );
}

/** codesign also requires its identity keychain in the user search list. */
export function makeMacSigningKeychainSearchable(keychain, security) {
  const read = () =>
    security(['list-keychains', '-d', 'user'])
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const current = read();
  if (!current.includes(keychain))
    security(['list-keychains', '-d', 'user', '-s', keychain, ...current]);
  return () => {
    const remaining = read().filter((item) => item !== keychain);
    security(['list-keychains', '-d', 'user', '-s', ...remaining]);
  };
}

const MAC_SIGNING_ENV = [
  'MACOS_CERTIFICATE_P12_BASE64',
  'MACOS_CERTIFICATE_PASSWORD',
  'CSC_NAME',
  'APPLE_API_KEY_P8',
  'APPLE_API_KEY_ID',
  'APPLE_API_ISSUER',
];

/**
 * Imports the Developer ID certificate into a disposable, searchable keychain and selects its one
 * matching identity. `cleanup` deletes the keychain and must always run once this returns.
 */
export function startMacSigning({ env = process.env, exec = execFileSync } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-daemon-sign-'));
  const keychain = path.join(dir, 'sign.keychain-db');
  const certificate = path.join(dir, 'certificate.p12');
  const password = randomUUID();
  let removeSigningKeychainFromSearch = () => {};
  const cleanup = () => {
    try {
      exec('security', ['delete-keychain', keychain], { stdio: 'pipe' });
    } finally {
      try {
        removeSigningKeychainFromSearch();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  };
  try {
    for (const name of MAC_SIGNING_ENV) if (!env[name]) throw new Error(`${name} is required`);
    fs.writeFileSync(certificate, Buffer.from(env.MACOS_CERTIFICATE_P12_BASE64, 'base64'), {
      mode: 0o600,
    });
    exec('security', ['create-keychain', '-p', password, keychain], { stdio: 'pipe' });
    removeSigningKeychainFromSearch = makeMacSigningKeychainSearchable(keychain, (args) =>
      exec('security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    );
    exec('security', ['unlock-keychain', '-p', password, keychain], { stdio: 'pipe' });
    exec(
      'security',
      [
        'import',
        certificate,
        '-k',
        keychain,
        '-P',
        env.MACOS_CERTIFICATE_PASSWORD,
        '-T',
        '/usr/bin/codesign',
      ],
      { stdio: 'pipe' }
    );
    exec(
      'security',
      [
        'set-key-partition-list',
        '-S',
        'apple-tool:,apple:,codesign:',
        '-s',
        '-k',
        password,
        keychain,
      ],
      { stdio: 'pipe' }
    );
    const identity = selectMacSigningIdentity(
      exec('security', ['find-identity', '-v', '-p', 'codesigning', keychain], {
        encoding: 'utf8',
      }),
      env.CSC_NAME
    );
    return { keychain, identity, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Signs one native file with the selected identity (no hardened runtime; for bundled code). */
export function signMacNative({ file, identity, keychain, run = inheritRun }) {
  run('codesign', ['--force', '--timestamp', '--sign', identity, '--keychain', keychain, file]);
}

/** Hardened-runtime signs a standalone executable and verifies it against Apple's anchor. */
export function signMacExecutable({ file, identity, keychain, entitlements, run = inheritRun }) {
  run('codesign', [
    '--force',
    '--timestamp',
    '--options',
    'runtime',
    '--entitlements',
    entitlements,
    '--sign',
    identity,
    '--keychain',
    keychain,
    file,
  ]);
  run('codesign', ['--verify', '--strict', '-R=anchor apple generic', file]);
}

/** Submits a signed executable to Apple and fails unless the submission is accepted. */
export function notarizeMacExecutable({ file, workDir, env = process.env, run = inheritRun }) {
  const key = path.join(workDir, 'notary.p8'),
    zip = path.join(workDir, 'notary.zip');
  try {
    fs.writeFileSync(key, env.APPLE_API_KEY_P8, { mode: 0o600 });
    run('ditto', ['-c', '-k', '--keepParent', file, zip]);
    const notarization = run(
      'xcrun',
      [
        'notarytool',
        'submit',
        zip,
        '--key',
        key,
        '--key-id',
        env.APPLE_API_KEY_ID,
        '--issuer',
        env.APPLE_API_ISSUER,
        '--wait',
        '--output-format',
        'json',
      ],
      { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' }
    );
    requireAcceptedNotarization(notarization);
  } finally {
    fs.rmSync(key, { force: true });
    fs.rmSync(zip, { force: true });
  }
}
