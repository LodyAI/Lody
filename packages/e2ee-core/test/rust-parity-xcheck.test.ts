import { createHash } from 'node:crypto';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { encode as encodeDagCbor } from '@ipld/dag-cbor';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { expand, extract } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { build } from 'esbuild';
import { Effect, Result } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as P from '@lody/e2ee-core/protocol';
import { CLIENT_KEY_PURPOSES } from '@lody/e2ee-core/services';
import * as Bytes from '../src/internal/foundation/bytes';
import { concat } from '../src/internal/foundation/concat';
import {
  CONTENT_OVERHEAD_BYTES as CONTENT_OVERHEAD_V1,
  contentSignatureInput,
  encodeContentHeader,
  type ContentHeader,
  type ContentPurpose,
  type ContentScope,
} from '../src/internal/foundation/content-format';
import { createEncryptionHandle } from '../src/internal/foundation/encryption-handle';
import {
  deriveContentKey,
  disposeContentKey,
  openContentAead,
  sealContentAead,
} from '../src/internal/crypto/content';
import {
  copyEpochKeyBytes,
  disposeEpochKey,
  epochKey as makeEpochKey,
} from '../src/internal/foundation/epoch-key';
import { ENVELOPE_OVERHEAD } from '../src/internal/keys/envelope';
import { admitMachineSharingFrame } from '../src/host';
import {
  decryptPasswordWrap,
  decryptVault,
  encryptPasswordWrap,
  encryptVault,
  MIN_PASSWORD_KDF,
  normalizeRecoveryPassword,
} from '../src/internal/recovery/crypto';
import hpkeVector from './hpke-vector.json';
import { envelopeFixture } from './keys/fixture';
import { makeRoostTestLedger, testDevice } from './ledger-devices';

const require = createRequire(import.meta.url);
const repoRoot = resolve(import.meta.dirname, '../../..');
const cliRsRoot = resolve(repoRoot, 'apps/cli-rs');
const ok = <A, E>(r: Result.Result<A, E>): A => Result.getOrThrow(r);
const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const fromHex = (hex: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(hex, 'hex'));
const fillBytes = (byte: number, size = 32): Uint8Array<ArrayBuffer> =>
  new Uint8Array(size).fill(byte);
const utf8 = (text: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(new TextEncoder().encode(text));

function hasCargo(): boolean {
  try {
    execFileSync('cargo', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const prebuiltExampleBin = process.env.LODY_E2EE_XCHECK_BIN?.trim() || '';
const prebuiltTestBin = process.env.LODY_E2EE_XCHECK_TEST_BIN?.trim() || '';
const hasPrebuiltBins = Boolean(prebuiltExampleBin && prebuiltTestBin);
const skipXcheck = process.env.LODY_SKIP_RUST_XCHECK === '1' || (!hasPrebuiltBins && !hasCargo());

function resolveXcheckBinaryPath(): string {
  const ext = process.platform === 'win32' ? '.exe' : '';
  const targetDir = process.env.CARGO_TARGET_DIR
    ? resolve(cliRsRoot, process.env.CARGO_TARGET_DIR)
    : resolve(cliRsRoot, 'target');
  return join(targetDir, 'debug', 'examples', `e2ee_xcheck${ext}`);
}

class RustXCheckClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending: Array<{
    resolve: (val: unknown) => void;
    reject: (err: Error) => void;
  }> = [];
  private buffer = '';
  private stderrText = '';
  private closed = false;

  constructor(binaryPath: string) {
    this.child = spawn(binaryPath, [], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (;;) {
        const idx = this.buffer.indexOf('\n');
        if (idx < 0) break;
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        const waiter = this.pending.shift();
        if (!waiter) continue;
        try {
          const parsed = JSON.parse(line) as { ok: boolean; result?: unknown; error?: string };
          if (parsed.ok) waiter.resolve(parsed.result);
          else waiter.reject(new Error(parsed.error ?? 'rust xcheck error'));
        } catch (err) {
          waiter.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrText += chunk;
    });
    this.child.on('exit', (code, signal) => {
      this.closed = true;
      const err = new Error(
        `e2ee_xcheck exited unexpectedly (code=${code}, signal=${signal}): ${this.stderrText}`
      );
      while (this.pending.length > 0) {
        this.pending.shift()?.reject(err);
      }
    });
  }

  call<T = Record<string, unknown>>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error('e2ee_xcheck already closed'));
    return new Promise<T>((resolvePromise, rejectPromise) => {
      this.pending.push({
        resolve: resolvePromise as (val: unknown) => void,
        reject: rejectPromise,
      });
      this.child.stdin.write(`${JSON.stringify({ op, ...args })}\n`);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await new Promise<void>((resolvePromise) => {
      this.child.once('exit', () => resolvePromise());
      this.child.stdin.end();
    });
  }
}

interface SharedBundles {
  e2eeRpc: {
    E2EE_RPC_POLICIES: Record<
      string,
      { lane: 'read' | 'write'; scope: string; remoteControl?: boolean; ownerOnly?: boolean }
    >;
  };
  intent: {
    E2EE_INTENT_KIND: {
      memberInput: 1;
      machineInput: 2;
      scheduleDeclaration: 3;
      permissionResponse: 4;
    };
    E2EE_INTENT_RECORD_BYTES: number;
    E2EE_INTENT_RECORD_PATTERN: RegExp;
    encodeE2eeIntentRecord: (record: {
      kind: number;
      signerDeviceId: Uint8Array;
      ledgerPosition: number;
      ledgerHead: Uint8Array;
      signature: Uint8Array;
    }) => string;
    decodeE2eeIntentRecord: (text: unknown) =>
      | {
          kind: number;
          signerDeviceId: Uint8Array;
          ledgerPosition: number;
          ledgerHead: Uint8Array;
          signature: Uint8Array;
        }
      | undefined;
    canonicalIntentJson: (value: unknown) => string;
  };
  rpcSecretShared: {
    RPC_SECRET_PUBLIC_KEY_V2_TYPE: string;
    RPC_SECRET_ENVELOPE_V2_TYPE: string;
    RPC_SECRET_V2_ALGORITHM: string;
    RPC_SECRET_V2_MAX_SEALED_CHARS: number;
    RpcSecretPublicKeyV2Schema: {
      parse: (v: unknown) => unknown;
      safeParse: (v: unknown) => { success: boolean };
    };
    RpcSecretEnvelopeV2Schema: {
      parse: (v: unknown) => unknown;
      safeParse: (v: unknown) => { success: boolean };
    };
  };
  attachment: {
    ENCRYPTED_ATTACHMENT_CHUNK_BYTES: number;
    EncryptedAttachmentSchema: { parse: (v: unknown) => unknown };
    uploadEncryptedAttachment: (args: {
      workspaceId: string;
      sessionId: string;
      kind: 'image' | 'file';
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      read: (offset: number, length: number) => Promise<Uint8Array>;
      upload: (bytes: Uint8Array, index: number) => Promise<string>;
    }) => Promise<{
      encryption: {
        v: 1;
        key: string;
        resourceId: string;
        kind: 'image' | 'file';
        sizeBytes: number;
        fileName: string;
        mimeType: string;
        parts: string[];
      };
      sha256: string;
    }>;
    readEncryptedAttachment: (args: {
      workspaceId: string;
      sessionId: string;
      encryption: {
        v: 1;
        key: string;
        resourceId: string;
        kind: 'image' | 'file';
        sizeBytes: number;
        fileName: string;
        mimeType: string;
        parts: string[];
      };
      fetchPart: (fileId: string) => Promise<Response>;
    }) => AsyncGenerator<Uint8Array>;
    attachmentSha256: (bytes: Uint8Array) => string;
  };
  rpcSecretClient: {
    createRpcSecretRecipient: (version: 1 | 2) => Promise<{
      publicKey: { type: string; algorithm: string; keyId: string; publicKey: string };
      decrypt: (envelope: unknown, context: string, schema?: unknown) => Promise<string>;
      dispose: () => void;
    }>;
    encryptRpcSecret: (
      recipientPublicKey: unknown,
      plaintext: string,
      context: string,
      schema?: unknown
    ) => Promise<{ type: string; algorithm: string; keyId: string; sealed: string }>;
    getMachineAcpAuthorizationCodeSecretContext: (opts: {
      workspaceId: string;
      machineId: string;
      authenticationRequestId: string;
    }) => string;
    getMachineAcpAuthenticationInputSecretContext: (opts: {
      workspaceId: string;
      machineId: string;
      authenticationRequestId: string;
      interactionId: string;
    }) => string;
    getAutomationResponseSecretContext: (opts: {
      workspaceId: string;
      machineId: string;
      sessionId: string;
      requestId: string;
    }) => string;
  };
}

async function bundleTsModule<T>(entryPath: string, tempDir: string, outName: string): Promise<T> {
  const result = await build({
    entryPoints: [entryPath],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    write: false,
    plugins: [
      {
        name: 'lody-xcheck-workspace-resolve',
        setup(builder) {
          builder.onResolve({ filter: /^@lody\/shared$/ }, () => ({
            path: resolve(repoRoot, 'packages/shared/src/index.ts'),
          }));
          builder.onResolve({ filter: /^@lody\/shared\/(.+)$/ }, (args) => {
            const sub = args.path.slice('@lody/shared/'.length);
            const tsCandidate = resolve(repoRoot, `packages/shared/src/${sub}.ts`);
            if (existsSync(tsCandidate)) return { path: tsCandidate };
            return { path: resolve(repoRoot, `packages/shared/src/${sub}/index.ts`) };
          });
          builder.onResolve({ filter: /^@lody\/e2ee-core\/protocol$/ }, () => ({
            path: resolve(repoRoot, 'packages/e2ee-core/src/protocol/index.ts'),
          }));
          builder.onResolve({ filter: /^effect$/ }, () => ({
            path: pathToFileURL(require.resolve('effect')).href,
            external: true,
          }));
          builder.onResolve({ filter: /^effect\/.+$/ }, (args) => ({
            path: pathToFileURL(require.resolve(args.path)).href,
            external: true,
          }));
          builder.onResolve({ filter: /^zod$/ }, (args) => {
            const sharedRequire = createRequire(resolve(repoRoot, 'packages/shared/package.json'));
            return {
              path: pathToFileURL(sharedRequire.resolve(args.path)).href,
              external: true,
            };
          });
          builder.onResolve({ filter: /^@noble\/.+/ }, (args) => ({
            path: pathToFileURL(require.resolve(args.path)).href,
            external: true,
          }));
          builder.onResolve({ filter: /^acp-extension-core$/ }, () => {
            const pkgPath = resolve(repoRoot, 'packages/acp-extension-core/package.json');
            if (existsSync(pkgPath)) return undefined;
            return { path: 'acp-extension-core', namespace: 'xcheck-stub' };
          });
          builder.onResolve({ filter: /^acp-extension-dsh\/capabilities$/ }, () => {
            const pkgPath = resolve(repoRoot, 'packages/acp-extension-dsh/package.json');
            if (existsSync(pkgPath)) return undefined;
            return { path: 'acp-extension-dsh/capabilities', namespace: 'xcheck-stub' };
          });
          builder.onLoad({ filter: /.*/, namespace: 'xcheck-stub' }, (args) => {
            if (args.path === 'acp-extension-core') {
              return {
                contents: [
                  "export const LODY_PLAN_MODE_CONFIG_ID = 'lody-plan-mode';",
                  "export const createPlanModeConfigOption = (v = false) => ({ id: 'lody-plan-mode', name: 'Plan Mode', type: 'boolean', currentValue: v });",
                  'export const isLodyPromptSuggestion = () => false;',
                  'export const isLodySubagentSnapshot = () => false;',
                  'export const isLodySubagentProgress = () => false;',
                  'export const isLodySubagentEvent = () => false;',
                ].join('\n'),
                loader: 'js',
              };
            }
            return {
              contents: [
                'export const DEEPSEEK_HARNESS_AGENT_PRESETS = [];',
                "export const DEEPSEEK_HARNESS_API_KEY_ENV = 'DEEPSEEK_API_KEY';",
                "export const DEEPSEEK_HARNESS_BASE_URL_ENV = 'DEEPSEEK_BASE_URL';",
                "export const DEEPSEEK_HARNESS_OFFICIAL_BASE_URL = 'https://api.deepseek.com';",
                'export const isDeepSeekOfficialBaseUrl = () => false;',
                'export const DEEPSEEK_HARNESS_PERMISSION_MODES = [];',
              ].join('\n'),
              loader: 'js',
            };
          });
        },
      },
    ],
  });
  const output = result.outputFiles[0];
  if (!output) throw new Error(`missing esbuild output for ${entryPath}`);
  const outFile = join(tempDir, `${outName}.mjs`);
  await writeFile(outFile, output.text, { mode: 0o600 });
  return (await import(/* @vite-ignore */ pathToFileURL(outFile).href)) as T;
}

function extractTsLocalOnlyMethods(): string[] {
  const source = readFileSync(resolve(repoRoot, 'packages/shared/src/e2ee-rpc.ts'), 'utf8');
  const match = source.match(/type E2eeLocalOnlyMethod\s*=([\s\S]*?);/);
  if (!match) throw new Error('failed to locate E2eeLocalOnlyMethod in e2ee-rpc.ts');
  return [...match[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

function extractTsContentPurposes(): string[] {
  const source = readFileSync(
    resolve(repoRoot, 'packages/e2ee-core/src/internal/foundation/content-format.ts'),
    'utf8'
  );
  const match = source.match(/const PURPOSES:\s*readonly ContentPurpose\[\]\s*=\s*\[([\s\S]*?)\];/);
  if (!match) throw new Error('failed to locate PURPOSES in content-format.ts');
  return [...match[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

function parseClientCustodyAad(
  binding: {
    accountId: string;
    workspaceId: string;
    genesisHex: string;
    deviceIdHex: string;
    installationId: string;
  },
  purpose: string
): Uint8Array<ArrayBuffer> {
  return new Uint8Array(
    encodeDagCbor([
      'lody-e2ee/client-custody/v1\0',
      1,
      binding.accountId,
      binding.workspaceId,
      fromHex(binding.genesisHex),
      fromHex(binding.deviceIdHex),
      binding.installationId,
      purpose,
    ])
  );
}

async function sealClientCustodyTs(
  kek: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
  nonce: Uint8Array<ArrayBuffer>,
  plaintext: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await globalThis.crypto.subtle.importKey('raw', kek, 'AES-GCM', false, ['encrypt']);
  const ctAndTag = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
      key,
      plaintext
    )
  );
  return concat([new Uint8Array([1]), nonce, ctAndTag]);
}

async function openClientCustodyTs(
  kek: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
  blob: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> {
  expect(blob[0]).toBe(1);
  const nonce = blob.slice(1, 13);
  const ctAndTag = blob.slice(13);
  const key = await globalThis.crypto.subtle.importKey('raw', kek, 'AES-GCM', false, ['decrypt']);
  return new Uint8Array(
    await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
      key,
      ctAndTag
    )
  );
}

function sealNodeCustodyTs(
  kek: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
  nonce: Uint8Array<ArrayBuffer>,
  body: Uint8Array<ArrayBuffer>
): Uint8Array<ArrayBuffer> {
  const domain = utf8('lody-e2ee/desktop-custody/v1\0');
  const header = concat([
    domain,
    new Uint8Array([(aad.length >> 8) & 0xff, aad.length & 0xff]),
    aad,
    nonce,
  ]);
  const ct = new Uint8Array(xchacha20poly1305(kek, nonce, header).encrypt(body));
  return concat([header, ct]);
}

function openNodeCustodyTs(
  kek: Uint8Array<ArrayBuffer>,
  blob: Uint8Array<ArrayBuffer>
): { aad: Uint8Array<ArrayBuffer>; body: Uint8Array<ArrayBuffer> } {
  const domain = utf8('lody-e2ee/desktop-custody/v1\0');
  expect(Buffer.from(blob.subarray(0, domain.length)).equals(Buffer.from(domain))).toBe(true);
  const aadLen = (blob[domain.length]! << 8) | blob[domain.length + 1]!;
  const nonceStart = domain.length + 2 + aadLen;
  const aad = blob.slice(domain.length + 2, nonceStart);
  const nonce = blob.slice(nonceStart, nonceStart + 24);
  const header = blob.slice(0, nonceStart + 24);
  const body = new Uint8Array(
    xchacha20poly1305(kek, nonce, header).decrypt(blob.subarray(nonceStart + 24))
  );
  return { aad, body };
}

describe.skipIf(skipXcheck)('e2ee-xcheck live TS <-> Rust cryptographic parity', () => {
  let client: RustXCheckClient;
  let tempDir: string;
  let shared: SharedBundles;

  beforeAll(async () => {
    let binPath: string;
    if (hasPrebuiltBins) {
      binPath = prebuiltExampleBin;
    } else {
      execFileSync(
        'cargo',
        [
          'build',
          '--manifest-path',
          'apps/cli-rs/Cargo.toml',
          '--locked',
          '-p',
          'lody-core',
          '--features',
          'loro-e2ee-core/content',
          '--example',
          'e2ee_xcheck',
        ],
        { cwd: repoRoot, stdio: 'inherit' }
      );
      binPath = resolveXcheckBinaryPath();
    }
    if (!existsSync(binPath)) {
      throw new Error(`e2ee_xcheck binary not found at ${binPath}`);
    }
    client = new RustXCheckClient(binPath);
    tempDir = await mkdtemp(join(tmpdir(), 'lody-e2ee-xcheck-'));
    const [e2eeRpc, intent, rpcSecretShared, attachment, rpcSecretClient] = await Promise.all([
      bundleTsModule<SharedBundles['e2eeRpc']>(
        resolve(repoRoot, 'packages/shared/src/e2ee-rpc.ts'),
        tempDir,
        'e2ee-rpc'
      ),
      bundleTsModule<SharedBundles['intent']>(
        resolve(repoRoot, 'packages/shared/src/e2ee-execution-intent.ts'),
        tempDir,
        'e2ee-execution-intent'
      ),
      bundleTsModule<SharedBundles['rpcSecretShared']>(
        resolve(repoRoot, 'packages/shared/src/rpc-secret.ts'),
        tempDir,
        'rpc-secret-shared'
      ),
      bundleTsModule<SharedBundles['attachment']>(
        resolve(repoRoot, 'packages/shared/src/encrypted-attachment.ts'),
        tempDir,
        'encrypted-attachment'
      ),
      bundleTsModule<SharedBundles['rpcSecretClient']>(
        resolve(repoRoot, 'packages/loro-streams-rpc/src/rpc-secret.ts'),
        tempDir,
        'rpc-secret-client'
      ),
    ]);
    shared = { e2eeRpc, intent, rpcSecretShared, attachment, rpcSecretClient };
  }, 180_000);

  afterAll(async () => {
    await client?.close();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  describe('Group 1: manifest drift guard', () => {
    it('matches local pairing routes, wire errors, claim MAC and confirmation summary', async () => {
      if (hasPrebuiltBins && !existsSync(prebuiltTestBin)) {
        throw new Error(`e2ee_xcheck test binary not found at ${prebuiltTestBin}`);
      }
      const output = hasPrebuiltBins
        ? execFileSync(prebuiltTestBin, ['--exact', 'local_pairing_manifest', '--nocapture'], {
            cwd: repoRoot,
            encoding: 'utf8',
            timeout: 120_000,
          })
        : execFileSync(
            'cargo',
            [
              'test',
              '--quiet',
              '--manifest-path',
              'apps/cli-rs/Cargo.toml',
              '--locked',
              '-p',
              'lody-core',
              '--test',
              'e2ee_xcheck',
              '--',
              '--exact',
              'local_pairing_manifest',
              '--nocapture',
            ],
            { cwd: repoRoot, encoding: 'utf8', timeout: 120_000 }
          );
      const marker = 'E2EE_LOCAL_PAIRING_MANIFEST ';
      const manifestLine = output.split(/\r?\n/).find((line) => line.startsWith(marker));
      if (!manifestLine) throw new Error('missing Rust local pairing manifest');
      const manifest: {
        pairingPath: string;
        resetPath: string;
        errorCodes: string[];
        offer: unknown;
        material: unknown;
        claimSecret: string;
        claimMac: string;
        summary: string;
      } = JSON.parse(manifestLine.slice(marker.length));
      const [pairing, remote] = await Promise.all([
        bundleTsModule<typeof import('../../shared/src/e2ee-local-pairing')>(
          resolve(repoRoot, 'packages/shared/src/e2ee-local-pairing.ts'),
          tempDir,
          'local-pairing'
        ),
        bundleTsModule<typeof import('../../shared/src/e2ee-remote-pairing')>(
          resolve(repoRoot, 'packages/shared/src/e2ee-remote-pairing.ts'),
          tempDir,
          'remote-machine-pairing'
        ),
      ]);
      expect(manifest.pairingPath).toBe(pairing.LOCAL_E2EE_PAIRING_PATH);
      expect(manifest.resetPath).toBe(pairing.LOCAL_E2EE_RESET_PATH);
      expect(manifest.errorCodes.sort()).toEqual(
        [...pairing.LocalE2eePairingFailureSchema.shape.error.options].sort()
      );
      const recovery = [
        'e2ee_permissions',
        'e2ee_identity-lost',
        'e2ee_corrupt',
        'e2ee_conflict',
        'e2ee_unavailable',
        'e2ee_identity-busy',
      ];
      expect([...pairing.LocalE2eeRecoveryFailureSchema.shape.error.options].sort()).toEqual(
        recovery.sort()
      );
      const offer = remote.RemoteMachineOfferV2Schema.parse(manifest.offer);
      const material = pairing.LocalE2eePrepareResponseV2Schema.parse(manifest.material);
      expect(
        await remote.remoteMachineClaimMacV1({
          claimSecret: manifest.claimSecret,
          genesisHash: offer.genesisHash,
          pairingSessionId: offer.pairingSessionId,
          material,
        })
      ).toBe(manifest.claimMac);
      expect(await remote.remoteMachineSummaryV2(offer, material)).toBe(manifest.summary);
    }, 150_000);

    it('verifies E2EE_LOCAL_ONLY_METHODS, E2EE_RPC_POLICIES, ContentPurpose tags, and protocol constants', async () => {
      const manifest = await client.call<{
        rpcPolicies: Array<{
          method: string;
          lane: 'read' | 'write';
          scope: string;
          remoteControl: boolean;
          ownerOnly: boolean;
        }>;
        localOnlyMethods: string[];
        contentPurposes: Array<{ tag: number; name: string }>;
        constants: {
          executionIntentV2Bytes: number;
          executionIntentV2Base64UrlLen: number;
          executionIntentV2Version: number;
          executionIntentV2Domain: string;
          encryptedAttachmentChunkBytes: number;
          encryptedAttachmentMaxBytes: number;
          encryptedAttachmentAadDomain: string;
          machineSharingV4Version: number;
          machineSharingV4Domain: string;
          rpcSecretV2Type: string;
          rpcSecretPublicKeyV2Type: string;
          rpcSecretV2Algorithm: string;
          rpcSecretV2Info: string;
          rpcSecretV2MinSealedChars: number;
          rpcSecretV2MaxSealedChars: number;
          xwingPublicKeyBase64UrlLength: number;
          xwingSealedBoxOverheadBytes: number;
          contentOverheadBytesV1: number;
          epochEnvelopeOverhead: number;
          pairingStringLength: number;
        };
      }>('manifest');

      const tsLocalOnly = extractTsLocalOnlyMethods();
      expect(manifest.localOnlyMethods.sort()).toEqual(tsLocalOnly.sort());

      const tsPolicies = Object.entries(shared.e2eeRpc.E2EE_RPC_POLICIES).map(
        ([method, { lane, scope, remoteControl, ownerOnly }]) => ({
          method,
          lane,
          scope,
          remoteControl: remoteControl === true,
          ownerOnly: ownerOnly === true,
        })
      );
      const byMethod = (a: { method: string }, b: { method: string }) =>
        a.method.localeCompare(b.method);
      expect
        .soft(manifest.rpcPolicies.sort(byMethod), 'RPC policies')
        .toEqual(tsPolicies.sort(byMethod));
      expect
        .soft(manifest.contentPurposes, 'ContentPurpose tags')
        .toEqual(extractTsContentPurposes().map((name, index) => ({ tag: index + 1, name })));

      expect(manifest.constants.executionIntentV2Bytes).toBe(
        shared.intent.E2EE_INTENT_RECORD_BYTES
      );
      expect(manifest.constants.executionIntentV2Base64UrlLen).toBe(227);
      expect(manifest.constants.executionIntentV2Version).toBe(2);
      expect(manifest.constants.executionIntentV2Domain).toBe('lody-e2ee/execution-intent/v2\0');
      expect(manifest.constants.encryptedAttachmentChunkBytes).toBe(
        shared.attachment.ENCRYPTED_ATTACHMENT_CHUNK_BYTES
      );
      expect(manifest.constants.encryptedAttachmentMaxBytes).toBe(100 * 1024 * 1024);
      expect(manifest.constants.encryptedAttachmentAadDomain).toBe('lody-encrypted-attachment-v1');
      expect(manifest.constants.machineSharingV4Version).toBe(4);
      expect(manifest.constants.machineSharingV4Domain).toBe('lody-e2ee/machine-sharing/v4\0');
      expect(manifest.constants.rpcSecretV2Type).toBe(
        shared.rpcSecretShared.RPC_SECRET_ENVELOPE_V2_TYPE
      );
      expect(manifest.constants.rpcSecretPublicKeyV2Type).toBe(
        shared.rpcSecretShared.RPC_SECRET_PUBLIC_KEY_V2_TYPE
      );
      expect(manifest.constants.rpcSecretV2Algorithm).toBe(
        shared.rpcSecretShared.RPC_SECRET_V2_ALGORITHM
      );
      expect(manifest.constants.rpcSecretV2Info).toBe('lody-machine-rpc-secret/v2\0');
      expect(manifest.constants.rpcSecretV2MinSealedChars).toBe(1579);
      expect(manifest.constants.rpcSecretV2MaxSealedChars).toBe(
        shared.rpcSecretShared.RPC_SECRET_V2_MAX_SEALED_CHARS
      );
      expect(manifest.constants.xwingPublicKeyBase64UrlLength).toBe(1622);
      expect(manifest.constants.xwingSealedBoxOverheadBytes).toBe(
        P.XWING_SEALED_BOX_OVERHEAD_BYTES
      );
      expect(manifest.constants.contentOverheadBytesV1).toBe(CONTENT_OVERHEAD_V1);
      expect(manifest.constants.epochEnvelopeOverhead).toBe(ENVELOPE_OVERHEAD);
      expect(manifest.constants.pairingStringLength).toBe(P.PAIRING_STRING_LENGTH);
    });
  });

  describe('Group 2: content-v1 & derive_notification_key bidirectional parity', () => {
    it('derives identical device key bundles and deviceIds across TS and Rust', async () => {
      const sigSeed = fillBytes(0x05);
      const encSeed = fillBytes(0x06);
      const trSeed = fillBytes(0x07);
      const tsKeys = ok(
        P.deriveDeviceKeySet({
          signatureSeed: sigSeed,
          encryptionSeed: encSeed,
          transportSeed: trSeed,
        })
      );
      const rustKeys = await client.call<{
        deviceIdHex: string;
        controlPublicKeyHex: string;
        signingPublicKeyHex: string;
        encryptionPublicKeyHex: string;
        transportPublicKeyHex: string;
      }>('derive_device_keys', {
        signatureSeedHex: toHex(sigSeed),
        encryptionSeedHex: toHex(encSeed),
        transportSeedHex: toHex(trSeed),
      });
      expect(rustKeys.deviceIdHex).toBe(toHex(tsKeys.deviceId));
      expect(rustKeys.controlPublicKeyHex).toBe(toHex(tsKeys.bundle.controlPublicKey));
      expect(rustKeys.signingPublicKeyHex).toBe(toHex(tsKeys.bundle.signingPublicKey));
      expect(rustKeys.encryptionPublicKeyHex).toBe(toHex(tsKeys.bundle.encryptionPublicKey));
      expect(rustKeys.transportPublicKeyHex).toBe(toHex(tsKeys.bundle.transportPublicKey));
    });

    it('cross-seals and opens all 10 TS content-v1 purposes bidirectionally and rejects tampering', async () => {
      const epochKeyBytes = fillBytes(0x3a);
      const epochKey = ok(makeEpochKey(epochKeyBytes));
      const ledgerState = await Effect.runPromise(makeRoostTestLedger(10, epochKeyBytes));
      const { owner, genesis, ledger, view } = ledgerState;
      const genesisHex = toHex(genesis.toBytes());
      const epochKeyHex = toHex(epochKeyBytes);
      const signerDeviceIdHex = toHex(owner.deviceId.toBytes());
      const signerPkHex = toHex(owner.bundle.signingPublicKey);
      const sigSeedHex = toHex(fillBytes(owner.seed));
      const aad = utf8('xcheck-binding-payload');

      const docPurposes: Array<{
        code: number;
        purpose: Extract<
          ContentPurpose,
          'doc-update' | 'doc-snapshot' | 'flock-update' | 'flock-snapshot' | 'roost-update'
        >;
        continuationOffset?: string;
      }> = [
        { code: 1, purpose: 'doc-update' },
        { code: 2, purpose: 'doc-snapshot', continuationOffset: 'seq-0042' },
        { code: 3, purpose: 'flock-update' },
        { code: 4, purpose: 'flock-snapshot', continuationOffset: 'flock-offset-9' },
        { code: 10, purpose: 'roost-update' },
      ];

      try {
        for (const item of docPurposes) {
          const scope: ContentScope = {
            genesis: genesisHex,
            epoch: 0,
            docEpoch: 0,
            resource: `res-${item.purpose}`,
            purpose: item.purpose,
          };
          const docKey = ok(P.deriveDocumentKey(scope, epochKey));
          const tsPlaintext = utf8(`ts->rust:${item.purpose}`);
          try {
            const tsFrame = await Effect.runPromise(
              P.sealDocument({
                scope,
                documentKey: docKey,
                signer: owner.ledgerSigner,
                ledger,
                plaintext: tsPlaintext,
                additionalData: aad,
                ...(item.continuationOffset ? { continuationOffset: item.continuationOffset } : {}),
              })
            );
            const rustOpened = await client.call<{
              plaintextHex: string;
              epoch: number;
              signerDeviceIdHex: string;
              continuationOffset: string | null;
            }>('content_v1_open', {
              frameHex: toHex(tsFrame),
              epochKeyHex,
              genesisHex,
              resource: scope.resource,
              purposeCode: item.code,
              expectedContinuationOffset: item.continuationOffset ?? null,
              additionalDataHex: toHex(aad),
              signerSigningPublicKeyHex: signerPkHex,
              expectedSignerDeviceIdHex: signerDeviceIdHex,
              expectedEpoch: 0,
            });
            expect(rustOpened.plaintextHex).toBe(toHex(tsPlaintext));
            expect(rustOpened.signerDeviceIdHex).toBe(signerDeviceIdHex);
            expect(rustOpened.continuationOffset).toBe(item.continuationOffset ?? null);

            const rustPlaintext = utf8(`rust->ts:${item.purpose}`);
            const rustSealed = await client.call<{ frameHex: string }>('content_v1_seal', {
              epochKeyHex,
              genesisHex,
              epoch: 0,
              resource: scope.resource,
              purposeCode: item.code,
              continuationOffset: item.continuationOffset ?? null,
              signatureSeedHex: sigSeedHex,
              signerDeviceIdHex,
              additionalDataHex: toHex(aad),
              plaintextHex: toHex(rustPlaintext),
            });
            const tsOpened = await Effect.runPromise(
              P.openDocument(view, scope, docKey, fromHex(rustSealed.frameHex), aad)
            );
            expect(Buffer.from(tsOpened.plaintext).equals(Buffer.from(rustPlaintext))).toBe(true);
            expect(tsOpened.header.signerDeviceId).toBe(signerDeviceIdHex);
            expect(tsOpened.header.continuationOffset).toBe(item.continuationOffset);

            const tampered = fromHex(rustSealed.frameHex);
            tampered[50]! ^= 0xff;
            await expect(
              client.call('content_v1_open', {
                frameHex: toHex(tampered),
                epochKeyHex,
                genesisHex,
                resource: scope.resource,
                purposeCode: item.code,
                expectedContinuationOffset: item.continuationOffset ?? null,
                additionalDataHex: toHex(aad),
                signerSigningPublicKeyHex: signerPkHex,
              })
            ).rejects.toThrow();
            await expect(
              Effect.runPromise(P.openDocument(view, scope, docKey, tampered, aad))
            ).rejects.toThrow();
          } finally {
            P.disposeDocumentKey(docKey);
          }
        }

        const realtimeSpecs: Array<{
          code: number;
          purpose: 'presence' | 'rpc-request' | 'rpc-response';
          seal: typeof P.sealPresenceContent;
          open: typeof P.openPresenceContent;
        }> = [
          {
            code: 7,
            purpose: 'presence',
            seal: P.sealPresenceContent,
            open: P.openPresenceContent,
          },
          {
            code: 8,
            purpose: 'rpc-request',
            seal: P.sealRpcRequestContent,
            open: P.openRpcRequestContent,
          },
          {
            code: 9,
            purpose: 'rpc-response',
            seal: P.sealRpcResponseContent,
            open: P.openRpcResponseContent,
          },
        ];
        for (const item of realtimeSpecs) {
          const docScope = {
            genesis: genesisHex,
            epoch: 0,
            docEpoch: 0 as const,
            resource: `rt-${item.purpose}`,
          };
          const tsPt = utf8(`ts->rust:${item.purpose}`);
          const tsFrame = await Effect.runPromise(
            item.seal({
              scope: docScope,
              epochKey,
              signer: owner.ledgerSigner,
              plaintext: tsPt,
              additionalData: aad,
            })
          );
          const rustOpened = await client.call<{ plaintextHex: string }>('content_v1_open', {
            frameHex: toHex(tsFrame),
            epochKeyHex,
            genesisHex,
            resource: docScope.resource,
            purposeCode: item.code,
            additionalDataHex: toHex(aad),
            signerSigningPublicKeyHex: signerPkHex,
            expectedSignerDeviceIdHex: signerDeviceIdHex,
          });
          expect(rustOpened.plaintextHex).toBe(toHex(tsPt));

          const rustPt = utf8(`rust->ts:${item.purpose}`);
          const rustSealed = await client.call<{ frameHex: string }>('content_v1_seal', {
            epochKeyHex,
            genesisHex,
            epoch: 0,
            resource: docScope.resource,
            purposeCode: item.code,
            signatureSeedHex: sigSeedHex,
            signerDeviceIdHex,
            additionalDataHex: toHex(aad),
            plaintextHex: toHex(rustPt),
          });
          const tsOpened = await Effect.runPromise(
            item.open({
              scope: docScope,
              epochKey,
              expectedSigner: {
                deviceId: signerDeviceIdHex,
                signingPublicKey: owner.bundle.signingPublicKey,
              },
              frame: fromHex(rustSealed.frameHex),
              additionalData: aad,
            })
          );
          expect(Buffer.from(tsOpened).equals(Buffer.from(rustPt))).toBe(true);
        }

        const leafPurposes: Array<{ code: number; purpose: 'blob' | 'epoch-history' }> = [
          { code: 5, purpose: 'blob' },
          { code: 6, purpose: 'epoch-history' },
        ];
        for (const item of leafPurposes) {
          const scope: ContentScope = {
            genesis: genesisHex,
            epoch: 0,
            docEpoch: 0,
            resource: `leaf-${item.purpose}`,
            purpose: item.purpose,
          };
          const contentKey = ok(deriveContentKey(epochKey, scope));
          try {
            const header: ContentHeader = {
              ...scope,
              docEpoch: 0,
              signerDeviceId: signerDeviceIdHex,
            };
            const prefix = ok(encodeContentHeader(header));
            const tsPt = utf8(`ts->rust:${item.purpose}`);
            const sealed = ok(sealContentAead(contentKey, header, tsPt, aad));
            const unsigned = concat([prefix, sealed.nonce, sealed.ciphertext]);
            const sigIn = ok(contentSignatureInput(scope, unsigned, aad));
            const sig = owner.device(sigIn.domain, sigIn.encoding);
            const tsFrame = concat([unsigned, sig]);

            const rustOpened = await client.call<{ plaintextHex: string }>('content_v1_open', {
              frameHex: toHex(tsFrame),
              epochKeyHex,
              genesisHex,
              resource: scope.resource,
              purposeCode: item.code,
              additionalDataHex: toHex(aad),
              signerSigningPublicKeyHex: signerPkHex,
              expectedSignerDeviceIdHex: signerDeviceIdHex,
            });
            expect(rustOpened.plaintextHex).toBe(toHex(tsPt));

            const rustPt = utf8(`rust->ts:${item.purpose}`);
            const rustSealed = await client.call<{ frameHex: string }>('content_v1_seal', {
              epochKeyHex,
              genesisHex,
              epoch: 0,
              resource: scope.resource,
              purposeCode: item.code,
              signatureSeedHex: sigSeedHex,
              signerDeviceIdHex,
              additionalDataHex: toHex(aad),
              plaintextHex: toHex(rustPt),
            });
            const rustFrameBytes = fromHex(rustSealed.frameHex);
            const verifiedMeta = await Effect.runPromise(
              P.verifyContentSignature(
                rustFrameBytes,
                scope,
                { deviceId: signerDeviceIdHex, signingPublicKey: owner.bundle.signingPublicKey },
                aad
              )
            );
            expect(verifiedMeta.signerDeviceId).toBe(signerDeviceIdHex);
            const parsed = ok(P.inspectContentFrame(rustFrameBytes, item.purpose));
            const nonce = rustFrameBytes.subarray(39, 39 + 24);
            const ciphertext = rustFrameBytes.subarray(39 + 24, rustFrameBytes.length - 96);
            expect(parsed.signerDeviceId).toBe(signerDeviceIdHex);
            const tsOpened = ok(openContentAead(contentKey, header, nonce, ciphertext, aad));
            expect(Buffer.from(tsOpened).equals(Buffer.from(rustPt))).toBe(true);
          } finally {
            disposeContentKey(contentKey);
          }
        }
      } finally {
        disposeEpochKey(epochKey);
      }
    });

    it('matches derive_notification_key and notification-v1 content framing across TS HKDF/XChaCha20 and Rust', async () => {
      const epochKeyBytes = fillBytes(0x7c);
      const genesisBytes = fillBytes(0x8d);
      const epoch = 3;
      const recipientUserId = 'user-123';
      const eventId = 'evt-456';
      const owner = testDevice(12);

      const rustNotif = await client.call<{ keyHex: string; bindingHex: string }>(
        'derive_notification_key',
        {
          epochKeyHex: toHex(epochKeyBytes),
          genesisHex: toHex(genesisBytes),
          epoch,
          recipientUserId,
          eventId,
        }
      );

      const resBytes = utf8('notification');
      const info = concat([
        utf8('lody-content-key/v1\0'),
        genesisBytes,
        new Uint8Array([0, 0, 0, epoch]),
        new Uint8Array([0, 0]),
        new Uint8Array([0, resBytes.length]),
        resBytes,
        new Uint8Array([11]),
      ]);
      const tsNotifKey = expand(
        sha256,
        extract(sha256, epochKeyBytes, utf8('lody-content-hkdf/v1\0')),
        info,
        32
      );
      expect(rustNotif.keyHex).toBe(toHex(tsNotifKey));

      const tsBinding = concat([
        utf8('lody-notification/v1\0'),
        new Uint8Array([0, recipientUserId.length]),
        utf8(recipientUserId),
        new Uint8Array([0, eventId.length]),
        utf8(eventId),
      ]);
      expect(rustNotif.bindingHex).toBe(toHex(tsBinding));

      const ptRust = utf8(JSON.stringify({ title: 'Build done', body: 'Tests passed' }));
      const rustSealed = await client.call<{ frameHex: string; contentKeyHex: string }>(
        'content_v1_seal',
        {
          epochKeyHex: toHex(epochKeyBytes),
          genesisHex: toHex(genesisBytes),
          epoch,
          resource: 'notification',
          purposeCode: 11,
          signatureSeedHex: toHex(fillBytes(owner.seed)),
          signerDeviceIdHex: toHex(owner.deviceId.toBytes()),
          additionalDataHex: toHex(tsBinding),
          plaintextHex: toHex(ptRust),
        }
      );
      expect(rustSealed.contentKeyHex).toBe(rustNotif.keyHex);

      const frameBytes = fromHex(rustSealed.frameHex);
      const prefix = frameBytes.subarray(0, 39);
      const nonce = frameBytes.subarray(39, 63);
      const ct = frameBytes.subarray(63, frameBytes.length - 96);
      const ctx = info.subarray('lody-content-key/v1\0'.length);
      const aad = concat([
        utf8('lody-content-aad-bound/v1\0'),
        ctx,
        new Uint8Array([(tsBinding.length >> 8) & 0xff, tsBinding.length & 0xff]),
        tsBinding,
        prefix,
      ]);
      const openedByTs = xchacha20poly1305(tsNotifKey, nonce, aad).decrypt(ct);
      expect(Buffer.from(openedByTs).equals(Buffer.from(ptRust))).toBe(true);

      const rustOpenedKeyOnly = await client.call<{ plaintextHex: string }>('content_v1_open', {
        frameHex: rustSealed.frameHex,
        epochKeyHex: toHex(epochKeyBytes),
        genesisHex: toHex(genesisBytes),
        resource: 'notification',
        purposeCode: 11,
        additionalDataHex: toHex(tsBinding),
        expectedEpoch: epoch,
        notificationKeyOnly: true,
      });
      expect(rustOpenedKeyOnly.plaintextHex).toBe(toHex(ptRust));

      const tsPt2 = utf8(JSON.stringify({ title: 'TS sealed', body: 'Notification body' }));
      const tsHeader = concat([
        new Uint8Array([1, 0, 0, 0, epoch, 0, 0]),
        owner.deviceId.toBytes(),
      ]);
      const tsNonce = fillBytes(0x41, 24);
      const tsAad = concat([
        utf8('lody-content-aad-bound/v1\0'),
        ctx,
        new Uint8Array([(tsBinding.length >> 8) & 0xff, tsBinding.length & 0xff]),
        tsBinding,
        tsHeader,
      ]);
      const tsCt = new Uint8Array(xchacha20poly1305(tsNotifKey, tsNonce, tsAad).encrypt(tsPt2));
      const tsUnsigned = concat([tsHeader, tsNonce, tsCt]);
      const tsSigEncoding = concat([
        ctx,
        new Uint8Array([(tsBinding.length >> 8) & 0xff, tsBinding.length & 0xff]),
        tsBinding,
        tsUnsigned,
      ]);
      const tsSig = owner.device(utf8('lody-content-signature-bound/v1\0'), tsSigEncoding);
      const tsFrame = concat([tsUnsigned, tsSig]);

      const rustOpenedFull = await client.call<{ plaintextHex: string }>('content_v1_open', {
        frameHex: toHex(tsFrame),
        epochKeyHex: toHex(epochKeyBytes),
        genesisHex: toHex(genesisBytes),
        resource: 'notification',
        purposeCode: 11,
        additionalDataHex: toHex(tsBinding),
        signerSigningPublicKeyHex: toHex(owner.bundle.signingPublicKey),
        expectedSignerDeviceIdHex: toHex(owner.deviceId.toBytes()),
        expectedEpoch: epoch,
      });
      expect(rustOpenedFull.plaintextHex).toBe(toHex(tsPt2));
    });
  });

  describe('Group 3: execution_intent_v2 bidirectional parity', () => {
    it('cross-signs and verifies all 4 intent kinds, rejects tampered ledgerPosition/ledgerHead and v1 domain', async () => {
      const owner = testDevice(21);
      const genesis = ok(Bytes.genesisHash(fillBytes(0xab)));
      const ledgerHead = ok(Bytes.recordHash(fillBytes(0xcd)));
      const sigSeedHex = toHex(fillBytes(owner.seed));
      const signerDeviceIdHex = toHex(owner.deviceId.toBytes());
      const signingPkHex = toHex(owner.bundle.signingPublicKey);

      const trickyContent = {
        z: 1.5,
        '10': 'ten',
        '2': 'two',
        a: { nested: [1, 0, -0.0000001, 1e21], flag: true },
      };

      const cases = [
        {
          kind: shared.intent.E2EE_INTENT_KIND.memberInput,
          targetMachineId: 'machine-alpha',
          scope: 'session-1',
          messageId: 'turn-1',
          ledgerPosition: 0,
        },
        {
          kind: shared.intent.E2EE_INTENT_KIND.machineInput,
          targetMachineId: 'machine-beta',
          scope: 'session-2',
          messageId: 'turn-2',
          ledgerPosition: 42,
        },
        {
          kind: shared.intent.E2EE_INTENT_KIND.scheduleDeclaration,
          targetMachineId: '',
          scope: 'sched-3',
          messageId: 'definition',
          ledgerPosition: 1024,
        },
        {
          kind: shared.intent.E2EE_INTENT_KIND.permissionResponse,
          targetMachineId: 'machine-gamma',
          scope: 'session-4',
          messageId: 'perm-req-4',
          ledgerPosition: 9007199254740991,
        },
      ];

      for (const item of cases) {
        const tsCanon = shared.intent.canonicalIntentJson(trickyContent);
        const tsDigest = new Uint8Array(sha256(utf8(tsCanon)));
        const tsSubject: P.ExecutionIntent = {
          kind: item.kind,
          genesis,
          workspaceId: 'ws-xcheck',
          targetMachineId: item.targetMachineId,
          scope: item.scope,
          messageId: item.messageId,
          contentDigest: tsDigest,
          ledgerPosition: item.ledgerPosition,
          ledgerHead,
        };
        const tsSig = await Effect.runPromise(
          P.signExecutionIntent({ ...tsSubject, signer: owner.ledgerSigner })
        );
        const tsRecord = shared.intent.encodeE2eeIntentRecord({
          kind: item.kind,
          signerDeviceId: owner.deviceId.toBytes(),
          ledgerPosition: item.ledgerPosition,
          ledgerHead: ledgerHead.toBytes(),
          signature: tsSig,
        });
        expect(tsRecord).toMatch(shared.intent.E2EE_INTENT_RECORD_PATTERN);

        const rustVerified = await client.call<{
          verified: boolean;
          kind: number;
          ledgerPosition: number;
        }>('execution_intent_v2_verify', {
          recordBase64Url: tsRecord,
          kind: item.kind,
          genesisHex: toHex(genesis.toBytes()),
          workspaceId: 'ws-xcheck',
          targetMachineId: item.targetMachineId,
          scope: item.scope,
          messageId: item.messageId,
          contentValue: trickyContent,
          ledgerPosition: item.ledgerPosition,
          ledgerHeadHex: toHex(ledgerHead.toBytes()),
          signingPublicKeyHex: signingPkHex,
          expectedSignerDeviceIdHex: signerDeviceIdHex,
        });
        expect(rustVerified.verified).toBe(true);
        expect(rustVerified.kind).toBe(item.kind);
        expect(rustVerified.ledgerPosition).toBe(item.ledgerPosition);

        const rustSigned = await client.call<{
          canonicalJson: string;
          contentDigestHex: string;
          recordBase64Url: string;
        }>('execution_intent_v2_sign', {
          kind: item.kind,
          genesisHex: toHex(genesis.toBytes()),
          workspaceId: 'ws-xcheck',
          targetMachineId: item.targetMachineId,
          scope: item.scope,
          messageId: item.messageId,
          contentValue: trickyContent,
          ledgerPosition: item.ledgerPosition,
          ledgerHeadHex: toHex(ledgerHead.toBytes()),
          signatureSeedHex: sigSeedHex,
          signerDeviceIdHex,
        });
        expect(rustSigned.canonicalJson).toBe(tsCanon);
        expect(rustSigned.contentDigestHex).toBe(toHex(tsDigest));
        const decoded = shared.intent.decodeE2eeIntentRecord(rustSigned.recordBase64Url);
        expect(decoded).toBeDefined();
        expect(
          Result.isSuccess(
            P.verifyExecutionIntent(tsSubject, owner.bundle.signingPublicKey, decoded!.signature)
          )
        ).toBe(true);
      }

      const targetCase = cases[0]!;
      const canon = shared.intent.canonicalIntentJson(trickyContent);
      const digest = new Uint8Array(sha256(utf8(canon)));
      const subject: P.ExecutionIntent = {
        kind: targetCase.kind,
        genesis,
        workspaceId: 'ws-xcheck',
        targetMachineId: targetCase.targetMachineId,
        scope: targetCase.scope,
        messageId: targetCase.messageId,
        contentDigest: digest,
        ledgerPosition: 7,
        ledgerHead,
      };
      const validSig = await Effect.runPromise(
        P.signExecutionIntent({ ...subject, signer: owner.ledgerSigner })
      );
      const validRecord = shared.intent.encodeE2eeIntentRecord({
        kind: targetCase.kind,
        signerDeviceId: owner.deviceId.toBytes(),
        ledgerPosition: 7,
        ledgerHead: ledgerHead.toBytes(),
        signature: validSig,
      });

      await expect(
        client.call('execution_intent_v2_verify', {
          recordBase64Url: validRecord,
          kind: targetCase.kind,
          genesisHex: toHex(genesis.toBytes()),
          workspaceId: 'ws-xcheck',
          targetMachineId: targetCase.targetMachineId,
          scope: targetCase.scope,
          messageId: targetCase.messageId,
          contentDigestHex: toHex(digest),
          ledgerPosition: 8,
          ledgerHeadHex: toHex(ledgerHead.toBytes()),
          signingPublicKeyHex: signingPkHex,
        })
      ).rejects.toThrow();

      const badHead = ledgerHead.toBytes();
      badHead[0]! ^= 1;
      await expect(
        client.call('execution_intent_v2_verify', {
          recordBase64Url: validRecord,
          kind: targetCase.kind,
          genesisHex: toHex(genesis.toBytes()),
          workspaceId: 'ws-xcheck',
          targetMachineId: targetCase.targetMachineId,
          scope: targetCase.scope,
          messageId: targetCase.messageId,
          contentDigestHex: toHex(digest),
          ledgerPosition: 7,
          ledgerHeadHex: toHex(badHead),
          signingPublicKeyHex: signingPkHex,
        })
      ).rejects.toThrow();

      const v2Bytes = ok(P.executionIntentBytes(subject));
      const v1DomainPrefix = utf8('lody-e2ee/execution-intent/v1\0');
      const v2Encoding = v2Bytes.subarray(utf8('lody-e2ee/execution-intent/v2\0').length);
      const v1Sig = owner.device(v1DomainPrefix, v2Encoding);
      const v1Record = shared.intent.encodeE2eeIntentRecord({
        kind: targetCase.kind,
        signerDeviceId: owner.deviceId.toBytes(),
        ledgerPosition: 7,
        ledgerHead: ledgerHead.toBytes(),
        signature: v1Sig,
      });
      await expect(
        client.call('execution_intent_v2_verify', {
          recordBase64Url: v1Record,
          kind: targetCase.kind,
          genesisHex: toHex(genesis.toBytes()),
          workspaceId: 'ws-xcheck',
          targetMachineId: targetCase.targetMachineId,
          scope: targetCase.scope,
          messageId: targetCase.messageId,
          contentDigestHex: toHex(digest),
          ledgerPosition: 7,
          ledgerHeadHex: toHex(ledgerHead.toBytes()),
          signingPublicKeyHex: signingPkHex,
        })
      ).rejects.toThrow();
      expect(
        Result.isFailure(P.verifyExecutionIntent(subject, owner.bundle.signingPublicKey, v1Sig))
      ).toBe(true);
    });
  });

  describe('Group 4: machine_sharing_v4 bidirectional parity', () => {
    it('seals and opens MachineSharingV4 + outer content-v1 frames across TS and Rust', async () => {
      const f = envelopeFixture(1);
      let view = f.view();
      const records = f.records();
      const generation = ok(
        P.verifyMachineSharingGeneration({
          ledger: view,
          machineId: 'fixture-machine',
          device: f.phone.publicKey,
          admissionChain: [
            {
              record: records[records.length - 1]!,
              length: records.length,
            },
          ],
        })
      );
      const binding: P.MachineSharingBinding = {
        workspaceId: 'ws-sharing-xcheck',
        genesisHash: toHex(view.genesis.toBytes()),
        machineId: 'fixture-machine',
        ownerMembershipId: toHex(view.inspectState().owner.toBytes()),
        generation: generation.generation,
      };
      const scope = ok(P.machineSharingContentScope(binding, 0));
      const docKey = ok(P.deriveDocumentKey(scope, f.secret));
      const epochKeyHex = toHex(copyEpochKeyBytes(f.secret));

      try {
        const tsPolicy: P.MachineSharingPolicy = {
          ...binding,
          revision: 1,
          previousDigest: null,
          requestId: '41'.repeat(16),
          sharedWithTeam: true,
          projects: ['proj-zeta', 'proj-alpha'],
          sessions: [
            { sessionId: 'sess-team', audience: 'team', level: 'read' },
            { sessionId: 'sess-user', audience: { userId: 'user-9' }, level: 'read' },
          ],
          signer: toHex(f.owner.deviceId.toBytes()),
          issuedAt: 1_760_000_001_000,
        };
        const tsFrame = await Effect.runPromise(
          P.sealMachineSharingPolicy({
            machineGeneration: generation,
            policy: tsPolicy,
            epoch: 0,
            documentKey: docKey,
            signer: f.owner.ledgerSigner,
            ledger: () => Effect.succeed(view),
          })
        );
        const tsDigest = ok(P.machineSharingDigest(tsFrame));
        await Effect.runPromise(
          admitMachineSharingFrame({
            ledger: view,
            binding,
            epoch: 0,
            frame: tsFrame,
            authenticatedDevice: f.owner.publicKey,
            machineGeneration: generation,
          })
        );

        const rustOpened = await client.call<{
          policy: {
            revision: number;
            sharedWithTeam: boolean;
            projects: string[];
            sessions: Array<{ sessionId: string; audience: unknown; level: string }>;
            signer: string;
          };
          outerSignerDeviceIdHex: string;
          digestHex: string;
          resource: string;
        }>('machine_sharing_v4_open', {
          scope: binding,
          frameHex: toHex(tsFrame),
          epochKeyHex,
          expectedSignerDeviceIdHex: tsPolicy.signer,
          signerSigningPublicKeyHex: toHex(f.owner.bundle.signingPublicKey),
          expectedDigestHex: tsDigest,
        });
        expect(rustOpened.digestHex).toBe(tsDigest);
        expect(rustOpened.resource).toBe(scope.resource);
        expect(rustOpened.policy.projects).toEqual(['proj-alpha', 'proj-zeta']);
        expect(rustOpened.policy.sharedWithTeam).toBe(true);
        expect(rustOpened.policy.sessions).toEqual([
          { sessionId: 'sess-team', audience: 'team', level: 'read' },
          { sessionId: 'sess-user', audience: { userId: 'user-9' }, level: 'read' },
        ]);

        const rustSealed = await client.call<{
          frameHex: string;
          digestHex: string;
          resource: string;
          signerDeviceIdHex: string;
        }>('machine_sharing_v4_seal', {
          scope: binding,
          epoch: 0,
          epochKeyHex,
          revision: 2,
          previousDigest: tsDigest,
          sharedWithTeam: false,
          projects: ['proj-alpha'],
          sessions: [{ sessionId: 'sess-team', audience: 'team' }],
          issuedAt: 1_760_000_002_000,
          requestId: '42'.repeat(16),
          signatureSeedHex: toHex(fillBytes(f.owner.seed)),
          encryptionSeedHex: toHex(fillBytes(100)),
          transportSeedHex: toHex(fillBytes(f.owner.seed)),
        });
        expect(rustSealed.resource).toBe(scope.resource);
        expect(rustSealed.signerDeviceIdHex).toBe(tsPolicy.signer);

        const rustFrameBytes = fromHex(rustSealed.frameHex);
        const verifiedTs = await Effect.runPromise(
          P.openMachineSharingPolicy({
            machineGeneration: generation,
            ledger: view,
            binding,
            epoch: 0,
            documentKey: docKey,
            frame: rustFrameBytes,
            expectedHead: { revision: 2, digest: rustSealed.digestHex },
            previous: { revision: 1, digest: tsDigest },
          })
        );
        const inspected = verifiedTs.inspect();
        expect(inspected.revision).toBe(2);
        expect(inspected.sharedWithTeam).toBe(false);
        expect(inspected.projects).toEqual(['proj-alpha']);
        expect(inspected.sessions).toEqual([
          { sessionId: 'sess-team', audience: 'team', level: 'read' },
        ]);

        const badScope = { ...binding, generation: 'ff'.repeat(32) };
        await expect(
          client.call('machine_sharing_v4_open', {
            scope: badScope,
            frameHex: rustSealed.frameHex,
            epochKeyHex,
            expectedSignerDeviceIdHex: tsPolicy.signer,
            signerSigningPublicKeyHex: toHex(f.owner.bundle.signingPublicKey),
          })
        ).rejects.toThrow();
      } finally {
        P.disposeDocumentKey(docKey);
        disposeEpochKey(f.secret);
      }
    });
  });

  describe('Group 5: rpc_secret_v2 (sorbet & machine/agent-config) bidirectional parity', () => {
    it('seals and opens X-Wing v2 envelopes across TS and Rust and rejects context tampering and v1', async () => {
      const sorbetCtx = shared.rpcSecretClient.getMachineAcpAuthorizationCodeSecretContext({
        workspaceId: 'ws-rpc',
        machineId: 'm-rpc',
        authenticationRequestId: 'auth-req-1',
      });
      const agentConfigCtx = JSON.stringify([
        'lody-e2ee-agent-config-operation-v1',
        'ws-rpc',
        'm-rpc',
        'dev-req-1',
        'exch-1',
      ]);

      const rustRecipient = await client.call<{
        seedHex: string;
        publicKey: { type: string; algorithm: string; keyId: string; publicKey: string };
      }>('rpc_secret_v2_keygen', {});
      expect(
        shared.rpcSecretShared.RpcSecretPublicKeyV2Schema.safeParse(rustRecipient.publicKey).success
      ).toBe(true);

      const sorbetSecret = 'oauth-code-synthetic-12345';
      const tsEnvelopeForRust = await shared.rpcSecretClient.encryptRpcSecret(
        rustRecipient.publicKey,
        sorbetSecret,
        sorbetCtx
      );
      const rustOpenedSorbet = await client.call<{ plaintext: string }>('rpc_secret_v2_open', {
        seedHex: rustRecipient.seedHex,
        keyId: rustRecipient.publicKey.keyId,
        envelope: tsEnvelopeForRust,
        contextSpec: {
          kind: 'sorbet_auth_code',
          workspaceId: 'ws-rpc',
          machineId: 'm-rpc',
          authenticationRequestId: 'auth-req-1',
        },
      });
      expect(rustOpenedSorbet.plaintext).toBe(sorbetSecret);

      const largeAgentConfigSecret = JSON.stringify({
        action: 'update',
        apiKey: 'sk-synthetic-' + 'x'.repeat(20_000),
      });
      await expect(
        shared.rpcSecretClient.encryptRpcSecret(
          rustRecipient.publicKey,
          largeAgentConfigSecret,
          agentConfigCtx
        )
      ).rejects.toThrow();

      const rustRecipientLarge = await client.call<{
        seedHex: string;
        publicKey: { type: string; algorithm: string; keyId: string; publicKey: string };
      }>('rpc_secret_v2_keygen', {});
      const largeSealedByTsRaw = ok(
        P.sealXWingSealedBox(
          Buffer.from(rustRecipientLarge.publicKey.publicKey, 'base64url'),
          utf8('lody-machine-rpc-secret/v2\0'),
          utf8(`rpc-secret-envelope-v2\0${rustRecipientLarge.publicKey.keyId}\0${agentConfigCtx}`),
          utf8(largeAgentConfigSecret)
        )
      );
      const largeEnv = {
        type: shared.rpcSecretShared.RPC_SECRET_ENVELOPE_V2_TYPE,
        algorithm: shared.rpcSecretShared.RPC_SECRET_V2_ALGORITHM,
        keyId: rustRecipientLarge.publicKey.keyId,
        sealed: Buffer.from(largeSealedByTsRaw).toString('base64url'),
      };
      const rustOpenedAgentCfg = await client.call<{ plaintext: string; context: string }>(
        'rpc_secret_v2_open',
        {
          seedHex: rustRecipientLarge.seedHex,
          keyId: rustRecipientLarge.publicKey.keyId,
          envelope: largeEnv,
          contextSpec: {
            kind: 'agent_config',
            direction: 'operation',
            workspaceId: 'ws-rpc',
            machineId: 'm-rpc',
            requesterDevice: 'dev-req-1',
            exchangeId: 'exch-1',
          },
          maxSealedChars: 8 * 1024 * 1024,
        }
      );
      expect(rustOpenedAgentCfg.plaintext).toBe(largeAgentConfigSecret);
      expect(rustOpenedAgentCfg.context).toBe(agentConfigCtx);

      const largeBoxKey = ok(P.generateXWingSealedBoxKey());
      const largeKeyId = 'agent-cfg-key-01';
      try {
        const rustSealedLarge = await client.call<{
          envelope: { type: string; algorithm: string; keyId: string; sealed: string };
          context: string;
        }>('rpc_secret_v2_seal', {
          recipientPublicKey: {
            type: shared.rpcSecretShared.RPC_SECRET_PUBLIC_KEY_V2_TYPE,
            algorithm: shared.rpcSecretShared.RPC_SECRET_V2_ALGORITHM,
            keyId: largeKeyId,
            publicKey: Buffer.from(largeBoxKey.publicKey).toString('base64url'),
          },
          plaintext: largeAgentConfigSecret,
          contextSpec: {
            kind: 'agent_config',
            direction: 'outcome',
            workspaceId: 'ws-rpc',
            machineId: 'm-rpc',
            requesterDevice: 'dev-req-1',
            exchangeId: 'exch-1',
          },
          maxSealedChars: 8 * 1024 * 1024,
        });
        const expectedOutcomeCtx = JSON.stringify([
          'lody-e2ee-agent-config-outcome-v1',
          'ws-rpc',
          'm-rpc',
          'dev-req-1',
          'exch-1',
        ]);
        expect(rustSealedLarge.context).toBe(expectedOutcomeCtx);
        const tsOpenedLarge = ok(
          P.openXWingSealedBox(
            largeBoxKey.seed,
            utf8('lody-machine-rpc-secret/v2\0'),
            utf8(`rpc-secret-envelope-v2\0${largeKeyId}\0${expectedOutcomeCtx}`),
            Buffer.from(rustSealedLarge.envelope.sealed, 'base64url')
          )
        );
        expect(new TextDecoder().decode(tsOpenedLarge)).toBe(largeAgentConfigSecret);
      } finally {
        largeBoxKey.seed.fill(0);
      }

      const tsRecipient = await shared.rpcSecretClient.createRpcSecretRecipient(2);
      try {
        const rustSmall = await client.call<{
          envelope: { type: string; algorithm: string; keyId: string; sealed: string };
        }>('rpc_secret_v2_seal', {
          recipientPublicKey: tsRecipient.publicKey,
          plaintext: sorbetSecret,
          context: sorbetCtx,
        });
        expect(
          await tsRecipient.decrypt(
            rustSmall.envelope,
            sorbetCtx,
            shared.rpcSecretShared.RpcSecretEnvelopeV2Schema
          )
        ).toBe(sorbetSecret);
        await expect(tsRecipient.decrypt(rustSmall.envelope, 'tampered-context')).rejects.toThrow();
      } finally {
        tsRecipient.dispose();
      }

      const tsOutcomeRecipient = await shared.rpcSecretClient.createRpcSecretRecipient(2);
      try {
        const rustSorbetSealed = await client.call<{
          envelope: { type: string; algorithm: string; keyId: string; sealed: string };
          context: string;
        }>('rpc_secret_v2_seal', {
          recipientPublicKey: tsOutcomeRecipient.publicKey,
          plaintext: 'sorbet-token-xyz',
          contextSpec: {
            kind: 'automation_response',
            workspaceId: 'ws-rpc',
            machineId: 'm-rpc',
            sessionId: 'sess-rpc',
            requestId: 'req-rpc',
          },
        });
        const expectedAutoCtx = shared.rpcSecretClient.getAutomationResponseSecretContext({
          workspaceId: 'ws-rpc',
          machineId: 'm-rpc',
          sessionId: 'sess-rpc',
          requestId: 'req-rpc',
        });
        expect(rustSorbetSealed.context).toBe(expectedAutoCtx);
        expect(
          await tsOutcomeRecipient.decrypt(
            rustSorbetSealed.envelope,
            expectedAutoCtx,
            shared.rpcSecretShared.RpcSecretEnvelopeV2Schema
          )
        ).toBe('sorbet-token-xyz');
      } finally {
        tsOutcomeRecipient.dispose();
      }

      await expect(
        client.call('rpc_secret_v2_open', {
          seedHex: rustRecipient.seedHex,
          keyId: rustRecipient.publicKey.keyId,
          envelope: tsEnvelopeForRust,
          context: 'wrong-context',
        })
      ).rejects.toThrow();

      const v1Envelope = {
        type: 'rpc-secret-envelope-v1',
        algorithm: 'ECDH-P256-AES-256-GCM',
        keyId: rustRecipient.publicKey.keyId,
        ephemeralPublicKey: { kty: 'EC', crv: 'P-256', x: 'AA', y: 'BB' },
        iv: 'AA',
        ciphertext: 'BB',
      };
      await expect(
        client.call('rpc_secret_v2_open', {
          seedHex: rustRecipient.seedHex,
          keyId: rustRecipient.publicKey.keyId,
          envelope: v1Envelope,
          context: sorbetCtx,
        })
      ).rejects.toThrow();
      expect(shared.rpcSecretShared.RpcSecretEnvelopeV2Schema.safeParse(v1Envelope).success).toBe(
        false
      );

      const v1PublicKey = {
        type: 'rpc-secret-public-key-v1',
        algorithm: 'ECDH-P256-AES-256-GCM',
        keyId: 'abc',
        publicKey: { kty: 'EC', crv: 'P-256', x: 'AA', y: 'BB' },
      };
      await expect(
        client.call('rpc_secret_v2_seal', {
          recipientPublicKey: v1PublicKey,
          plaintext: 'secret',
          context: sorbetCtx,
        })
      ).rejects.toThrow();
      expect(shared.rpcSecretShared.RpcSecretPublicKeyV2Schema.safeParse(v1PublicKey).success).toBe(
        false
      );
    });
  });

  describe('Group 6: 4 MiB chunked encrypted attachments bidirectional parity', () => {
    it('cross-encrypts and decrypts single-chunk and >4 MiB multi-chunk attachments and rejects reordered chunks', async () => {
      const ctx = { workspaceId: 'ws-att', sessionId: 'sess-att' };

      const smallPlaintext = new Uint8Array(1024);
      for (let i = 0; i < smallPlaintext.length; i += 1) smallPlaintext[i] = (i * 17) & 0xff;
      const tsSmallChunks = new Map<string, Uint8Array>();
      const tsSmallUploaded = await shared.attachment.uploadEncryptedAttachment({
        ...ctx,
        kind: 'image',
        fileName: 'thumb.png',
        mimeType: 'image/png',
        sizeBytes: smallPlaintext.length,
        read: async (offset, length) => smallPlaintext.slice(offset, offset + length),
        upload: async (bytes, index) => {
          const id = `ts-img-${index}`;
          tsSmallChunks.set(id, bytes.slice());
          return id;
        },
      });
      const rustSmallOpened = await client.call<{ plaintextBase64: string; sha256Hex: string }>(
        'attachment_open',
        {
          context: ctx,
          manifest: tsSmallUploaded.encryption,
          chunks: tsSmallUploaded.encryption.parts.map((partId, partIndex) => ({
            partIndex,
            partId,
            ciphertextBase64: Buffer.from(tsSmallChunks.get(partId)!).toString('base64'),
          })),
        }
      );
      expect(rustSmallOpened.sha256Hex).toBe(tsSmallUploaded.sha256);
      expect(
        Buffer.from(rustSmallOpened.plaintextBase64, 'base64').equals(Buffer.from(smallPlaintext))
      ).toBe(true);

      const multiLen = shared.attachment.ENCRYPTED_ATTACHMENT_CHUNK_BYTES + 137;
      const multiPlaintext = new Uint8Array(multiLen);
      for (let i = 0; i < multiPlaintext.length; i += 1) multiPlaintext[i] = i % 251;

      const tsMultiChunks = new Map<string, Uint8Array>();
      const tsMultiUploaded = await shared.attachment.uploadEncryptedAttachment({
        ...ctx,
        kind: 'file',
        fileName: 'archive.bin',
        mimeType: 'application/octet-stream',
        sizeBytes: multiLen,
        read: async (offset, length) => multiPlaintext.slice(offset, offset + length),
        upload: async (bytes, index) => {
          const id = `ts-part-${index}`;
          tsMultiChunks.set(id, bytes.slice());
          return id;
        },
      });
      expect(tsMultiUploaded.encryption.parts).toEqual(['ts-part-0', 'ts-part-1']);

      const rustMultiOpened = await client.call<{ plaintextBase64: string; sha256Hex: string }>(
        'attachment_open',
        {
          context: ctx,
          manifest: tsMultiUploaded.encryption,
          chunks: tsMultiUploaded.encryption.parts.map((partId, partIndex) => ({
            partIndex,
            partId,
            ciphertextBase64: Buffer.from(tsMultiChunks.get(partId)!).toString('base64'),
          })),
        }
      );
      expect(rustMultiOpened.sha256Hex).toBe(tsMultiUploaded.sha256);
      expect(
        Buffer.from(rustMultiOpened.plaintextBase64, 'base64').equals(Buffer.from(multiPlaintext))
      ).toBe(true);

      const rustSealedMulti = await client.call<{
        manifest: {
          v: 1;
          key: string;
          resourceId: string;
          kind: 'file';
          sizeBytes: number;
          fileName: string;
          mimeType: string;
          parts: string[];
        };
        sha256Hex: string;
        chunks: Array<{ partIndex: number; partId: string; ciphertextBase64: string }>;
      }>('attachment_seal', {
        context: ctx,
        kind: 'file',
        fileName: 'from-rust.bin',
        mimeType: 'application/octet-stream',
        plaintextBase64: Buffer.from(multiPlaintext).toString('base64'),
      });
      expect(rustSealedMulti.sha256Hex).toBe(
        createHash('sha256').update(multiPlaintext).digest('hex')
      );
      expect(rustSealedMulti.chunks).toHaveLength(2);

      const rustChunkMap = new Map(
        rustSealedMulti.chunks.map((c) => [c.partId, Buffer.from(c.ciphertextBase64, 'base64')])
      );
      const tsReadChunks: Uint8Array[] = [];
      for await (const chunk of shared.attachment.readEncryptedAttachment({
        ...ctx,
        encryption: rustSealedMulti.manifest,
        fetchPart: async (id) => new Response(new Uint8Array(rustChunkMap.get(id)!)),
      })) {
        tsReadChunks.push(chunk);
      }
      const reassembled = concat(tsReadChunks);
      expect(reassembled.length).toBe(multiLen);
      expect(Buffer.from(reassembled).equals(Buffer.from(multiPlaintext))).toBe(true);

      const swappedManifest = {
        ...rustSealedMulti.manifest,
        parts: [...rustSealedMulti.manifest.parts].reverse(),
      };
      await expect(
        client.call('attachment_open', {
          context: ctx,
          manifest: swappedManifest,
          chunks: rustSealedMulti.chunks,
        })
      ).rejects.toThrow();

      await expect(
        client.call('attachment_open', {
          context: ctx,
          manifest: rustSealedMulti.manifest,
          chunks: [
            {
              partIndex: 0,
              partId: 'part-0',
              ciphertextBase64: rustSealedMulti.chunks[1]!.ciphertextBase64,
            },
            {
              partIndex: 1,
              partId: 'part-1',
              ciphertextBase64: rustSealedMulti.chunks[0]!.ciphertextBase64,
            },
          ],
        })
      ).rejects.toThrow();

      const tamperedChunk = Buffer.from(rustSealedMulti.chunks[1]!.ciphertextBase64, 'base64');
      tamperedChunk[0]! ^= 0xff;
      await expect(
        client.call('attachment_open', {
          context: ctx,
          manifest: rustSealedMulti.manifest,
          chunks: [
            rustSealedMulti.chunks[0]!,
            {
              partIndex: 1,
              partId: 'part-1',
              ciphertextBase64: tamperedChunk.toString('base64'),
            },
          ],
        })
      ).rejects.toThrow();

      await expect(
        (async () => {
          for await (const _chunk of shared.attachment.readEncryptedAttachment({
            ...ctx,
            encryption: rustSealedMulti.manifest,
            fetchPart: async (id) => {
              const otherId = id === 'part-0' ? 'part-1' : 'part-0';
              return new Response(new Uint8Array(rustChunkMap.get(otherId)!));
            },
          })) {
          }
        })()
      ).rejects.toThrow();
    }, 30_000);
  });

  describe('Group 7: epoch_envelope_v3 / pairing_v2 / vault_v1 / custody_v2 bidirectional parity', () => {
    it('cross-seals and opens EpochEnvelopeV3 and EpochHistory packets between TS and Rust', async () => {
      const f = envelopeFixture(0);
      try {
        const tsEnvelope = await Effect.runPromise(f.prepare());
        const fSecretHex = toHex(copyEpochKeyBytes(f.secret));
        const commitmentHex = toHex(
          ok(P.commitEpochKey(f.context.genesis, f.context.epoch, f.secret)).toBytes()
        );
        const rustOpened = await client.call<{ epochKeyHex: string; commitmentHex: string }>(
          'epoch_envelope_v3_open',
          {
            genesisHex: toHex(f.context.genesis.toBytes()),
            epoch: f.context.epoch,
            senderDeviceIdHex: toHex(f.context.sender.toBytes()),
            recipientDeviceIdHex: toHex(f.context.recipient.toBytes()),
            senderSigningPkHex: toHex(f.owner.bundle.signingPublicKey),
            recipientXwingSeedHex: hpkeVector.epoch.skR,
            expectedCommitmentHex: commitmentHex,
            frameHex: toHex(tsEnvelope),
          }
        );
        const phoneHandle = ok(createEncryptionHandle(fromHex(hpkeVector.epoch.skR)));
        try {
          const rustSealed = await client.call<{
            frameHex: string;
            commitmentHex: string;
          }>('epoch_envelope_v3_seal', {
            genesisHex: toHex(f.context.genesis.toBytes()),
            epoch: f.context.epoch,
            senderDeviceIdHex: toHex(f.context.sender.toBytes()),
            recipientDeviceIdHex: toHex(f.context.recipient.toBytes()),
            senderSignatureSeedHex: toHex(fillBytes(f.owner.seed)),
            recipientEncryptionPkHex: toHex(f.phone.bundle.encryptionPublicKey),
            epochKeyHex: fSecretHex,
          });
          expect(rustOpened.epochKeyHex).toBe(fSecretHex);
          expect(rustSealed.commitmentHex).toBe(commitmentHex);

          const tsOpened = await Effect.runPromise(
            P.openEpochEnvelope({
              context: f.context,
              pair: phoneHandle.encryption,
              frame: fromHex(rustSealed.frameHex),
              ledger: f.ledger,
            })
          );
          expect(toHex(copyEpochKeyBytes(tsOpened))).toBe(fSecretHex);
          disposeEpochKey(tsOpened);
        } finally {
          await Effect.runPromise(phoneHandle.close);
        }

        const prevKey = ok(makeEpochKey(fillBytes(0x55)));
        const currKey = ok(makeEpochKey(fillBytes(0x66)));
        const prevKeyHex = toHex(copyEpochKeyBytes(prevKey));
        const currKeyHex = toHex(copyEpochKeyBytes(currKey));
        try {
          const tsPacket = ok(
            P.sealHistoryPacket({
              genesis: f.context.genesis,
              epoch: 1,
              currentKey: currKey,
              previousKey: prevKey,
            })
          );
          const rustHistOpen = await client.call<{ previousKeyHex: string }>('epoch_history_open', {
            genesisHex: toHex(f.context.genesis.toBytes()),
            epoch: 1,
            currentKeyHex: currKeyHex,
            packetHex: toHex(tsPacket),
            expectedPreviousCommitmentHex: toHex(
              ok(P.commitEpochKey(f.context.genesis, 0, prevKey)).toBytes()
            ),
          });
          expect(rustHistOpen.previousKeyHex).toBe(prevKeyHex);

          const rustHistSeal = await client.call<{ packetHex: string }>('epoch_history_seal', {
            genesisHex: toHex(f.context.genesis.toBytes()),
            epoch: 2,
            baseEpoch: 0,
            currentKeyHex: currKeyHex,
            previousKeyHex: prevKeyHex,
          });
          const tsHistOpen = ok(
            P.openHistoryPacket({
              genesis: f.context.genesis,
              epoch: 2,
              baseEpoch: 0,
              currentKey: currKey,
              packet: fromHex(rustHistSeal.packetHex),
            })
          );
          expect(toHex(copyEpochKeyBytes(tsHistOpen))).toBe(prevKeyHex);
          disposeEpochKey(tsHistOpen);
        } finally {
          disposeEpochKey(prevKey);
          disposeEpochKey(currKey);
        }
      } finally {
        disposeEpochKey(f.secret);
      }
    });

    it('cross-verifies Pairing v2 string codec, key derivation, request, and approval HMAC tags', async () => {
      const secret = fromHex('00112233445566778899aabbccddeeff');
      const tsStr = ok(P.encodePairingSecret(secret));
      const tsKeys = ok(P.derivePairingKeys(secret));
      const rustDerived = await client.call<{
        pairingString: string;
        formattedString: string;
        qrPayload: string;
        lookupIdHex: string;
        requestKeyHex: string;
        approvalKeyHex: string;
      }>('pairing_v2_derive', {
        secretHex: toHex(secret),
        pairingString: P.pairingQrPayload(P.formatPairingString(tsStr).toLowerCase()),
      });
      expect(rustDerived.pairingString).toBe(tsStr);
      expect(rustDerived.formattedString).toBe(P.formatPairingString(tsStr));
      expect(rustDerived.qrPayload).toBe(P.pairingQrPayload(tsStr));
      expect(rustDerived.lookupIdHex).toBe(toHex(tsKeys.lookupId));
      expect(rustDerived.requestKeyHex).toBe(toHex(tsKeys.requestKey));
      expect(rustDerived.approvalKeyHex).toBe(toHex(tsKeys.approvalKey));

      const tsReq: P.PairingRequest = {
        account: 'acct-xcheck',
        lookupId: tsKeys.lookupId,
        direction: 'requester-shows',
        deviceName: 'MacBook Pro',
        expiresAt: 1_800_000_600_000,
        rows: [
          {
            genesis: fillBytes(0x22),
            possessionEvidence: fillBytes(0x2a, 64),
            credentialHash: fillBytes(0x2b),
          },
          {
            genesis: fillBytes(0x11),
            possessionEvidence: fillBytes(0x1a, 64),
            credentialHash: fillBytes(0x1b),
          },
        ],
      };
      const tsReqBytes = ok(P.encodePairingRequest(tsReq));
      const tsReqDigest = ok(P.pairingRequestDigest(tsReq));
      const tsReqTag = ok(P.pairingRequestTag(tsKeys, tsReq));

      const rustReqVerified = await client.call<{
        account: string;
        requestDigestHex: string;
        rows: Array<{ genesisHex: string }>;
      }>('pairing_v2_request_verify', {
        secretHex: toHex(secret),
        requestBytesHex: toHex(tsReqBytes),
        tagHex: toHex(tsReqTag),
      });
      expect(rustReqVerified.account).toBe('acct-xcheck');
      expect(rustReqVerified.requestDigestHex).toBe(toHex(tsReqDigest));
      expect(rustReqVerified.rows.map((r) => r.genesisHex)).toEqual([
        toHex(fillBytes(0x11)),
        toHex(fillBytes(0x22)),
      ]);

      const rustReqSealed = await client.call<{
        requestBytesHex: string;
        requestDigestHex: string;
        tagHex: string;
      }>('pairing_v2_request_seal', {
        secretHex: toHex(secret),
        account: 'acct-xcheck',
        direction: 'approver-shows',
        deviceName: 'iPhone',
        expiresAt: 1_800_000_700_000,
        rows: [
          {
            genesisHex: toHex(fillBytes(0x44)),
            possessionEvidenceHex: toHex(fillBytes(0x4a, 48)),
            credentialHashHex: toHex(fillBytes(0x4b)),
          },
        ],
      });
      const decodedTsReq = ok(P.decodePairingRequest(fromHex(rustReqSealed.requestBytesHex)));
      expect(
        Result.isSuccess(
          P.verifyPairingRequestTag(tsKeys, decodedTsReq, fromHex(rustReqSealed.tagHex))
        )
      ).toBe(true);

      const tsApproval: P.PairingApproval = {
        requestDigest: tsReqDigest,
        approverDeviceId: fillBytes(0x77),
        rows: [
          { genesis: fillBytes(0x22), admissionRecordHash: fillBytes(0x2c) },
          { genesis: fillBytes(0x11), admissionRecordHash: fillBytes(0x1c) },
        ],
      };
      const tsApprovalBytes = ok(P.encodePairingApproval(tsApproval));
      const tsApprovalTag = ok(P.pairingApprovalTag(tsKeys, tsApproval));
      const rustAppVerified = await client.call<{ requestDigestHex: string }>(
        'pairing_v2_approval_verify',
        {
          secretHex: toHex(secret),
          approvalBytesHex: toHex(tsApprovalBytes),
          tagHex: toHex(tsApprovalTag),
          expectedRequestDigestHex: toHex(tsReqDigest),
        }
      );
      expect(rustAppVerified.requestDigestHex).toBe(toHex(tsReqDigest));

      const rustAppSealed = await client.call<{ approvalBytesHex: string; tagHex: string }>(
        'pairing_v2_approval_seal',
        {
          secretHex: toHex(secret),
          requestDigestHex: rustReqSealed.requestDigestHex,
          approverDeviceIdHex: toHex(fillBytes(0x88)),
          rows: [
            {
              genesisHex: toHex(fillBytes(0x44)),
              admissionRecordHashHex: toHex(fillBytes(0x4d)),
            },
          ],
        }
      );
      const decodedTsApp = ok(P.decodePairingApproval(fromHex(rustAppSealed.approvalBytesHex)));
      expect(
        Result.isSuccess(
          P.verifyPairingApprovalTag(tsKeys, decodedTsApp, fromHex(rustAppSealed.tagHex))
        )
      ).toBe(true);

      const badTag = new Uint8Array(tsApprovalTag);
      badTag[0]! ^= 1;
      await expect(
        client.call('pairing_v2_approval_verify', {
          secretHex: toHex(secret),
          approvalBytesHex: toHex(tsApprovalBytes),
          tagHex: toHex(badTag),
        })
      ).rejects.toThrow();

      P.disposePairingKeys(tsKeys);
    });

    it('cross-seals and opens Recovery Vault v1 password wraps and vault entries', async () => {
      const vaultIdHex = '2a'.repeat(32);
      const masterKey = fillBytes(0x9b);
      const composedPassword = 'caf\u00e9-battery-staple-xcheck';
      const decomposedPassword = 'cafe\u0301-battery-staple-xcheck';

      const pwBytes = normalizeRecoveryPassword(composedPassword);
      const entryId = P.passwordWrapEntryId(vaultIdHex, 0);
      const tsWrapped = await Effect.runPromise(
        encryptPasswordWrap(pwBytes, vaultIdHex, entryId, masterKey, MIN_PASSWORD_KDF)
      );
      const rustPwOpened = await client.call<{ masterKeyHex: string }>('vault_v1_password_open', {
        password: decomposedPassword,
        vaultIdHex,
        entryId: tsWrapped.entryId,
        revision: tsWrapped.revision,
        bodyHex: toHex(tsWrapped.body),
      });
      expect(rustPwOpened.masterKeyHex).toBe(toHex(masterKey));

      const rustPwSealed = await client.call<{
        entryId: string;
        revision: number;
        bodyHex: string;
      }>('vault_v1_password_seal', {
        password: decomposedPassword,
        vaultIdHex,
        generation: 1,
        masterKeyHex: toHex(masterKey),
        mCostKib: MIN_PASSWORD_KDF.m,
        tCost: MIN_PASSWORD_KDF.t,
        pCost: MIN_PASSWORD_KDF.p,
      });
      const tsPwOpened = await Effect.runPromise(
        decryptPasswordWrap(pwBytes, vaultIdHex, {
          entryId: rustPwSealed.entryId,
          revision: rustPwSealed.revision,
          body: fromHex(rustPwSealed.bodyHex),
        })
      );
      expect(Buffer.from(tsPwOpened).equals(Buffer.from(masterKey))).toBe(true);
      await expect(
        client.call('vault_v1_password_open', {
          password: 'wrong-password-1234',
          vaultIdHex,
          entryId: rustPwSealed.entryId,
          revision: rustPwSealed.revision,
          bodyHex: rustPwSealed.bodyHex,
        })
      ).rejects.toThrow();

      const entryPlaintext = utf8('vault-workspace-entry-secret-payload');
      const wsEntryId = '5c'.repeat(32);
      const tsVaultEntry = encryptVault(
        masterKey,
        vaultIdHex,
        { entryId: wsEntryId, revision: 0, previous: null, purpose: 'workspace-entry' },
        entryPlaintext
      );
      const rustEntryOpened = await client.call<{ plaintextHex: string }>('vault_v1_entry_open', {
        secretHex: toHex(masterKey),
        vaultIdHex,
        entryId: tsVaultEntry.entryId,
        revision: tsVaultEntry.revision,
        bodyHex: toHex(tsVaultEntry.body),
        expectedPurpose: 'workspace-entry',
      });
      expect(rustEntryOpened.plaintextHex).toBe(toHex(entryPlaintext));

      const rustVaultEntry = await client.call<{
        entryId: string;
        revision: number;
        bodyHex: string;
      }>('vault_v1_entry_seal', {
        secretHex: toHex(masterKey),
        vaultIdHex,
        entryId: wsEntryId,
        revision: 1,
        previousHex: '00'.repeat(32),
        purpose: 'workspace-entry',
        plaintextHex: toHex(entryPlaintext),
      });
      const tsVaultDecrypted = decryptVault(
        masterKey,
        vaultIdHex,
        {
          entryId: rustVaultEntry.entryId,
          revision: rustVaultEntry.revision,
          body: fromHex(rustVaultEntry.bodyHex),
        },
        'workspace-entry'
      );
      expect(Buffer.from(tsVaultDecrypted).equals(Buffer.from(entryPlaintext))).toBe(true);
      pwBytes.fill(0);
    }, 30_000);

    it('cross-wraps and unwraps Client Custody v1 (all 6 purposes) and Node Custody v2 local-device/v2', async () => {
      const kek = fillBytes(0xe1);
      const binding = {
        accountId: 'acct-custody',
        workspaceId: 'ws-custody',
        genesisHex: '12'.repeat(32),
        deviceIdHex: '34'.repeat(32),
        installationId: '56'.repeat(32),
      };

      for (const purpose of CLIENT_KEY_PURPOSES) {
        const pt = utf8(`client-custody:${purpose}`);
        const aad = parseClientCustodyAad(binding, purpose);
        const nonce = fillBytes(0x71, 12);
        const tsBlob = await sealClientCustodyTs(kek, aad, nonce, pt);

        const rustUnwrapped = await client.call<{ plaintextHex: string; aadHex: string }>(
          'custody_v2_client_unwrap',
          {
            kekHex: toHex(kek),
            binding,
            purpose,
            blobHex: toHex(tsBlob),
          }
        );
        expect(rustUnwrapped.plaintextHex).toBe(toHex(pt));
        expect(rustUnwrapped.aadHex).toBe(toHex(aad));

        const rustWrapped = await client.call<{ blobHex: string; aadHex: string }>(
          'custody_v2_client_wrap',
          {
            kekHex: toHex(kek),
            binding,
            purpose,
            plaintextHex: toHex(pt),
          }
        );
        expect(rustWrapped.aadHex).toBe(toHex(aad));
        const tsUnwrapped = await openClientCustodyTs(kek, aad, fromHex(rustWrapped.blobHex));
        expect(Buffer.from(tsUnwrapped).equals(Buffer.from(pt))).toBe(true);
      }

      const sigSeed = fillBytes(0x13);
      const encSeed = fillBytes(0x14);
      const trSeed = fillBytes(0x15);
      const genesis = fromHex(binding.genesisHex);
      const tsDeviceSet = ok(
        P.deriveDeviceKeySet({
          signatureSeed: sigSeed,
          encryptionSeed: encSeed,
          transportSeed: trSeed,
        })
      );
      const edPkcs8Prefix = fromHex('302e020100300506032b657004220420');
      const nodeBody = concat([edPkcs8Prefix, trSeed, encSeed, sigSeed]);
      const nodeAad = concat([
        utf8('lody-e2ee/local-device/v2\0'),
        genesis,
        tsDeviceSet.deviceId,
        tsDeviceSet.bundle.encryptionPublicKey,
        new Uint8Array([0]),
      ]);
      const tsNodeBlob = sealNodeCustodyTs(kek, nodeAad, fillBytes(0x24, 24), nodeBody);
      const rustNodeOpened = await client.call<{
        deviceIdHex: string;
        transportSeedHex: string;
        encryptionSeedHex: string;
        signatureSeedHex: string;
      }>('custody_v2_node_device_open', {
        kekHex: toHex(kek),
        genesisHex: binding.genesisHex,
        kind: 'personal',
        blobHex: toHex(tsNodeBlob),
      });
      expect(rustNodeOpened.deviceIdHex).toBe(toHex(tsDeviceSet.deviceId));
      expect(rustNodeOpened.transportSeedHex).toBe(toHex(trSeed));
      expect(rustNodeOpened.encryptionSeedHex).toBe(toHex(encSeed));
      expect(rustNodeOpened.signatureSeedHex).toBe(toHex(sigSeed));

      const rustNodeSealed = await client.call<{
        blobHex: string;
        deviceIdHex: string;
        encryptionPublicKeyHex: string;
      }>('custody_v2_node_device_seal', {
        kekHex: toHex(kek),
        genesisHex: binding.genesisHex,
        kind: 'machine',
        transportSeedHex: toHex(trSeed),
        encryptionSeedHex: toHex(encSeed),
        signatureSeedHex: toHex(sigSeed),
      });
      const openedByTs = openNodeCustodyTs(kek, fromHex(rustNodeSealed.blobHex));
      expect(openedByTs.aad[openedByTs.aad.length - 1]).toBe(1);
      expect(Buffer.from(openedByTs.body).equals(Buffer.from(nodeBody))).toBe(true);

      const installedBody = concat([
        utf8('lody-e2ee/local-epoch-key/v1\0'),
        genesis,
        fillBytes(0xaa),
        new Uint8Array([0, 0, 0, 1]),
        fillBytes(0xbb),
        fillBytes(0xcc),
      ]);
      const installedAad = installedBody.slice(0, installedBody.length - 32);
      const tsInstalledBlob = sealNodeCustodyTs(
        kek,
        installedAad,
        fillBytes(0x31, 24),
        installedBody
      );
      const rustInstalled = await client.call<{ aadHex: string; plaintextHex: string }>(
        'custody_v2_node_open',
        {
          kekHex: toHex(kek),
          blobHex: toHex(tsInstalledBlob),
          expectedAadHex: toHex(installedAad),
        }
      );
      expect(rustInstalled.plaintextHex).toBe(toHex(installedBody));
      expect(rustInstalled.aadHex).toBe(toHex(installedAad));

      await expect(
        client.call('custody_v2_node_open', {
          kekHex: toHex(kek),
          blobHex: toHex(tsInstalledBlob),
          expectedAadHex: toHex(fillBytes(0x99, 16)),
        })
      ).rejects.toThrow();
    });
  });
});
