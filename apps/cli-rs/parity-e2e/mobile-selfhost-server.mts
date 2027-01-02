import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  X509Certificate,
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  MACHINE_PAIRING_TOKEN_PREFIX,
  MACHINE_PAIRING_TTL_MS,
  type MachinePairingView,
} from '../../../packages/shared/src/machine-pairing.ts';
import { streamsSnapshotCodec } from '../../../packages/shared/src/streams-snapshot-codec.ts';
import type {
  E2eeAccountPairingApproval,
  E2eeAccountPairingReplies,
  E2eeAccountPairingRequests,
  E2eeAccountPairingSummary,
  E2eeAppendRecordRequest,
  E2eeJoinRequests,
  E2eeJoinSession,
  E2eeMailboxPutReceipt,
  E2eeMemberOffer,
  E2eeMemberRequest,
  E2eeMemberRequests,
  E2eeWorkspaceHistoryRequest,
  RecoveryVaultCiphertextDto,
  RecoveryVaultDeleteRequest,
  RecoveryVaultIndexCasRequest,
  RecoveryVaultIndexReadRequest,
  RecoveryVaultPutRequest,
  RecoveryVaultReadRequest,
} from '../../../packages/cloud-api/src/index.ts';
import {
  Bytes,
  accountIdFromUserId,
  accountUserId,
  decodeMemberEvidence,
  decodeRecord,
  envelopeRouting,
  signGenesisRecord,
} from '../../../packages/e2ee-core/src/protocol/index.ts';
import { makeNodeE2eeCustody } from '../../../packages/e2ee-core/src/adapters/node-custody/index.ts';
import { ciphertextDigest } from '../../../packages/e2ee-core/src/internal/recovery/ciphertext.ts';
import { decodeRecoveryVaultCiphertext } from '../../../packages/e2ee-core/src/host/recovery-vault.ts';
import { Effect, Result } from '../../cli/node_modules/effect/dist/index.js';
import { startDevServer } from '../../cli/node_modules/@loro-dev/sqlite-riverrun/dist/index.mjs';
import {
  createIsolatedE2eeSandbox,
  repoRoot,
  resolveRustDevBinary,
  seedCliAccount,
} from './e2ee-e2e-lib.mts';
import { startFakeE2eeCloud } from './fake-e2ee-cloud.mts';
import { handleTodayAssetPlaintext, parseTodayAssetRoute } from './today-asset-routes.mts';
import {
  Flock,
  LoroDoc,
  createGitFixtureRepo,
  startDaemon,
  waitUntil,
  type DaemonHandle,
} from './harness.mts';

const DEFAULT_PORT = 18443;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_EMAIL = 'e2e@lody.local';
const CERT_MIN_REMAINING_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const streamsLoro = await import(
  join(repoRoot, 'apps/cli/node_modules/@loro-dev/streams-crdt/dist/loro.js')
);
const streamsFlock = await import(
  join(repoRoot, 'apps/cli/node_modules/@loro-dev/streams-crdt/dist/flock.js')
);

const sha256Hex = (data: Uint8Array | string): string =>
  createHash('sha256').update(data).digest('hex');

const CROCKFORD_BASE32 = '0123456789abcdefghjkmnpqrstvwxyz';
function randomCrockfordId(length = 32): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += CROCKFORD_BASE32[bytes[i]! & 31]!;
  }
  return out;
}

function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  return `${local[0]}***@${domain}`;
}

const base64Url = (input: Buffer | string): string =>
  (Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8')).toString('base64url');

function cleanEnvForSubprocess(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (/^(?:http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy)$/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

export interface DevTlsCertBundle {
  caCertPath: string;
  certPath: string;
  keyPath: string;
  method: 'cached' | 'mkcert' | 'openssl';
}

function commandExists(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function isCertBundleValid(
  caCertPath: string,
  certPath: string,
  keyPath: string,
  extraHost?: string
): boolean {
  if (!existsSync(caCertPath) || !existsSync(certPath) || !existsSync(keyPath)) {
    return false;
  }
  try {
    const caPem = readFileSync(caCertPath, 'utf8');
    const leafPem = readFileSync(certPath, 'utf8');
    const keyPem = readFileSync(keyPath, 'utf8');
    if (!keyPem.includes('PRIVATE KEY')) return false;
    const ca = new X509Certificate(caPem);
    const leaf = new X509Certificate(leafPem);
    const minExpiry = Date.now() + CERT_MIN_REMAINING_MS;
    if (ca.validToDate.getTime() <= minExpiry || leaf.validToDate.getTime() <= minExpiry) {
      return false;
    }
    if (!leaf.verify(ca.publicKey)) {
      return false;
    }
    const san = leaf.subjectAltName ?? '';
    if (!san.includes('IP Address:127.0.0.1') || !san.includes('DNS:localhost')) {
      return false;
    }
    if (extraHost && extraHost !== '127.0.0.1' && extraHost !== 'localhost') {
      const expected = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(extraHost)
        ? `IP Address:${extraHost}`
        : `DNS:${extraHost}`;
      if (!san.includes(expected)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve or generate a cached localhost CA + leaf TLS certificate bundle.
 * Cache hits verify in <5ms with zero subprocesses.
 */
export function ensureDevTlsCerts(certDir: string, host = DEFAULT_HOST): DevTlsCertBundle {
  const dir = resolve(certDir);
  mkdirSync(dir, { recursive: true });
  const caCertPath = join(dir, 'ca-cert.pem');
  const caKeyPath = join(dir, 'ca-key.pem');
  const certPath = join(dir, 'server-cert.pem');
  const keyPath = join(dir, 'server-key.pem');

  if (isCertBundleValid(caCertPath, certPath, keyPath, host)) {
    return { caCertPath, certPath, keyPath, method: 'cached' };
  }

  const hosts = ['127.0.0.1', 'localhost'];
  if (host && !hosts.includes(host)) hosts.push(host);

  if (commandExists('mkcert')) {
    try {
      const env = cleanEnvForSubprocess();
      const caroot = execFileSync('mkcert', ['-CAROOT'], { encoding: 'utf8', env }).trim();
      execFileSync('mkcert', ['-cert-file', certPath, '-key-file', keyPath, ...hosts], {
        stdio: 'pipe',
        env,
      });
      const mkcertCa = join(caroot, 'rootCA.pem');
      if (existsSync(mkcertCa)) {
        copyFileSync(mkcertCa, caCertPath);
        if (isCertBundleValid(caCertPath, certPath, keyPath, host)) {
          return { caCertPath, certPath, keyPath, method: 'mkcert' };
        }
      }
    } catch {}
  }

  if (!commandExists('openssl')) {
    throw new Error('Neither mkcert nor openssl is available on PATH to generate local TLS certs');
  }

  const workDir = mkdtempSync(join(dir, '.gen-'));
  try {
    const tmpCaKey = join(workDir, 'ca-key.pem');
    const tmpCaCert = join(workDir, 'ca-cert.pem');
    const tmpLeafKey = join(workDir, 'server-key.pem');
    const tmpCsr = join(workDir, 'server.csr');
    const tmpLeafCert = join(workDir, 'server-cert.pem');
    const extPath = join(workDir, 'ext.cnf');
    const sanEntries = hosts.map((entry) =>
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(entry) ? `IP:${entry}` : `DNS:${entry}`
    );

    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-new',
        '-nodes',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-keyout',
        tmpCaKey,
        '-out',
        tmpCaCert,
        '-days',
        '3650',
        '-subj',
        '/CN=Lody Mobile Selfhost Local CA',
        '-addext',
        'basicConstraints=critical,CA:TRUE',
        '-addext',
        'keyUsage=critical,keyCertSign,cRLSign',
      ],
      { stdio: 'pipe' }
    );

    execFileSync(
      'openssl',
      [
        'req',
        '-new',
        '-nodes',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-keyout',
        tmpLeafKey,
        '-out',
        tmpCsr,
        '-subj',
        '/CN=127.0.0.1',
      ],
      { stdio: 'pipe' }
    );

    writeFileSync(
      extPath,
      [
        'basicConstraints = CA:FALSE',
        'keyUsage = critical, digitalSignature, keyEncipherment',
        'extendedKeyUsage = serverAuth',
        `subjectAltName = ${sanEntries.join(',')}`,
      ].join('\n') + '\n',
      'utf8'
    );

    execFileSync(
      'openssl',
      [
        'x509',
        '-req',
        '-in',
        tmpCsr,
        '-CA',
        tmpCaCert,
        '-CAkey',
        tmpCaKey,
        '-CAcreateserial',
        '-out',
        tmpLeafCert,
        '-days',
        '365',
        '-sha256',
        '-extfile',
        extPath,
      ],
      { stdio: 'pipe' }
    );

    copyFileSync(tmpCaKey, caKeyPath);
    copyFileSync(tmpCaCert, caCertPath);
    copyFileSync(tmpLeafKey, keyPath);
    copyFileSync(tmpLeafCert, certPath);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  assert.ok(
    isCertBundleValid(caCertPath, certPath, keyPath, host),
    'Generated OpenSSL cert bundle failed validation'
  );
  return { caCertPath, certPath, keyPath, method: 'openssl' };
}

async function resolveRustBinaryOrBuild(
  name: 'lody' | 'lody-scripted-acp',
  override: string | undefined,
  buildIfMissing: boolean,
  signal?: AbortSignal
): Promise<string> {
  if (override) {
    const p = resolve(override);
    if (!existsSync(p)) {
      throw new Error(`Explicit ${name} binary does not exist: ${p}`);
    }
    return p;
  }

  // A binary already under target/ may have been built without the features this server needs
  // (`cargo test` leaves a `lody` without `connected`), so when building is allowed, build it:
  // cargo does nothing if it is up to date.
  if (buildIfMissing) {
    return await resolveRustDevBinary(name, undefined, signal);
  }

  const candidates = [
    join(repoRoot, 'apps/cli-rs/target/e2ee-local/debug', name),
    join(repoRoot, 'apps/cli-rs/target/debug', name),
    join(repoRoot, 'apps/cli-rs/target/release', name),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  if (!buildIfMissing) {
    throw new Error(
      `Missing Rust binary '${name}' (checked: ${candidates.join(', ')}). Pass --build or build via:\n` +
        `CARGO_TARGET_DIR=apps/cli-rs/target/e2ee-local cargo build --offline --locked --manifest-path apps/cli-rs/Cargo.toml -p lody --features connected,dev-custody -p lody-scripted-acp`
    );
  }

  return await resolveRustDevBinary(name, undefined, signal);
}

type StoredUser = {
  id: string;
  email: string;
  password: string;
  name: string;
  emailVerified: boolean;
  image: string | null;
  createdAt: string;
  updatedAt: string;
};

type StoredSession = {
  id: string;
  userId: string;
  token: string;
  activeOrganizationId: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
};

type StoredOrg = {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  contentMode: 'plaintext' | 'e2ee';
  contentModeVersion: number;
  genesisHash?: string;
  cryptoOrgId?: string;
  members: Array<{
    id: string;
    organizationId: string;
    userId: string;
    role: 'owner' | 'admin' | 'member' | 'guest';
    createdAt: string;
    user: { id: string; name: string; email: string; image: string | null };
  }>;
};

type StoredImage = {
  imageId: string;
  storageId: string;
  workspaceId: string;
  sessionId: string;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  uploadedAt: number;
  bytes: Buffer;
};

type StoredFile = {
  fileId: string;
  storageId: string;
  workspaceId: string;
  sessionId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  textPreview: boolean;
  uploadedAt: number;
  bytes: Buffer;
};

type StoredMultipartUpload = {
  uploadId: string;
  fileId: string;
  workspaceId: string;
  sessionId: string;
  fileName: string;
  mimeType: string;
  sha256: string;
  sizeBytes: number;
  textPreview: boolean;
  parts: Map<number, Buffer>;
};

type StoredPairing = {
  requestId: string;
  userId: string;
  status: 'pending' | 'approved' | 'declined' | 'expired';
  deviceName: string;
  approximateLocation: string | null;
  requestedAt: number;
  expiresAt: number;
  lookupId: string;
  requestHex: string;
  requestTagHex: string;
  workspaces: E2eeAccountPairingRequests['submit']['workspaces'];
  approvals: NonNullable<E2eeAccountPairingReplies['claim']>['approvals'];
};

type StoredVault = {
  entries: Map<string, RecoveryVaultCiphertextDto>;
  index: { revision: number; digest: string; dto: RecoveryVaultCiphertextDto } | null;
};

type StoredOrgInvitation = {
  id: string;
  organizationId: string;
  email: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  status: 'pending' | 'accepted' | 'rejected' | 'canceled';
  inviterId: string;
  inviterEmail: string;
  expiresAt: number;
  createdAt: string;
};

type StoredDeviceCode = {
  deviceCode: string;
  userCode: string;
  clientId: string;
  expiresAt: number;
  status: 'pending' | 'approved' | 'denied';
  userId: string | null;
  cliToken: string | null;
};

type StoredJoinMailbox = E2eeJoinSession & {
  publisher: string | null;
  invitationHex: string | null;
};

type StoredMemberInvitation = {
  workspaceId: string;
  offer: E2eeMemberOffer;
  email?: string;
  inviterUserId: string;
  revoked: boolean;
  createdAt: number;
};

type StoredMemberRequest = {
  dto: E2eeMemberRequest;
  token: string;
  credentialHash: string;
  applicantName: string;
  applicantEmail: string;
};

export interface MobileSelfhostServerOptions {
  port?: number;
  publicUrl?: string;
  host?: string;
  httpOnly?: boolean;
  splitOrigins?: boolean;
  splitStreams?: boolean;
  iosWebView?: boolean;
  iosPeerPort?: number;
  certDir?: string;
  readyFile?: string;
  rustBin?: string;
  /** Optional daemon runtime target when `startDaemon` is true (defaults to `'rust'`). */
  daemonTarget?: 'rust' | 'node';
  /** Explicit Node CLI entry when `daemonTarget === 'node'`. */
  daemonNodeEntry?: string;
  scriptedAcpBin?: string;
  buildIfMissing?: boolean;
  startDaemon?: boolean;
  enableDaemonStreamsWs?: boolean;
  enableCodeCollabWrites?: boolean;
  seedE2ee?: boolean;
  seedRateLimitProvider?: boolean;
  /** Optional managed GitHub operation-token stub for E2E tests of `github:getOperationAccessTokenByRepoNameForCli`. */
  githubOperationAccessToken?: (args: Record<string, unknown>) => unknown;
  /** Optional callback invoked when `github:associatePullRequestForCli` is called. */
  onGithubAssociatePullRequest?: (args: Record<string, unknown>) => void;
  /** Strip Set-Cookie on auth responses and emit only Set-Better-Auth-Cookie (crossDomain mirror). */
  mirrorCrossDomainCookiesOnly?: boolean;
  email?: string;
  password?: string;
  signal?: AbortSignal;
}

export interface MobileSelfhostReadyInfo {
  ready: true;
  convexUrl: string;
  siteUrl: string;
  workerUrl: string;
  streamsUrl?: string;
  iosPeerPort?: number;
  httpsOrigin: string;
  wsOrigin: string;
  caCertPath: string | null;
  testAccount: {
    email: string;
    password: string;
    userId: string;
  };
  workspaceId: string;
  workspaceSlug: string;
  e2eeWorkspaceId: string;
  machineId: string;
  machineName: string | null;
  localProjectId: string | null;
  agentConfigId: string;
  rateLimitAgentConfigId?: string;
  agentType: string;
  daemonPid: number | null;
  /** Local control endpoint of the plaintext-workspace Rust daemon (MCP via `/mcp-control`). */
  daemonControl: { controlSocketPath: string; token: string; workdir: string } | null;
}

export interface MobileSelfhostServer {
  readonly readyInfo: MobileSelfhostReadyInfo;
  readonly httpsOrigin: string;
  readonly wsOrigin: string;
  readonly internalHttpOrigin: string;
  readonly riverrunOrigin: string;
  readonly caCertPath: string | null;
  readonly cliToken: string;
  readonly projectDir: string;
  readonly acpEventLogPath: string;
  readonly dataDir: string;
  reset: (hard?: boolean) => Promise<{ ok: true; hard: boolean; resetMs: number }>;
  getState: () => Promise<Record<string, unknown>>;
  stopDaemon?: () => Promise<void>;
  restartDaemon?: () => Promise<number>;
  close: () => Promise<void>;
}

const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/**
 * Electron main's Better Auth requests carry `Origin: lody:/`, which Chromium sends as
 * the opaque origin `null` and then enforces CORS on the response.
 */
function isAllowedOrigin(origin: string): boolean {
  return /^(?:null|capacitor:\/\/localhost|lody:\/\/\S*|https?:\/\/(?:127\.0\.0\.1|(?:[a-z0-9-]+\.)*localhost)(?::\d+)?)$/i.test(
    origin
  );
}

function isTrustedAuthOrigin(origin: string | undefined): boolean {
  const trimmed = origin?.trim();
  if (!trimmed || trimmed === 'null') return false;
  return /^(?:capacitor:\/\/localhost|(?:lody|ai\.lody\.(?:stable|nightly)):\/(?:\S*)?|https?:\/\/(?:127\.0\.0\.1|(?:[a-z0-9-]+\.)*localhost)(?::\d+)?)$/i.test(
    trimmed
  );
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse, iosStreams: boolean): void {
  const origin = req.headers.origin?.trim();
  res.setHeader('Vary', 'Origin');
  // The bundled WKWebView loads local HTML with https://lody.ai as its base.
  // Only opt-in loopback Streams requests use that origin, without cookies.
  const webView =
    iosStreams &&
    origin === 'https://lody.ai' &&
    URL.parse(req.url ?? '/', 'https://127.0.0.1')?.pathname.startsWith('/ds/');
  if (!origin || (!webView && !isAllowedOrigin(origin))) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  if (!webView) res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    [
      'Authorization',
      ...(webView ? ['X-Loro-Client', 'X-Loro-Context'] : []),
      'Content-Type',
      'Accept',
      'Cookie',
      'Better-Auth-Cookie',
      'X-Session-Id',
      'X-File-Name',
      'X-File-Mime-Type',
      'X-File-Sha256',
      'X-File-Size-Bytes',
      'X-File-Text-Preview',
      'X-File-Id',
      'X-File-Part-Size-Bytes',
      'X-Lody-E2ee-Credential',
      'X-Lody-Cli-Token',
      'Stream-Seq',
      'Producer-Id',
      'Producer-Epoch',
      'Producer-Seq',
      'If-None-Match',
      'Stream-TTL',
      'User-Agent',
      'X-Skip-Oauth-Proxy',
    ].join(', ')
  );
  res.setHeader(
    'Access-Control-Expose-Headers',
    [
      'Set-Better-Auth-Cookie',
      'Stream-Next-Offset',
      'Stream-Prev-Offset',
      'Stream-End-Offset',
      'Stream-At-Start',
      'Stream-At-Retained-Start',
      'Stream-Up-To-Date',
      'Stream-Server-Time-Ms',
      'Stream-SSE-Data-Encoding',
      'Stream-Content-Offset',
      'Stream-Snapshot-Offset',
      'Content-Encoding',
      'Content-Length',
    ].join(', ')
  );
}

const ELECTRON_AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const ELECTRON_AUTH_CODES_MAX = 128;
const ELECTRON_AUTH_MAX_BODY_BYTES = 16 * 1024;
const ELECTRON_PKCE_FIELD_MAX_BYTES = 512;
const ELECTRON_BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

type StoredElectronAuthCode = {
  code: string;
  userId: string;
  state: string;
  codeChallenge: string;
  expiresAt: number;
  channel: 'stable' | 'nightly' | null;
};

type ElectronLoginParams = {
  clientId: 'electron';
  state: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  channel: 'stable' | 'nightly' | null;
};

function resolveElectronCallbackProtocol(channel: 'stable' | 'nightly' | null): string {
  if (channel === 'nightly') return 'ai.lody.nightly';
  if (channel === 'stable') return 'ai.lody.stable';
  return 'lody';
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function validateElectronLoginParams(
  read: (key: string) => string | null
): ElectronLoginParams | null {
  const clientId = read('client_id');
  const state = read('state');
  const codeChallenge = read('code_challenge');
  const method = read('code_challenge_method');
  const rawChannel = read('desktop_channel');
  if (clientId !== 'electron' || method !== 'S256') return null;
  if (
    !state ||
    Buffer.byteLength(state, 'utf8') > ELECTRON_PKCE_FIELD_MAX_BYTES ||
    !ELECTRON_BASE64URL_RE.test(state)
  ) {
    return null;
  }
  if (
    !codeChallenge ||
    Buffer.byteLength(codeChallenge, 'utf8') > ELECTRON_PKCE_FIELD_MAX_BYTES ||
    !ELECTRON_BASE64URL_RE.test(codeChallenge)
  ) {
    return null;
  }
  let channel: 'stable' | 'nightly' | null = null;
  if (rawChannel !== null && rawChannel !== '') {
    if (rawChannel === 'stable' || rawChannel === 'nightly') {
      channel = rawChannel;
    } else {
      return null;
    }
  }
  return { clientId: 'electron', state, codeChallenge, codeChallengeMethod: 'S256', channel };
}

async function readBoundedRequestBody(
  req: IncomingMessage,
  maxBytes: number
): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      return null;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy':
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(body);
}

function renderElectronLoginHtml(params: ElectronLoginParams, errorMessage?: string): string {
  const channelInput = params.channel
    ? `<input type="hidden" name="desktop_channel" value="${escapeHtml(params.channel)}" />`
    : '';
  const errorHtml = errorMessage
    ? `<p role="alert" data-testid="login-error">${escapeHtml(errorMessage)}</p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Lody Self-Host Sign In</title></head>
<body>
  <h1>Sign in to continue to Lody</h1>
  ${errorHtml}
  <form method="POST" action="/login" autocomplete="off">
    <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
    <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
    <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
    <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
    ${channelInput}
    <label>Email <input type="email" name="email" required /></label>
    <label>Password <input type="password" name="password" required /></label>
    <button type="submit">Sign in</button>
  </form>
</body>
</html>`;
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

function parseCookies(req: IncomingMessage): Map<string, string> {
  const result = new Map<string, string>();
  const sources = [req.headers.cookie, req.headers['better-auth-cookie']];
  for (const raw of sources) {
    if (typeof raw !== 'string') continue;
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const name = part.slice(0, idx).trim();
      let val = part.slice(idx + 1).trim();
      try {
        val = decodeURIComponent(val);
      } catch {}
      if (name) result.set(name, val);
    }
  }
  return result;
}

function decodeHeaderUtf8(val: string | string[] | undefined): string | null {
  if (typeof val !== 'string' || !val.trim()) return null;
  try {
    return decodeURIComponent(val.trim());
  } catch {
    return val.trim();
  }
}

export async function startMobileSelfhostServer(
  options: MobileSelfhostServerOptions = {}
): Promise<MobileSelfhostServer> {
  const host = options.host ?? DEFAULT_HOST;
  const envPort = process.env.PORT?.trim() ?? '';
  const requestedPort =
    options.port ??
    (/^\d+$/.test(envPort) && Number(envPort) <= 65535 ? Number(envPort) : DEFAULT_PORT);
  const publicUrl = options.publicUrl ?? process.env.PORTLESS_URL?.trim();
  const advertised = publicUrl ? new URL(publicUrl) : null;
  if (
    advertised &&
    (!/^https?:$/.test(advertised.protocol) ||
      advertised.username ||
      advertised.password ||
      !/^\/+$/u.test(advertised.pathname) ||
      advertised.search ||
      advertised.hash)
  ) {
    throw new Error('Expected an HTTP(S) origin for --public-url or PORTLESS_URL');
  }
  const httpOnly = options.httpOnly ?? false;
  if (options.splitStreams && !options.splitOrigins) {
    throw new Error('--split-streams requires --split-origins');
  }
  if (options.splitOrigins && (httpOnly || advertised || host !== DEFAULT_HOST)) {
    throw new Error('--split-origins requires direct HTTPS on 127.0.0.1');
  }
  if (options.iosWebView && (httpOnly || advertised || host !== DEFAULT_HOST)) {
    throw new Error('--ios-webview requires direct HTTPS on 127.0.0.1');
  }
  const { iosPeerPort } = options;
  if (
    iosPeerPort !== undefined &&
    (!options.iosWebView ||
      options.splitOrigins ||
      !Number.isInteger(iosPeerPort) ||
      iosPeerPort < 1024 ||
      iosPeerPort > 65535 ||
      iosPeerPort === options.port)
  ) {
    throw new Error(
      '--ios-peer-port requires --ios-webview and a separate unprivileged port on a single origin'
    );
  }
  const peerHost = iosPeerPort ? '127.0.0.1:' + iosPeerPort : undefined;
  const peerOrigin = peerHost && 'https://' + peerHost;
  const portlessCa =
    httpOnly && advertised
      ? resolve(process.env.PORTLESS_CA_CERT || join(homedir(), '.portless', 'ca.pem'))
      : null;
  const certDir = options.certDir ?? join(homedir(), '.lody-dev-certs');
  const shouldStartDaemon = options.startDaemon ?? true;
  const buildIfMissing = options.buildIfMissing ?? false;

  const tlsBundle = httpOnly ? null : ensureDevTlsCerts(certDir, host);
  const sandbox = createIsolatedE2eeSandbox();

  const cleanupStack: Array<() => Promise<unknown>> = [];
  const registerCleanup = (fn: () => Promise<unknown>) => {
    cleanupStack.push(fn);
  };

  try {
    const userId = 'j63w8m5s0vf2p4hk91rzaytd7c6nq3gx';
    const email = options.email ?? DEFAULT_EMAIL;
    const password = options.password ?? `lody-e2e-${randomBytes(8).toString('hex')}`;
    const workspaceId = `ws-selfhost-${sandbox.runId.slice(0, 8)}`;
    const workspaceSlug = 'local-selfhost';
    const e2eeWorkspaceId = `ws-e2ee-${sandbox.runId.slice(0, 8)}`;
    const e2eeWorkspaceSlug = 'local-selfhost-e2ee';
    const machineId = randomUUID();
    const cliToken = `lody_cli_${randomBytes(24).toString('hex')}`;
    const jwtSecret = randomBytes(32);
    const enableWrites = options.enableCodeCollabWrites === true;
    const enableNativeReads = enableWrites || process.env.LODY_SELFHOST_NATIVE_READS === '1';
    const readStats = { directory: 0, issued: 0, verified: 0 };
    let verifiedWrites = 0;
    let readContext: unknown;
    let readGrant:
      | {
          token: string;
          callerDeviceId: string;
          authGeneration: string;
          popPublicKey: string;
          root: Buffer;
          expiresAt: number;
        }
      | undefined;
    const agentConfigId = 'cfg-scripted-acp';
    const rateLimitAgentConfigId = options.seedRateLimitProvider ? 'cfg-scripted-quota' : undefined;
    const agentType = 'scripted-acp';
    const projectDir = createGitFixtureRepo(sandbox.root);
    if (enableNativeReads)
      writeFileSync(join(projectDir, 'README.md'), '# Mobile reading fixture\n');
    const acpEventLogPath = join(sandbox.root, 'scripted-acp.events.jsonl');

    const recentErrors: Array<{ at: string; route: string; message: string }> = [];
    const recordError = (route: string, err: unknown) => {
      recentErrors.push({
        at: new Date().toISOString(),
        route,
        message: err instanceof Error ? err.message : String(err),
      });
      if (recentErrors.length > 50) recentErrors.shift();
    };

    const riverrun = await startDevServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: sandbox.riverrunSqlitePath,
      dataDir: join(sandbox.root, 'riverrun'),
      protocol: 'http1',
    });
    registerCleanup(riverrun.close);

    for (const bucketName of ['lody', 'lody-ec']) {
      const bucketResp = await fetch(`${riverrun.baseUrl}/ds/${bucketName}`, {
        method: 'PUT',
        signal: AbortSignal.timeout(3000),
      });
      assert.ok(
        bucketResp.ok || bucketResp.status === 409,
        `Riverrun bucket /ds/${bucketName} setup returned ${bucketResp.status}`
      );
      await bucketResp.arrayBuffer();
    }

    const authUsers = new Map<string, StoredUser>();
    const authUsersByEmail = new Map<string, StoredUser>();
    const authSessions = new Map<string, StoredSession>();
    const electronAuthCodes = new Map<string, StoredElectronAuthCode>();
    const issueAuthSession = (user: StoredUser, res: ServerResponse) => {
      const token = `ba_tok_${randomBytes(24).toString('hex')}`;
      const nowIso = new Date().toISOString();
      const userOrgs = getUserOrganizations(user.id);
      const session: StoredSession = {
        id: `ba_sess_${randomUUID()}`,
        userId: user.id,
        token,
        activeOrganizationId: userOrgs[0]?.id ?? null,
        expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      authSessions.set(token, session);
      const cookieVal = `better-auth.session_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
      if (!options.mirrorCrossDomainCookiesOnly) {
        res.setHeader('Set-Cookie', cookieVal);
      }
      res.setHeader('Set-Better-Auth-Cookie', cookieVal);
      const { password: _, ...safeUser } = user;
      return { token, session, safeUser };
    };
    const organizations = new Map<string, StoredOrg>();
    const billingOverrides = new Map<
      string,
      { planTier?: 'free' | 'plus' | 'enterprise'; checkoutPending?: boolean; valid?: boolean }
    >();
    const cliTokens = new Map<string, { userId: string }>([[cliToken, { userId }]]);
    const automationControlTokens = new Map<
      string,
      { intent: Record<string, unknown>; requesterUserId: string; expiresAt: number }
    >();
    const cliApiKeysById = new Map<string, { apiKey: string; userId: string }>();
    const orgInvitations = new Map<string, StoredOrgInvitation>();
    const deviceCodes = new Map<string, StoredDeviceCode>();
    const securityEventsByAccount = new Map<
      string,
      Array<{ id: string; kind: string; occurredAt: number }>
    >();
    const e2eeJoinMailboxes = new Map<string, StoredJoinMailbox>();
    const e2eeMemberInvitations = new Map<string, StoredMemberInvitation>();
    const e2eeMemberRequests = new Map<string, StoredMemberRequest>();
    let securityEventSeq = 0;
    const recordSecurityEvent = (accountId: string, kind: string, occurredAt = Date.now()) => {
      let list = securityEventsByAccount.get(accountId);
      if (!list) {
        list = [];
        securityEventsByAccount.set(accountId, list);
      }
      securityEventSeq += 1;
      list.push({ id: `sec-evt-${securityEventSeq}`, kind, occurredAt });
    };
    const visibleMachines = new Map<
      string,
      Map<
        string,
        { machineId: string; ownerUserId: string; sharedWithTeam: boolean; updatedAt: number }
      >
    >();
    const visibleProjects = new Map<
      string,
      Map<
        string,
        {
          machineId: string;
          localProjectId: string;
          ownerUserId: string;
          sharedWithTeam: boolean;
          updatedAt: number;
        }
      >
    >();
    const sessionAccessByWs = new Map<
      string,
      Map<
        string,
        {
          readSharedSessionIds: Set<string>;
          memberReadSharedSessions: Array<{ sessionId: string; userId: string }>;
        }
      >
    >();
    const images = new Map<string, StoredImage>();
    const files = new Map<string, StoredFile>();
    const multipartUploads = new Map<string, StoredMultipartUpload>();
    const accountPairings = new Map<string, StoredPairing>();
    const accountPairingPublishLocks = new Map<string, Promise<unknown>>();
    const withAccountPairingPublishLock = async <T,>(
      lookupId: string,
      fn: () => Promise<T>
    ): Promise<T> => {
      const prev = accountPairingPublishLocks.get(lookupId) ?? Promise.resolve();
      let release: () => void = () => {};
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      const chained = prev.then(() => next);
      accountPairingPublishLocks.set(lookupId, chained);
      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (accountPairingPublishLocks.get(lookupId) === chained) {
          accountPairingPublishLocks.delete(lookupId);
        }
      }
    };
    const existingDeliveredWorkspaces = (approval: E2eeAccountPairingApproval): string[] =>
      approval.invitations
        .filter((inv) => Boolean(inv.mailboxPreview))
        .map((inv) => inv.workspaceId);
    const isSameAccountPairingPublish = (
      approval: E2eeAccountPairingApproval,
      payload: E2eeAccountPairingRequests['publish'],
      incoming: E2eeAccountPairingRequests['publish']['invitations']
    ): boolean => {
      if (
        approval.approvalHex !== payload.approvalHex ||
        approval.approvalTagHex !== payload.approvalTagHex ||
        approval.invitations.length !== incoming.length
      ) {
        return false;
      }
      const normalize = (
        rows: ReadonlyArray<{
          workspaceId: string;
          genesisHash: string;
          admissionRecordHex?: string;
        }>
      ) =>
        rows
          .map((row) => `${row.workspaceId}\0${row.genesisHash}\0${row.admissionRecordHex ?? ''}`)
          .sort();
      const prevKeys = normalize(approval.invitations);
      const nextKeys = normalize(incoming);
      if (!prevKeys.every((key, idx) => key === nextKeys[idx])) return false;
      for (const next of incoming) {
        const prev = approval.invitations.find(
          (row) =>
            row.workspaceId === next.workspaceId &&
            row.genesisHash === next.genesisHash &&
            (row.admissionRecordHex ?? '') === (next.admissionRecordHex ?? '')
        );
        const prevFrame = prev?.mailboxPreview?.items[0]?.frameHex;
        if (Boolean(prevFrame) !== Boolean(next.delivery)) return false;
        if (prevFrame && next.delivery && prevFrame !== next.delivery.frameHex) return false;
      }
      return true;
    };
    const machinePairings = new Map<
      string,
      {
        userId: string;
        workspaceId: string;
        tokenHash: string;
        request: MachinePairingView;
      }
    >();
    const vaultsByAccount = new Map<
      string,
      {
        currentVaultId: string | null;
        replacingVaultId: string | null;
        vaults: Map<string, StoredVault>;
      }
    >();
    let usageSharingEnabled = false;
    let e2eeCreated = false;
    let localProjectId: string | null = null;
    let daemon: DaemonHandle | null = null;
    const ignoredSessionIds = new Set<string>();
    const trackedSessionStreams = new Set<string>();

    const seedBaseUsersAndOrgs = () => {
      const nowIso = new Date().toISOString();
      const baseUser: StoredUser = {
        id: userId,
        email,
        password,
        name: 'Mobile Selfhost E2EE',
        emailVerified: true,
        image: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      authUsers.set(baseUser.id, baseUser);
      authUsersByEmail.set(baseUser.email.toLowerCase(), baseUser);

      organizations.set(workspaceId, {
        id: workspaceId,
        name: 'Local Selfhost Workspace',
        slug: workspaceSlug,
        createdAt: nowIso,
        contentMode: 'plaintext',
        contentModeVersion: 1,
        members: [
          {
            id: `mem-${workspaceId}-${userId}`,
            organizationId: workspaceId,
            userId,
            role: 'owner',
            createdAt: nowIso,
            user: { id: userId, name: baseUser.name, email: baseUser.email, image: null },
          },
        ],
      });
    };

    const ensureMachineRegistered = (ws: string, mid: string, owner = userId) => {
      let map = visibleMachines.get(ws);
      if (!map) {
        map = new Map();
        visibleMachines.set(ws, map);
      }
      const existing = map.has(mid);
      map.set(mid, {
        machineId: mid,
        ownerUserId: owner,
        sharedWithTeam: true,
        updatedAt: Date.now(),
      });
      return existing;
    };

    const ensureProjectRegistered = (ws: string, mid: string, pid: string, owner = userId) => {
      let map = visibleProjects.get(ws);
      if (!map) {
        map = new Map();
        visibleProjects.set(ws, map);
      }
      map.set(`${mid}:${pid}`, {
        machineId: mid,
        localProjectId: pid,
        ownerUserId: owner,
        sharedWithTeam: true,
        updatedAt: Date.now(),
      });
    };

    seedBaseUsersAndOrgs();
    ensureMachineRegistered(workspaceId, machineId, userId);

    const getVaultAccount = (accountId: string) => {
      let state = vaultsByAccount.get(accountId);
      if (!state) {
        state = { currentVaultId: null, replacingVaultId: null, vaults: new Map() };
        vaultsByAccount.set(accountId, state);
      }
      return state;
    };

    const signJwt = (user: StoredUser, sess: StoredSession, issuer: string): string => {
      const iat = Math.floor(Date.now() / 1000);
      const exp = iat + 3600;
      const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
      const payload = base64Url(
        JSON.stringify({
          sub: user.id,
          iss: issuer,
          aud: 'convex',
          iat,
          exp,
          email: user.email,
          name: user.name,
          sid: sess.id,
        })
      );
      const sig = base64Url(
        createHmac('sha256', jwtSecret).update(`${header}.${payload}`).digest()
      );
      return `${header}.${payload}.${sig}`;
    };

    const verifyJwt = (token: string): StoredUser | null => {
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const [header, payload, sig] = parts;
      if (!header || !payload || !sig) return null;
      const expectedSig = base64Url(
        createHmac('sha256', jwtSecret).update(`${header}.${payload}`).digest()
      );
      if (sig !== expectedSig) return null;
      try {
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
          sub?: string;
          exp?: number;
        };
        if (!claims.sub || (claims.exp && claims.exp * 1000 < Date.now())) return null;
        return authUsers.get(claims.sub) ?? null;
      } catch {
        return null;
      }
    };

    const resolveSessionFromRequest = (
      req: IncomingMessage
    ): { session: StoredSession; user: StoredUser } | null => {
      const candidates: string[] = [];
      const auth = req.headers.authorization;
      if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
        candidates.push(auth.replace(/^Bearer\s+/i, '').trim());
      }
      const cookies = parseCookies(req);
      for (const cookieName of [
        'better-auth.session_token',
        '__Secure-better-auth.session_token',
      ]) {
        const raw = cookies.get(cookieName);
        if (raw) {
          candidates.push(raw);
          const dotIdx = raw.indexOf('.');
          if (dotIdx > 0) candidates.push(raw.slice(0, dotIdx));
        }
      }
      for (const candidate of candidates) {
        const sess = authSessions.get(candidate);
        if (!sess) continue;
        if (Date.parse(sess.expiresAt) <= Date.now()) {
          authSessions.delete(candidate);
          continue;
        }
        const user = authUsers.get(sess.userId);
        if (user) return { session: sess, user };
      }
      return null;
    };

    const resolveAuthorizedUser = (req: IncomingMessage): StoredUser | null => {
      const sessHit = resolveSessionFromRequest(req);
      if (sessHit) return sessHit.user;
      const auth = req.headers.authorization;
      if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
        const bearer = auth.replace(/^Bearer\s+/i, '').trim();
        const cliHit = cliTokens.get(bearer);
        if (cliHit) return authUsers.get(cliHit.userId) ?? null;
        const jwtUser = verifyJwt(bearer);
        if (jwtUser) return jwtUser;
      }
      return null;
    };

    let publicOrigin = '';
    let siteOrigin = '';
    let workerOrigin = '';
    let streamsOrigin = '';
    let internalHttpOrigin = '';
    const iosStreamsOrigin = (origin: string) =>
      options.iosWebView === true && (origin === workerOrigin || origin === peerOrigin);

    const resolvePublicOriginForReq = (req?: IncomingMessage): string => {
      const header = req?.headers['x-lody-public-origin'];
      if (typeof header === 'string' && header.trim()) {
        return options.splitOrigins && header !== internalHttpOrigin
          ? streamsOrigin
          : header.trim();
      }
      return internalHttpOrigin || publicOrigin;
    };

    const serializeInvitationForBetterAuth = (inv: StoredOrgInvitation, org?: StoredOrg) => ({
      id: inv.id,
      organizationId: inv.organizationId,
      email: inv.email,
      role: inv.role,
      status: inv.status,
      inviterId: inv.inviterId,
      expiresAt: new Date(inv.expiresAt).toISOString(),
      createdAt: inv.createdAt,
      ...(org
        ? {
            organizationName: org.name,
            organizationSlug: org.slug,
            inviterEmail: inv.inviterEmail,
          }
        : {}),
    });

    const serializeOrgForBetterAuth = (org: StoredOrg, forUserId?: string) => ({
      id: org.id,
      name: org.name,
      slug: org.slug,
      createdAt: org.createdAt,
      logo: null,
      metadata: JSON.stringify({ contentMode: org.contentMode }),
      contentMode: org.contentMode,
      contentModeVersion: org.contentModeVersion,
      ...(org.genesisHash
        ? { genesisHash: org.genesisHash, cryptoOrgId: org.cryptoOrgId ?? org.genesisHash }
        : {}),
      role:
        (forUserId ? org.members.find((m) => m.userId === forUserId)?.role : undefined) ?? 'owner',
      members: org.members,
      invitations: [...orgInvitations.values()]
        .filter((inv) => inv.organizationId === org.id)
        .map((inv) => serializeInvitationForBetterAuth(inv)),
    });

    const getUserOrganizations = (targetUserId: string): StoredOrg[] =>
      [...organizations.values()].filter((org) =>
        org.members.some((member) => member.userId === targetUserId)
      );

    let fakeE2eeCloud: Awaited<ReturnType<typeof startFakeE2eeCloud>>;

    const callFakeE2eeConvex = async (
      kind: 'query' | 'mutation' | 'action',
      path: string,
      args: unknown
    ) => {
      const resp = await fetch(`${fakeE2eeCloud.baseUrl}/api/${kind}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path, args: [args], format: 'convex_encoded_json' }),
        signal: AbortSignal.timeout(5000),
      });
      const json = (await resp.json()) as {
        status: string;
        value?: unknown;
        errorMessage?: string;
      };
      if (!resp.ok || json.status !== 'success') {
        throw new Error(json.errorMessage || `convex_error_${resp.status}`);
      }
      return json.value;
    };

    const e2eeMembershipIds = new Map<string, Map<string, string>>();
    const decodeLedgerAccountId = (bytes: Uint8Array): string | null => {
      const uidRes = Bytes.userId(bytes);
      if (Result.isFailure(uidRes)) return null;
      const acctRes = accountIdFromUserId(uidRes.success);
      return Result.isSuccess(acctRes) ? acctRes.success : null;
    };

    const plaintextStreamsTokenUsers = new Map<string, string>();
    const streamsReadOnlyRejections: Array<{
      method: string;
      url: string;
      workspaceId: string;
      userId: string;
      role: string;
    }> = [];

    let overrideGatewayBaseUrl: string | null = null;
    let overrideGatewayOnce = false;
    fakeE2eeCloud = await startFakeE2eeCloud({
      directory: sandbox.root,
      workspaceId: e2eeWorkspaceId,
      userId,
      cliToken,
      durableStreamsUpstreamUrl: riverrun.baseUrl,
      enableStreamsWebSocket: true,
      proxyPresenceToRiverrun: true,
      resolveGatewayBaseUrl: (req) => {
        if (overrideGatewayBaseUrl !== null) {
          const url = overrideGatewayBaseUrl;
          if (overrideGatewayOnce) {
            overrideGatewayBaseUrl = null;
            overrideGatewayOnce = false;
          }
          return url;
        }
        return resolvePublicOriginForReq(req);
      },
      verifyConvexToken: (token) => verifyJwt(token) !== null,
      isAuthorizedAccount: (accountId) => authUsers.has(accountId),
      isValidCliToken: (tok) => cliTokens.get(tok) ?? null,
      onIssuePlaintextStreamsToken: ({ req, token }) => {
        const caller = resolveAuthorizedUser(req);
        plaintextStreamsTokenUsers.set(token, caller?.id ?? userId);
      },
      onAuthorizePlaintextDsRequest: ({ method, url: reqUrl, authorization }) => {
        if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) {
          return 'allow';
        }
        const pathname = reqUrl.split('?')[0] ?? '';
        if (!pathname.startsWith('/ds/lody/')) return 'allow';
        const rawStreamId = pathname.slice('/ds/lody/'.length);
        let decodedStreamId = rawStreamId;
        try {
          decodedStreamId = decodeURIComponent(rawStreamId);
        } catch {
          decodedStreamId = rawStreamId;
        }
        const colonIdx = decodedStreamId.indexOf(':');
        if (colonIdx <= 0) return 'allow';
        const wsId = decodedStreamId.slice(0, colonIdx);
        const org = organizations.get(wsId);
        if (!org) return 'allow';
        const bearer =
          typeof authorization === 'string' && /^Bearer\s+/i.test(authorization)
            ? authorization.replace(/^Bearer\s+/i, '').trim()
            : '';
        const callerUserId = (bearer && plaintextStreamsTokenUsers.get(bearer)) || userId;
        const member = org.members.find((m) => m.userId === callerUserId);
        if (member && (member.role === 'guest' || member.role === 'viewer')) {
          streamsReadOnlyRejections.push({
            method: method.toUpperCase(),
            url: reqUrl,
            workspaceId: wsId,
            userId: callerUserId,
            role: member.role,
          });
          return 'read_only';
        }
        return 'allow';
      },
      onWorkspaceCreated: ({ workspaceId: wsId, accountId, name, slug, genesisHash }) => {
        if (wsId === e2eeWorkspaceId) e2eeCreated = true;
        const u = authUsers.get(accountId) ?? authUsers.get(userId)!;
        organizations.set(wsId, {
          id: wsId,
          name,
          slug,
          createdAt: new Date().toISOString(),
          contentMode: 'e2ee',
          contentModeVersion: 1,
          genesisHash,
          cryptoOrgId: genesisHash,
          members: [
            {
              id: `mem-${wsId}-${u.id}`,
              organizationId: wsId,
              userId: u.id,
              role: 'owner',
              createdAt: new Date().toISOString(),
              user: { id: u.id, name: u.name, email: u.email, image: u.image },
            },
          ],
        });
      },
      onWorkspaceDeleted: (wsId) => {
        if (wsId === e2eeWorkspaceId) e2eeCreated = false;
        organizations.delete(wsId);
        e2eeMembershipIds.delete(wsId);
        for (const [id, inv] of [...orgInvitations.entries()]) {
          if (inv.organizationId === wsId) orgInvitations.delete(id);
        }
        for (const [k, s] of [...e2eeJoinMailboxes.entries()]) {
          if (s.workspaceId === wsId) e2eeJoinMailboxes.delete(k);
        }
        for (const [tok, inv] of [...e2eeMemberInvitations.entries()]) {
          if (inv.workspaceId === wsId) e2eeMemberInvitations.delete(tok);
        }
        for (const [k, reqEntry] of [...e2eeMemberRequests.entries()]) {
          if (reqEntry.dto.workspaceId === wsId) e2eeMemberRequests.delete(k);
        }
      },
      onRecordAppended: ({ workspaceId: wsId, recordHex, previousState, nextState }) => {
        const org = organizations.get(wsId);
        let memMap = e2eeMembershipIds.get(wsId);
        if (!memMap) {
          memMap = new Map();
          e2eeMembershipIds.set(wsId, memMap);
        }
        for (const [midHex, mem] of nextState.members) {
          const acctId = decodeLedgerAccountId(mem.userId.toBytes());
          if (acctId) memMap.set(acctId, midHex);
        }
        const decoded = decodeRecord(Buffer.from(recordHex, 'hex'));
        if (Result.isFailure(decoded) || decoded.success.body.type !== 'ordinary') return;
        const op = decoded.success.body.operation;
        if (op.type === 'admitMember') {
          const midHex = Buffer.from(op.membershipId.toBytes()).toString('hex');
          const mreq = e2eeMemberRequests.get(`${wsId}:${midHex}`);
          if (mreq) {
            mreq.dto.state = 'committed';
          }
          const mem = nextState.members.get(midHex);
          const acctId =
            (mem && decodeLedgerAccountId(mem.userId.toBytes())) ?? mreq?.dto.accountId;
          if (org && acctId && !org.members.some((m) => m.userId === acctId)) {
            const u = authUsers.get(acctId);
            if (u) {
              org.members.push({
                id: `mem-${wsId}-${u.id}`,
                organizationId: wsId,
                userId: u.id,
                role: (mem?.role as StoredOrg['members'][number]['role']) ?? 'member',
                createdAt: new Date().toISOString(),
                user: { id: u.id, name: u.name, email: u.email, image: u.image },
              });
            }
          }
        } else if (op.type === 'admitDevice') {
          for (const [devHex, dev] of nextState.devices) {
            if (previousState.devices.has(devHex)) continue;
            const spk = Buffer.from(dev.keyBundle.transportPublicKey).toString('hex');
            for (const session of e2eeJoinMailboxes.values()) {
              if (
                session.workspaceId === wsId &&
                session.status === 'pending' &&
                session.signingPublicKey === spk
              ) {
                session.status = 'admitted';
              }
            }
            if (dev.kind === 'personal') {
              const mem = nextState.members.get(
                Buffer.from(dev.membershipId.toBytes()).toString('hex')
              );
              const acctId = mem ? decodeLedgerAccountId(mem.userId.toBytes()) : null;
              if (acctId) recordSecurityEvent(acctId, 'personal_device_recovered');
            }
          }
        } else if (op.type === 'removeMember' || op.type === 'removeMemberAndPublishEpoch') {
          const targetMid = Buffer.from(op.membershipId.toBytes()).toString('hex');
          const prevMem = previousState.members.get(targetMid);
          const acctId = prevMem ? decodeLedgerAccountId(prevMem.userId.toBytes()) : null;
          if (org && acctId) {
            org.members = org.members.filter((m) => m.userId !== acctId);
            memMap.delete(acctId);
            recordSecurityEvent(acctId, 'member_removed');
          }
        } else if (op.type === 'setRole') {
          const targetMid = Buffer.from(op.membershipId.toBytes()).toString('hex');
          const mem = nextState.members.get(targetMid);
          const acctId = mem ? decodeLedgerAccountId(mem.userId.toBytes()) : null;
          if (org && acctId) {
            const entry = org.members.find((m) => m.userId === acctId);
            if (entry && mem) entry.role = mem.role as StoredOrg['members'][number]['role'];
          }
        } else if (op.type === 'transferOwner') {
          const targetMid = Buffer.from(op.successorMembershipId.toBytes()).toString('hex');
          const newOwnerMem = nextState.members.get(targetMid);
          const newOwnerAcct = newOwnerMem
            ? decodeLedgerAccountId(newOwnerMem.userId.toBytes())
            : null;
          if (org && newOwnerAcct) {
            for (const m of org.members) {
              if (m.role === 'owner' && m.userId !== newOwnerAcct) m.role = 'admin';
              else if (m.userId === newOwnerAcct) m.role = 'owner';
            }
          }
        } else if (
          op.type === 'revokeDevice' ||
          op.type === 'revokeDeviceAndPublishEpoch' ||
          op.type === 'revokeCloudMachineAndPublishEpoch'
        ) {
          const devHex = Buffer.from(op.target.toBytes()).toString('hex');
          const dev = previousState.devices.get(
            devHex as Parameters<typeof previousState.devices.get>[0]
          );
          const mem = dev
            ? previousState.members.get(Buffer.from(dev.membershipId.toBytes()).toString('hex'))
            : undefined;
          const acctId = mem ? decodeLedgerAccountId(mem.userId.toBytes()) : null;
          if (acctId) recordSecurityEvent(acctId, 'device_revoked');
        }
      },
      extraConvex: async (path, wire, req) => {
        const input = (wire && typeof wire === 'object' ? wire : {}) as Record<string, unknown>;

        if (path === 'machinePairing:getRequest' || path === 'machinePairing:cancelRequest') {
          const bearer = req?.headers.authorization?.match(/^Bearer\s+(\S+)$/i);
          const caller = bearer && verifyJwt(bearer[1]!);
          const entry = machinePairings.get(String(input.requestId));
          if (!caller || !entry || entry.userId !== caller.id) {
            if (path === 'machinePairing:getRequest') return null;
            throw new Error('Not found');
          }
          const { request } = entry;
          if (request.status === 'pending' && Date.now() >= request.expiresAt)
            request.status = 'expired';
          if (path === 'machinePairing:getRequest') return request;
          if (request.status === 'pending') request.status = 'cancelled';
          return { success: true };
        }

        if (path === 'deviceAuth:validateCliToken') {
          const tok = String(input.token ?? '').trim();
          const hit = tok ? cliTokens.get(tok) : undefined;
          const u = hit ? authUsers.get(hit.userId) : undefined;
          if (!u) return { valid: false, reason: 'invalid_token' };
          return {
            valid: true,
            userId: u.id,
            user: { id: u.id, email: u.email, name: u.name },
          };
        }

        if (path === 'deviceAuth:listMyWorkspacesForCliToken') {
          const hit = cliTokens.get(String(input.token ?? ''));
          if (!hit) return { valid: false, userId: null, workspaces: [] };
          const list = getUserOrganizations(hit.userId)
            .filter((org) => org.contentMode === 'plaintext' || Boolean(input.includeEncrypted))
            .map((org) => ({
              id: org.id,
              name: org.name,
              slug: org.slug,
              role: org.members.find((m) => m.userId === hit.userId)?.role ?? 'member',
              contentMode: org.contentMode,
              ...(org.genesisHash ? { genesisHash: org.genesisHash } : {}),
            }));
          return { valid: true, userId: hit.userId, workspaces: list };
        }

        if (path === 'deviceAuth:getWorkspaceBillingEntitlementForCliToken') {
          if (!cliTokens.has(String(input.token ?? ''))) return { valid: false };
          const ws = String(input.workspaceId ?? workspaceId);
          const ov = billingOverrides.get(ws) ?? {};
          return {
            valid: ov.valid ?? true,
            effectivePlanTier: ov.planTier ?? 'plus',
            checkoutPending: ov.checkoutPending ?? false,
          };
        }

        if (path === 'e2eeWorkspaces:describe') {
          const ws = String(input.workspaceId ?? '');
          const org = organizations.get(ws);
          if (!org) return null;
          if (org.contentMode === 'e2ee') return undefined;
          return {
            workspaceId: org.id,
            contentMode: 'plaintext',
            contentModeVersion: 1,
          };
        }

        if (path === 'auth:getWorkspaceAccessBySlug') {
          const slug = String(input.slug ?? '').trim();
          const org = [...organizations.values()].find((o) => o.slug === slug);
          if (!org) return { status: 'not_found' };
          const caller = req ? resolveAuthorizedUser(req) : null;
          if (!caller) return { status: 'unauthenticated' };
          return org.members.some((m) => m.userId === caller.id)
            ? { status: 'member', organizationId: org.id }
            : { status: 'not_member', organizationId: org.id };
        }

        if (path === 'auth:isWorkspaceSlugAvailable') {
          const slug = String(input.slug ?? '')
            .trim()
            .toLowerCase();
          return {
            available:
              Boolean(slug) &&
              ![...organizations.values()].some((o) => o.slug.toLowerCase() === slug),
          };
        }

        if (path === 'auth:getInvitationPreview') {
          const invitationId = String(input.invitationId ?? '');
          const inv = orgInvitations.get(invitationId);
          const org = inv ? organizations.get(inv.organizationId) : undefined;
          if (!inv || !org || inv.status !== 'pending' || Date.now() >= inv.expiresAt) {
            return { status: 'unavailable' };
          }
          const inviter = authUsers.get(inv.inviterId);
          const caller = req ? resolveAuthorizedUser(req) : null;
          return {
            status: 'available',
            organizationName: org.name,
            inviterName: inviter?.name ?? null,
            recipientEmailMasked: maskEmail(inv.email),
            recipientMatchesSession: caller
              ? caller.email.toLowerCase() === inv.email.toLowerCase()
              : null,
            role: inv.role,
          };
        }

        if (path === 'auth:getMyWorkspaceMembershipFingerprint') {
          const caller = req ? resolveAuthorizedUser(req) : null;
          if (!caller) return null;
          const userOrgs = getUserOrganizations(caller.id);
          if (userOrgs.length === 0) return '';
          const parts = userOrgs
            .map((org) => {
              const role = org.members.find((m) => m.userId === caller.id)?.role ?? 'member';
              return `${org.id}:${role}:${org.name}:${org.slug}`;
            })
            .sort();
          return sha256Hex(parts.join('|'));
        }

        if (path === 'auth:transferWorkspaceOwnership') {
          const caller = req ? resolveAuthorizedUser(req) : null;
          if (!caller) throw new Error('unauthorized');
          const wsId = String(input.workspaceId ?? '');
          const targetMemberId = String(input.targetMemberId ?? '');
          const org = organizations.get(wsId);
          if (!org) throw new Error('organization_not_found');
          const callerMember = org.members.find((m) => m.userId === caller.id);
          if (!callerMember || callerMember.role !== 'owner') throw new Error('forbidden');
          const targetMember = org.members.find(
            (m) => m.id === targetMemberId || m.userId === targetMemberId
          );
          if (!targetMember || targetMember.userId === caller.id) {
            throw new Error('member_not_found');
          }
          callerMember.role = 'admin';
          targetMember.role = 'owner';
          return null;
        }

        if (path === 'auth:getUserById') {
          const targetId = String(input.userId ?? '');
          const u = authUsers.get(targetId);
          return u ? { id: u.id, name: u.name, email: u.email, image: u.image } : null;
        }

        if (path === 'nativeEngine:getSwitch') {
          return { disabled: false };
        }

        if (path === 'machines:upsertMachineRegistrationFromCliToken') {
          const hit = cliTokens.get(String(input.cliToken ?? ''));
          if (!hit) throw new Error('unauthorized');
          const ws = String(input.workspaceId ?? workspaceId);
          const mid = String(input.machineId ?? machineId);
          const existing = ensureMachineRegistered(ws, mid, hit.userId);
          if (
            enableNativeReads &&
            ws === workspaceId &&
            mid === machineId &&
            hit.userId === userId
          ) {
            readContext = input.codeCollabV3StreamsContext;
          }
          return { success: true, existing, sharedWithTeam: true };
        }

        if (path === 'machines:listVisibleMachines') {
          const ws = String(input.workspaceId ?? workspaceId);
          return [...(visibleMachines.get(ws)?.values() ?? [])];
        }

        if (path === 'machines:listSessionAccess') {
          const ws = String(input.workspaceId ?? workspaceId);
          if (enableNativeReads && ws === workspaceId) readStats.directory++;
          const machinesInWs = visibleMachines.get(ws);
          const accessMap = sessionAccessByWs.get(ws);
          const list: Array<{
            machineId: string;
            readSharedSessionIds: string[];
            memberReadSharedSessions: Array<{ sessionId: string; userId: string }>;
            canManage: boolean;
          }> = [];
          for (const mid of machinesInWs?.keys() ?? [machineId]) {
            const entry = accessMap?.get(mid);
            list.push({
              machineId: mid,
              readSharedSessionIds: entry ? [...entry.readSharedSessionIds] : [],
              memberReadSharedSessions: entry ? [...entry.memberReadSharedSessions] : [],
              canManage: true,
              ...(ws === workspaceId && mid === machineId && readContext
                ? { codeCollabV3StreamsContext: readContext }
                : {}),
            });
          }
          return list;
        }

        if (path === 'machines:setSessionReadSharedWithTeam') {
          const ws = String(input.workspaceId ?? workspaceId);
          const mid = String(input.machineId ?? machineId);
          const sid = String(input.sessionId ?? '');
          const shared = Boolean(input.sharedWithTeam);
          let wsMap = sessionAccessByWs.get(ws);
          if (!wsMap) {
            wsMap = new Map();
            sessionAccessByWs.set(ws, wsMap);
          }
          let entry = wsMap.get(mid);
          if (!entry) {
            entry = { readSharedSessionIds: new Set(), memberReadSharedSessions: [] };
            wsMap.set(mid, entry);
          }
          if (shared && sid) entry.readSharedSessionIds.add(sid);
          else if (sid) entry.readSharedSessionIds.delete(sid);
          return { success: true };
        }

        if (path === 'localProjects:listVisibleLocalProjects') {
          const ws = String(input.workspaceId ?? workspaceId);
          return [...(visibleProjects.get(ws)?.values() ?? [])];
        }

        if (path === 'localProjects:setLocalProjectSharedWithTeam') {
          const ws = String(input.workspaceId ?? workspaceId);
          const mid = String(input.machineId ?? machineId);
          const pid = String(input.localProjectId ?? '');
          const shared = Boolean(input.sharedWithTeam);
          const map = visibleProjects.get(ws);
          const item = map?.get(`${mid}:${pid}`);
          if (item) {
            item.sharedWithTeam = shared;
            item.updatedAt = Date.now();
          }
          return { success: true, sharedWithTeam: shared };
        }

        if (path === 'github:getWorkspaceRepositories') {
          return [];
        }

        if (
          path === 'github:getOperationAccessTokenByRepoNameForCli' &&
          options.githubOperationAccessToken
        ) {
          return options.githubOperationAccessToken(input);
        }

        if (path === 'github:associatePullRequestForCli') {
          options.onGithubAssociatePullRequest?.(input);
          return { ok: true };
        }

        if (path === 'billing:getWorkspaceBillingEntitlement') {
          const caller = req ? resolveAuthorizedUser(req) : null;
          if (!caller) return null;
          const ws = String(input.workspaceId ?? '');
          const org = organizations.get(ws);
          if (!org?.members.some((m) => m.userId === caller.id)) return null;
          const ov = billingOverrides.get(ws) ?? {};
          const tier = ov.planTier ?? 'plus';
          return {
            workspaceId: ws,
            planTier: tier,
            effectivePlanTier: tier,
            entitlementSource: 'stripe',
            promotionalEntitlementEndsAt: null,
            checkoutPending: ov.checkoutPending ?? false,
          };
        }

        if (path === 'usage:getWorkspaceUsageSummary') {
          const caller = req ? resolveAuthorizedUser(req) : null;
          if (!caller) throw new Error('unauthorized');
          const ws = String(input.workspaceId ?? '');
          const org = organizations.get(ws);
          if (!org || !org.members.some((m) => m.userId === caller.id)) {
            throw new Error('unauthorized');
          }
          const range = String(input.range ?? 'month');
          if (!['day', 'week', 'month', 'total'].includes(range)) {
            throw new Error('invalid_request');
          }
          return {
            workspaceId: ws,
            range,
            totals: {
              tokens: 150,
              costUSD: 0.25,
              modelUsage: {
                'gpt-5': { inputTokens: 100, outputTokens: 50, costUSD: 0.25 },
              },
            },
            byUser: [
              {
                userId: caller.id,
                tokens: 50,
                costUSD: 0.1,
                modelUsage: {
                  'gpt-5': { inputTokens: 30, outputTokens: 20, costUSD: 0.1 },
                },
              },
              {
                userId: 'other-member-k6-sentinel',
                tokens: 100,
                costUSD: 0.15,
                modelUsage: {
                  'gpt-5': { inputTokens: 70, outputTokens: 30, costUSD: 0.15 },
                },
              },
            ],
          };
        }

        if (path === 'billing:getWorkspaceCreationAvailability') {
          return { canCreateFree: true, current: 1, limit: 2, pendingWorkspace: null };
        }

        if (path === 'pushSubscriptions:configuration') {
          return { selfHostedEnabled: false };
        }

        if (path === 'workspaceMembers:list') {
          const ws = String(input.workspaceId ?? workspaceId);
          const org = organizations.get(ws);
          if (!org) return [];
          return org.members.map((m) => ({
            userId: m.userId,
            name: m.user.name,
            image: m.user.image,
          }));
        }

        if (path === 'analytics:getUsageSharing') {
          return usageSharingEnabled;
        }

        if (path === 'analytics:setUsageSharing') {
          usageSharingEnabled = Boolean(input.enabled);
          return null;
        }

        if (path === 'activity:recordMyWorkspaceDailyActiveUser') {
          return { created: true, dayStartMs: Date.now() };
        }

        if (path === 'cloudMachines:listReadyForWorkspace') {
          return [];
        }

        if (path === 'inbox:listMine') {
          return [];
        }

        if (path === 'inbox:getSharingReviewState') {
          return null;
        }

        if (path === 'inbox:reconcileSharingReview') {
          return {
            conflict: false,
            active: Boolean(input.active),
            sourceRevision: typeof input.sourceRevision === 'string' ? input.sourceRevision : null,
            reconcileWriterId:
              typeof input.reconcileWriterId === 'string' ? input.reconcileWriterId : null,
            reconcileAttempt:
              typeof input.reconcileAttempt === 'number' ? input.reconcileAttempt : null,
          };
        }

        if (
          path === 'inbox:markRead' ||
          path === 'inbox:dismiss' ||
          path === 'inbox:suppressSharingReview'
        ) {
          return { updated: false };
        }

        if (path === 'e2eeMembers:workspaces') {
          const caller = req ? resolveAuthorizedUser(req) : null;
          if (!caller) throw new Error('e2ee_unauthorized');
          return getUserOrganizations(caller.id)
            .filter((org) => org.contentMode === 'e2ee' && Boolean(org.genesisHash))
            .map((org) => {
              const role = org.members.find((m) => m.userId === caller.id)?.role ?? 'member';
              const memId = e2eeMembershipIds.get(org.id)?.get(caller.id);
              return {
                id: org.id,
                name: org.name,
                slug: org.slug,
                contentMode: 'e2ee' as const,
                contentModeVersion: 1,
                cryptoOrgId: org.genesisHash!,
                genesisHash: org.genesisHash!,
                ...(memId ? { membershipId: memId } : {}),
                role,
                members: org.members.map((m) => ({
                  id: m.id,
                  userId: m.userId,
                  role: m.role,
                  user: {
                    id: m.user.id,
                    name: m.user.name,
                    email: m.user.email,
                    ...(m.user.image ? { image: m.user.image } : {}),
                  },
                })),
              };
            });
        }

        if (path.startsWith('e2eeMembers:')) {
          const sub = path.slice('e2eeMembers:'.length);
          const nowMs = Date.now();

          if (sub === 'createInvitation') {
            const payload = input as unknown as E2eeMemberRequests['createInvitation'];
            fakeE2eeCloud.identifyDevice(payload);
            const caller = req ? resolveAuthorizedUser(req) : null;
            if (!caller) throw new Error('e2ee_unauthorized');
            const offer = payload.offer;
            if (!offer || offer.workspaceId !== payload.workspaceId) {
              throw new Error('e2ee_conflict');
            }
            const normalizedEmail = payload.email?.trim().toLowerCase();
            if (normalizedEmail) {
              const pendingForEmail = [...e2eeMemberRequests.values()].some(
                (entry) =>
                  entry.dto.workspaceId === payload.workspaceId &&
                  entry.dto.state === 'pending' &&
                  entry.applicantEmail.toLowerCase() === normalizedEmail
              );
              if (pendingForEmail) {
                throw new Error('e2ee_member_invitation_request_pending');
              }
            }
            e2eeMemberInvitations.set(offer.token, {
              workspaceId: payload.workspaceId,
              offer,
              ...(normalizedEmail ? { email: normalizedEmail } : {}),
              inviterUserId: caller.id,
              revoked: false,
              createdAt: nowMs,
            });
            return { offer };
          }

          if (sub === 'preview') {
            const token = String(input.token ?? '');
            const inv = e2eeMemberInvitations.get(token);
            const org = inv ? organizations.get(inv.workspaceId) : undefined;
            if (!inv || !org || inv.revoked || nowMs >= inv.offer.expiresAt) {
              return { status: 'unavailable' };
            }
            const caller = req ? resolveAuthorizedUser(req) : null;
            const { signature: _sig, ...offerWithoutSig } = inv.offer;
            const genesisRecordHex = fakeE2eeCloud.getWorkspaceGenesisRecordHex(inv.workspaceId);
            return {
              status: 'available',
              workspaceName: org.name,
              workspaceSlug: org.slug ?? null,
              offer: offerWithoutSig,
              ...(genesisRecordHex ? { genesisRecordHex } : {}),
              recipientEmailMasked: inv.email ? maskEmail(inv.email) : null,
              matchesRecipient: inv.email
                ? caller
                  ? caller.email.toLowerCase() === inv.email.toLowerCase()
                  : null
                : null,
            };
          }

          if (sub === 'submit') {
            const caller = req ? resolveAuthorizedUser(req) : null;
            if (!caller) throw new Error('e2ee_unauthorized');
            const payload = input as unknown as E2eeMemberRequests['submit'];
            const inv = e2eeMemberInvitations.get(String(payload.token ?? ''));
            if (!inv || inv.revoked || nowMs >= inv.offer.expiresAt) {
              throw new Error('e2ee_invitation_unavailable');
            }
            if (inv.email && caller.email.toLowerCase() !== inv.email.toLowerCase()) {
              throw new Error('e2ee_unauthorized');
            }
            let parsedPkg: {
              version?: unknown;
              evidenceHex?: unknown;
              credentialHash?: unknown;
              bindingSignature?: unknown;
            };
            try {
              parsedPkg = JSON.parse(String(payload.keyPackageHex ?? ''));
            } catch {
              throw new Error('e2ee_invalid_key_package');
            }
            if (
              parsedPkg.version !== 2 ||
              typeof parsedPkg.evidenceHex !== 'string' ||
              typeof parsedPkg.credentialHash !== 'string' ||
              typeof parsedPkg.bindingSignature !== 'string'
            ) {
              throw new Error('e2ee_invalid_key_package');
            }
            const decodedEvidence = decodeMemberEvidence(Buffer.from(parsedPkg.evidenceHex, 'hex'));
            if (Result.isFailure(decodedEvidence)) {
              throw new Error('e2ee_invalid_key_package');
            }
            const reqInfo = decodedEvidence.success.request;
            const requestId = Buffer.from(reqInfo.requestId.toBytes()).toString('hex');
            const signingPublicKey = Buffer.from(reqInfo.keyBundle.transportPublicKey).toString(
              'hex'
            );
            const key = `${inv.workspaceId}:${requestId}`;
            const existing = e2eeMemberRequests.get(key);
            if (existing) {
              if (
                existing.dto.accountId !== caller.id ||
                existing.dto.keyPackageHex !== payload.keyPackageHex
              ) {
                throw new Error('e2ee_conflict');
              }
              return existing.dto;
            }
            const dto: E2eeMemberRequest = {
              id: `mreq-${requestId}`,
              workspaceId: inv.workspaceId,
              accountId: caller.id,
              keyPackageHex: payload.keyPackageHex,
              signingPublicKey,
              requestId,
              source: inv.offer.mode,
              state: 'pending',
              expiresAt: reqInfo.expiresAt ?? inv.offer.expiresAt,
              offer: inv.offer,
              ...(payload.requestMac !== undefined ? { requestMac: payload.requestMac } : {}),
            };
            e2eeMemberRequests.set(key, {
              dto,
              token: inv.offer.token,
              credentialHash: parsedPkg.credentialHash,
              applicantName: caller.name,
              applicantEmail: caller.email,
            });
            return dto;
          }

          if (sub === 'retire') {
            const caller = req ? resolveAuthorizedUser(req) : null;
            if (!caller) throw new Error('e2ee_unauthorized');
            const payload = input as unknown as E2eeMemberRequests['retire'];
            const found = [...e2eeMemberRequests.values()].find(
              (entry) =>
                entry.dto.accountId === caller.id &&
                entry.token === payload.token &&
                entry.dto.keyPackageHex === payload.keyPackageHex
            );
            if (!found) return { state: 'cancelled' as const };
            if (found.dto.state === 'pending') {
              found.dto.state = 'cancelled';
            }
            return { state: found.dto.state };
          }

          if (sub === 'pending') {
            const payload = input as unknown as E2eeMemberRequests['pending'];
            fakeE2eeCloud.identifyDevice(payload);
            const invitations = [...e2eeMemberInvitations.values()]
              .filter(
                (inv) =>
                  inv.workspaceId === payload.workspaceId &&
                  !inv.revoked &&
                  nowMs < inv.offer.expiresAt
              )
              .map((inv) => {
                const { signature: _sig, ...withoutSig } = inv.offer;
                return withoutSig;
              });
            const items = [...e2eeMemberRequests.values()]
              .filter(
                (entry) =>
                  entry.dto.workspaceId === payload.workspaceId && entry.dto.state === 'pending'
              )
              .map((entry) => ({
                ...entry.dto,
                applicantName: entry.applicantName,
                applicantEmail: entry.applicantEmail,
              }));
            return {
              invitations,
              items,
              hasMore: false,
              seatPreview: { status: 'not_billed' as const, reason: 'free' as const },
            };
          }

          if (sub === 'read') {
            const payload = input as unknown as E2eeMemberRequests['read'];
            fakeE2eeCloud.identifyDevice(payload);
            const found = e2eeMemberRequests.get(`${payload.workspaceId}:${payload.requestId}`);
            if (!found) throw new Error('e2ee_member_request_missing');
            return found.dto;
          }

          if (sub === 'reject') {
            const payload = input as unknown as E2eeMemberRequests['reject'];
            fakeE2eeCloud.identifyDevice(payload);
            const found = e2eeMemberRequests.get(`${payload.workspaceId}:${payload.requestId}`);
            if (!found) throw new Error('e2ee_member_request_missing');
            if (found.dto.state === 'committed') throw new Error('e2ee_conflict');
            found.dto.state = 'rejected';
            return { state: 'rejected' as const };
          }

          if (sub === 'revoke') {
            const payload = input as unknown as E2eeMemberRequests['revoke'];
            fakeE2eeCloud.identifyDevice(payload);
            const inv = e2eeMemberInvitations.get(payload.token);
            if (inv && inv.workspaceId === payload.workspaceId) {
              inv.revoked = true;
            }
            return { revoked: true as const };
          }

          if (sub === 'claim') {
            const caller = req ? resolveAuthorizedUser(req) : null;
            if (!caller) throw new Error('e2ee_unauthorized');
            const payload = input as unknown as E2eeMemberRequests['claim'];
            const found = e2eeMemberRequests.get(`${payload.workspaceId}:${payload.requestId}`);
            if (!found) throw new Error('e2ee_member_request_missing');
            if (found.dto.accountId !== caller.id) throw new Error('e2ee_unauthorized');
            return found.dto;
          }
        }

        if (path.startsWith('e2eeJoinMailbox:')) {
          const sub = path.slice('e2eeJoinMailbox:'.length);
          const toPublicJoinSession = (entry: StoredJoinMailbox): E2eeJoinSession => ({
            workspaceId: entry.workspaceId,
            accountId: entry.accountId,
            pairingSessionId: entry.pairingSessionId,
            genesisHash: entry.genesisHash,
            signingPublicKey: entry.signingPublicKey,
            credentialHash: entry.credentialHash,
            requestHex: entry.requestHex,
            status: entry.status,
          });

          if (sub === 'begin') {
            const caller = req ? resolveAuthorizedUser(req) : null;
            if (!caller) throw new Error('e2ee_unauthorized');
            const payload = input as unknown as E2eeJoinRequests['begin'];
            if (!fakeE2eeCloud.hasWorkspace(payload.workspaceId)) {
              throw new Error('e2ee_workspace_missing');
            }
            const key = `${payload.workspaceId}:${payload.pairingSessionId}`;
            const existing = e2eeJoinMailboxes.get(key);
            if (existing) {
              if (existing.accountId !== caller.id) throw new Error('e2ee_conflict');
              return toPublicJoinSession(existing);
            }
            const created: StoredJoinMailbox = {
              workspaceId: payload.workspaceId,
              accountId: caller.id,
              pairingSessionId: payload.pairingSessionId,
              genesisHash: payload.genesisHash,
              signingPublicKey: payload.signingPublicKey,
              credentialHash: payload.credentialHash,
              requestHex: payload.requestHex,
              status: 'pending',
              publisher: null,
              invitationHex: null,
            };
            e2eeJoinMailboxes.set(key, created);
            return toPublicJoinSession(created);
          }

          if (sub === 'status') {
            const caller = req ? resolveAuthorizedUser(req) : null;
            if (!caller) throw new Error('e2ee_unauthorized');
            const payload = input as unknown as E2eeJoinRequests['status'];
            const entry = e2eeJoinMailboxes.get(
              `${payload.workspaceId}:${payload.pairingSessionId}`
            );
            if (!entry || entry.accountId !== caller.id) {
              throw new Error('e2ee_pairing_unavailable');
            }
            return toPublicJoinSession(entry);
          }

          if (sub === 'readRequest') {
            const payload = input as unknown as E2eeJoinRequests['readRequest'];
            fakeE2eeCloud.identifyDevice(payload);
            const entry = e2eeJoinMailboxes.get(
              `${payload.workspaceId}:${payload.pairingSessionId}`
            );
            if (!entry) throw new Error('e2ee_pairing_unavailable');
            return toPublicJoinSession(entry);
          }

          if (sub === 'cancel') {
            const caller = req ? resolveAuthorizedUser(req) : null;
            if (!caller) throw new Error('e2ee_unauthorized');
            const payload = input as unknown as E2eeJoinRequests['cancel'];
            const entry = e2eeJoinMailboxes.get(
              `${payload.workspaceId}:${payload.pairingSessionId}`
            );
            if (!entry || entry.accountId !== caller.id) {
              throw new Error('e2ee_pairing_unavailable');
            }
            if (entry.status === 'pending' || entry.status === 'conflict') {
              entry.status = 'cancelled';
            }
            return { status: 'cancelled' as const };
          }

          if (sub === 'publish') {
            const payload = input as unknown as E2eeJoinRequests['publish'];
            const { device } = fakeE2eeCloud.identifyDevice(payload);
            const entry = e2eeJoinMailboxes.get(
              `${payload.workspaceId}:${payload.pairingSessionId}`
            );
            if (!entry) throw new Error('e2ee_pairing_unavailable');
            entry.status = 'published';
            entry.publisher = device;
            entry.invitationHex = payload.invitationHex;
            return { status: 'published' as const };
          }

          if (sub === 'claim') {
            const caller = req ? resolveAuthorizedUser(req) : null;
            if (!caller) throw new Error('e2ee_unauthorized');
            const payload = input as unknown as E2eeJoinRequests['claim'];
            const entry = e2eeJoinMailboxes.get(
              `${payload.workspaceId}:${payload.pairingSessionId}`
            );
            if (!entry || entry.accountId !== caller.id) {
              throw new Error('e2ee_pairing_unavailable');
            }
            return {
              ...toPublicJoinSession(entry),
              publisher: entry.publisher,
              invitationHex: entry.invitationHex,
            };
          }
        }

        if (path === 'accountSecurityEvents:list') {
          const caller = req ? resolveAuthorizedUser(req) : null;
          if (!caller) throw new Error('e2ee_unauthorized');
          const limit = Math.max(1, Math.min(50, Number(input.limit ?? 20)));
          const offset = input.cursor ? Math.max(0, Number(input.cursor)) : 0;
          const all = [...(securityEventsByAccount.get(caller.id) ?? [])].reverse();
          const events = all.slice(offset, offset + limit);
          const nextCursor =
            offset + events.length < all.length ? String(offset + events.length) : null;
          return { events, nextCursor };
        }

        if (path === 'e2eeWorkspaces:memberProfiles') {
          const ws = String(input.workspaceId ?? workspaceId);
          const org = organizations.get(ws);
          return {
            workspaceId: ws,
            devices: [],
            profiles: (org?.members ?? []).map((m) => {
              const acctRes = accountUserId(m.userId);
              const cryptoUserId = Result.isSuccess(acctRes)
                ? Buffer.from(acctRes.success.toBytes()).toString('hex')
                : sha256Hex(m.userId).slice(0, 32);
              return {
                cryptoUserId,
                name: m.user.name,
                image: m.user.image,
              };
            }),
          };
        }

        if (path === 'e2eeWorkspaces:historyBatch') {
          const items = Array.isArray(input.items)
            ? (input.items as E2eeWorkspaceHistoryRequest[])
            : [];
          const out = await Promise.all(
            items.map(async (item) => {
              try {
                const result = await callFakeE2eeConvex('action', 'e2eeWorkspaces:history', item);
                return { workspaceId: item.workspaceId, status: 'ok' as const, result };
              } catch (err) {
                return {
                  workspaceId: item.workspaceId,
                  status: 'error' as const,
                  code: err instanceof Error ? err.message : 'e2ee_unavailable',
                };
              }
            })
          );
          return { items: out };
        }

        if (path === 'e2eeWorkspaces:appendRecordsBatch') {
          const items = Array.isArray(input.items)
            ? (input.items as E2eeAppendRecordRequest[])
            : [];
          const out = [];
          for (const item of items) {
            try {
              const result = await callFakeE2eeConvex(
                'action',
                'e2eeWorkspaces:appendRecord',
                item
              );
              out.push({ workspaceId: item.workspaceId, status: 'ok' as const, result });
            } catch (err) {
              out.push({
                workspaceId: item.workspaceId,
                status: 'error' as const,
                code: err instanceof Error ? err.message : 'e2ee_unavailable',
              });
            }
          }
          return { items: out };
        }

        if (path === 'e2eeMachineSharing:listVersions') {
          const ws = String(input.workspaceId ?? e2eeWorkspaceId);
          return fakeE2eeCloud.listMachineSharingVersions(ws);
        }

        if (path.startsWith('e2eeAccountPairing:')) {
          const caller = req ? resolveAuthorizedUser(req) : null;
          if (!caller) throw new Error('e2ee_unauthorized');
          const sub = path.slice('e2eeAccountPairing:'.length);
          const nowMs = Date.now();
          const refreshExpiry = (entry: StoredPairing, atMs = nowMs) => {
            if (entry.status === 'pending' && atMs >= entry.expiresAt) {
              entry.status = 'expired';
            }
          };
          const toSummary = (entry: StoredPairing): E2eeAccountPairingSummary => ({
            requestId: entry.requestId,
            status: entry.status,
            deviceName: entry.deviceName,
            approximateLocation: entry.approximateLocation,
            requestedAt: entry.requestedAt,
            expiresAt: entry.expiresAt,
          });

          if (sub === 'submit') {
            const payload = input as unknown as E2eeAccountPairingRequests['submit'];
            const lookupId = String(payload.lookupId ?? '');
            if (!lookupId) throw new Error('e2ee_invalid_input');
            const existing = accountPairings.get(lookupId);
            if (existing) {
              if (existing.userId !== caller.id) throw new Error('e2ee_unauthorized');
              refreshExpiry(existing);
              return toSummary(existing);
            }
            const created: StoredPairing = {
              requestId: `pair-req-${randomUUID().slice(0, 8)}`,
              userId: caller.id,
              status: 'pending',
              deviceName: String(payload.deviceName ?? 'device'),
              approximateLocation: null,
              requestedAt: nowMs,
              expiresAt: Number(payload.expiresAt ?? nowMs + 300_000),
              lookupId,
              requestHex: String(payload.requestHex ?? ''),
              requestTagHex: String(payload.requestTagHex ?? ''),
              workspaces: Array.isArray(payload.workspaces) ? payload.workspaces : [],
              approvals: [],
            };
            accountPairings.set(created.lookupId, created);
            return toSummary(created);
          }

          if (sub === 'pending' || sub === 'listPending') {
            const list: E2eeAccountPairingSummary[] = [];
            for (const entry of accountPairings.values()) {
              if (entry.userId !== caller.id) continue;
              refreshExpiry(entry);
              if (entry.status === 'pending') list.push(toSummary(entry));
            }
            return list;
          }

          if (sub === 'read') {
            const entry = accountPairings.get(String(input.lookupId ?? ''));
            if (!entry || entry.userId !== caller.id) return null;
            refreshExpiry(entry);
            return {
              ...toSummary(entry),
              lookupId: entry.lookupId,
              requestHex: entry.requestHex,
              requestTagHex: entry.requestTagHex,
              workspaces: entry.workspaces.map(({ workspaceId, genesisHash }) => ({
                workspaceId,
                genesisHash,
                checkpoint: null,
              })),
            };
          }

          if (sub === 'decline') {
            const reqId = String(input.requestId ?? '');
            if (!reqId) throw new Error('e2ee_pairing_unavailable');
            const entry = [...accountPairings.values()].find(
              (item) => item.requestId === reqId && item.userId === caller.id
            );
            if (!entry) throw new Error('e2ee_pairing_unavailable');
            refreshExpiry(entry);
            if (entry.status === 'declined') {
              return { status: 'declined' };
            }
            if (entry.status !== 'pending') {
              throw new Error('e2ee_pairing_unavailable');
            }
            entry.status = 'declined';
            return { status: 'declined' };
          }

          if (sub === 'publish') {
            const payload = input as unknown as E2eeAccountPairingRequests['publish'];
            const lookupId = String(payload.lookupId ?? '');
            if (!lookupId) throw new Error('e2ee_pairing_unavailable');
            if (typeof payload.approvalHex !== 'string' || !payload.approvalHex) {
              throw new Error('e2ee_invalid_input');
            }
            if (typeof payload.approvalTagHex !== 'string' || !payload.approvalTagHex) {
              throw new Error('e2ee_invalid_input');
            }
            const incomingInvitations = Array.isArray(payload.invitations)
              ? payload.invitations
              : [];
            return await withAccountPairingPublishLock(lookupId, async () => {
              const entry = accountPairings.get(lookupId);
              if (!entry || entry.userId !== caller.id) throw new Error('e2ee_pairing_unavailable');
              refreshExpiry(entry, Date.now());
              // Validate every invitation before any mailbox side effect or idempotent reply.
              const validated: Array<{
                inv: E2eeAccountPairingRequests['publish']['invitations'][number];
                sender?: string;
              }> = [];
              for (const inv of incomingInvitations) {
                const { workspaceId, genesisHash, delivery } = inv;
                const org = organizations.get(workspaceId);
                if (
                  !org ||
                  org.contentMode !== 'e2ee' ||
                  !org.members.some((member) => member.userId === caller.id)
                ) {
                  throw new Error('e2ee_unauthorized');
                }
                if (inv.cliToken !== undefined) {
                  const tokenHit = cliTokens.get(inv.cliToken);
                  if (!tokenHit || tokenHit.userId !== caller.id) {
                    throw new Error('e2ee_unauthorized');
                  }
                }
                if (org.genesisHash && genesisHash !== org.genesisHash) {
                  throw new Error('e2ee_invalid_input');
                }
                const { device } = fakeE2eeCloud.identifyDevice(inv);
                if (delivery) {
                  if (!/^(?:[0-9a-fA-F]{2})+$/.test(delivery.frameHex)) {
                    throw new Error('e2ee_invalid_envelope');
                  }
                  const routing = envelopeRouting(Buffer.from(delivery.frameHex, 'hex'));
                  if (routing._tag === 'Failure' || routing.success.genesis !== genesisHash) {
                    throw new Error('e2ee_invalid_envelope');
                  }
                  if (routing.success.sender !== device) {
                    throw new Error('e2ee_unauthorized');
                  }
                  validated.push({ inv, sender: routing.success.sender });
                } else {
                  validated.push({ inv });
                }
              }
              if (entry.status === 'approved') {
                if (
                  entry.approvals.length > 0 &&
                  isSameAccountPairingPublish(entry.approvals[0]!, payload, incomingInvitations)
                ) {
                  return {
                    status: 'published',
                    deliveredWorkspaces: existingDeliveredWorkspaces(entry.approvals[0]!),
                  };
                }
                throw new Error('e2ee_pairing_unavailable');
              }
              if (entry.status !== 'pending') {
                throw new Error('e2ee_pairing_unavailable');
              }
              const deliveredWorkspaces: string[] = [];
              const invitations: E2eeAccountPairingApproval['invitations'] = [];
              for (const { inv, sender } of validated) {
                const { workspaceId, genesisHash, admissionRecordHex, delivery } = inv;
                const invitation: (typeof invitations)[number] = { workspaceId, genesisHash };
                if (admissionRecordHex) invitation.admissionRecordHex = admissionRecordHex;
                if (delivery && sender) {
                  const { slot, frameHex } = (await callFakeE2eeConvex(
                    'mutation',
                    'e2eeMailbox:put',
                    {
                      workspaceId,
                      credential: inv.credential,
                      cliToken: inv.cliToken,
                      id: delivery.id,
                      frameHex: delivery.frameHex,
                      includeReceipt: true,
                    }
                  )) as E2eeMailboxPutReceipt;
                  invitation.mailboxPreview = {
                    epoch: slot.epoch,
                    items: [{ sender, frameHex }],
                    next: null,
                    slot,
                  };
                  deliveredWorkspaces.push(workspaceId);
                }
                invitations.push(invitation);
              }
              const current = accountPairings.get(lookupId);
              if (current !== entry || current.userId !== caller.id) {
                throw new Error('e2ee_pairing_unavailable');
              }
              const commitMs = Date.now();
              refreshExpiry(current, commitMs);
              if (current.status !== 'pending') {
                throw new Error('e2ee_pairing_unavailable');
              }
              current.status = 'approved';
              current.approvals.push({
                approvalHex: payload.approvalHex,
                approvalTagHex: payload.approvalTagHex,
                invitations,
                publishedAt: commitMs,
              });
              recordSecurityEvent(caller.id, 'account_pairing_published', commitMs);
              return { status: 'published', deliveredWorkspaces };
            });
          }

          if (sub === 'claim') {
            const entry = accountPairings.get(String(input.lookupId ?? ''));
            if (!entry || entry.userId !== caller.id) return null;
            refreshExpiry(entry);
            return { status: entry.status, approvals: entry.approvals };
          }

          throw new Error('e2ee_unknown_account_pairing_method');
        }

        if (path.startsWith('e2eeRecoveryVault:')) {
          const caller = req ? resolveAuthorizedUser(req) : null;
          if (!caller) throw new Error('e2ee_unauthorized');
          const accountVault = getVaultAccount(caller.id);
          const sub = path.slice('e2eeRecoveryVault:'.length);

          if (sub === 'hasAccountVault') {
            return { exists: accountVault.currentVaultId !== null };
          }
          if (sub === 'replacementState') {
            return {
              current: accountVault.currentVaultId,
              replacing: accountVault.replacingVaultId,
            };
          }
          if (sub === 'reserveReplacementVault') {
            const vaultId = String(input.vaultId ?? '');
            if (!vaultId) throw new Error('e2ee_recovery_vault_invalid');
            accountVault.replacingVaultId = vaultId;
            if (!accountVault.vaults.has(vaultId)) {
              accountVault.vaults.set(vaultId, { entries: new Map(), index: null });
            }
            recordSecurityEvent(caller.id, 'vault_replacement_reserved');
            return { ok: true };
          }
          if (sub === 'finishReplacement') {
            const oldVaultId = String(input.oldVaultId ?? '');
            const newVaultId = String(input.newVaultId ?? '');
            if (accountVault.currentVaultId && accountVault.currentVaultId !== oldVaultId) {
              throw new Error('e2ee_conflict');
            }
            accountVault.currentVaultId = newVaultId;
            accountVault.replacingVaultId = null;
            recordSecurityEvent(caller.id, 'vault_replacement_finished');
            return { ok: true };
          }
          if (sub === 'abandonReplacement') {
            const vaultId = String(input.vaultId ?? '');
            if (accountVault.replacingVaultId === vaultId) {
              accountVault.replacingVaultId = null;
            }
            accountVault.vaults.delete(vaultId);
            return { ok: true };
          }
          if (sub === 'putImmutable') {
            const payload = input as unknown as RecoveryVaultPutRequest;
            const decoded = decodeRecoveryVaultCiphertext(payload.entry);
            if (Result.isFailure(decoded)) throw new Error('e2ee_recovery_vault_invalid');
            let vault = accountVault.vaults.get(payload.vaultId);
            if (!vault) {
              vault = { entries: new Map(), index: null };
              accountVault.vaults.set(payload.vaultId, vault);
            }
            if (!accountVault.currentVaultId && !accountVault.replacingVaultId) {
              accountVault.currentVaultId = payload.vaultId;
            }
            vault.entries.set(payload.entry.entryId, payload.entry);
            return { ok: true };
          }
          if (sub === 'readEntry') {
            const payload = input as unknown as RecoveryVaultReadRequest;
            return accountVault.vaults.get(payload.vaultId)?.entries.get(payload.entryId) ?? null;
          }
          if (sub === 'readEntries') {
            const vaultId = String(input.vaultId ?? '');
            const entryIds = Array.isArray(input.entryIds) ? (input.entryIds as string[]) : [];
            if (entryIds.length > 8) throw new Error('e2ee_recovery_vault_invalid');
            const vault = accountVault.vaults.get(vaultId);
            return entryIds.map((entryId) => vault?.entries.get(entryId) ?? null);
          }
          if (sub === 'readIndex') {
            const payload = input as unknown as RecoveryVaultIndexReadRequest;
            return accountVault.vaults.get(payload.vaultId)?.index?.dto ?? null;
          }
          if (sub === 'compareAndSwapIndex') {
            const payload = input as unknown as RecoveryVaultIndexCasRequest;
            const decodedNext = decodeRecoveryVaultCiphertext(payload.next);
            if (Result.isFailure(decodedNext)) throw new Error('e2ee_recovery_vault_invalid');
            let vault = accountVault.vaults.get(payload.vaultId);
            if (!vault) {
              vault = { entries: new Map(), index: null };
              accountVault.vaults.set(payload.vaultId, vault);
            }
            for (const refId of payload.referencedEntryIds ?? []) {
              if (!vault.entries.has(refId)) {
                throw new Error('e2ee_recovery_vault_missing_entry');
              }
            }
            const expectedMatch =
              payload.expected === null
                ? vault.index === null
                : vault.index !== null &&
                  vault.index.revision === payload.expected.revision &&
                  vault.index.digest === payload.expected.digest;
            if (!expectedMatch) {
              return { outcome: 'Conflict' };
            }
            vault.index = {
              revision: payload.next.revision,
              digest: ciphertextDigest(decodedNext.success),
              dto: payload.next,
            };
            if (!accountVault.currentVaultId) {
              accountVault.currentVaultId = payload.vaultId;
            }
            return { outcome: 'Committed' };
          }
          if (sub === 'deleteUnreferenced') {
            const payload = input as unknown as RecoveryVaultDeleteRequest;
            const vault = accountVault.vaults.get(payload.vaultId);
            if (!vault || !vault.index) throw new Error('e2ee_recovery_vault_missing');
            if (
              vault.index.revision !== payload.expectedIndex.revision ||
              vault.index.digest !== payload.expectedIndex.digest
            ) {
              throw new Error('e2ee_conflict');
            }
            vault.entries.delete(payload.entryId);
            return { ok: true };
          }
        }

        return undefined;
      },
    });
    registerCleanup(fakeE2eeCloud.close);

    const seedE2eeWorkspace = async () => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const custodyDir = join(sandbox.root, 'e2ee-seed-custody');
            const wrapKey = randomBytes(32);
            const custody = yield* makeNodeE2eeCustody({
              directory: custodyDir,
              wrapper: {
                protection: 'os-keystore',
                wrap: async (value) => {
                  const nonce = randomBytes(12);
                  const cipher = createCipheriv('aes-256-gcm', wrapKey, nonce);
                  return Buffer.concat([
                    nonce,
                    cipher.update(value),
                    cipher.final(),
                    cipher.getAuthTag(),
                  ]);
                },
                unwrap: async (value) => {
                  const decipher = createDecipheriv('aes-256-gcm', wrapKey, value.subarray(0, 12));
                  decipher.setAuthTag(value.subarray(-16));
                  return {
                    result: Buffer.concat([
                      decipher.update(value.subarray(12, -16)),
                      decipher.final(),
                    ]).toString(),
                    shouldReEncrypt: false,
                  };
                },
              },
            });
            const prepared = yield* custody.prepareDevice();
            const membershipId = Result.getOrThrow(Bytes.membershipId(randomBytes(16)));
            const acctUser = Result.getOrThrow(accountUserId(userId));
            const initialKey = Result.getOrThrow(Bytes.epochKey(randomBytes(32)));
            const { genesis, record: genesisRecord } = yield* signGenesisRecord({
              signer: prepared.ledgerSigner,
              initialKey,
              membershipId,
              userId: acctUser,
            });
            const owner = yield* custody.retainDevice(genesis, prepared);
            const { credentialHash } = yield* custody.prepareDeviceCredential(
              genesis,
              owner.deviceId
            );
            yield* Effect.promise(() =>
              callFakeE2eeConvex('action', 'e2eeWorkspaces:create', {
                accountId: userId,
                name: 'Local Selfhost E2EE',
                slug: e2eeWorkspaceSlug,
                requestId: `seed-e2ee-${sandbox.runId}`,
                developerMode: true,
                genesisRecordHex: Buffer.from(genesisRecord).toString('hex'),
                deviceCredentialHash: credentialHash,
              })
            );
          })
        )
      );
    };
    if (options.seedE2ee !== false) await seedE2eeWorkspace();

    const isMissingStreamSyncError = (error: unknown): boolean => {
      const seen = new Set<unknown>();
      let current: unknown = error;
      while (current && typeof current === 'object' && !seen.has(current)) {
        seen.add(current);
        const record = current as {
          code?: unknown;
          status?: unknown;
          context?: { status?: unknown; originalCode?: unknown } | null;
          cause?: unknown;
        };
        if (
          record.code === 'stream_not_found' ||
          record.code === 'not_found' ||
          record.status === 404 ||
          record.context?.status === 404 ||
          record.context?.originalCode === 'stream_not_found' ||
          record.context?.originalCode === 'not_found'
        ) {
          return true;
        }
        current = record.cause;
      }
      return false;
    };

    const formatStreamsSyncError = (error: unknown): string => {
      if (error instanceof Error) return error.message || error.name;
      if (error && typeof error === 'object') {
        const record = error as {
          code?: unknown;
          status?: unknown;
          message?: unknown;
        };
        if (typeof record.message === 'string' && record.message.length > 0) {
          const prefix = [
            typeof record.code === 'string' ? record.code : null,
            typeof record.status === 'number' ? String(record.status) : null,
          ]
            .filter(Boolean)
            .join(' ');
          return prefix ? `${prefix}: ${record.message}` : record.message;
        }
        try {
          return JSON.stringify(error);
        } catch {
          return String(error);
        }
      }
      return String(error);
    };

    const readMetaFlock = async (): Promise<InstanceType<typeof Flock> | null> => {
      const flock = new Flock(`meta-reader-${randomUUID().slice(0, 8)}`);
      const streamId = `${workspaceId}:meta`;
      const crdt = new streamsFlock.StreamsCrdt({
        streamUrl: `${riverrun.baseUrl}/ds/lody/${encodeURIComponent(streamId)}`,
        adapter: streamsFlock.createFlockAdapter(flock),
        snapshotCodec: streamsSnapshotCodec,
        auth: async () => 'parity-cloud-streams-token',
      });
      try {
        const res = await crdt.sync();
        if (!res.ok) {
          const error = res.error ?? res;
          if (!isMissingStreamSyncError(error)) {
            const msg = formatStreamsSyncError(error);
            console.warn(`[mobile-selfhost] readMetaFlock sync failed (${streamId}): ${msg}`);
            recordError('riverrun:readMetaFlock', msg);
          }
          flock.free?.();
          return null;
        }
        return flock;
      } catch (err) {
        if (!isMissingStreamSyncError(err)) {
          const msg = formatStreamsSyncError(err);
          console.warn(`[mobile-selfhost] readMetaFlock threw (${streamId}): ${msg}`);
          recordError('riverrun:readMetaFlock', msg);
        }
        flock.free?.();
        return null;
      } finally {
        await crdt.close().catch(() => {});
      }
    };

    const readSessionDoc = async (sid: string): Promise<InstanceType<typeof LoroDoc> | null> => {
      const doc = new LoroDoc();
      const streamId = `${workspaceId}:s:${sid}`;
      const crdt = new streamsLoro.StreamsCrdt({
        streamUrl: `${riverrun.baseUrl}/ds/lody/${encodeURIComponent(streamId)}`,
        adapter: streamsLoro.createLoroDocAdapter(doc),
        snapshotCodec: streamsSnapshotCodec,
        auth: async () => 'parity-cloud-streams-token',
      });
      try {
        const res = await crdt.sync();
        if (!res.ok) {
          const error = res.error ?? res;
          if (!isMissingStreamSyncError(error)) {
            const msg = formatStreamsSyncError(error);
            console.warn(`[mobile-selfhost] readSessionDoc sync failed (${streamId}): ${msg}`);
            recordError(`riverrun:readSessionDoc:${sid}`, msg);
          }
          doc.free();
          return null;
        }
        return doc;
      } catch (err) {
        if (!isMissingStreamSyncError(err)) {
          const msg = formatStreamsSyncError(err);
          console.warn(`[mobile-selfhost] readSessionDoc threw (${streamId}): ${msg}`);
          recordError(`riverrun:readSessionDoc:${sid}`, msg);
        }
        doc.free();
        return null;
      } finally {
        await crdt.close().catch(() => {});
      }
    };

    const readFlockMetaRooms = (
      flock: InstanceType<typeof Flock>
    ): Record<string, Record<string, unknown>> => {
      const rooms: Record<string, Record<string, unknown>> = {};
      const entries =
        (flock.exportJson() as { entries?: Record<string, { d?: unknown }> })?.entries ?? {};
      for (const [rawKey, entry] of Object.entries(entries)) {
        if (entry?.d === undefined) continue;
        let path: unknown;
        try {
          path = JSON.parse(rawKey);
        } catch {
          continue;
        }
        if (
          !Array.isArray(path) ||
          path[0] !== 'm' ||
          typeof path[1] !== 'string' ||
          typeof path[2] !== 'string'
        ) {
          continue;
        }
        rooms[path[1]] ??= {};
        rooms[path[1]]![path[2]] = entry.d;
      }
      return rooms;
    };

    const inspectRiverrunState = async () => {
      const sessions: Array<Record<string, unknown>> = [];
      let metaOnline = false;
      const flock = await readMetaFlock();
      if (flock) {
        try {
          const metaMap = readFlockMetaRooms(flock);
          metaOnline = Boolean(metaMap[`machine-${machineId}`]);
          for (const [roomKey, fields] of Object.entries(metaMap)) {
            if (!roomKey.startsWith('session-') || !fields || typeof fields !== 'object') {
              continue;
            }
            const sid = String(fields.id ?? roomKey.slice('session-'.length));
            if (ignoredSessionIds.has(sid)) continue;
            trackedSessionStreams.add(`${workspaceId}:s:${sid}`);
            let messageCount = 0;
            let latestUserText: string | null = null;
            let latestAssistantText: string | null = null;
            const sdoc = await readSessionDoc(sid);
            if (sdoc) {
              try {
                const sjson = sdoc.toJSON() as {
                  history?: Array<{
                    role?: string;
                    finished?: boolean;
                    items?: Array<{ type?: string; text?: string }>;
                  }>;
                };
                const hist = Array.isArray(sjson.history) ? sjson.history : [];
                messageCount = hist.length;
                for (const turn of hist) {
                  const txt = (turn.items ?? [])
                    .filter((i) => i.type === 'text' && typeof i.text === 'string')
                    .map((i) => i.text!)
                    .join('');
                  if (turn.role === 'user' && txt) latestUserText = txt;
                  if (turn.role === 'assistant' && txt) latestAssistantText = txt;
                }
              } finally {
                sdoc.free();
              }
            }
            sessions.push({
              id: sid,
              title: fields.title ?? null,
              status: fields.status ?? null,
              machineId: fields.machineId ?? null,
              agentType: fields.agentType ?? null,
              parentSessionId: fields.parentSessionId ?? null,
              childSessionPlacement: fields.childSessionPlacement ?? null,
              messageCount,
              latestUserText,
              latestAssistantText,
            });
          }
        } finally {
          flock.free?.();
        }
      }
      return { metaOnline, sessions };
    };

    const getDiagnosticState = async () => {
      let daemonHealthz: number | null = null;
      let daemonState: unknown = null;
      if (daemon) {
        try {
          const hz = await daemon.getHealthz(true);
          daemonHealthz = hz.status;
          const st = await daemon.getState(true, { timeoutMs: 2000 });
          daemonState = st.json;
        } catch (err) {
          recordError('/__state', err);
        }
      }
      const { metaOnline, sessions } = await inspectRiverrunState();
      const canaryViolations = fakeE2eeCloud.getViolations();
      return {
        ready: true,
        httpsOrigin: publicOrigin,
        wsOrigin: publicOrigin.replace(/^http/i, 'ws'),
        workspaces: {
          plaintext: workspaceId,
          e2ee: e2eeCreated ? e2eeWorkspaceId : null,
        },
        daemon: daemon
          ? {
              pid: daemon.runInfo.pid,
              online: daemonHealthz === 200,
              metaSynced: metaOnline,
              healthzStatus: daemonHealthz,
              startupStage:
                (daemonState as { startupStage?: string; state?: { startupStage?: string } })
                  ?.startupStage ??
                (daemonState as { state?: { startupStage?: string } })?.state?.startupStage ??
                null,
              machineId,
              dataDir: sandbox.dataDir,
            }
          : null,
        project: {
          localProjectId,
          projectDir,
        },
        agent: {
          agentConfigId,
          agentType,
          acpEventLogPath,
        },
        sessions,
        attachments: {
          imagesCount: images.size,
          filesCount: files.size,
          multipartUploadsCount: multipartUploads.size,
        },
        canaryViolationCount: canaryViolations.length,
        canaryViolations,
        recentErrors: [...recentErrors],
      };
    };

    const resetServerState = async (hard = false) => {
      const started = performance.now();
      images.clear();
      files.clear();
      multipartUploads.clear();
      accountPairings.clear();
      accountPairingPublishLocks.clear();
      machinePairings.clear();
      vaultsByAccount.clear();
      orgInvitations.clear();
      deviceCodes.clear();
      securityEventsByAccount.clear();
      e2eeJoinMailboxes.clear();
      e2eeMemberInvitations.clear();
      e2eeMemberRequests.clear();
      e2eeMembershipIds.clear();
      sessionAccessByWs.clear();
      recentErrors.length = 0;

      cliTokens.clear();
      cliTokens.set(cliToken, { userId });
      automationControlTokens.clear();

      for (const [uid] of [...authUsers.entries()]) {
        if (uid !== userId) authUsers.delete(uid);
      }
      for (const [mail, u] of [...authUsersByEmail.entries()]) {
        if (u.id !== userId) authUsersByEmail.delete(mail);
      }
      if (hard) {
        authSessions.clear();
      } else {
        for (const [tok, sess] of [...authSessions.entries()]) {
          if (sess.userId !== userId) {
            authSessions.delete(tok);
          } else {
            sess.activeOrganizationId = workspaceId;
          }
        }
      }
      electronAuthCodes.clear();

      const baseUser = authUsers.get(userId)!;
      const e2eeOrgBefore = organizations.get(e2eeWorkspaceId);
      for (const [oid] of [...organizations.entries()]) {
        if (oid !== workspaceId && oid !== e2eeWorkspaceId) {
          organizations.delete(oid);
        }
      }
      const baseOrg = organizations.get(workspaceId);
      if (baseOrg) {
        baseOrg.members = [
          {
            id: `mem-${workspaceId}-${userId}`,
            organizationId: workspaceId,
            userId,
            role: 'owner',
            createdAt: baseOrg.createdAt,
            user: {
              id: userId,
              name: baseUser.name,
              email: baseUser.email,
              image: baseUser.image,
            },
          },
        ];
      }
      if (options.seedE2ee !== false && e2eeOrgBefore) {
        e2eeOrgBefore.members = [
          {
            id: `mem-${e2eeWorkspaceId}-${userId}`,
            organizationId: e2eeWorkspaceId,
            userId,
            role: 'owner',
            createdAt: e2eeOrgBefore.createdAt,
            user: {
              id: userId,
              name: baseUser.name,
              email: baseUser.email,
              image: baseUser.image,
            },
          },
        ];
      } else {
        organizations.delete(e2eeWorkspaceId);
        e2eeCreated = false;
      }

      fakeE2eeCloud.clearViolations();
      fakeE2eeCloud.clearTransientAudit();
      await fakeE2eeCloud.resetE2eeState({
        preserveWorkspaceId: options.seedE2ee !== false ? e2eeWorkspaceId : undefined,
      });

      const flock = await readMetaFlock();
      if (flock) {
        try {
          const metaMap = readFlockMetaRooms(flock);
          for (const [k, v] of Object.entries(metaMap)) {
            if (k.startsWith('session-')) {
              const sid = String(v?.id ?? k.slice('session-'.length));
              ignoredSessionIds.add(sid);
              trackedSessionStreams.add(`${workspaceId}:s:${sid}`);
            }
          }
        } finally {
          flock.free?.();
        }
      }

      if (hard) {
        usageSharingEnabled = false;
        for (const streamId of [...trackedSessionStreams]) {
          await fetch(`${riverrun.baseUrl}/ds/lody/${encodeURIComponent(streamId)}`, {
            method: 'DELETE',
            signal: AbortSignal.timeout(1500),
          }).catch(() => {});
        }
        trackedSessionStreams.clear();
      }

      return {
        ok: true as const,
        hard,
        resetMs: Math.round((performance.now() - started) * 100) / 100,
      };
    };

    const proxyHttpToBackend = (
      req: IncomingMessage,
      res: ServerResponse,
      callerOrigin: string,
      preReadBody?: Buffer
    ) => {
      const target = new URL(fakeE2eeCloud.baseUrl);
      const headers: http.OutgoingHttpHeaders = {
        ...req.headers,
        host: target.host,
        'x-lody-public-origin': callerOrigin,
      };
      const forward = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: req.url,
          method: req.method,
          headers,
          agent: false,
        },
        (upstream) => {
          const outHeaders: http.OutgoingHttpHeaders = { ...upstream.headers };
          delete outHeaders['access-control-allow-origin'];
          delete outHeaders['access-control-allow-credentials'];
          delete outHeaders['access-control-allow-methods'];
          delete outHeaders['access-control-allow-headers'];
          delete outHeaders['access-control-expose-headers'];
          applyCorsHeaders(req, res, iosStreamsOrigin(callerOrigin));
          res.writeHead(upstream.statusCode ?? 502, outHeaders);
          upstream.on('error', () => res.destroy());
          upstream.pipe(res);
        }
      );
      res.once('close', () => forward.destroy());
      forward.on('error', (err) => {
        recordError(req.url ?? '/', err);
        if (!res.headersSent) {
          applyCorsHeaders(req, res, iosStreamsOrigin(callerOrigin));
          sendJson(res, 502, { error: 'upstream_error' });
        } else {
          res.destroy();
        }
      });
      if (preReadBody !== undefined) {
        forward.end(preReadBody);
      } else {
        req.pipe(forward);
      }
    };

    const proxyUpgradeToBackend = (
      req: IncomingMessage,
      socket: net.Socket,
      head: Buffer,
      callerOrigin: string
    ) => {
      const target = new URL(fakeE2eeCloud.baseUrl);
      const headers: http.OutgoingHttpHeaders = {
        ...req.headers,
        host: target.host,
        'x-lody-public-origin': callerOrigin,
      };
      const forward = http.request({
        hostname: target.hostname,
        port: target.port,
        path: req.url,
        headers,
        agent: false,
      });
      socket.on('error', () => forward.destroy());
      socket.once('close', () => forward.destroy());
      forward.on('error', () => socket.destroy());
      forward.on('response', (response) => {
        response.resume();
        if (response.statusCode === 401) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          return;
        }
        socket.destroy();
      });
      forward.on('upgrade', (response, remote, initial) => {
        remote.once('close', () => socket.destroy());
        remote.on('error', () => socket.destroy());
        socket.once('close', () => remote.destroy());
        const rawHeaders = response.rawHeaders
          .map((value, index) => value + (index % 2 ? '\r\n' : ': '))
          .join('');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\n${rawHeaders}\r\n`);
        if (initial.length) socket.write(initial);
        if (head.length) remote.write(head);
        socket.pipe(remote).pipe(socket);
      });
      forward.end();
    };

    const handleGatewayRequest = async (
      req: IncomingMessage,
      res: ServerResponse,
      callerOrigin: string
    ) => {
      applyCorsHeaders(req, res, iosStreamsOrigin(callerOrigin));
      const method = (req.method ?? 'GET').toUpperCase();
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url ?? '/', callerOrigin);
      const pathname = url.pathname;
      const split = options.splitOrigins && callerOrigin !== internalHttpOrigin;
      const readScannedBody = async (routeOverride?: string): Promise<Buffer> => {
        const raw = await readRequestBody(req);
        fakeE2eeCloud.scanHttp(req, url, raw, routeOverride);
        return raw;
      };

      try {
        if (pathname === '/api/query' && method === 'POST') {
          const rawBody = await readRequestBody(req);
          let parsed: { path?: string; args?: unknown; format?: string } = {};
          try {
            parsed = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : {};
          } catch {}
          const isValidateToken = parsed.path === 'deviceAuth:validateCliToken';
          if (split && callerOrigin === siteOrigin && !isValidateToken) {
            fakeE2eeCloud.scanHttp(req, url, rawBody);
            sendJson(res, 403, { error: 'Forbidden' });
            return;
          }
          if (isValidateToken && parsed.format === undefined) {
            fakeE2eeCloud.scanHttp(req, url, rawBody, 'deviceAuth:validateCliToken');
            const argObj = (Array.isArray(parsed.args) ? parsed.args[0] : parsed.args) as
              | { token?: unknown }
              | undefined;
            const tok = String(argObj?.token ?? '').trim();
            const hit = tok ? cliTokens.get(tok) : undefined;
            const u = hit ? authUsers.get(hit.userId) : undefined;
            if (!u) {
              sendJson(res, 200, { valid: false, reason: 'invalid_token' });
              return;
            }
            sendJson(res, 200, {
              valid: true,
              userId: u.id,
              user: { id: u.id, email: u.email, name: u.name },
            });
            return;
          }
          proxyHttpToBackend(req, res, callerOrigin, rawBody);
          return;
        }
        if (split && callerOrigin === siteOrigin) {
          if (pathname === '/api/mutation') {
            res.writeHead(410, { 'content-type': 'text/plain' });
            res.end('Mutation proxy is disabled');
            return;
          }
          if (pathname === '/api/action') {
            sendJson(res, 403, { error: 'Forbidden' });
            return;
          }
        }
        if (pathname === '/.well-known/lody-configuration' && method === 'GET') {
          sendJson(res, 200, {
            schemaVersion: 1,
            instanceId: `lody-mobile-selfhost-${sandbox.runId.slice(0, 8)}`,
            controlApiUrl: split ? publicOrigin : callerOrigin,
            authIssuerUrl: split ? siteOrigin : callerOrigin,
            siteOrigin: split ? siteOrigin : callerOrigin,
            authMethods: [{ kind: 'personal_access_token' }, { kind: 'browser_token_exchange' }],
            streamsSyncUrl: split ? streamsOrigin : callerOrigin,
            blobServiceUrl: split ? workerOrigin : callerOrigin,
            capabilities: {
              features: {
                capabilities: [
                  'cloudSync',
                  'cloudAccount',
                  'multiWorkspace',
                  'teamSharing',
                  'scmIntegration',
                  'notifications',
                ],
              },
              rpcSecretV2: false,
            },
          });
          return;
        }

        if (pathname === '/__reset' && method === 'POST') {
          const raw = await readRequestBody(req);
          let hard = false;
          if (raw.length > 0) {
            try {
              const parsed = JSON.parse(raw.toString('utf8')) as { hard?: boolean };
              hard = Boolean(parsed.hard);
            } catch {
              sendJson(res, 400, { error: 'invalid_json' });
              return;
            }
          }
          sendJson(res, 200, await resetServerState(hard));
          return;
        }

        if (pathname === '/__state' && method === 'GET') {
          sendJson(res, 200, await getDiagnosticState());
          return;
        }

        if (pathname === '/__streams-gateway-override' && method === 'GET') {
          sendJson(res, 200, { ok: true, gatewayBaseUrl: overrideGatewayBaseUrl });
          return;
        }

        if (pathname === '/__streams-gateway-override' && method === 'POST') {
          const raw = await readRequestBody(req);
          let nextUrl: string | null = null;
          let once = false;
          if (raw.length > 0) {
            try {
              const parsed = JSON.parse(raw.toString('utf8')) as {
                url?: unknown;
                once?: unknown;
              };
              if (parsed.url === null || parsed.url === undefined) {
                nextUrl = null;
              } else if (typeof parsed.url === 'string' && parsed.url.trim().length > 0) {
                nextUrl = parsed.url.trim();
              } else {
                sendJson(res, 400, { error: 'invalid_url' });
                return;
              }
              once = Boolean(parsed.once);
            } catch {
              sendJson(res, 400, { error: 'invalid_json' });
              return;
            }
          }
          overrideGatewayBaseUrl = nextUrl;
          overrideGatewayOnce = nextUrl !== null && once;
          sendJson(res, 200, { ok: true, gatewayBaseUrl: overrideGatewayBaseUrl });
          return;
        }

        if (
          pathname.startsWith('/api/auth/') &&
          method !== 'GET' &&
          method !== 'HEAD' &&
          method !== 'OPTIONS' &&
          typeof req.headers.cookie === 'string' &&
          req.headers.cookie.trim().length > 0 &&
          !isTrustedAuthOrigin(req.headers.origin)
        ) {
          sendJson(res, 403, {
            code: 'MISSING_OR_NULL_ORIGIN',
            message: 'Missing or null origin',
          });
          return;
        }

        if (pathname === '/login' && method === 'GET') {
          const params = validateElectronLoginParams((key) => url.searchParams.get(key));
          if (!params) {
            sendHtml(
              res,
              400,
              '<!doctype html><html lang="en"><head><meta charset="utf-8" /></head><body><p>Invalid desktop login request.</p></body></html>'
            );
            return;
          }
          sendHtml(res, 200, renderElectronLoginHtml(params));
          return;
        }

        if (pathname === '/login' && method === 'POST') {
          const raw = await readBoundedRequestBody(req, ELECTRON_AUTH_MAX_BODY_BYTES);
          if (!raw) {
            sendHtml(
              res,
              413,
              '<!doctype html><html lang="en"><head><meta charset="utf-8" /></head><body><p>Request too large.</p></body></html>'
            );
            return;
          }
          const form = new URLSearchParams(raw.toString('utf8'));
          const params = validateElectronLoginParams((key) => form.get(key));
          if (!params) {
            sendHtml(
              res,
              400,
              '<!doctype html><html lang="en"><head><meta charset="utf-8" /></head><body><p>Invalid desktop login request.</p></body></html>'
            );
            return;
          }
          const lookupEmail = String(form.get('email') ?? '')
            .trim()
            .toLowerCase();
          const submittedPassword = String(form.get('password') ?? '');
          const user = authUsersByEmail.get(lookupEmail);
          if (!user || !constantTimeEqual(user.password, submittedPassword)) {
            sendHtml(res, 401, renderElectronLoginHtml(params, 'Invalid email or password'));
            return;
          }
          const now = Date.now();
          for (const [k, entry] of electronAuthCodes) {
            if (entry.expiresAt <= now) electronAuthCodes.delete(k);
          }
          if (electronAuthCodes.size >= ELECTRON_AUTH_CODES_MAX) {
            sendHtml(res, 429, renderElectronLoginHtml(params, 'Too many pending login attempts'));
            return;
          }
          const code = `el_code_${randomBytes(24).toString('base64url')}`;
          electronAuthCodes.set(code, {
            code,
            userId: user.id,
            state: params.state,
            codeChallenge: params.codeChallenge,
            expiresAt: now + ELECTRON_AUTH_CODE_TTL_MS,
            channel: params.channel,
          });
          issueAuthSession(user, res);
          const payload = Buffer.from(
            JSON.stringify({ identifier: code, state: params.state }),
            'utf8'
          ).toString('base64url');
          const callbackUrl = `${resolveElectronCallbackProtocol(params.channel)}://auth/callback#token=${encodeURIComponent(payload)}`;
          sendHtml(
            res,
            200,
            `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Continue to Lody</title></head>
<body>
  <h1>Signed in</h1>
  <p>Open the desktop app to finish signing in.</p>
  <a data-testid="desktop-callback" href="${escapeHtml(callbackUrl)}">Open Lody</a>
</body>
</html>`
          );
          return;
        }

        if (pathname === '/api/auth/electron/token' && method === 'POST') {
          const raw = await readBoundedRequestBody(req, ELECTRON_AUTH_MAX_BODY_BYTES);
          if (!raw) {
            sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', message: 'Payload too large' });
            return;
          }
          let body: { token?: unknown; state?: unknown; code_verifier?: unknown };
          try {
            body = JSON.parse(raw.toString('utf8') || '{}') as typeof body;
          } catch {
            sendJson(res, 400, { code: 'INVALID_JSON', message: 'Invalid JSON body' });
            return;
          }
          const code = typeof body?.token === 'string' ? body.token : '';
          const state = typeof body?.state === 'string' ? body.state : '';
          const codeVerifier = typeof body?.code_verifier === 'string' ? body.code_verifier : '';
          if (
            !code ||
            !state ||
            !codeVerifier ||
            Buffer.byteLength(code, 'utf8') > ELECTRON_PKCE_FIELD_MAX_BYTES ||
            Buffer.byteLength(state, 'utf8') > ELECTRON_PKCE_FIELD_MAX_BYTES ||
            Buffer.byteLength(codeVerifier, 'utf8') > ELECTRON_PKCE_FIELD_MAX_BYTES
          ) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid token exchange body' });
            return;
          }
          const entry = electronAuthCodes.get(code);
          if (!entry) {
            sendJson(res, 400, { code: 'INVALID_CODE', message: 'Authorization code is invalid' });
            return;
          }
          // Single-use: consume before verification so failed attempts cannot replay.
          electronAuthCodes.delete(code);
          if (entry.expiresAt <= Date.now()) {
            sendJson(res, 400, { code: 'EXPIRED_CODE', message: 'Authorization code expired' });
            return;
          }
          const computedChallenge = createHash('sha256')
            .update(codeVerifier, 'utf8')
            .digest('base64url');
          if (
            !constantTimeEqual(state, entry.state) ||
            !constantTimeEqual(computedChallenge, entry.codeChallenge)
          ) {
            sendJson(res, 400, { code: 'INVALID_CODE', message: 'PKCE verification failed' });
            return;
          }
          const user = authUsers.get(entry.userId);
          if (!user) {
            sendJson(res, 401, { code: 'INVALID_USER', message: 'User not found' });
            return;
          }
          const { token, session, safeUser } = issueAuthSession(user, res);
          sendJson(res, 200, {
            token,
            user: safeUser,
            session,
          });
          return;
        }

        if (pathname === '/api/auth/sign-in/email' && method === 'POST') {
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            email?: string;
            password?: string;
          };
          const lookupEmail = String(body.email ?? '')
            .trim()
            .toLowerCase();
          const user = authUsersByEmail.get(lookupEmail);
          if (!user || user.password !== String(body.password ?? '')) {
            sendJson(res, 401, {
              code: 'INVALID_EMAIL_OR_PASSWORD',
              message: 'Invalid email or password',
            });
            return;
          }
          const { token, session, safeUser } = issueAuthSession(user, res);
          sendJson(res, 200, {
            redirect: false,
            token,
            url: null,
            user: safeUser,
            session,
          });
          return;
        }

        if (pathname === '/api/auth/sign-up/email' && method === 'POST') {
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            email?: string;
            password?: string;
            name?: string;
          };
          const rawEmail = String(body.email ?? '').trim();
          const lowerEmail = rawEmail.toLowerCase();
          if (!lowerEmail || !body.password) {
            sendJson(res, 400, { code: 'INVALID_INPUT', message: 'Email and password required' });
            return;
          }
          if (authUsersByEmail.has(lowerEmail)) {
            sendJson(res, 422, { code: 'USER_ALREADY_EXISTS', message: 'User already exists' });
            return;
          }
          const nowIso = new Date().toISOString();
          const newUser: StoredUser = {
            id: randomCrockfordId(32),
            email: rawEmail,
            password: String(body.password),
            name: String(body.name ?? rawEmail.split('@')[0] ?? 'User'),
            emailVerified: true,
            image: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          authUsers.set(newUser.id, newUser);
          authUsersByEmail.set(lowerEmail, newUser);
          const personalOrgId = `ws-${randomUUID().slice(0, 8)}`;
          organizations.set(personalOrgId, {
            id: personalOrgId,
            name: `${newUser.name}'s Workspace`,
            slug: `ws-${newUser.id.slice(-8)}`,
            createdAt: nowIso,
            contentMode: 'plaintext',
            contentModeVersion: 1,
            members: [
              {
                id: `mem-${personalOrgId}-${newUser.id}`,
                organizationId: personalOrgId,
                userId: newUser.id,
                role: 'owner',
                createdAt: nowIso,
                user: { id: newUser.id, name: newUser.name, email: newUser.email, image: null },
              },
            ],
          });
          const token = `ba_tok_${randomBytes(24).toString('hex')}`;
          const session: StoredSession = {
            id: `ba_sess_${randomUUID()}`,
            userId: newUser.id,
            token,
            activeOrganizationId: personalOrgId,
            expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          authSessions.set(token, session);
          const cookieVal = `better-auth.session_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
          if (!options.mirrorCrossDomainCookiesOnly) {
            res.setHeader('Set-Cookie', cookieVal);
          }
          res.setHeader('Set-Better-Auth-Cookie', cookieVal);
          const { password: _, ...safeUser } = newUser;
          sendJson(res, 200, { token, user: safeUser, session });
          return;
        }

        if (pathname === '/api/auth/sign-out' && method === 'POST') {
          await readScannedBody();
          const resolved = resolveSessionFromRequest(req);
          if (resolved) authSessions.delete(resolved.session.token);
          const clearCookie = 'better-auth.session_token=; Path=/; HttpOnly; Max-Age=0';
          if (!options.mirrorCrossDomainCookiesOnly) {
            res.setHeader('Set-Cookie', clearCookie);
          }
          res.setHeader('Set-Better-Auth-Cookie', clearCookie);
          sendJson(res, 200, { success: true });
          return;
        }

        if (pathname === '/api/auth/get-session' && method === 'GET') {
          fakeE2eeCloud.scanHttp(req, url);
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 200, null);
            return;
          }
          const { password: _, ...safeUser } = resolved.user;
          sendJson(res, 200, { user: safeUser, session: resolved.session });
          return;
        }

        if (pathname === '/api/auth/update-user' && method === 'POST') {
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            name?: string;
            image?: string | null;
          };
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          if (typeof body.name === 'string' && body.name.trim()) {
            resolved.user.name = body.name.trim();
          }
          if (body.image !== undefined) {
            resolved.user.image = typeof body.image === 'string' ? body.image : null;
          }
          resolved.user.updatedAt = new Date().toISOString();
          for (const org of organizations.values()) {
            for (const member of org.members) {
              if (member.userId === resolved.user.id) {
                member.user.name = resolved.user.name;
                member.user.image = resolved.user.image;
              }
            }
          }
          const { password: _, ...safeUser } = resolved.user;
          sendJson(res, 200, { status: true, user: safeUser });
          return;
        }

        if (enableNativeReads && callerOrigin === siteOrigin) {
          if (pathname === '/__audit/native-reads' && method === 'GET') {
            sendJson(res, 200, {
              ...readStats,
              ...(enableWrites ? { verifiedWrites } : {}),
              registered: !!readContext,
            });
            return;
          }
          if (pathname === '/api/rpc/identity' && method === 'POST') {
            const actor = resolveSessionFromRequest(req);
            const {
              workspaceId: ws,
              callerDeviceId,
              popPublicKey,
            } = JSON.parse((await readScannedBody()).toString());
            if (
              actor?.user.id !== userId ||
              ws !== workspaceId ||
              !callerDeviceId ||
              Buffer.from(popPublicKey, 'base64url').length !== 32
            ) {
              sendJson(res, 403, {});
              return;
            }
            const authGeneration = randomUUID();
            const token =
              'rpc-identity-v1.' +
              Buffer.from(JSON.stringify({ popPublicKey })).toString('base64url') +
              '.' +
              randomBytes(32).toString('base64url');
            readStats.issued++;
            readGrant = {
              token,
              callerDeviceId,
              authGeneration,
              popPublicKey,
              root: randomBytes(32),
              expiresAt: Date.now() + 900_000,
            };
            sendJson(res, 200, {
              callerDeviceId,
              authGeneration,
              grantToken: token,
              replyRootKey: readGrant.root.toString('base64url'),
              expiresAt: readGrant.expiresAt,
            });
            return;
          }
          const write = enableWrites && pathname === '/api/rpc/authorize-session-write';
          if ((write || pathname === '/api/rpc/authorize-session-read') && method === 'POST') {
            const body = JSON.parse((await readScannedBody()).toString());
            const g = readGrant;
            if (
              req.headers.authorization !== 'Bearer ' + cliToken ||
              !g ||
              body.grantToken !== g.token ||
              Date.now() >= g.expiresAt ||
              body.machineId !== machineId ||
              body.workspaceId !== workspaceId ||
              body.callerDeviceId !== g.callerDeviceId ||
              body.authGeneration !== g.authGeneration ||
              !body.sessionId ||
              (write &&
                (body.sessionOwnerUserId !== userId || body.localProjectId !== localProjectId)) ||
              body.sessionId !== body.ownerSessionId
            ) {
              sendJson(res, 403, {});
              return;
            }
            if (write) verifiedWrites++;
            else readStats.verified++;
            const replyKey = createHmac('sha256', g.root)
              .update('lody.rpc.machine.v1\0' + machineId)
              .digest('base64url');
            sendJson(res, 200, {
              allowed: true,
              ...(write ? { grantedAccess: 'machine-write-pop-v1' } : {}),
              subjectUserId: userId,
              callerDeviceId: g.callerDeviceId,
              authGeneration: g.authGeneration,
              popPublicKey: g.popPublicKey,
              replyKey,
              expiresAt: Math.min(g.expiresAt, Date.now() + 120_000),
            });
            return;
          }
        }
        if (pathname === '/api/session-automation/request-token' && method === 'POST') {
          const caller = resolveAuthorizedUser(req);
          if (!caller) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          let body: Record<string, unknown>;
          try {
            const parsed = JSON.parse((await readScannedBody()).toString('utf8'));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              sendJson(res, 400, { error: 'Invalid JSON body' });
              return;
            }
            body = parsed as Record<string, unknown>;
          } catch {
            sendJson(res, 400, { error: 'Invalid JSON body' });
            return;
          }
          const allowedKeys = new Set([
            'workspaceId',
            'machineId',
            'sessionId',
            'runtimeNonce',
            'requestId',
            'responseKey',
            'operation',
          ]);
          const isNonEmptyStr = (v: unknown): v is string =>
            typeof v === 'string' && v.length > 0 && v.length <= 512;
          const isUuid = (v: unknown): v is string =>
            typeof v === 'string' &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
          const isValidOp = (op: unknown): boolean => {
            if (!op || typeof op !== 'object' || Array.isArray(op)) return false;
            const o = op as Record<string, unknown>;
            if (o.type === 'interactions') {
              return (
                Object.keys(o).length === 2 &&
                typeof o.digest === 'string' &&
                /^[0-9a-f]{64}$/.test(o.digest)
              );
            }
            if (o.type === 'settings') return Object.keys(o).length === 1;
            if (o.type === 'cancel') return Object.keys(o).length === 2 && isNonEmptyStr(o.id);
            if (o.type === 'list') {
              return (
                Object.keys(o).length === 1 ||
                (Object.keys(o).length === 2 && isNonEmptyStr(o.after))
              );
            }
            if (o.type === 'configure') {
              return Object.keys(o).length === 2 && !!o.settings && typeof o.settings === 'object';
            }
            return false;
          };
          const isResponseKey = (v: unknown): boolean => {
            if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
            const o = v as Record<string, unknown>;
            return (
              Object.keys(o).length === 4 &&
              o.type === 'rpc-secret-public-key-v2' &&
              o.algorithm === 'XWING-HPKE-CHACHA20POLY1305' &&
              typeof o.keyId === 'string' &&
              o.keyId.length >= 1 &&
              o.keyId.length <= 128 &&
              /^[A-Za-z0-9_-]+$/.test(o.keyId) &&
              typeof o.publicKey === 'string' &&
              o.publicKey.length === 1622 &&
              /^[A-Za-z0-9_-]+$/.test(o.publicKey)
            );
          };
          if (
            Object.keys(body).some((k) => !allowedKeys.has(k)) ||
            !isNonEmptyStr(body.workspaceId) ||
            !isNonEmptyStr(body.machineId) ||
            !isNonEmptyStr(body.sessionId) ||
            !isUuid(body.runtimeNonce) ||
            !isUuid(body.requestId) ||
            !isResponseKey(body.responseKey) ||
            !isValidOp(body.operation)
          ) {
            sendJson(res, 400, { error: 'Invalid automation intent' });
            return;
          }
          const wsOrg = organizations.get(body.workspaceId);
          if (!wsOrg || !wsOrg.members.some((m) => m.userId === caller.id)) {
            sendJson(res, 403, { error: 'Forbidden' });
            return;
          }
          const now = Date.now();
          for (const [tok, entry] of automationControlTokens.entries()) {
            if (entry.expiresAt <= now) automationControlTokens.delete(tok);
          }
          const requestToken = `sat_${randomBytes(24).toString('base64url')}`;
          automationControlTokens.set(requestToken, {
            intent: { ...body, requesterUserId: caller.id },
            requesterUserId: caller.id,
            expiresAt: now + 60_000,
          });
          sendJson(res, 200, { requestToken, requesterUserId: caller.id });
          return;
        }
        if (pathname === '/api/session-automation/verify' && method === 'POST') {
          const authHeader = req.headers.authorization;
          const bearer =
            typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)
              ? authHeader.replace(/^Bearer\s+/i, '').trim()
              : '';
          const cliHit = bearer ? cliTokens.get(bearer) : undefined;
          if (!cliHit) {
            sendJson(res, 401, { error: 'Unauthorized' });
            return;
          }
          let body: { intent?: unknown; requestToken?: unknown };
          try {
            const parsed = JSON.parse((await readScannedBody()).toString('utf8'));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              sendJson(res, 400, { error: 'Invalid JSON body' });
              return;
            }
            body = parsed as { intent?: unknown; requestToken?: unknown };
          } catch {
            sendJson(res, 400, { error: 'Invalid JSON body' });
            return;
          }
          if (typeof body.requestToken !== 'string' || !body.requestToken) {
            sendJson(res, 403, { error: 'Invalid token' });
            return;
          }
          const entry = automationControlTokens.get(body.requestToken);
          // Single-use proof: consume before comparison so invalid probes cannot replay.
          automationControlTokens.delete(body.requestToken);
          if (!entry || entry.expiresAt <= Date.now()) {
            sendJson(res, 403, { error: 'Token expired or unknown' });
            return;
          }
          const canonicalize = (v: unknown): unknown => {
            if (Array.isArray(v)) return v.map(canonicalize);
            if (v && typeof v === 'object') {
              const sorted: Record<string, unknown> = {};
              for (const k of Object.keys(v as Record<string, unknown>).sort()) {
                sorted[k] = canonicalize((v as Record<string, unknown>)[k]);
              }
              return sorted;
            }
            return v;
          };
          if (
            JSON.stringify(canonicalize(body.intent)) !== JSON.stringify(canonicalize(entry.intent))
          ) {
            sendJson(res, 403, { error: 'Intent mismatch' });
            return;
          }
          const wsId = String(entry.intent.workspaceId);
          const wsOrg = organizations.get(wsId);
          if (!wsOrg || !wsOrg.members.some((m) => m.userId === cliHit.userId)) {
            sendJson(res, 403, { error: 'Forbidden' });
            return;
          }
          sendJson(res, 200, {
            requesterUserId: entry.requesterUserId,
            expiresAt: entry.expiresAt,
          });
          return;
        }
        if (pathname === '/api/auth/convex/token' && method === 'GET') {
          fakeE2eeCloud.scanHttp(req, url);
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          sendJson(res, 200, {
            token: signJwt(resolved.user, resolved.session, callerOrigin),
          });
          return;
        }

        if (pathname === '/api/auth/organization/list' && method === 'GET') {
          fakeE2eeCloud.scanHttp(req, url);
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const list = getUserOrganizations(resolved.user.id).map((org) =>
            serializeOrgForBetterAuth(org, resolved.user.id)
          );
          sendJson(res, 200, list);
          return;
        }

        if (pathname === '/api/auth/device/code' && method === 'POST') {
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            client_id?: string;
          };
          const deviceCode = randomBytes(24).toString('hex');
          const userCode = randomBytes(4).toString('hex').toUpperCase();
          deviceCodes.set(deviceCode, {
            deviceCode,
            userCode,
            clientId: String(body.client_id ?? 'lody-cli'),
            expiresAt: Date.now() + 10 * 60 * 1000,
            status: 'pending',
            userId: null,
            cliToken: null,
          });
          sendJson(res, 200, {
            device_code: deviceCode,
            user_code: userCode,
            verification_uri: `${callerOrigin}/device`,
            verification_uri_complete: `${callerOrigin}/device?user_code=${userCode}`,
            expires_in: 600,
            interval: 1,
          });
          return;
        }

        if (pathname === '/api/auth/device' && method === 'GET') {
          fakeE2eeCloud.scanHttp(req, url);
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const rawCode = (url.searchParams.get('user_code') ?? '')
            .replace(/-/g, '')
            .trim()
            .toUpperCase();
          const entry = [...deviceCodes.values()].find((item) => item.userCode === rawCode);
          if (!entry || Date.now() >= entry.expiresAt) {
            sendJson(res, 404, {
              error: 'invalid_user_code',
              message: 'Invalid or expired user code',
            });
            return;
          }
          sendJson(res, 200, {
            user_code: entry.userCode,
            client_id: entry.clientId,
            status: entry.status,
          });
          return;
        }

        if (
          (pathname === '/api/cli/device/approve' || pathname === '/api/auth/device/approve') &&
          method === 'POST'
        ) {
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            userCode?: string;
            user_code?: string;
          };
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { error: 'Unauthenticated' });
            return;
          }
          const rawCode = String(body.userCode ?? body.user_code ?? '')
            .replace(/-/g, '')
            .trim()
            .toUpperCase();
          const entry = [...deviceCodes.values()].find((item) => item.userCode === rawCode);
          if (!entry || Date.now() >= entry.expiresAt) {
            sendJson(res, 404, { error: 'invalid_user_code' });
            return;
          }
          const mintedCliToken = `lody_cli_${randomBytes(24).toString('hex')}`;
          cliTokens.set(mintedCliToken, { userId: resolved.user.id });
          entry.status = 'approved';
          entry.userId = resolved.user.id;
          entry.cliToken = mintedCliToken;
          sendJson(res, 200, { ok: true, apiKey: mintedCliToken });
          return;
        }

        if (pathname === '/api/auth/device/token' && method === 'POST') {
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            device_code?: string;
          };
          const entry = deviceCodes.get(String(body.device_code ?? ''));
          if (!entry || Date.now() >= entry.expiresAt) {
            sendJson(res, 400, { error: 'expired_token' });
            return;
          }
          if (entry.status === 'pending' || !entry.cliToken) {
            sendJson(res, 400, { error: 'authorization_pending' });
            return;
          }
          if (entry.status === 'denied') {
            sendJson(res, 400, { error: 'access_denied' });
            return;
          }
          sendJson(res, 200, {
            access_token: entry.cliToken,
            token_type: 'Bearer',
            expires_in: 3600,
          });
          return;
        }

        if (pathname === '/api/cli/machine-pairing/create' && method === 'POST') {
          const raw = await readScannedBody();
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { error: 'Unauthenticated' });
            return;
          }
          let ws: unknown;
          try {
            ws = JSON.parse(raw.toString('utf8'))?.workspaceId;
          } catch {
            sendJson(res, 400, { error: 'Invalid JSON body' });
            return;
          }
          if (typeof ws !== 'string' || !ws) {
            sendJson(res, 400, { error: 'Invalid JSON body' });
            return;
          }
          const org = getUserOrganizations(resolved.user.id).find((o) => o.id === ws);
          if (org?.contentMode !== 'plaintext') {
            sendJson(res, 403, { error: 'Forbidden' });
            return;
          }
          const now = Date.now();
          const active = [...machinePairings.values()].filter(
            ({ userId, request }) =>
              userId === resolved.user.id && request.status === 'pending' && request.expiresAt > now
          );
          if (active.length >= 5) {
            sendJson(res, 429, { error: 'Too many active pairing requests' });
            return;
          }
          const token = MACHINE_PAIRING_TOKEN_PREFIX + randomBytes(32).toString('base64url');
          const request: MachinePairingView = {
            id: randomUUID(),
            status: 'pending',
            expiresAt: now + MACHINE_PAIRING_TTL_MS,
          };
          machinePairings.set(request.id, {
            userId: resolved.user.id,
            workspaceId: ws,
            tokenHash: sha256Hex(token),
            request,
          });
          sendJson(res, 200, { request, token });
          return;
        }

        if (pathname === '/api/cli/api-key/create' && method === 'POST') {
          fakeE2eeCloud.scanHttp(req, url);
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { error: 'Unauthorized' });
            return;
          }
          const apiKeyId = `key_${randomBytes(12).toString('hex')}`;
          const apiKey = `lody_cli_${randomBytes(24).toString('hex')}`;
          cliTokens.set(apiKey, { userId: resolved.user.id });
          cliApiKeysById.set(apiKeyId, { apiKey, userId: resolved.user.id });
          sendJson(res, 200, { apiKey, apiKeyId });
          return;
        }

        if (pathname === '/api/cli/api-key/revoke' && method === 'POST') {
          fakeE2eeCloud.scanHttp(req, url);
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { error: 'Unauthorized' });
            return;
          }
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            keyId?: string;
          };
          const keyId = String(body.keyId ?? '').trim();
          const entry = keyId ? cliApiKeysById.get(keyId) : undefined;
          if (entry && entry.userId === resolved.user.id) {
            cliApiKeysById.delete(keyId);
            cliTokens.delete(entry.apiKey);
          }
          sendJson(res, 200, { success: true });
          return;
        }

        if (pathname === '/api/cli/machine-pairing/exchange' && method === 'POST') {
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            token?: string;
            machineId?: string;
            machineName?: string;
          };
          const tok = String(body.token ?? '').trim();
          const tokHash = tok ? sha256Hex(tok) : '';
          const entry = tokHash
            ? [...machinePairings.values()].find((item) => item.tokenHash === tokHash)
            : undefined;
          if (!entry) {
            sendJson(res, 404, { error: 'Pairing token not found' });
            return;
          }
          if (entry.request.status !== 'pending' || Date.now() >= entry.request.expiresAt) {
            if (entry.request.status === 'pending') entry.request.status = 'expired';
            sendJson(res, 410, { error: 'Pairing token expired or already used' });
            return;
          }
          const hasMachine = typeof body.machineId === 'string' && body.machineId.trim().length > 0;
          entry.request.status = hasMachine ? 'registered' : 'claimed';
          const apiKey = `lody_cli_${randomBytes(24).toString('hex')}`;
          cliTokens.set(apiKey, { userId: entry.userId });
          if (hasMachine) {
            ensureMachineRegistered(entry.workspaceId, String(body.machineId).trim(), entry.userId);
          }
          sendJson(res, 200, { apiKey });
          return;
        }

        if (pathname === '/api/auth/organization/get-active-member-role' && method === 'GET') {
          fakeE2eeCloud.scanHttp(req, url);
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const queryOrgId =
            url.searchParams.get('organizationId') ?? resolved.session.activeOrganizationId;
          const org = queryOrgId ? organizations.get(queryOrgId) : undefined;
          const callerMember = org?.members.find((m) => m.userId === resolved.user.id);
          if (!org || !callerMember) {
            sendJson(res, 403, {
              code: 'YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION',
              message: 'You are not a member of this organization',
            });
            return;
          }
          const requestedUserId = url.searchParams.get('userId');
          const targetMember = requestedUserId
            ? org.members.find((m) => m.userId === requestedUserId)
            : callerMember;
          if (!targetMember) {
            sendJson(res, 403, {
              code: 'YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION',
              message: 'You are not a member of this organization',
            });
            return;
          }
          sendJson(res, 200, { role: targetMember.role });
          return;
        }

        const listMembers = pathname === '/api/auth/organization/list-members';
        if (
          (listMembers || pathname === '/api/auth/organization/get-full-organization') &&
          method === 'GET'
        ) {
          fakeE2eeCloud.scanHttp(req, url);
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const queryOrgId = url.searchParams.get('organizationId');
          const querySlug = url.searchParams.get('organizationSlug');
          const userOrgs = getUserOrganizations(resolved.user.id);
          const targetOrg = queryOrgId
            ? userOrgs.find((o) => o.id === queryOrgId)
            : querySlug
              ? userOrgs.find((o) => o.slug === querySlug)
              : (userOrgs.find((o) => o.id === resolved.session.activeOrganizationId) ??
                userOrgs[0]);
          if (!targetOrg) {
            sendJson(res, 404, {
              code: 'ORGANIZATION_NOT_FOUND',
              message: 'Organization not found',
            });
            return;
          }
          if (listMembers) {
            const offset = Number(url.searchParams.get('offset') ?? 0);
            const limit = Number(url.searchParams.get('limit') ?? 100);
            if (
              !Number.isSafeInteger(offset) ||
              offset < 0 ||
              !Number.isSafeInteger(limit) ||
              limit < 1
            ) {
              sendJson(res, 400, { code: 'INVALID_PAGINATION' });
              return;
            }
            const { members } = targetOrg;
            sendJson(res, 200, {
              members: members.slice(offset, offset + limit),
              total: members.length,
            });
            return;
          }
          sendJson(res, 200, serializeOrgForBetterAuth(targetOrg, resolved.user.id));
          return;
        }

        if (pathname === '/api/auth/organization/set-active' && method === 'POST') {
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            organizationId?: string | null;
            organizationSlug?: string;
          };
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          if (body.organizationId === null) {
            resolved.session.activeOrganizationId = null;
            resolved.session.updatedAt = new Date().toISOString();
            sendJson(res, 200, null);
            return;
          }
          const userOrgs = getUserOrganizations(resolved.user.id);
          const targetOrg = body.organizationId
            ? userOrgs.find((o) => o.id === body.organizationId)
            : body.organizationSlug
              ? userOrgs.find((o) => o.slug === body.organizationSlug)
              : undefined;
          if (!targetOrg) {
            sendJson(res, 404, {
              code: 'ORGANIZATION_NOT_FOUND',
              message: 'Organization not found',
            });
            return;
          }
          resolved.session.activeOrganizationId = targetOrg.id;
          resolved.session.updatedAt = new Date().toISOString();
          sendJson(res, 200, serializeOrgForBetterAuth(targetOrg, resolved.user.id));
          return;
        }

        if (pathname === '/api/auth/organization/create' && method === 'POST') {
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            name?: string;
            slug?: string;
          };
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const name = String(body.name ?? '').trim();
          const slug = String(body.slug ?? '').trim();
          if (!name || !slug) {
            sendJson(res, 400, { code: 'INVALID_INPUT', message: 'name and slug are required' });
            return;
          }
          if ([...organizations.values()].some((o) => o.slug === slug)) {
            sendJson(res, 409, {
              code: 'ORGANIZATION_ALREADY_EXISTS',
              message: 'Workspace slug already exists',
            });
            return;
          }
          const nowIso = new Date().toISOString();
          const newOrg: StoredOrg = {
            id: `ws-${randomUUID().slice(0, 8)}`,
            name,
            slug,
            createdAt: nowIso,
            contentMode: 'plaintext',
            contentModeVersion: 1,
            members: [
              {
                id: `mem-${slug}-${resolved.user.id}`,
                organizationId: slug,
                userId: resolved.user.id,
                role: 'owner',
                createdAt: nowIso,
                user: {
                  id: resolved.user.id,
                  name: resolved.user.name,
                  email: resolved.user.email,
                  image: resolved.user.image,
                },
              },
            ],
          };
          newOrg.members[0]!.organizationId = newOrg.id;
          organizations.set(newOrg.id, newOrg);
          resolved.session.activeOrganizationId = newOrg.id;
          resolved.session.updatedAt = nowIso;
          sendJson(res, 200, serializeOrgForBetterAuth(newOrg, resolved.user.id));
          return;
        }

        if (pathname === '/api/auth/organization/delete' && method === 'POST') {
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            organizationId?: string;
          };
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const targetId = String(body.organizationId ?? '');
          const org = organizations.get(targetId);
          if (!org) {
            sendJson(res, 404, {
              code: 'ORGANIZATION_NOT_FOUND',
              message: 'Organization not found',
            });
            return;
          }
          const callerMember = org.members.find((m) => m.userId === resolved.user.id);
          if (!callerMember || callerMember.role !== 'owner') {
            sendJson(res, 403, {
              code: 'YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_ORGANIZATION',
              message: 'Only the organization owner can delete it',
            });
            return;
          }
          organizations.delete(targetId);
          for (const [invId, inv] of [...orgInvitations.entries()]) {
            if (inv.organizationId === targetId) orgInvitations.delete(invId);
          }
          for (const sess of authSessions.values()) {
            if (sess.activeOrganizationId === targetId) {
              sess.activeOrganizationId = null;
            }
          }
          if (fakeE2eeCloud.hasWorkspace(targetId)) {
            await callFakeE2eeConvex('action', 'e2eeWorkspaces:deleteWorkspace', {
              workspaceId: targetId,
            });
          }
          sendJson(res, 200, serializeOrgForBetterAuth(org, resolved.user.id));
          return;
        }

        if (pathname === '/api/auth/organization/invite-member' && method === 'POST') {
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            email?: string;
            role?: 'owner' | 'admin' | 'member' | 'guest';
            organizationId?: string;
            resend?: boolean;
          };
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const targetOrgId = String(
            body.organizationId ?? resolved.session.activeOrganizationId ?? ''
          );
          const org = organizations.get(targetOrgId);
          if (!org) {
            sendJson(res, 404, {
              code: 'ORGANIZATION_NOT_FOUND',
              message: 'Organization not found',
            });
            return;
          }
          const callerMember = org.members.find((m) => m.userId === resolved.user.id);
          if (!callerMember || !['owner', 'admin'].includes(callerMember.role)) {
            sendJson(res, 403, {
              code: 'YOU_ARE_NOT_ALLOWED_TO_INVITE_USERS_TO_THIS_ORGANIZATION',
              message: 'Forbidden',
            });
            return;
          }
          const targetEmail = String(body.email ?? '')
            .trim()
            .toLowerCase();
          if (!targetEmail) {
            sendJson(res, 400, { code: 'INVALID_INPUT', message: 'Email is required' });
            return;
          }
          if (org.members.some((m) => m.user.email.toLowerCase() === targetEmail)) {
            sendJson(res, 400, {
              code: 'USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION',
              message: 'User is already a member',
            });
            return;
          }
          const existingPending = [...orgInvitations.values()].find(
            (inv) =>
              inv.organizationId === org.id &&
              inv.email === targetEmail &&
              inv.status === 'pending' &&
              Date.now() < inv.expiresAt
          );
          if (existingPending && !body.resend) {
            sendJson(res, 400, {
              code: 'USER_ALREADY_INVITED_TO_THIS_ORGANIZATION',
              message: 'User already invited',
            });
            return;
          }
          if (existingPending) {
            existingPending.expiresAt = Date.now() + 48 * 60 * 60 * 1000;
            existingPending.role = body.role ?? existingPending.role;
            sendJson(res, 200, serializeInvitationForBetterAuth(existingPending, org));
            return;
          }
          const inv: StoredOrgInvitation = {
            id: `inv_${randomUUID().slice(0, 12)}`,
            organizationId: org.id,
            email: targetEmail,
            role: body.role ?? 'member',
            status: 'pending',
            inviterId: resolved.user.id,
            inviterEmail: resolved.user.email,
            expiresAt: Date.now() + 48 * 60 * 60 * 1000,
            createdAt: new Date().toISOString(),
          };
          orgInvitations.set(inv.id, inv);
          sendJson(res, 200, serializeInvitationForBetterAuth(inv, org));
          return;
        }

        if (pathname === '/api/auth/organization/get-invitation' && method === 'GET') {
          fakeE2eeCloud.scanHttp(req, url);
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const invId = String(url.searchParams.get('id') ?? '');
          const inv = orgInvitations.get(invId);
          const org = inv ? organizations.get(inv.organizationId) : undefined;
          if (!inv || !org) {
            sendJson(res, 404, { code: 'INVITATION_NOT_FOUND', message: 'Invitation not found' });
            return;
          }
          if (inv.status !== 'pending' || Date.now() >= inv.expiresAt) {
            sendJson(res, 400, { code: 'INVITATION_EXPIRED', message: 'Invitation expired' });
            return;
          }
          if (inv.email.toLowerCase() !== resolved.user.email.toLowerCase()) {
            sendJson(res, 403, {
              code: 'YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION',
              message: 'You are not the recipient of the invitation',
            });
            return;
          }
          sendJson(res, 200, serializeInvitationForBetterAuth(inv, org));
          return;
        }

        if (pathname === '/api/auth/organization/list-invitations' && method === 'GET') {
          fakeE2eeCloud.scanHttp(req, url);
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const queryOrgId =
            url.searchParams.get('organizationId') ?? resolved.session.activeOrganizationId;
          const org = queryOrgId ? organizations.get(queryOrgId) : undefined;
          if (!org || !org.members.some((m) => m.userId === resolved.user.id)) {
            sendJson(res, 404, {
              code: 'ORGANIZATION_NOT_FOUND',
              message: 'Organization not found',
            });
            return;
          }
          const items = [...orgInvitations.values()]
            .filter((inv) => inv.organizationId === org.id)
            .map((inv) => serializeInvitationForBetterAuth(inv, org));
          sendJson(res, 200, items);
          return;
        }

        if (pathname === '/api/auth/organization/cancel-invitation' && method === 'POST') {
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            invitationId?: string;
          };
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const inv = orgInvitations.get(String(body.invitationId ?? ''));
          const org = inv ? organizations.get(inv.organizationId) : undefined;
          if (!inv || !org) {
            sendJson(res, 404, { code: 'INVITATION_NOT_FOUND', message: 'Invitation not found' });
            return;
          }
          const callerMember = org.members.find((m) => m.userId === resolved.user.id);
          if (!callerMember || !['owner', 'admin'].includes(callerMember.role)) {
            sendJson(res, 403, { code: 'FORBIDDEN', message: 'Forbidden' });
            return;
          }
          inv.status = 'canceled';
          sendJson(res, 200, serializeInvitationForBetterAuth(inv, org));
          return;
        }

        if (pathname === '/api/auth/organization/accept-invitation' && method === 'POST') {
          const body = JSON.parse((await readScannedBody()).toString('utf8') || '{}') as {
            invitationId?: string;
          };
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const inv = orgInvitations.get(String(body.invitationId ?? ''));
          const org = inv ? organizations.get(inv.organizationId) : undefined;
          if (!inv || !org || inv.status !== 'pending') {
            sendJson(res, 404, { code: 'INVITATION_NOT_FOUND', message: 'Invitation not found' });
            return;
          }
          if (Date.now() >= inv.expiresAt) {
            sendJson(res, 400, { code: 'INVITATION_EXPIRED', message: 'Invitation expired' });
            return;
          }
          if (inv.email.toLowerCase() !== resolved.user.email.toLowerCase()) {
            sendJson(res, 403, {
              code: 'YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION',
              message: 'You are not the recipient of the invitation',
            });
            return;
          }
          inv.status = 'accepted';
          let member = org.members.find((m) => m.userId === resolved.user.id);
          if (!member) {
            member = {
              id: `mem-${org.id}-${resolved.user.id}`,
              organizationId: org.id,
              userId: resolved.user.id,
              role: inv.role,
              createdAt: new Date().toISOString(),
              user: {
                id: resolved.user.id,
                name: resolved.user.name,
                email: resolved.user.email,
                image: resolved.user.image,
              },
            };
            org.members.push(member);
          }
          resolved.session.activeOrganizationId = org.id;
          resolved.session.updatedAt = new Date().toISOString();
          sendJson(res, 200, {
            invitation: serializeInvitationForBetterAuth(inv, org),
            member,
          });
          return;
        }

        const todayAssetRoute = parseTodayAssetRoute(pathname);
        if (todayAssetRoute && todayAssetRoute.kind !== 'chunk') {
          if (!resolveAuthorizedUser(req)) {
            sendJson(res, 401, { error: 'unauthorized' });
            return;
          }
          await handleTodayAssetPlaintext(
            fakeE2eeCloud.todayAssets,
            todayAssetRoute,
            req,
            res,
            method === 'POST' ? await readRequestBody(req) : Buffer.alloc(0)
          );
          return;
        }

        const imgUploadMatch = pathname.match(
          /^\/api\/workspaces\/([^/]+)\/session-images\/upload$/
        );
        if (imgUploadMatch && method === 'POST') {
          if (!resolveAuthorizedUser(req)) {
            sendJson(res, 401, { error: 'unauthorized' });
            return;
          }
          const ws = decodeURIComponent(imgUploadMatch[1]!);
          const contentType = req.headers['content-type'] ?? '';
          const rawBody = await readRequestBody(req);
          let sid = decodeHeaderUtf8(req.headers['x-session-id']) ?? '';
          let fileName = 'image.png';
          let mimeType = 'image/png';
          let bytes: Buffer = Buffer.alloc(0);

          if (contentType.includes('multipart/form-data')) {
            const parsedForm = await new Request('http://localhost/upload', {
              method: 'POST',
              headers: { 'content-type': contentType },
              body: new Uint8Array(rawBody),
            }).formData();
            const formSid = parsedForm.get('sessionId');
            if (typeof formSid === 'string' && formSid.trim()) sid = formSid.trim();
            const filePart = parsedForm.get('file');
            if (filePart && typeof filePart !== 'string') {
              fileName = filePart.name || 'image.png';
              mimeType = (filePart.type || 'image/png').split(';')[0]!.trim().toLowerCase();
              bytes = Buffer.from(await filePart.arrayBuffer());
            }
          } else {
            fileName = decodeHeaderUtf8(req.headers['x-file-name']) ?? 'image.png';
            mimeType = (decodeHeaderUtf8(req.headers['x-file-mime-type']) ?? 'image/png')
              .split(';')[0]!
              .trim()
              .toLowerCase();
            bytes = rawBody;
          }

          if (!sid || bytes.length === 0) {
            sendJson(res, 400, { error: 'missing_session_or_image_bytes' });
            return;
          }
          if (!ALLOWED_IMAGE_MIME_TYPES.has(mimeType)) {
            sendJson(res, 400, { error: `unsupported_image_mime:${mimeType}` });
            return;
          }
          const imageId = `img-${randomUUID().slice(0, 12)}`;
          const uploadedAt = Date.now();
          const storageId = `local-${imageId}`;
          images.set(`${ws}:${sid}:${imageId}`, {
            imageId,
            storageId,
            workspaceId: ws,
            sessionId: sid,
            mimeType,
            fileName,
            sizeBytes: bytes.length,
            uploadedAt,
            bytes,
          });
          sendJson(res, 200, {
            image: {
              type: 'image',
              imageId,
              mimeType,
              fileName,
              sizeBytes: bytes.length,
            },
          });
          return;
        }

        const imgDownloadMatch = pathname.match(
          /^\/api\/workspaces\/([^/]+)\/session-images\/([^/]+)\/([^/]+?)(?:\/thumbnail)?$/
        );
        if (imgDownloadMatch && method === 'GET') {
          if (!resolveAuthorizedUser(req)) {
            sendJson(res, 401, { error: 'unauthorized' });
            return;
          }
          const ws = decodeURIComponent(imgDownloadMatch[1]!);
          const sid = decodeURIComponent(imgDownloadMatch[2]!);
          const imageId = decodeURIComponent(imgDownloadMatch[3]!);
          const stored = images.get(`${ws}:${sid}:${imageId}`);
          if (!stored) {
            sendJson(res, 404, { error: 'image_not_found' });
            return;
          }
          res.writeHead(200, {
            'content-type': stored.mimeType,
            'content-length': String(stored.bytes.length),
            'cache-control': 'private, max-age=31536000, immutable',
          });
          res.end(stored.bytes);
          return;
        }

        const fileUploadMatch = pathname.match(
          /^\/api\/workspaces\/([^/]+)\/session-files\/upload$/
        );
        if (fileUploadMatch && method === 'POST') {
          if (!resolveAuthorizedUser(req)) {
            sendJson(res, 401, { error: 'unauthorized' });
            return;
          }
          const ws = decodeURIComponent(fileUploadMatch[1]!);
          const rawBody = await readRequestBody(req);
          const sid = decodeHeaderUtf8(req.headers['x-session-id']) ?? '';
          const fileName = decodeHeaderUtf8(req.headers['x-file-name']) ?? 'file.bin';
          const mimeType =
            decodeHeaderUtf8(req.headers['x-file-mime-type']) ?? 'application/octet-stream';
          const expectedSha = decodeHeaderUtf8(req.headers['x-file-sha256']) ?? sha256Hex(rawBody);
          const sizeBytes = Number(
            decodeHeaderUtf8(req.headers['x-file-size-bytes']) ?? rawBody.length
          );
          const textPreview = decodeHeaderUtf8(req.headers['x-file-text-preview']) === 'true';

          if (!sid || rawBody.length === 0) {
            sendJson(res, 400, { error: 'missing_session_or_file_bytes' });
            return;
          }
          const actualSha = sha256Hex(rawBody);
          if (actualSha !== expectedSha || rawBody.length !== sizeBytes) {
            sendJson(res, 400, { error: 'hash_or_size_mismatch' });
            return;
          }
          const fileId = `file-${randomUUID().slice(0, 12)}`;
          const storageId = `local-${fileId}`;
          const uploadedAt = Date.now();
          files.set(`${ws}:${sid}:${fileId}`, {
            fileId,
            storageId,
            workspaceId: ws,
            sessionId: sid,
            fileName,
            mimeType,
            sizeBytes,
            sha256: actualSha,
            textPreview,
            uploadedAt,
            bytes: rawBody,
          });
          sendJson(res, 200, {
            file: {
              type: 'file',
              fileId,
              fileName,
              mimeType,
              sizeBytes,
              sha256: actualSha,
              textPreview,
              transport: 'r2',
              uploadedAt,
            },
          });
          return;
        }

        const mpCreateMatch = pathname.match(
          /^\/api\/workspaces\/([^/]+)\/session-files\/multipart\/create$/
        );
        if (mpCreateMatch && method === 'POST') {
          if (!resolveAuthorizedUser(req)) {
            sendJson(res, 401, { error: 'unauthorized' });
            return;
          }
          await readRequestBody(req);
          const ws = decodeURIComponent(mpCreateMatch[1]!);
          const sid = decodeHeaderUtf8(req.headers['x-session-id']) ?? '';
          const fileName = decodeHeaderUtf8(req.headers['x-file-name']) ?? 'file.bin';
          const mimeType =
            decodeHeaderUtf8(req.headers['x-file-mime-type']) ?? 'application/octet-stream';
          const sha256 = decodeHeaderUtf8(req.headers['x-file-sha256']) ?? '';
          const sizeBytes = Number(decodeHeaderUtf8(req.headers['x-file-size-bytes']) ?? 0);
          const textPreview = decodeHeaderUtf8(req.headers['x-file-text-preview']) === 'true';
          if (!sid || !sha256 || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
            sendJson(res, 400, { error: 'invalid_multipart_metadata' });
            return;
          }
          const uploadId = `up-${randomUUID().slice(0, 12)}`;
          const fileId = `mfile-${randomUUID().slice(0, 12)}`;
          multipartUploads.set(uploadId, {
            uploadId,
            fileId,
            workspaceId: ws,
            sessionId: sid,
            fileName,
            mimeType,
            sha256,
            sizeBytes,
            textPreview,
            parts: new Map(),
          });
          sendJson(res, 200, { uploadId, fileId });
          return;
        }

        const mpPartMatch = pathname.match(
          /^\/api\/workspaces\/([^/]+)\/session-files\/multipart\/([^/]+)\/part\/(\d+)$/
        );
        if (mpPartMatch && method === 'PUT') {
          if (!resolveAuthorizedUser(req)) {
            sendJson(res, 401, { error: 'unauthorized' });
            return;
          }
          const uploadId = decodeURIComponent(mpPartMatch[2]!);
          const partNumber = Number(mpPartMatch[3]!);
          const session = multipartUploads.get(uploadId);
          if (!session) {
            sendJson(res, 404, { error: 'upload_not_found' });
            return;
          }
          const partBytes = await readRequestBody(req);
          session.parts.set(partNumber, partBytes);
          sendJson(res, 200, { etag: `etag-${partNumber}-${sha256Hex(partBytes).slice(0, 12)}` });
          return;
        }

        const mpCompleteMatch = pathname.match(
          /^\/api\/workspaces\/([^/]+)\/session-files\/multipart\/([^/]+)\/complete$/
        );
        if (mpCompleteMatch && method === 'POST') {
          if (!resolveAuthorizedUser(req)) {
            sendJson(res, 401, { error: 'unauthorized' });
            return;
          }
          const uploadId = decodeURIComponent(mpCompleteMatch[2]!);
          const session = multipartUploads.get(uploadId);
          if (!session) {
            sendJson(res, 404, { error: 'upload_not_found' });
            return;
          }
          const payload = JSON.parse((await readRequestBody(req)).toString('utf8') || '{}') as {
            parts?: Array<{ partNumber: number; etag: string }>;
          };
          const parts = Array.isArray(payload.parts) ? payload.parts : [];
          const buffers: Buffer[] = [];
          for (const part of parts) {
            const bytes = session.parts.get(Number(part.partNumber));
            if (!bytes) {
              sendJson(res, 400, { error: `missing_part_${part.partNumber}` });
              return;
            }
            buffers.push(bytes);
          }
          const combined = Buffer.concat(buffers);
          const actualSha = sha256Hex(combined);
          if (actualSha !== session.sha256 || combined.length !== session.sizeBytes) {
            sendJson(res, 400, { error: 'multipart_sha_or_size_mismatch' });
            return;
          }
          multipartUploads.delete(uploadId);
          const storageId = `local-${session.fileId}`;
          const uploadedAt = Date.now();
          files.set(`${session.workspaceId}:${session.sessionId}:${session.fileId}`, {
            fileId: session.fileId,
            storageId,
            workspaceId: session.workspaceId,
            sessionId: session.sessionId,
            fileName: session.fileName,
            mimeType: session.mimeType,
            sizeBytes: session.sizeBytes,
            sha256: session.sha256,
            textPreview: session.textPreview,
            uploadedAt,
            bytes: combined,
          });
          sendJson(res, 200, {
            file: {
              type: 'file',
              fileId: session.fileId,
              fileName: session.fileName,
              mimeType: session.mimeType,
              sizeBytes: session.sizeBytes,
              sha256: session.sha256,
              textPreview: session.textPreview,
              transport: 'r2',
              uploadedAt,
            },
          });
          return;
        }

        const mpAbortMatch = pathname.match(
          /^\/api\/workspaces\/([^/]+)\/session-files\/multipart\/([^/]+)$/
        );
        if (mpAbortMatch && method === 'DELETE') {
          if (!resolveAuthorizedUser(req)) {
            sendJson(res, 401, { error: 'unauthorized' });
            return;
          }
          await readRequestBody(req);
          multipartUploads.delete(decodeURIComponent(mpAbortMatch[2]!));
          res.writeHead(204);
          res.end();
          return;
        }

        const fileDownloadMatch = pathname.match(
          /^\/api\/workspaces\/([^/]+)\/session-files\/([^/]+)\/([^/]+)$/
        );
        if (fileDownloadMatch && method === 'GET') {
          if (!resolveAuthorizedUser(req)) {
            sendJson(res, 401, { error: 'unauthorized' });
            return;
          }
          const ws = decodeURIComponent(fileDownloadMatch[1]!);
          const sid = decodeURIComponent(fileDownloadMatch[2]!);
          const fileId = decodeURIComponent(fileDownloadMatch[3]!);
          const stored = files.get(`${ws}:${sid}:${fileId}`);
          if (!stored) {
            sendJson(res, 404, { error: 'file_not_found' });
            return;
          }
          res.writeHead(200, {
            'content-type': stored.mimeType,
            'content-length': String(stored.bytes.length),
            'cache-control': 'private, max-age=31536000, immutable',
          });
          res.end(stored.bytes);
          return;
        }

        proxyHttpToBackend(req, res, callerOrigin);
      } catch (err) {
        recordError(pathname, err);
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
      }
    };

    const internalServer = http.createServer((req, res) => {
      void handleGatewayRequest(req, res, internalHttpOrigin);
    });
    internalServer.on('upgrade', (req, socket, head) => {
      proxyUpgradeToBackend(req, socket as net.Socket, head, internalHttpOrigin);
    });
    await new Promise<void>((done, fail) => {
      internalServer.once('error', fail);
      internalServer.listen(0, '127.0.0.1', () => {
        internalServer.off('error', fail);
        done();
      });
    });
    const internalAddr = internalServer.address() as net.AddressInfo;
    internalHttpOrigin = `http://127.0.0.1:${internalAddr.port}`;
    registerCleanup(async () => {
      internalServer.closeAllConnections?.();
      await new Promise<void>((done) => internalServer.close(() => done()));
    });

    const listenPublic = async (port: number): Promise<string> => {
      let origin = '';
      // A split deployment has no proxy between the Worker and the Streams gateway.
      const wrongListener = (req: IncomingMessage) => {
        if (!options.splitStreams) return false;
        const path = req.url?.split('?')[0];
        const streams = path === '/readyz' || !!path?.startsWith('/ds/');
        return streams !== (origin === streamsOrigin);
      };
      // The second Simulator uses a byte relay. Pin the advertised Streams URL
      // to that relay too, without trusting arbitrary Host or forwarded headers.
      const clientOrigin = (req: IncomingMessage) =>
        peerOrigin && req.headers.host === peerHost ? peerOrigin : origin;
      const serve = (req: IncomingMessage, res: ServerResponse) => {
        if (wrongListener(req)) {
          res.writeHead(404).end();
          return;
        }
        void handleGatewayRequest(req, res, clientOrigin(req));
      };
      const server = tlsBundle
        ? https.createServer(
            {
              cert: readFileSync(tlsBundle.certPath),
              key: readFileSync(tlsBundle.keyPath),
            },
            serve
          )
        : http.createServer(serve);
      server.on('upgrade', (req, socket, head) => {
        if (wrongListener(req)) {
          socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
          return;
        }
        proxyUpgradeToBackend(req, socket as net.Socket, head, clientOrigin(req));
      });
      await new Promise<void>((done, fail) => {
        server.once('error', fail);
        server.listen(port, host, () => {
          server.off('error', fail);
          done();
        });
      });
      registerCleanup(async () => {
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
      });
      const addr = server.address() as net.AddressInfo;
      origin = advertised?.origin ?? `${tlsBundle ? 'https' : 'http'}://${host}:${addr.port}`;
      return origin;
    };
    publicOrigin = await listenPublic(requestedPort);
    siteOrigin = options.splitOrigins ? await listenPublic(0) : publicOrigin;
    workerOrigin = options.splitOrigins ? await listenPublic(0) : publicOrigin;
    streamsOrigin = options.splitStreams ? await listenPublic(0) : workerOrigin;

    let daemonEnv: Record<string, string> | undefined;
    const daemonTarget: 'rust' | 'node' = options.daemonTarget ?? 'rust';
    const daemonNodeEntry = options.daemonNodeEntry;
    let daemonRustBin: string | undefined;
    let daemonMachineRoomId: string | undefined;
    if (shouldStartDaemon) {
      const rustBin =
        daemonTarget === 'rust'
          ? await resolveRustBinaryOrBuild(
              'lody',
              options.rustBin ?? process.env.LODY_PARITY_RUST_BIN,
              buildIfMissing,
              options.signal
            )
          : undefined;
      daemonRustBin = rustBin;
      const scriptedAcpBin = await resolveRustBinaryOrBuild(
        'lody-scripted-acp',
        options.scriptedAcpBin ?? process.env.LODY_SCRIPTED_ACP_BIN,
        buildIfMissing,
        options.signal
      );

      const remoteAuth = async () => 'parity-cloud-streams-token';
      const ensureStream = async (streamUrl: string) => {
        const resp = await fetch(streamUrl, {
          method: 'PUT',
          headers: {
            'content-type': 'application/octet-stream',
            authorization: `Bearer ${await remoteAuth()}`,
          },
          signal: AbortSignal.timeout(3000),
        });
        assert.ok(
          resp.status === 200 || resp.status === 201 || resp.status === 409,
          `PUT ${streamUrl} failed: ${resp.status}`
        );
        await resp.arrayBuffer();
      };

      const metaStreamUrl = `${internalHttpOrigin}/ds/lody/${encodeURIComponent(`${workspaceId}:meta`)}`;
      await ensureStream(metaStreamUrl);
      const seedMetaFlock = new Flock('seed-meta');
      const seedMetaCrdt = new streamsFlock.StreamsCrdt({
        streamUrl: metaStreamUrl,
        adapter: streamsFlock.createFlockAdapter(seedMetaFlock),
        snapshotCodec: streamsSnapshotCodec,
        auth: remoteAuth,
      });
      await seedMetaCrdt.join();
      const machineRoomId = `machine-${machineId}`;
      daemonMachineRoomId = machineRoomId;
      seedMetaFlock.set(['e', machineRoomId], true);
      seedMetaFlock.set(['m', machineRoomId, 'id'], machineId);
      seedMetaFlock.set(['m', machineRoomId, 'name'], 'Lody Selfhost Dev Machine');
      seedMetaFlock.set(['m', machineRoomId, 'userId'], userId);
      const metaSyncRes = await seedMetaCrdt.sync();
      assert.equal(
        metaSyncRes.ok,
        true,
        `seedMetaCrdt.sync failed: ${JSON.stringify(metaSyncRes)}`
      );
      await seedMetaCrdt.close?.();
      seedMetaFlock.free?.();

      const mfStreamUrl = `${internalHttpOrigin}/ds/lody/${encodeURIComponent(`${workspaceId}:mf:${machineId}`)}`;
      await ensureStream(mfStreamUrl);
      const seedMfFlock = new Flock('seed-mf');
      const seedMfCrdt = new streamsFlock.StreamsCrdt({
        streamUrl: mfStreamUrl,
        adapter: streamsFlock.createFlockAdapter(seedMfFlock),
        snapshotCodec: streamsSnapshotCodec,
        auth: remoteAuth,
      });
      await seedMfCrdt.join();
      const scriptedConfig = {
        id: agentConfigId,
        machineId,
        cliType: 'custom',
        agentType,
        name: 'Scripted ACP (Dev)',
        description: 'Local scripted ACP agent for mobile Dev & E2E',
        env: {},
        customAcp: {
          command: scriptedAcpBin,
          args: ['--event-log', acpEventLogPath],
        },
      };
      seedMfFlock.set(['agentConfig', agentConfigId], scriptedConfig);
      if (rateLimitAgentConfigId) {
        seedMfFlock.set(['agentConfig', rateLimitAgentConfigId], {
          ...scriptedConfig,
          id: rateLimitAgentConfigId,
          name: 'Scripted ACP with quota',
          customAcp: { command: scriptedAcpBin, args: ['--behave', 'rate-limits'] },
        });
      }
      const mfSyncRes = await seedMfCrdt.sync();
      assert.equal(mfSyncRes.ok, true, `seedMfCrdt.sync failed: ${JSON.stringify(mfSyncRes)}`);
      await seedMfCrdt.close?.();
      seedMfFlock.free?.();

      daemonEnv = {
        LODY_AUTH_URL: internalHttpOrigin,
        LODY_AUTH_SITE_URL: enableNativeReads ? siteOrigin : internalHttpOrigin,
        ...(enableWrites ? {} : { LODY_CODE_COLLAB_V3_STREAMS_SAVE: '0' }),
        LODY_SERVER_URL: internalHttpOrigin,
        LODY_LORO_STREAMS_BASE_URL: internalHttpOrigin,
        LODY_LORO_STREAMS_WS_ENABLED: options.enableDaemonStreamsWs ? 'true' : 'false',
        LODY_E2EE_DEV_CUSTODY: '1',
        ...(tlsBundle ? { LODY_CA_BUNDLE: tlsBundle.caCertPath } : {}),
      };
      daemon = await startDaemon({
        target: daemonTarget,
        ...(daemonTarget === 'rust' ? { rustBin: daemonRustBin } : { nodeEntry: daemonNodeEntry }),
        platform: 'cloud',
        tmpRoot: sandbox.root,
        homeDir: sandbox.homeDir,
        dataDir: sandbox.dataDir,
        extraEnv: daemonEnv,
        beforeStart: ({ dataDir }) => {
          seedCliAccount(dataDir, { userId, email, machineId, cliToken });
        },
      });
      registerCleanup(() => daemon?.stop({ preserveTmp: true }));

      daemon.child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = chunk.toString().trim();
        if (text && /error|panic|fatal/i.test(text)) {
          recordError('daemon:stderr', text.slice(-300));
        }
      });

      if (daemonTarget === 'node') {
        await waitUntil(
          async () => {
            const flock = await readMetaFlock();
            if (!flock) return false;
            try {
              return Boolean(flock.get(['m', machineRoomId, 'cliVersion']));
            } finally {
              flock.free?.();
            }
          },
          'node daemon machine registration synced to Riverrun meta',
          20_000
        );
      }

      const addProj = await waitUntil(
        async () => {
          const res = await daemon!.projectControl({
            type: 'local-project/add',
            machineId,
            rootPath: projectDir,
            workspace: workspaceId,
          });
          if (res.json?.ok === true) return res;
          if (daemonTarget === 'node' && res.json?.error === 'workspace_not_found') {
            return null;
          }
          assert.equal(res.json?.ok, true, `local-project/add failed: ${JSON.stringify(res)}`);
          return res;
        },
        'local-project/add succeeded',
        20_000
      );
      assert.equal(addProj.json?.ok, true, `local-project/add failed: ${JSON.stringify(addProj)}`);
      localProjectId = String(addProj.json.result.localProjectId);
      ensureProjectRegistered(workspaceId, machineId, localProjectId, userId);

      await waitUntil(async () => {
        const flock = await readMetaFlock();
        if (!flock) return false;
        try {
          return Boolean(flock.get(['m', machineRoomId, 'cliVersion']));
        } finally {
          flock.free?.();
        }
      }, 'daemon machine registration synced to Riverrun meta');
      if (rateLimitAgentConfigId) {
        // Populate the daemon's capability cache through real ACP negotiation.
        for (const configId of [agentConfigId, rateLimitAgentConfigId]) {
          const { final } = await daemon.sessionControl({
            type: 'machine/acp-capabilities-refresh',
            machineId,
            workspaceId,
            configId,
            force: true,
          });
          assert.equal(final?.configId, configId);
          assert.equal(final.success, true, `ACP probe failed for ${configId}: ${final.error}`);
        }
      }
    }

    const readyInfo: MobileSelfhostReadyInfo = {
      ready: true,
      convexUrl: publicOrigin,
      siteUrl: siteOrigin,
      workerUrl: workerOrigin,
      ...(options.splitStreams ? { streamsUrl: streamsOrigin } : {}),
      ...(iosPeerPort ? { iosPeerPort } : {}),
      httpsOrigin: publicOrigin,
      wsOrigin: publicOrigin.replace(/^http/i, 'ws'),
      caCertPath:
        tlsBundle?.caCertPath ?? (portlessCa && existsSync(portlessCa) ? portlessCa : null),
      testAccount: { email, password, userId },
      workspaceId,
      workspaceSlug,
      e2eeWorkspaceId,
      machineId,
      machineName: daemon ? 'Lody Selfhost Dev Machine' : null,
      localProjectId,
      agentConfigId,
      ...(rateLimitAgentConfigId && { rateLimitAgentConfigId }),
      agentType,
      daemonPid: daemon?.runInfo.pid ?? null,
      daemonControl: daemon
        ? {
            controlSocketPath: daemon.runInfo.controlSocketPath,
            token: daemon.runInfo.token,
            workdir: daemon.tmpRoot,
          }
        : null,
    };

    if (options.readyFile) {
      const targetReadyPath = resolve(options.readyFile);
      const tmpReadyPath = `${targetReadyPath}.${process.pid}.tmp`;
      writeFileSync(tmpReadyPath, JSON.stringify(readyInfo, null, 2) + '\n', 'utf8');
      renameSync(tmpReadyPath, targetReadyPath);
    }

    let closing: Promise<void> | undefined;
    const close = () => {
      return (closing ??= (async () => {
        const failures: unknown[] = [];
        for (const fn of cleanupStack.reverse()) {
          try {
            await fn();
          } catch (err) {
            failures.push(err);
          }
        }
        await sandbox.close().catch((err) => failures.push(err));
        if (failures.length) {
          throw new AggregateError(failures, 'mobile-selfhost-server cleanup failed');
        }
      })());
    };

    return {
      readyInfo,
      httpsOrigin: readyInfo.httpsOrigin,
      wsOrigin: readyInfo.wsOrigin,
      internalHttpOrigin,
      riverrunOrigin: riverrun.baseUrl,
      caCertPath: readyInfo.caCertPath,
      cliToken,
      projectDir,
      acpEventLogPath,
      dataDir: sandbox.dataDir,
      reset: resetServerState,
      getState: getDiagnosticState,
      ...(shouldStartDaemon
        ? {
            stopDaemon: async () => {
              if (!daemon) return;
              const current = daemon;
              daemon = null;
              await current.stop({ preserveTmp: true });
            },
            restartDaemon: async () => {
              if (daemon) {
                const current = daemon;
                daemon = null;
                await current.stop({ preserveTmp: true });
              }
              daemon = await startDaemon({
                target: daemonTarget,
                ...(daemonTarget === 'rust'
                  ? { rustBin: daemonRustBin }
                  : { nodeEntry: daemonNodeEntry }),
                platform: 'cloud',
                tmpRoot: sandbox.root,
                homeDir: sandbox.homeDir,
                dataDir: sandbox.dataDir,
                extraEnv: daemonEnv,
              });
              daemon.child.stderr?.on('data', (chunk: Buffer | string) => {
                const text = chunk.toString().trim();
                if (text && /error|panic|fatal/i.test(text)) {
                  recordError('daemon:stderr', text.slice(-300));
                }
              });
              if (daemonMachineRoomId) {
                await waitUntil(async () => {
                  const flock = await readMetaFlock();
                  if (!flock) return false;
                  try {
                    return Boolean(flock.get(['m', daemonMachineRoomId!, 'cliVersion']));
                  } finally {
                    flock.free?.();
                  }
                }, 'restarted daemon machine registration synced to Riverrun meta');
              }
              return daemon.runInfo.pid;
            },
          }
        : {}),
      uploadedFiles: () => [...files.values()],
      setBillingEntitlement: (
        wsId: string,
        override: {
          planTier?: 'free' | 'plus' | 'enterprise';
          checkoutPending?: boolean;
          valid?: boolean;
        } | null
      ) => {
        if (!override) billingOverrides.delete(wsId);
        else billingOverrides.set(wsId, override);
        // Mirror real Convex reactive query push so WorkspaceCheckoutPendingDialog opens on mock too.
        void fakeE2eeCloud?.refreshConvexQueries(['billing:getWorkspaceBillingEntitlement']);
      },
      setMemberRole: (
        wsId: string,
        targetUserId: string,
        role: 'owner' | 'admin' | 'member' | 'guest'
      ) => {
        const org = organizations.get(wsId);
        const member = org?.members.find((m) => m.userId === targetUserId);
        if (member) member.role = role;
      },
      getStreamsReadOnlyRejections: () => [...streamsReadOnlyRejections],
      clearStreamsReadOnlyRejections: () => {
        streamsReadOnlyRejections.length = 0;
      },
      readSessionDocJson: async (sid: string, targetWsId: string = workspaceId) => {
        const doc = new LoroDoc();
        const streamId = `${targetWsId}:s:${sid}`;
        const crdt = new streamsLoro.StreamsCrdt({
          streamUrl: `${riverrun.baseUrl}/ds/lody/${encodeURIComponent(streamId)}`,
          adapter: streamsLoro.createLoroDocAdapter(doc),
          snapshotCodec: streamsSnapshotCodec,
          auth: async () => 'parity-cloud-streams-token',
        });
        try {
          const res = await crdt.sync();
          if (!res.ok) return null;
          return doc.toJSON();
        } catch {
          return null;
        } finally {
          await crdt.close().catch(() => {});
          doc.free();
        }
      },
      inspectRiverrunState,
      tombstoneSessionInMeta: async (wsId: string, sid: string) => {
        const metaStreamUrl = `${riverrun.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:meta`)}`;
        const flock = new Flock(`tombstone-${randomUUID().slice(0, 8)}`);
        const crdt = new streamsFlock.StreamsCrdt({
          streamUrl: metaStreamUrl,
          adapter: streamsFlock.createFlockAdapter(flock),
          snapshotCodec: streamsSnapshotCodec,
        });
        try {
          await crdt.join();
          flock.set(['e', `session-${sid}`], false);
          const res = await crdt.sync();
          return { ok: Boolean(res?.ok), status: res?.ok ? 'tombstoned' : JSON.stringify(res) };
        } finally {
          await crdt.close?.().catch(() => {});
          flock.free?.();
        }
      },
      close,
    };
  } catch (err) {
    for (const fn of cleanupStack.reverse()) {
      await fn().catch(() => {});
    }
    await sandbox.close().catch(() => {});
    throw err;
  }
}

async function runCli() {
  const rawArgs = process.argv.slice(2);
  const cliArgs = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;
  const { values } = parseArgs({
    args: cliArgs,
    options: {
      port: { type: 'string' },
      'public-url': { type: 'string' },
      host: { type: 'string', default: DEFAULT_HOST },
      'split-origins': { type: 'boolean', default: false },
      'split-streams': { type: 'boolean', default: false },
      'ios-webview': { type: 'boolean', default: false },
      'ios-peer-port': { type: 'string' },
      'http-only': { type: 'boolean', default: false },
      'cert-dir': { type: 'string' },
      'ready-file': { type: 'string' },
      'rust-bin': { type: 'string' },
      'scripted-acp-bin': { type: 'string' },
      build: { type: 'boolean', default: false },
      'no-seed-e2ee': { type: 'boolean', default: false },
      'seed-rate-limit-provider': { type: 'boolean', default: false },
      'no-daemon': { type: 'boolean', default: false },
      'ws-daemon': { type: 'boolean', default: false },
      email: { type: 'string' },
      password: { type: 'string' },
    },
  });

  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined) {
    assert.ok(
      Number.isInteger(port) && port >= 0 && port <= 65535,
      `Invalid --port: ${values.port}`
    );
  }

  const shutdown = new AbortController();
  const handle = await startMobileSelfhostServer({
    port,
    publicUrl: values['public-url'],
    host: values.host,
    httpOnly: values['http-only'],
    splitOrigins: values['split-origins'],
    splitStreams: values['split-streams'],
    iosWebView: values['ios-webview'],
    iosPeerPort:
      values['ios-peer-port'] === undefined ? undefined : Number(values['ios-peer-port']),
    certDir: values['cert-dir'],
    readyFile: values['ready-file'],
    rustBin: values['rust-bin'],
    scriptedAcpBin: values['scripted-acp-bin'],
    buildIfMissing: values.build,
    startDaemon: !values['no-daemon'],
    enableDaemonStreamsWs: values['ws-daemon'],
    seedE2ee: !values['no-seed-e2ee'],
    seedRateLimitProvider: values['seed-rate-limit-provider'],
    email: values.email,
    password: values.password,
    signal: shutdown.signal,
  });

  console.log(JSON.stringify(handle.readyInfo));

  await new Promise<void>((resolveStop) => {
    const keepAlive = setInterval(() => {}, 60_000);
    const onSignal = () => {
      clearInterval(keepAlive);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      shutdown.abort();
      resolveStop();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  });
  await handle.close();
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
