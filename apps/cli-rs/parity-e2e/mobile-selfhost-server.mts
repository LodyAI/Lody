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
import type {
  E2eeAccountPairingReplies,
  E2eeAccountPairingRequests,
  E2eeAccountPairingSummary,
  E2eeAppendRecordRequest,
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
  accountUserId,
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
    } catch {
      /* empty */
    }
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

export interface MobileSelfhostServerOptions {
  port?: number;
  publicUrl?: string;
  host?: string;
  httpOnly?: boolean;
  splitOrigins?: boolean;
  certDir?: string;
  readyFile?: string;
  rustBin?: string;
  scriptedAcpBin?: string;
  buildIfMissing?: boolean;
  startDaemon?: boolean;
  seedE2ee?: boolean;
  email?: string;
  password?: string;
  signal?: AbortSignal;
}

export interface MobileSelfhostReadyInfo {
  ready: true;
  convexUrl: string;
  siteUrl: string;
  workerUrl: string;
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
  localProjectId: string | null;
  agentConfigId: string;
  agentType: string;
  daemonPid: number | null;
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
  close: () => Promise<void>;
}

const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function isAllowedOrigin(origin: string): boolean {
  return /^(?:capacitor:\/\/localhost|lody:\/\/\S*|https?:\/\/(?:127\.0\.0\.1|(?:[a-z0-9-]+\.)*localhost)(?::\d+)?)$/i.test(
    origin
  );
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin?.trim();
  res.setHeader('Vary', 'Origin');
  if (!origin || !isAllowedOrigin(origin)) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    [
      'Authorization',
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
      } catch {
        /* empty */
      }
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
  if (options.splitOrigins && (httpOnly || advertised || host !== DEFAULT_HOST)) {
    throw new Error('--split-origins requires direct HTTPS on 127.0.0.1');
  }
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
    const agentConfigId = 'cfg-scripted-acp';
    const agentType = 'scripted-acp';
    const projectDir = createGitFixtureRepo(sandbox.root);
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
    const organizations = new Map<string, StoredOrg>();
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
        if (bearer === cliToken) return authUsers.get(userId) ?? null;
        const jwtUser = verifyJwt(bearer);
        if (jwtUser) return jwtUser;
      }
      return null;
    };

    let publicOrigin = '';
    let siteOrigin = '';
    let workerOrigin = '';
    let internalHttpOrigin = '';

    const resolvePublicOriginForReq = (req?: IncomingMessage): string => {
      const header = req?.headers['x-lody-public-origin'];
      if (typeof header === 'string' && header.trim()) {
        return options.splitOrigins && header !== internalHttpOrigin ? workerOrigin : header.trim();
      }
      return internalHttpOrigin || publicOrigin;
    };

    const serializeOrgForBetterAuth = (org: StoredOrg) => ({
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
      role: 'owner',
      members: org.members,
      invitations: [],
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

    fakeE2eeCloud = await startFakeE2eeCloud({
      directory: sandbox.root,
      workspaceId: e2eeWorkspaceId,
      userId,
      cliToken,
      durableStreamsUpstreamUrl: riverrun.baseUrl,
      enableStreamsWebSocket: true,
      proxyPresenceToRiverrun: true,
      resolveGatewayBaseUrl: (req) => resolvePublicOriginForReq(req),
      onWorkspaceCreated: ({ name, slug, genesisHash }) => {
        e2eeCreated = true;
        const u = authUsers.get(userId)!;
        organizations.set(e2eeWorkspaceId, {
          id: e2eeWorkspaceId,
          name,
          slug,
          createdAt: new Date().toISOString(),
          contentMode: 'e2ee',
          contentModeVersion: 1,
          genesisHash,
          cryptoOrgId: genesisHash,
          members: [
            {
              id: `mem-${e2eeWorkspaceId}-${userId}`,
              organizationId: e2eeWorkspaceId,
              userId,
              role: 'owner',
              createdAt: new Date().toISOString(),
              user: { id: userId, name: u.name, email: u.email, image: null },
            },
          ],
        });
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

        if (path === 'deviceAuth:listMyWorkspacesForCliToken') {
          if (input.token !== cliToken) return { valid: false, userId: null, workspaces: [] };
          const list = [...organizations.values()]
            .filter((org) => org.contentMode === 'plaintext' || Boolean(input.includeEncrypted))
            .map((org) => ({
              id: org.id,
              name: org.name,
              slug: org.slug,
              role: 'owner',
              contentMode: org.contentMode,
              ...(org.genesisHash ? { genesisHash: org.genesisHash } : {}),
            }));
          return { valid: true, userId, workspaces: list };
        }

        if (path === 'deviceAuth:getWorkspaceBillingEntitlementForCliToken') {
          if (input.token !== cliToken) return { valid: false };
          return { valid: true, effectivePlanTier: 'plus', checkoutPending: false };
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
          return { status: 'member', organizationId: org.id };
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
          if (input.cliToken !== cliToken) throw new Error('unauthorized');
          const ws = String(input.workspaceId ?? workspaceId);
          const mid = String(input.machineId ?? machineId);
          const existing = ensureMachineRegistered(ws, mid, userId);
          return { success: true, existing, sharedWithTeam: true };
        }

        if (path === 'machines:listVisibleMachines') {
          const ws = String(input.workspaceId ?? workspaceId);
          return [...(visibleMachines.get(ws)?.values() ?? [])];
        }

        if (path === 'machines:listSessionAccess') {
          const ws = String(input.workspaceId ?? workspaceId);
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

        if (path === 'billing:getWorkspaceBillingEntitlement') {
          return {
            planTier: 'plus',
            effectivePlanTier: 'plus',
            entitlementSource: 'stripe',
            promotionalEntitlementEndsAt: null,
            checkoutPending: false,
          };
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

        if (path === 'e2eeMembers:workspaces') {
          const e2eeOrg = organizations.get(e2eeWorkspaceId);
          if (!e2eeCreated || !e2eeOrg || !e2eeOrg.genesisHash) return [];
          return [
            {
              id: e2eeOrg.id,
              name: e2eeOrg.name,
              slug: e2eeOrg.slug,
              contentMode: 'e2ee',
              contentModeVersion: 1,
              cryptoOrgId: e2eeOrg.genesisHash,
              genesisHash: e2eeOrg.genesisHash,
              role: 'owner',
              members: e2eeOrg.members.map((m) => ({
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
            },
          ];
        }

        if (path === 'e2eeWorkspaces:memberProfiles') {
          const ws = String(input.workspaceId ?? workspaceId);
          const org = organizations.get(ws);
          return {
            workspaceId: ws,
            devices: [],
            profiles: (org?.members ?? []).map((m) => ({
              cryptoUserId: sha256Hex(m.userId).slice(0, 32),
              name: m.user.name,
              image: m.user.image,
            })),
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
          const refreshExpiry = (entry: StoredPairing) => {
            if (entry.status === 'pending' && nowMs >= entry.expiresAt) {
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
            const existing = accountPairings.get(payload.lookupId);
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
              lookupId: String(payload.lookupId),
              requestHex: String(payload.requestHex ?? ''),
              requestTagHex: String(payload.requestTagHex ?? ''),
              workspaces: Array.isArray(payload.workspaces) ? payload.workspaces : [],
              approvals: [],
            };
            accountPairings.set(created.lookupId, created);
            return toSummary(created);
          }

          if (sub === 'pending') {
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
              workspaces: entry.workspaces,
            };
          }

          if (sub === 'decline') {
            const reqId = String(input.requestId ?? '');
            const entry = [...accountPairings.values()].find(
              (item) => item.requestId === reqId && item.userId === caller.id
            );
            if (!entry) throw new Error('e2ee_pairing_unavailable');
            entry.status = 'declined';
            return { status: 'declined' };
          }

          if (sub === 'publish') {
            const payload = input as unknown as E2eeAccountPairingRequests['publish'];
            const entry = accountPairings.get(String(payload.lookupId ?? ''));
            if (!entry || entry.userId !== caller.id) throw new Error('e2ee_pairing_unavailable');
            refreshExpiry(entry);
            if (entry.status === 'expired' || entry.status === 'declined') {
              throw new Error('e2ee_pairing_unavailable');
            }
            const deliveredWorkspaces: string[] = [];
            const invitations = (payload.invitations ?? []).map((inv) => {
              if (inv.delivery) deliveredWorkspaces.push(inv.workspaceId);
              return {
                workspaceId: inv.workspaceId,
                genesisHash: inv.genesisHash,
                ...(inv.admissionRecordHex ? { admissionRecordHex: inv.admissionRecordHex } : {}),
                ...(inv.delivery
                  ? {
                      mailboxPreview: {
                        epoch: 0,
                        items: [{ sender: inv.workspaceId, frameHex: inv.delivery.frameHex }],
                        next: null,
                        slot: {
                          genesis: inv.genesisHash,
                          epoch: 0,
                          recipient: '00'.repeat(32),
                          revision: 1,
                          status: 'EnvelopeStored' as const,
                        },
                      },
                    }
                  : {}),
              };
            });
            entry.status = 'approved';
            entry.approvals.push({
              approvalHex: payload.approvalHex,
              approvalTagHex: payload.approvalTagHex,
              invitations,
              publishedAt: nowMs,
            });
            return { status: 'published', deliveredWorkspaces };
          }

          if (sub === 'claim') {
            const entry = accountPairings.get(String(input.lookupId ?? ''));
            if (!entry || entry.userId !== caller.id) return null;
            refreshExpiry(entry);
            return { status: entry.status, approvals: entry.approvals };
          }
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

    const readMetaFlock = async (): Promise<InstanceType<typeof Flock> | null> => {
      const flock = new Flock(`meta-reader-${randomUUID().slice(0, 8)}`);
      const crdt = new streamsFlock.StreamsCrdt({
        streamUrl: `${riverrun.baseUrl}/ds/lody/${encodeURIComponent(`${workspaceId}:meta`)}`,
        adapter: streamsFlock.createFlockAdapter(flock),
        auth: async () => 'parity-cloud-streams-token',
      });
      try {
        const res = await crdt.sync();
        if (!res.ok) {
          flock.free?.();
          return null;
        }
        return flock;
      } catch {
        flock.free?.();
        return null;
      } finally {
        await crdt.close().catch(() => {});
      }
    };

    const readSessionDoc = async (sid: string): Promise<InstanceType<typeof LoroDoc> | null> => {
      const doc = new LoroDoc();
      const crdt = new streamsLoro.StreamsCrdt({
        streamUrl: `${riverrun.baseUrl}/ds/lody/${encodeURIComponent(`${workspaceId}:s:${sid}`)}`,
        adapter: streamsLoro.createLoroDocAdapter(doc),
        auth: async () => 'parity-cloud-streams-token',
      });
      try {
        const res = await crdt.sync();
        if (!res.ok) {
          doc.free();
          return null;
        }
        return doc;
      } catch {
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
      machinePairings.clear();
      vaultsByAccount.clear();
      recentErrors.length = 0;
      fakeE2eeCloud.clearViolations();
      fakeE2eeCloud.clearTransientAudit();
      fakeE2eeCloud.resetState();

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
        authSessions.clear();
        for (const [uid] of [...authUsers.entries()]) {
          if (uid !== userId) authUsers.delete(uid);
        }
        for (const [mail, u] of [...authUsersByEmail.entries()]) {
          if (u.id !== userId) authUsersByEmail.delete(mail);
        }
        for (const [oid] of [...organizations.entries()]) {
          if (oid !== workspaceId && oid !== e2eeWorkspaceId) organizations.delete(oid);
        }
        sessionAccessByWs.clear();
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
      callerOrigin: string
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
          applyCorsHeaders(req, res);
          res.writeHead(upstream.statusCode ?? 502, outHeaders);
          upstream.on('error', () => res.destroy());
          upstream.pipe(res);
        }
      );
      res.once('close', () => forward.destroy());
      forward.on('error', (err) => {
        recordError(req.url ?? '/', err);
        if (!res.headersSent) {
          applyCorsHeaders(req, res);
          sendJson(res, 502, { error: 'upstream_error' });
        } else {
          res.destroy();
        }
      });
      req.pipe(forward);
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
      applyCorsHeaders(req, res);
      const method = (req.method ?? 'GET').toUpperCase();
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url ?? '/', callerOrigin);
      const pathname = url.pathname;
      const split = options.splitOrigins && callerOrigin !== internalHttpOrigin;

      try {
        if (split && callerOrigin === siteOrigin) {
          if (pathname === '/api/mutation') {
            res.writeHead(410, { 'content-type': 'text/plain' });
            res.end('Mutation proxy is disabled');
            return;
          }
          if (pathname === '/api/query' || pathname === '/api/action') {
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
            streamsSyncUrl: split ? workerOrigin : callerOrigin,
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

        if (pathname === '/api/auth/sign-in/email' && method === 'POST') {
          const body = JSON.parse((await readRequestBody(req)).toString('utf8') || '{}') as {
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
          res.setHeader('Set-Cookie', cookieVal);
          res.setHeader('Set-Better-Auth-Cookie', cookieVal);
          const { password: _, ...safeUser } = user;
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
          const body = JSON.parse((await readRequestBody(req)).toString('utf8') || '{}') as {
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
            id: `usr_${randomUUID().slice(0, 12)}`,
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
          res.setHeader('Set-Cookie', cookieVal);
          res.setHeader('Set-Better-Auth-Cookie', cookieVal);
          const { password: _, ...safeUser } = newUser;
          sendJson(res, 200, { token, user: safeUser, session });
          return;
        }

        if (pathname === '/api/auth/sign-out' && method === 'POST') {
          await readRequestBody(req);
          const resolved = resolveSessionFromRequest(req);
          if (resolved) authSessions.delete(resolved.session.token);
          const clearCookie = 'better-auth.session_token=; Path=/; HttpOnly; Max-Age=0';
          res.setHeader('Set-Cookie', clearCookie);
          res.setHeader('Set-Better-Auth-Cookie', clearCookie);
          sendJson(res, 200, { success: true });
          return;
        }

        if (pathname === '/api/auth/get-session' && method === 'GET') {
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 200, null);
            return;
          }
          const { password: _, ...safeUser } = resolved.user;
          sendJson(res, 200, { user: safeUser, session: resolved.session });
          return;
        }

        if (pathname === '/api/auth/convex/token' && method === 'GET') {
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
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const list = getUserOrganizations(resolved.user.id).map(serializeOrgForBetterAuth);
          sendJson(res, 200, list);
          return;
        }

        if (pathname === '/api/cli/machine-pairing/create' && method === 'POST') {
          const raw = await readRequestBody(req);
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

        const listMembers = pathname === '/api/auth/organization/list-members';
        if (
          (listMembers || pathname === '/api/auth/organization/get-full-organization') &&
          method === 'GET'
        ) {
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
          sendJson(res, 200, serializeOrgForBetterAuth(targetOrg));
          return;
        }

        if (pathname === '/api/auth/organization/set-active' && method === 'POST') {
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const body = JSON.parse((await readRequestBody(req)).toString('utf8') || '{}') as {
            organizationId?: string | null;
            organizationSlug?: string;
          };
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
          sendJson(res, 200, serializeOrgForBetterAuth(targetOrg));
          return;
        }

        if (pathname === '/api/auth/organization/create' && method === 'POST') {
          const resolved = resolveSessionFromRequest(req);
          if (!resolved) {
            sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'No active session' });
            return;
          }
          const body = JSON.parse((await readRequestBody(req)).toString('utf8') || '{}') as {
            name?: string;
            slug?: string;
          };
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
          sendJson(res, 200, serializeOrgForBetterAuth(newOrg));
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
              storageId,
              mimeType,
              fileName,
              sizeBytes: bytes.length,
              uploadedAt,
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
              storageId,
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
              storageId,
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
      const serve = (req: IncomingMessage, res: ServerResponse) => {
        void handleGatewayRequest(req, res, origin);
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
        proxyUpgradeToBackend(req, socket as net.Socket, head, origin);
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

    if (shouldStartDaemon) {
      const rustBin = await resolveRustBinaryOrBuild(
        'lody',
        options.rustBin ?? process.env.LODY_PARITY_RUST_BIN,
        buildIfMissing,
        options.signal
      );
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
        auth: remoteAuth,
      });
      await seedMetaCrdt.join();
      const machineRoomId = `machine-${machineId}`;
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
        auth: remoteAuth,
      });
      await seedMfCrdt.join();
      seedMfFlock.set(['agentConfig', agentConfigId], {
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
      });
      const mfSyncRes = await seedMfCrdt.sync();
      assert.equal(mfSyncRes.ok, true, `seedMfCrdt.sync failed: ${JSON.stringify(mfSyncRes)}`);
      await seedMfCrdt.close?.();
      seedMfFlock.free?.();

      daemon = await startDaemon({
        target: 'rust',
        rustBin,
        platform: 'cloud',
        tmpRoot: sandbox.root,
        homeDir: sandbox.homeDir,
        dataDir: sandbox.dataDir,
        extraEnv: {
          LODY_AUTH_URL: internalHttpOrigin,
          LODY_AUTH_SITE_URL: internalHttpOrigin,
          LODY_SERVER_URL: internalHttpOrigin,
          LODY_LORO_STREAMS_BASE_URL: internalHttpOrigin,
          LODY_LORO_STREAMS_WS_ENABLED: 'false',
          LODY_E2EE_DEV_CUSTODY: '1',
          ...(tlsBundle ? { LODY_CA_BUNDLE: tlsBundle.caCertPath } : {}),
        },
        beforeStart: ({ dataDir }) => {
          seedCliAccount(dataDir, { userId, email, machineId, cliToken });
        },
      });
      registerCleanup(() => daemon!.stop({ preserveTmp: true }));

      daemon.child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = chunk.toString().trim();
        if (text && /error|panic|fatal/i.test(text)) {
          recordError('daemon:stderr', text.slice(-300));
        }
      });

      const addProj = await daemon.projectControl({
        type: 'local-project/add',
        machineId,
        rootPath: projectDir,
        workspace: workspaceId,
      });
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
    }

    const readyInfo: MobileSelfhostReadyInfo = {
      ready: true,
      convexUrl: publicOrigin,
      siteUrl: siteOrigin,
      workerUrl: workerOrigin,
      httpsOrigin: publicOrigin,
      wsOrigin: publicOrigin.replace(/^http/i, 'ws'),
      caCertPath:
        tlsBundle?.caCertPath ?? (portlessCa && existsSync(portlessCa) ? portlessCa : null),
      testAccount: { email, password, userId },
      workspaceId,
      workspaceSlug,
      e2eeWorkspaceId,
      machineId,
      localProjectId,
      agentConfigId,
      agentType,
      daemonPid: daemon?.runInfo.pid ?? null,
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
      'http-only': { type: 'boolean', default: false },
      'cert-dir': { type: 'string' },
      'ready-file': { type: 'string' },
      'rust-bin': { type: 'string' },
      'scripted-acp-bin': { type: 'string' },
      build: { type: 'boolean', default: false },
      'no-seed-e2ee': { type: 'boolean', default: false },
      'no-daemon': { type: 'boolean', default: false },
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
    certDir: values['cert-dir'],
    readyFile: values['ready-file'],
    rustBin: values['rust-bin'],
    scriptedAcpBin: values['scripted-acp-bin'],
    buildIfMissing: values.build,
    startDaemon: !values['no-daemon'],
    seedE2ee: !values['no-seed-e2ee'],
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
