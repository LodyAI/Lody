import { createHash, randomBytes } from 'node:crypto';
import { createServer, request, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import type Ws from '../../cli/node_modules/@types/ws/index.d.ts';
import {
  decodeClientFrame,
  encodeClientFrame,
  DS_WS_SUBPROTOCOL,
  DS_WS_SUBPROTOCOL_V1_1,
} from '../../cli/node_modules/@loro-dev/streams-client/dist/index.js';
import { join } from 'node:path';
import type {
  E2eeAppendRecordRequest,
  E2eeContentTokenRequest,
  E2eeDeviceAccess,
  E2eeMachinePairingRequests,
  E2eeMachinePairingStatus,
  E2eeMachineSharingRequests,
  E2eeMachineSharingVersion,
  E2eeMailboxRequests,
  E2eeWorkspaceCreateRequest,
  E2eeWorkspaceHistoryRequest,
  ReadEpochGroupRequest,
  StageEpochGroupRequest,
} from '../../../packages/cloud-api/src/index.ts';
import { startFakeCloudServer } from './fake-cloud.mts';

import { Effect, Exit, Result, Scope } from '../../cli/node_modules/effect/dist/index.js';
import { makeSqliteKeyMailbox } from '../../../packages/e2ee-core/src/adapters/node-sqlite/index.ts';
import {
  Bytes,
  decodeRecord,
  envelopeRouting,
  extendLedger,
  hashRecordBytes,
  verifyLedger,
} from '../../../packages/e2ee-core/src/protocol/index.ts';

const { WebSocket, WebSocketServer } = createRequire(import.meta.url)(
  '../../cli/node_modules/ws'
) as typeof Ws;
const asBuffer = (value: Ws.RawData) =>
  Buffer.isBuffer(value) ? value : Array.isArray(value) ? Buffer.concat(value) : Buffer.from(value);

const bucketId = 'lody-ec';
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const raw = (value: string) => Buffer.from(value, 'hex');
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const recordHash = (bytes: Uint8Array) => hex(hashRecordBytes(bytes).toBytes());
const fail = (code: string): never => {
  throw new Error(code);
};
const matches = (pattern: string | RegExp, path: string) =>
  typeof pattern === 'string'
    ? path.includes(pattern)
    : new RegExp(pattern.source, pattern.flags).test(path);

type Violation = {
  label: string;
  route: string;
  surface: 'body' | 'headers' | 'query' | 'websocket';
  encoding: string;
  offset: number;
};

function makeCanaryAudit() {
  const canaries = new Map<string, Buffer>();
  const violations: Violation[] = [];
  function registerCanary(label: string, value: string | Uint8Array) {
    if (
      typeof label !== 'string' ||
      !label ||
      (typeof value !== 'string' && !(value instanceof Uint8Array))
    ) {
      fail('invalid_canary');
    }
    const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
    if (bytes.length === 0 || canaries.has(label)) fail('invalid_canary');
    canaries.set(label, bytes);
  }
  function scan(route: string, surface: Violation['surface'], bytes: Buffer) {
    if (canaries.size === 0 || bytes.length === 0) return;
    const text = bytes.toString('latin1');
    for (const [label, canary] of canaries) {
      const found = new Map<number, string>();
      function match(
        haystack: Buffer,
        needle: Buffer,
        encoding: string,
        at = (offset: number) => offset
      ) {
        for (
          let offset = haystack.indexOf(needle);
          offset >= 0;
          offset = haystack.indexOf(needle, offset + 1)
        ) {
          const wireOffset = at(offset);
          if (!found.has(wireOffset)) found.set(wireOffset, encoding);
        }
      }
      match(bytes, canary, 'raw');
      const b64Minimum = Math.max(4, Math.floor((canary.length * 4) / 3));
      for (const token of text.matchAll(/[A-Za-z0-9+/_-]{4,}={0,2}/g)) {
        if (token[0].length < b64Minimum) continue;
        match(
          Buffer.from(token[0], 'base64'),
          canary,
          'base64',
          (offset) => token.index + Math.floor((offset * 4) / 3)
        );
      }
      if (/%[0-9a-f]{2}/i.test(text) || surface === 'query') {
        const offsets: number[] = [];
        const decoded = Buffer.allocUnsafe(bytes.length);
        for (let i = 0; i < bytes.length; i++) {
          offsets.push(i);
          const escape = text.slice(i + 1, i + 3);
          if (text[i] === '%' && /^[0-9a-f]{2}$/i.test(escape)) {
            decoded[offsets.length - 1] = Number.parseInt(escape, 16);
            i += 2;
          } else {
            decoded[offsets.length - 1] = surface === 'query' && text[i] === '+' ? 32 : bytes[i]!;
          }
        }
        match(
          decoded.subarray(0, offsets.length),
          canary,
          'url-encoded',
          (offset) => offsets[offset]!
        );
      }
      for (const [offset, encoding] of found)
        violations.push({ label, route, surface, encoding, offset });
    }
  }
  function scanRequest(req: IncomingMessage, url: URL) {
    scan(url.pathname, 'headers', Buffer.from(req.rawHeaders.join('\r\n'), 'latin1'));
    scan(url.pathname, 'query', Buffer.from(url.search.slice(1)));
  }
  return {
    registerCanary,
    getViolations: () => violations.map((violation) => ({ ...violation })),
    clearViolations: () => {
      violations.length = 0;
    },
    scan,
    scanRequest,
  };
}

type StreamFault = 503 | 'drop_ws' | 'tamper_ciphertext_1byte';
type WorkspaceListingOverride = { contentMode: 'plaintext' | 'e2ee'; genesisHash?: string };

type Mailbox = Effect.Success<ReturnType<typeof makeSqliteKeyMailbox>>;

/** Start an isolated loopback relay. Callers own the temporary directory; the
 * relay owns its HTTP listener and SQLite connections. Stored content is opaque. */
export async function startFakeE2eeCloud(options: {
  directory: string;
  workspaceId: string;
  userId: string;
  cliToken: string;
  durableStreamsUpstreamUrl?: string;
  proxyPresenceToRiverrun?: boolean;
  enableStreamsWebSocket?: boolean;
  now?: () => number;
  resolveGatewayBaseUrl?: (req: IncomingMessage) => string | undefined;
  onWorkspaceCreated?: (workspace: { name: string; slug: string; genesisHash: string }) => void;
  extraConvex?: (path: string, args: unknown, req?: IncomingMessage) => unknown | Promise<unknown>;
  githubRepositories?: Array<{
    id: number;
    name: string;
    private: boolean;
    fullName: string;
    defaultBranch: string | null;
  }>;
  /** The test's authorized signer prepares the original future ledger record. */
  upgradeRecordForVersion?: (input: {
    requiredVersion: number;
    previousHash: string;
  }) => Uint8Array | Promise<Uint8Array>;
  /** The test's owner signs removal of the specific admitted machine. */
  revocationRecordForMachine?: (input: {
    machineId: string;
    deviceId: string;
    previousHash: string;
  }) => Uint8Array | Promise<Uint8Array>;
}) {
  const { workspaceId, userId, cliToken } = options;
  const scope = Scope.makeUnsafe();
  const audit = makeCanaryAudit();
  let offsetMs = 0;
  const now = () => (options.now ?? Date.now)() + offsetMs;
  let dropped = false;
  let listingOverride: WorkspaceListingOverride | undefined;
  const streamsFaults: { status: StreamFault; remaining: number }[] = [];
  const machines = new Map<string, string>();
  const controlSockets = new Set<IncomingMessage['socket']>();
  const takeStreamsFault = (status: StreamFault) => {
    const index = streamsFaults.findIndex((fault) => fault.status === status);
    if (index < 0) return false;
    if (--streamsFaults[index]!.remaining === 0) streamsFaults.splice(index, 1);
    return true;
  };
  const failures: { pattern: string | RegExp; status: number }[] = [];
  const modifications: (string | RegExp)[] = [];
  const holds: {
    pattern: string | RegExp;
    remainingMatches: number;
    onHit: () => void;
    gate: Promise<void>;
    release: () => void;
  }[] = [];
  const revoked = new Set<string>();
  const signedRevocations = new Set<string>();
  const credentialHashes = new Map<string, string>();
  const tokens = new Map<string, { device: string; expiresAt: number }>();
  const attachmentTokens = new Map<string, { device: string; expiresAt: number }>();
  const attachments = new Map<string, Buffer>();
  const encryptedAttachmentStats = {
    imagesUploaded: 0,
    imagesDownloaded: 0,
    filesUploaded: 0,
    filesDownloaded: 0,
  };
  const plaintextAttachmentHits: string[] = [];
  let githubRepositories = options.githubRepositories ? [...options.githubRepositories] : [];
  const groups = new Map<string, { group: StageEpochGroupRequest['group']; committed: boolean }>();
  const sharing = new Map<string, E2eeMachineSharingVersion[]>();
  const pairings = new Map<
    string,
    {
      offer: E2eeMachinePairingRequests['begin']['offer'];
      state: E2eeMachinePairingStatus;
    }
  >();
  const records: Buffer[] = [];
  const appended = new Map<string, E2eeAppendRecordRequest>();
  let upgradeRecord: Buffer | undefined;
  let creating: Promise<unknown> | undefined;
  let creation:
    | { request: E2eeWorkspaceCreateRequest; mailbox: Mailbox; genesisHash: string }
    | undefined;
  let baseUrl = '';
  const streamsSockets = new Set<Ws>();
  const current = () => creation ?? fail('e2ee_workspace_missing');
  const describe = () => ({
    workspaceId,
    contentMode: 'e2ee' as const,
    contentModeVersion: 1 as const,
    cryptoOrgId: current().genesisHash,
    genesisHash: current().genesisHash,
    activation: 'control-only' as const,
  });
  const catalog = () => ({
    id: workspaceId,
    name: current().request.name,
    slug: current().request.slug,
    role: 'owner',
    contentMode: 'e2ee' as const,
    genesisHash: current().genesisHash,
  });
  const listing = () => {
    const workspace = catalog();
    if (!listingOverride) return workspace;
    return {
      ...workspace,
      ...listingOverride,
      genesisHash:
        listingOverride.contentMode === 'plaintext'
          ? listingOverride.genesisHash
          : (listingOverride.genesisHash ?? workspace.genesisHash),
    };
  };
  const identify = (access: E2eeDeviceAccess, readHistory = false) => {
    if (
      access.workspaceId !== workspaceId ||
      (access.cliToken !== undefined && access.cliToken !== cliToken)
    ) {
      fail('e2ee_unauthorized');
    }
    if (!/^[a-f0-9]{64}$/.test(access.credential)) fail('e2ee_unauthorized');
    const id = credentialHashes.get(sha256(raw(access.credential))) ?? fail('e2ee_unauthorized');
    if (revoked.has(id) && !(readHistory && signedRevocations.has(id))) fail('e2ee_device_revoked');
    return id;
  };
  const authorizeToken = (grants: typeof tokens, authorization: string | undefined) => {
    const grant = grants.get(authorization?.replace(/^Bearer /i, '') ?? '');
    return grant !== undefined && now() < grant.expiresAt && !revoked.has(grant.device);
  };
  const viewOf = (anchor: Bytes.GenesisHash) =>
    verifyLedger({
      anchor,
      records,
      checkpoint: { length: records.length, head: hashRecordBytes(records.at(-1)!) },
    });
  const history = (input: E2eeWorkspaceHistoryRequest) => {
    if (input.workspaceId !== workspaceId) fail('e2ee_workspace_missing');
    if (input.credential) identify(input as E2eeDeviceAccess, true);
    if (input.cliToken !== undefined && input.cliToken !== cliToken) fail('e2ee_unauthorized');
    const originals = upgradeRecord ? [...records, upgradeRecord] : records;
    const pinned = input.cursor?.split(':')[5];
    const length = input.checkpoint?.length ?? (pinned ? Number(pinned) : originals.length);
    const headHash = recordHash(originals[length - 1] ?? fail('e2ee_invalid_checkpoint'));
    if (input.checkpoint && headHash !== input.checkpoint.headHash) fail('e2ee_invalid_checkpoint');
    const position = (index: number) => `p1:${workspaceId}:${index}:offset-${index}:0`;
    const cursor = input.cursor ?? input.after;
    const startIndex = cursor ? Number(cursor.split(':')[2]) : (input.fromIndex ?? 0);
    if (!Number.isSafeInteger(startIndex) || startIndex < 0 || startIndex > length)
      fail('e2ee_invalid_cursor');
    const limit = input.limit ?? 64;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 129) fail('e2ee_invalid_page');
    const end = Math.min(length, startIndex + limit);
    return {
      workspaceId,
      genesisHash: current().genesisHash,
      checkpoint: { length, headHash },
      startIndex,
      recordsHex: originals.slice(startIndex, end).map(hex),
      position: position(end),
      nextCursor: end === length ? null : `${position(end)}:${length}`,
    };
  };

  async function mailbox(method: string, input: E2eeMailboxRequests[keyof E2eeMailboxRequests]) {
    const device = identify(input);
    const bound = Result.getOrThrow(
      current().mailbox.bind(Result.getOrThrow(Bytes.deviceId(raw(device))))
    );
    switch (method) {
      case 'put': {
        const { id, frameHex, includeReceipt } = input as E2eeMailboxRequests['put'];
        const frame = raw(frameHex);
        await Effect.runPromise(bound.put(id, frame));
        if (!includeReceipt) return null;
        const { epoch, recipient } = Result.getOrThrow(envelopeRouting(frame));
        const slot = { genesis: current().genesisHash, epoch, recipient };
        return { frameHex, slot: await Effect.runPromise(bound.status(slot)) };
      }
      case 'read': {
        const frame = await Effect.runPromise(
          bound.read((input as E2eeMailboxRequests['read']).id)
        );
        return frame && hex(frame);
      }
      case 'fetch': {
        const { epoch, cursor, limit, includeSlot } = input as E2eeMailboxRequests['fetch'];
        const page = dropped
          ? { items: [], next: null }
          : await Effect.runPromise(bound.fetch(epoch, cursor, limit));
        return {
          items: page.items.map(({ sender, frame }) => ({ sender, frameHex: hex(frame) })),
          next: page.next,
          ...(includeSlot && {
            slot: await Effect.runPromise(
              bound.status({
                genesis: current().genesisHash,
                epoch,
                recipient: device,
              })
            ),
          }),
        };
      }
      case 'status':
        return Effect.runPromise(bound.status((input as E2eeMailboxRequests['status']).slot));
      case 'batchStatus':
        return Promise.all(
          (input as E2eeMailboxRequests['batchStatus']).slots.map((slot) =>
            Effect.runPromise(bound.status(slot))
          )
        );
      case 'report': {
        const { reportHex, publicationHex } = input as E2eeMailboxRequests['report'];
        await Effect.runPromise(
          bound.report(raw(reportHex), publicationHex ? raw(publicationHex) : undefined)
        );
        return null;
      }
      case 'repair': {
        const { slot, id, rejectedDigest } = input as E2eeMailboxRequests['repair'];
        await Effect.runPromise(bound.repair(slot, id, rejectedDigest));
        return null;
      }
      default:
        return fail('e2ee_unknown_mailbox_method');
    }
  }

  function sharingCall(
    method: string,
    input: E2eeMachineSharingRequests[keyof E2eeMachineSharingRequests]
  ) {
    identify(input);
    const { genesisHash, machineId, ownerMembershipId, generation } = input;
    const identity = { workspaceId, genesisHash, machineId, ownerMembershipId, generation };
    const key = JSON.stringify(identity);
    const versions = sharing.get(key) ?? [];
    const latest = versions.at(-1);
    const head = latest
      ? { ...identity, status: 'active' as const, revision: latest.revision, digest: latest.digest }
      : null;
    switch (method) {
      case 'readHead':
        return (
          head &&
          ('includeVersion' in input && input.includeVersion ? { ...head, version: latest } : head)
        );
      case 'readVersion':
        return (
          versions.find(
            (version) =>
              version.revision === (input as E2eeMachineSharingRequests['readVersion']).revision
          ) ?? null
        );
      case 'readRequest':
        return (
          versions.find(
            (version) =>
              version.requestId === (input as E2eeMachineSharingRequests['readRequest']).requestId
          ) ?? null
        );
      case 'commit': {
        const { requestId, revision, previousDigest, frameHex, expectedHead } =
          input as E2eeMachineSharingRequests['commit'];
        const old = versions.find((version) => version.requestId === requestId);
        if (old) {
          if (
            old.frameHex !== frameHex ||
            old.revision !== revision ||
            old.previousDigest !== previousDigest
          )
            fail('e2ee_conflict');
          return { status: 'committed', version: old };
        }
        if (
          (head === null) !== (expectedHead === null) ||
          (head &&
            expectedHead &&
            Object.entries(head).some(
              ([key, value]) => expectedHead[key as keyof typeof expectedHead] !== value
            )) ||
          revision !== (latest?.revision ?? 0) + 1 ||
          previousDigest !== (latest?.digest ?? null)
        ) {
          return { status: 'conflict', head };
        }
        const version = {
          ...identity,
          requestId,
          revision,
          previousDigest,
          frameHex,
          digest: sha256(raw(frameHex)),
        };
        sharing.set(key, [...versions, version]);
        return { status: 'committed', version };
      }
      default:
        return fail('e2ee_unknown_sharing_method');
    }
  }

  const bootstrap = (input: E2eeDeviceAccess) => {
    identify(input);
    return { status: 'authorized', userId, workspaces: [catalog()] };
  };
  function pairingState(id: string) {
    const session = pairings.get(id) ?? fail('e2ee_pairing_unavailable');
    if (
      (session.state.status === 'pending' || session.state.status === 'claimed') &&
      now() >= session.offer.expiresAt
    ) {
      session.state = { ...session.state, status: 'expired' };
    }
    return session;
  }

  const cloud = await startFakeCloudServer({
    ...options,
    onAuthorizeDsRequest: ({ url, authorization }) =>
      !url.startsWith(`/ds/${bucketId}/`) || authorizeToken(tokens, authorization)
        ? 'allow'
        : 'unauthorized',
    hooks: {
      now,
      resolveGatewayBaseUrl: options.resolveGatewayBaseUrl,
      websocket: (req, frame) => {
        const url = new URL(req.url ?? '/', baseUrl);
        if (frame === undefined) {
          audit.scanRequest(req, url);
          if (
            /\/session-(files|images)\//.test(url.pathname) ||
            url.pathname.startsWith('/api/attachments')
          ) {
            plaintextAttachmentHits.push(`${req.method ?? 'GET'} ${url.pathname}`);
          }
          if (!/^\/api\/[^/]+\/sync$/.test(url.pathname)) return;
          controlSockets.add(req.socket);
          req.socket.once('close', () => controlSockets.delete(req.socket));
        } else {
          audit.scan(url.pathname, 'websocket', Buffer.from(frame));
        }
      },
      http: async ({ req, res, url, body }) => {
        const json = (status: number, value: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
          return null;
        };
        if (url.pathname === '/healthz' && req.method === 'GET') return json(200, { ok: true });
        if (url.pathname === '/__audit/canaries' && req.method === 'POST') {
          const { label, text, bytesBase64 } = JSON.parse(body.toString('utf8'));
          audit.registerCanary(
            label,
            bytesBase64 === undefined ? text : Buffer.from(bytesBase64, 'base64')
          );
          return json(201, { ok: true });
        }
        if (url.pathname === '/__audit/violations' && req.method === 'GET')
          return json(200, audit.getViolations());
        if (url.pathname === '/__control/upgrade-record' && req.method === 'POST') {
          const input = JSON.parse(body.toString('utf8')) as {
            workspaceId: string;
            recordHex: string;
          };
          if (input.workspaceId !== workspaceId)
            return json(404, { code: 'e2ee_workspace_missing' });
          upgradeRecord = Buffer.from(raw(input.recordHex));
          for (const socket of controlSockets) socket.destroy();
          return json(200, { ok: true });
        }
        if (url.pathname === '/__control/revoke-record' && req.method === 'POST') {
          const input = JSON.parse(body.toString('utf8')) as {
            workspaceId: string;
            deviceId: string;
            recordHex: string;
          };
          if (input.workspaceId !== workspaceId)
            return json(404, { code: 'e2ee_workspace_missing' });
          const record = Buffer.from(raw(input.recordHex));
          if (upgradeRecord) return json(409, { code: 'e2ee_conflict' });
          const { body: decoded } = Result.getOrThrow(decodeRecord(record));
          if (decoded.type !== 'ordinary') return json(400, { code: 'e2ee_invalid_record' });
          const { operation } = decoded;
          if (
            (operation.type !== 'revokeCloudMachineAndPublishEpoch' &&
              operation.type !== 'revokeDeviceAndPublishEpoch' &&
              operation.type !== 'revokeDevice') ||
            hex(operation.target.toBytes()) !== input.deviceId
          )
            return json(400, { code: 'e2ee_invalid_revocation' });
          const anchor = Result.getOrThrow(Bytes.genesisHash(raw(current().genesisHash)));
          Result.getOrThrow(
            extendLedger(Result.getOrThrow(viewOf(anchor)), [record], {
              length: records.length + 1,
              head: hashRecordBytes(record),
            })
          );
          records.push(record);
          revoked.add(input.deviceId);
          signedRevocations.add(input.deviceId);
          for (const socket of streamsSockets) socket.terminate();
          for (const socket of controlSockets) socket.destroy();
          return json(200, { ok: true, length: records.length });
        }
        if (url.pathname === '/__control/reset-workspace' && req.method === 'POST') {
          records.length = 0;
          appended.clear();
          credentialHashes.clear();
          machines.clear();
          revoked.clear();
          signedRevocations.clear();
          pairings.clear();
          groups.clear();
          listingOverride = undefined;
          upgradeRecord = undefined;
          creation = undefined;
          for (const socket of streamsSockets) socket.terminate();
          for (const socket of controlSockets) socket.destroy();
          return json(200, { ok: true });
        }
        audit.scanRequest(req, url);
        if (
          /\/session-(files|images)\//.test(url.pathname) ||
          url.pathname.startsWith('/api/attachments')
        ) {
          plaintextAttachmentHits.push(`${req.method ?? 'GET'} ${url.pathname}`);
        }
        let convexPath = '';
        if (/^\/api\/(query|mutation|action)$/.test(url.pathname)) {
          try {
            convexPath = String(JSON.parse(body.toString('utf8')).path ?? '');
          } catch {}
        }
        audit.scan(convexPath || url.pathname, 'body', body);
        if (url.pathname.startsWith(`/ds/${bucketId}/`) && takeStreamsFault(503)) {
          return json(503, { error: 'injected_streams_failure' });
        }
        const faultIndex = failures.findIndex(
          ({ pattern }) => matches(pattern, url.pathname) || matches(pattern, convexPath)
        );
        const holdIndex = holds.findIndex(
          ({ pattern }) => matches(pattern, url.pathname) || matches(pattern, convexPath)
        );
        if (holdIndex >= 0) {
          const entry = holds[holdIndex]!;
          entry.remainingMatches -= 1;
          if (entry.remainingMatches <= 0) {
            holds.splice(holdIndex, 1);
            entry.onHit();
            await entry.gate;
            if (res.destroyed || req.destroyed) return null;
          }
        }
        if (faultIndex >= 0)
          return json(failures.splice(faultIndex, 1)[0]!.status, { error: 'injected_failure' });
        if (url.pathname === '/api/time' && req.method === 'GET') {
          const t = now();
          return json(200, { now: t, timestamp: t, serverTimeMs: t });
        }
        if (url.pathname === '/api/e2ee/machine-pairing/claim' && req.method === 'POST') {
          const input = JSON.parse(body.toString('utf8')) as E2eeMachinePairingRequests['claim'];
          const session = pairings.get(input.pairingSessionId);
          if (!session || input.workspaceId !== workspaceId || input.token !== session.offer.token)
            return json(403, { code: 'e2ee_pairing_unavailable' });
          const { state } = pairingState(input.pairingSessionId);
          if (state.status === 'expired')
            return json(410, { code: 'e2ee_pairing_expired_create_new_command' });
          if (state.status === 'cancelled')
            return json(409, { code: 'e2ee_pairing_conflict_create_new_command' });
          if (state.status === 'pending')
            session.state = {
              ...state,
              status: 'claimed',
              material: input.material,
              ...(input.claimMac !== undefined ? { claimMac: input.claimMac } : {}),
            };
          else if (
            JSON.stringify(state.material) !== JSON.stringify(input.material) ||
            state.claimMac !== input.claimMac
          )
            return json(409, { code: 'e2ee_conflict' });
          return json(200, session.state);
        }
        if (/\/session-encrypted-(files|images)\//.test(url.pathname)) {
          if (!authorizeToken(attachmentTokens, req.headers.authorization))
            return json(401, { error: 'unauthorized' });
          const encKindMatch = url.pathname.match(
            /^\/api\/workspaces\/([^/]+)\/session-encrypted-(files|images)\//
          );
          if (!encKindMatch || encKindMatch[1] !== workspaceId) {
            return json(404, { error: 'not_found' });
          }
          const encKind = encKindMatch[2];
          if (url.pathname.endsWith('/upload') && req.method === 'POST') {
            if (body.length > 4 * 1024 * 1024 + 16) return json(413, { error: 'chunk_too_large' });
            const fileId = sha256(body);
            attachments.set(fileId, body);
            if (encKind === 'images') encryptedAttachmentStats.imagesUploaded += 1;
            else encryptedAttachmentStats.filesUploaded += 1;
            const file = {
              type: 'file',
              fileId,
              fileName: 'attachment.bin',
              mimeType: 'application/octet-stream',
              sizeBytes: body.length,
              sha256: fileId,
              textPreview: false,
              transport: 'r2',
              uploadedAt: now(),
            };
            return json(200, { file });
          }
          const file = attachments.get(url.pathname.split('/').at(-1)!);
          if (!file || req.method !== 'GET') return json(404, { error: 'not_found' });
          if (encKind === 'images') encryptedAttachmentStats.imagesDownloaded += 1;
          else encryptedAttachmentStats.filesDownloaded += 1;
          res
            .writeHead(200, {
              'content-type': 'application/octet-stream',
              'content-length': file.length,
            })
            .end(file);
          return null;
        }
        if (
          url.pathname.startsWith(`/ds/${bucketId}/`) &&
          (req.method === 'PUT' || req.method === 'POST') &&
          body.length > 0 &&
          authorizeToken(tokens, req.headers.authorization)
        ) {
          const index = modifications.findIndex((pattern) => matches(pattern, url.pathname));
          const legacyFault = index >= 0;
          if (legacyFault || takeStreamsFault('tamper_ciphertext_1byte')) {
            if (legacyFault) modifications.splice(index, 1);
            const changed = Buffer.from(body);
            if (req.headers['content-type']?.includes('application/json')) {
              const marker = Buffer.from('"frame":"');
              const pos = changed.indexOf(marker);
              if (pos >= 0 && pos + marker.length + 10 < changed.length) {
                const targetIdx = pos + marker.length + 80;
                const idx = targetIdx < changed.length - 4 ? targetIdx : pos + marker.length + 2;
                changed[idx] = changed[idx] === 0x30 ? 0x31 : 0x30;
                return changed;
              }
            }
            changed[changed.length - 1] = changed.at(-1)! ^ 1;
            return changed;
          }
        }
        return body;
      },
      convex: async (path, wire, req) => {
        if (options.extraConvex) {
          const override = await options.extraConvex(path, wire, req);
          if (override !== undefined) return override;
        }
        if (path.includes('listMyWorkspacesForCliToken')) {
          const input = wire as { includeEncrypted?: boolean; token?: string };
          if (input.token !== cliToken) return { valid: false, userId: null, workspaces: [] };
          return {
            valid: true,
            userId,
            workspaces:
              creation && (input.includeEncrypted || listingOverride?.contentMode === 'plaintext')
                ? [listing()]
                : [],
          };
        }
        switch (path) {
          case 'github:listWorkspaceRepositoriesForCliToken': {
            const input = wire as { cliToken?: string; token?: string };
            const tok = input.cliToken ?? input.token;
            if (tok !== cliToken) return { valid: false, repositories: [] };
            return { valid: true, repositories: githubRepositories };
          }
          case 'e2eeWorkspaces:create': {
            const input = wire as E2eeWorkspaceCreateRequest;
            if (input.accountId !== userId || input.developerMode !== true)
              fail('e2ee_unauthorized');
            if (creating) await creating;
            if (creation) {
              if (JSON.stringify(input) !== JSON.stringify(creation.request)) fail('e2ee_conflict');
              return { ...describe(), name: input.name, slug: input.slug };
            }
            const original = raw(input.genesisRecordHex);
            const genesisHash = recordHash(original);
            const anchor = Result.getOrThrow(Bytes.genesisHash(raw(genesisHash)));
            const { body } = Result.getOrThrow(decodeRecord(original));
            if (body.type !== 'genesis') return fail('e2ee_invalid_genesis');
            Result.getOrThrow(
              verifyLedger({
                anchor,
                records: [original],
                checkpoint: { length: 1, head: hashRecordBytes(original) },
              })
            );
            const create = Effect.runPromise(
              makeSqliteKeyMailbox({
                path: join(options.directory, `mailbox-${randomBytes(6).toString('hex')}.sqlite`),
                mode: 'create',
                genesis: anchor,
                ledger: () => Effect.fromResult(viewOf(anchor)),
              }).pipe(Scope.provide(scope))
            ).then((mailbox) => {
              records.push(original);
              credentialHashes.set(input.deviceCredentialHash, hex(body.signer.toBytes()));
              creation = { request: input, mailbox, genesisHash };
              options.onWorkspaceCreated?.({ name: input.name, slug: input.slug, genesisHash });
              return { ...describe(), name: input.name, slug: input.slug };
            });
            creating = create;
            try {
              return await create;
            } finally {
              creating = undefined;
            }
          }
          case 'e2eeWorkspaces:describe':
            return creation && (wire as { workspaceId: string }).workspaceId === workspaceId
              ? describe()
              : null;
          case 'e2eeWorkspaces:history':
            return history(wire as E2eeWorkspaceHistoryRequest);
          case 'e2eeWorkspaces:ledgerHead': {
            const { checkpoint, genesisHash } = history({ workspaceId });
            return { workspaceId, genesisHash, checkpoint };
          }
          case 'e2eeWorkspaces:reportDeviceProfile':
            identify(wire as E2eeDeviceAccess);
            return null;
          case 'e2eeWorkspaces:appendRecord': {
            const input = wire as E2eeAppendRecordRequest;
            if (input.workspaceId !== workspaceId) fail('e2ee_workspace_missing');
            const original = raw(input.recordHex);
            const hash = recordHash(original);
            const old = appended.get(input.requestId);
            if (old) {
              if (JSON.stringify(input) !== JSON.stringify(old)) fail('e2ee_conflict');
              return { status: 'committed', recordHash: hash };
            }
            const { body } = Result.getOrThrow(decodeRecord(original));
            if (body.type !== 'ordinary') return fail('e2ee_invalid_record');
            if (hex(body.previousHash.toBytes()) !== recordHash(records.at(-1)!))
              return { status: 'conflict', recordHash: hash };
            const anchor = Result.getOrThrow(Bytes.genesisHash(raw(current().genesisHash)));
            const previous = Result.getOrThrow(viewOf(anchor));
            const next = Result.getOrThrow(
              extendLedger(previous, [original], {
                length: records.length + 1,
                head: hashRecordBytes(original),
              })
            );
            const session = input.machinePairingSessionId
              ? pairingState(input.machinePairingSessionId)
              : undefined;
            if (session && session.state.status !== 'claimed') fail('e2ee_pairing_unavailable');
            if (input.credentialHash) {
              const devices = [...next.inspectState().devices.keys()].filter(
                (id) => !previous.inspectState().devices.has(id)
              );
              if (devices.length !== 1) fail('e2ee_invalid_device');
              if (
                session &&
                (session.state.material?.deviceId !== devices[0] ||
                  session.state.material?.credentialHash !== input.credentialHash)
              )
                fail('e2ee_invalid_device');
              credentialHashes.set(input.credentialHash, devices[0]!);
            }
            records.push(original);
            appended.set(input.requestId, input);
            const nextState = next.inspectState();
            for (const [cloudDeviceHex, cm] of nextState.cloudMachines) {
              machines.set(cm.machineId, cloudDeviceHex);
            }
            for (const [devHex, dev] of nextState.devices) {
              if (dev.machineId) machines.set(dev.machineId, devHex);
            }
            if (session) {
              session.state = { ...session.state, status: 'admitted' };
              const material = session.state.material;
              if (material) machines.set(material.machineId, material.deviceId);
            }
            return { status: 'committed', recordHash: hash };
          }
          case 'e2eeContent:contentStreamsToken': {
            const device = identify(wire as E2eeContentTokenRequest);
            const expiresIn = 300;
            const expiresAt = now() + expiresIn * 1000;
            const token = randomBytes(32).toString('hex');
            const attachmentToken = randomBytes(32).toString('hex');
            tokens.set(token, { device, expiresAt });
            attachmentTokens.set(attachmentToken, { device, expiresAt });
            return {
              token,
              attachmentToken,
              bucketId,
              gatewayBaseUrl: (req && options.resolveGatewayBaseUrl?.(req)) ?? baseUrl,
              expiresIn,
              expiresAt,
            };
          }
          case 'e2eeEpochStaging:stage':
          case 'e2eeEpochStaging:stageGroup': {
            const input = wire as StageEpochGroupRequest;
            identify(input);
            const key = epochGroupKey(input.group);
            const old = groups.get(key);
            if (old && JSON.stringify(old.group) !== JSON.stringify(input.group))
              fail('e2ee_conflict');
            if (!old) groups.set(key, { group: input.group, committed: false });
            return { ok: true, ...(input.includeReadback && { group: input.group }) };
          }
          case 'e2eeEpochStaging:readGroup':
          case 'e2eeEpochStaging:commit':
          case 'e2eeEpochStaging:abort':
          case 'e2eeEpochStaging:deleteGroup': {
            const input = wire as ReadEpochGroupRequest;
            identify(input);
            const key = epochGroupKey(input.key);
            const staged = groups.get(key);
            if (path.endsWith(':readGroup')) return staged?.group ?? null;
            if (path.endsWith(':commit')) {
              if (!staged) return fail('e2ee_missing_group');
              staged.committed = true;
              return { ok: true, group: staged.group };
            }
            if (path.endsWith(':abort') && staged?.committed) return fail('e2ee_conflict');
            groups.delete(key);
            return { ok: true, done: true };
          }
          case 'e2eeMachinePairing:begin': {
            const input = wire as E2eeMachinePairingRequests['begin'];
            identify(input);
            const { offer } = input;
            const old = pairings.get(offer.pairingSessionId);
            if (old) {
              if (JSON.stringify(old.offer) !== JSON.stringify(offer)) fail('e2ee_conflict');
              return pairingState(offer.pairingSessionId).state;
            }
            const state: E2eeMachinePairingStatus = {
              pairingSessionId: offer.pairingSessionId,
              status: 'pending',
              expiresAt: offer.expiresAt,
              location: null,
              material: null,
            };
            pairings.set(offer.pairingSessionId, { offer, state });
            return pairingState(offer.pairingSessionId).state;
          }
          case 'e2eeMachinePairing:inspect':
          case 'e2eeMachinePairing:authorizeExisting':
          case 'e2eeMachinePairing:cancel':
          case 'e2eeMachinePairing:complete': {
            const input = wire as E2eeMachinePairingRequests['complete'];
            const device = identify(input);
            const session = pairingState(input.pairingSessionId);
            const state = session.state;
            if (path.endsWith(':cancel') && ['pending', 'claimed'].includes(state.status)) {
              session.state = { ...state, status: 'cancelled', noAdmissionReserved: true };
            }
            if (
              path.endsWith(':authorizeExisting') &&
              state.status === 'claimed' &&
              state.material &&
              [...credentialHashes.entries()].some(
                ([hash, id]) =>
                  id === state.material?.deviceId && hash === state.material.credentialHash
              )
            ) {
              session.state = { ...state, status: 'admitted' };
            }
            if (path.endsWith(':complete')) {
              const material = state.material;
              if (
                !material ||
                material.deviceId !== device ||
                !['admitted', 'ready'].includes(state.status)
              )
                return fail('e2ee_pairing_unavailable');
              session.state = { ...state, status: 'ready' };
              machines.set(material.machineId, device);
              if (input.includeBootstrap) return { ...session.state, bootstrap: bootstrap(input) };
            }
            return session.state;
          }
          case 'e2eeMachinePairing:bootstrap':
            return bootstrap(wire as E2eeDeviceAccess);
        }
        if (path.startsWith('e2eeMailbox:'))
          return mailbox(
            path.slice('e2eeMailbox:'.length),
            wire as E2eeMailboxRequests[keyof E2eeMailboxRequests]
          );
        if (path.startsWith('e2eeMachineSharing:'))
          return sharingCall(
            path.slice('e2eeMachineSharing:'.length),
            wire as E2eeMachineSharingRequests[keyof E2eeMachineSharingRequests]
          );
        return undefined;
      },
    },
  });
  let gateway: Awaited<ReturnType<typeof startStreamsGateway>> | undefined;
  try {
    if (options.enableStreamsWebSocket) {
      const upstream = options.durableStreamsUpstreamUrl ?? fail('streams_upstream_required');
      gateway = await startStreamsGateway(cloud.baseUrl, upstream, {
        audit,
        sockets: streamsSockets,
        takeFault: takeStreamsFault,
        authorizeE2ee: (token) => authorizeToken(tokens, token),
        authorizePlaintext: (token) => cloud.isValidStreamsToken(token),
        now,
      });
    }
  } catch (error) {
    await cloud.close();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw error;
  }
  baseUrl = gateway?.baseUrl ?? cloud.baseUrl;
  return {
    ...cloud,
    baseUrl,
    registerCanary: audit.registerCanary,
    getViolations: audit.getViolations,
    clearViolations: audit.clearViolations,
    listMachineSharingVersions: (targetWorkspaceId: string) => {
      const out: Array<{ machineId: string; generation: string; revision: number }> = [];
      for (const versions of sharing.values()) {
        const latest = versions.at(-1);
        if (latest && latest.workspaceId === targetWorkspaceId) {
          out.push({
            machineId: latest.machineId,
            generation: latest.generation,
            revision: latest.revision,
          });
        }
      }
      return out;
    },
    clearTransientAudit: () => {
      plaintextAttachmentHits.length = 0;
      encryptedAttachmentStats.imagesUploaded = 0;
      encryptedAttachmentStats.imagesDownloaded = 0;
      encryptedAttachmentStats.filesUploaded = 0;
      encryptedAttachmentStats.filesDownloaded = 0;
    },
    listAttachments: () => [...attachments.keys()],
    getAttachmentBytes: (fileId: string) => attachments.get(fileId),
    getEncryptedAttachmentStats: () => ({ ...encryptedAttachmentStats }),
    getPlaintextAttachmentHits: () => [...plaintextAttachmentHits],
    setGithubRepositories(
      repos: Array<{
        id: number;
        name: string;
        private: boolean;
        fullName: string;
        defaultBranch: string | null;
      }>
    ) {
      githubRepositories = [...repos];
    },
    holdNextRequest(pattern: string | RegExp, matchNumber = 1) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let onHit!: () => void;
      const hit = new Promise<void>((resolve) => {
        onHit = resolve;
      });
      holds.push({ pattern, remainingMatches: matchNumber, onHit, gate, release });
      return { hit, release };
    },
    setClockOffsetMs(delta: number) {
      offsetMs = delta;
    },
    advanceClockMs(deltaMs: number) {
      if (
        !Number.isSafeInteger(deltaMs) ||
        deltaMs < 0 ||
        !Number.isSafeInteger(offsetMs + deltaMs)
      ) {
        fail('invalid_clock_delta');
      }
      offsetMs += deltaMs;
      return now();
    },
    injectNextStreamsFault({ status, count }: { status: StreamFault; count: number }) {
      if (!Number.isSafeInteger(count) || count < 1) fail('invalid_fault_count');
      if (status === 'drop_ws') {
        for (const socket of streamsSockets) {
          if (count === 0) break;
          socket.terminate();
          count -= 1;
        }
      }
      if (count > 0) streamsFaults.push({ status, remaining: count });
    },
    setWorkspaceListingOverride(id: string, override?: WorkspaceListingOverride) {
      if (id !== workspaceId) fail('e2ee_workspace_missing');
      listingOverride = override && { ...override };
    },
    async pushUpgradeRequired(id: string, requiredVersion: number) {
      if (id !== workspaceId) fail('e2ee_workspace_missing');
      if (!Number.isSafeInteger(requiredVersion) || requiredVersion < 2)
        fail('invalid_required_version');
      const prepare = options.upgradeRecordForVersion ?? fail('signed_upgrade_fixture_required');
      const previousHash = recordHash(records.at(-1) ?? fail('e2ee_workspace_missing'));
      const next = await prepare({ requiredVersion, previousHash });
      if (recordHash(records.at(-1)!) !== previousHash) fail('e2ee_conflict');
      upgradeRecord = Buffer.from(next);
      for (const socket of controlSockets) socket.destroy();
    },
    async revokeMachine(id: string, machineId: string) {
      if (id !== workspaceId) fail('e2ee_workspace_missing');
      const deviceId = machines.get(machineId) ?? fail('e2ee_unknown_machine');
      if (signedRevocations.has(deviceId)) return;
      const prepare =
        options.revocationRecordForMachine ?? fail('signed_revocation_fixture_required');
      const previousHash = recordHash(records.at(-1) ?? fail('e2ee_workspace_missing'));
      const record = Buffer.from(await prepare({ machineId, deviceId, previousHash }));
      if (recordHash(records.at(-1)!) !== previousHash || upgradeRecord) fail('e2ee_conflict');
      const { body } = Result.getOrThrow(decodeRecord(record));
      if (body.type !== 'ordinary') return fail('e2ee_invalid_record');
      const { operation } = body;
      if (
        (operation.type !== 'revokeCloudMachineAndPublishEpoch' &&
          operation.type !== 'revokeDeviceAndPublishEpoch' &&
          operation.type !== 'revokeDevice') ||
        hex(operation.target.toBytes()) !== deviceId
      )
        return fail('e2ee_invalid_revocation');
      const anchor = Result.getOrThrow(Bytes.genesisHash(raw(current().genesisHash)));
      Result.getOrThrow(
        extendLedger(Result.getOrThrow(viewOf(anchor)), [record], {
          length: records.length + 1,
          head: hashRecordBytes(record),
        })
      );
      records.push(record);
      revoked.add(deviceId);
      signedRevocations.add(deviceId);
      for (const socket of streamsSockets) socket.terminate();
      for (const socket of controlSockets) socket.destroy();
    },
    failOnce(pathPattern: string | RegExp, status: number) {
      failures.push({ pattern: pathPattern, status });
    },
    tamperNextCiphertext(streamPattern: string | RegExp) {
      modifications.push(streamPattern);
    },
    dropMailboxDelivery(drop: boolean) {
      dropped = drop;
    },
    injectUpgradeRequired(id: string, record: Uint8Array) {
      if (id !== workspaceId) fail('e2ee_workspace_missing');
      upgradeRecord = Buffer.from(record);
    },
    revokeDevice(id: string, deviceId: string) {
      if (id !== workspaceId) fail('e2ee_workspace_missing');
      revoked.add(deviceId);
    },
    async close() {
      try {
        await Promise.all([gateway?.close(), cloud.close()]);
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    },
  };
}

function epochGroupKey({ genesis, epoch, commitment, recordHash }: ReadEpochGroupRequest['key']) {
  return JSON.stringify([genesis, epoch, commitment, recordHash]);
}

/** The fake cloud owns HTTP policy. Only the native Streams WS endpoint needs a relay. */
async function startStreamsGateway(
  cloudUrl: string,
  riverrunUrl: string,
  options: {
    audit: ReturnType<typeof makeCanaryAudit>;
    sockets: Set<Ws>;
    takeFault: (status: StreamFault) => boolean;
    authorizeE2ee: (token: string) => boolean;
    authorizePlaintext: (token: string) => boolean;
    now: () => number;
  }
) {
  const upstream = new URL(riverrunUrl);
  if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1') {
    fail('non_loopback_streams_upstream');
  }
  const streamsPath = '/ds/ws';
  const websocketUpstream = new URL(streamsPath, upstream);
  websocketUpstream.protocol = 'ws:';
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
    handleProtocols: (protocols: Set<string>) =>
      [DS_WS_SUBPROTOCOL_V1_1, DS_WS_SUBPROTOCOL].find((protocol) => protocols.has(protocol)) ??
      false,
  });
  const relays = new Set<IncomingMessage['socket']>();
  const server = createServer((req, res) => {
    if (req.url === streamsPath && req.method === 'GET') {
      res.writeHead(426, { 'sec-websocket-protocol': DS_WS_SUBPROTOCOL }).end();
      return;
    }
    const target = new URL(cloudUrl);
    const forward = request(
      {
        hostname: target.hostname,
        port: target.port,
        path: req.url,
        method: req.method,
        headers: req.headers,
        agent: false,
      },
      (response) => {
        res.writeHead(response.statusCode ?? 502, {
          ...response.headers,
          'stream-server-time-ms': String(options.now()),
        });
        response.on('error', () => res.destroy());
        response.pipe(res);
      }
    );
    res.once('close', () => forward.destroy());
    forward.on('error', () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    req.pipe(forward);
  });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== streamsPath) {
      const target = new URL(cloudUrl);
      const forward = request({
        hostname: target.hostname,
        port: target.port,
        path: req.url,
        headers: req.headers,
        agent: false,
      });
      socket.on('error', () => forward.destroy());
      socket.once('close', () => forward.destroy());
      forward.on('error', () => socket.destroy());
      forward.on('response', (response) => {
        response.resume();
        socket.destroy();
      });
      forward.on('upgrade', (response, remote, initial) => {
        relays.add(remote);
        remote.once('close', () => {
          relays.delete(remote);
          socket.destroy();
        });
        remote.on('error', () => socket.destroy());
        socket.once('close', () => remote.destroy());
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\n${response.rawHeaders
            .map((value, index) => value + (index % 2 ? '\r\n' : ': '))
            .join('')}\r\n`
        );
        if (initial.length) socket.write(initial);
        if (head.length) remote.write(head);
        socket.pipe(remote).pipe(socket);
      });
      forward.end();
      return;
    }
    options.audit.scanRequest(req, new URL(streamsPath, cloudUrl));
    if (options.takeFault('drop_ws')) {
      socket.destroy();
      return;
    }
    const authorizeAny = (tok: string) =>
      options.authorizeE2ee(tok) || options.authorizePlaintext(tok);
    const header = req.headers.authorization;
    const bearer = header?.match(/^Bearer ([^\s]+)$/i)?.[1];
    if (header !== undefined && (!bearer || !authorizeAny(bearer))) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => {
      const v11 = client.protocol === DS_WS_SUBPROTOCOL_V1_1;
      if (!client.protocol) {
        client.terminate();
        return;
      }
      options.sockets.add(client);
      const remote = new WebSocket(websocketUpstream, client.protocol);
      let pending: Buffer[] = [];
      let pendingBytes = 0;
      let token = bearer ?? '';
      const aliasBuckets = new Map<number, 'lody' | 'lody-ec'>();
      const close = () => {
        client.terminate();
        remote.terminate();
      };
      client.on('error', close);
      remote.on('error', close);
      client.once('close', () => {
        options.sockets.delete(client);
        remote.terminate();
      });
      remote.once('close', () => client.terminate());
      remote.on('open', () => {
        for (const frame of pending) remote.send(frame);
        pending = [];
      });
      remote.on('message', (frame) => {
        if (!token) return;
        if (!authorizeAny(token)) return close();
        if (client.readyState === WebSocket.OPEN) client.send(frame);
      });
      client.on('message', (rawFrame) => {
        const bytes = asBuffer(rawFrame);
        options.audit.scan(streamsPath, 'websocket', bytes);
        try {
          const frame = decodeClientFrame(bytes, v11);
          if (frame.type === 'auth') token = frame.token;
          if (!authorizeAny(token)) {
            return close();
          }
          if (frame.type === 'join' || frame.type === 'eph_join') {
            let bucket: 'lody' | 'lody-ec' | undefined;
            if ('stream' in frame && frame.stream) {
              if (frame.stream.startsWith(`${bucketId}/`)) bucket = 'lody-ec';
              else if (frame.stream.startsWith('lody/')) bucket = 'lody';
              else return close();
            } else if ('baseAlias' in frame && frame.baseAlias !== undefined) {
              bucket = aliasBuckets.get(frame.baseAlias);
            }
            if (!bucket) return close();
            if (bucket === 'lody-ec' && !options.authorizeE2ee(token)) return close();
            if (bucket === 'lody' && !options.authorizePlaintext(token)) return close();
            aliasBuckets.set(frame.alias, bucket);
          } else if (frame.type === 'leave') {
            aliasBuckets.delete(frame.alias);
          }
          const frameBucket =
            'alias' in frame && frame.alias !== undefined
              ? aliasBuckets.get(frame.alias)
              : undefined;
          if (frame.type === 'append' && !frameBucket) {
            return close();
          }
          let wire = bytes;
          if (
            frame.type === 'append' &&
            frameBucket === 'lody-ec' &&
            frame.payload.length &&
            options.takeFault('tamper_ciphertext_1byte')
          ) {
            const payload = Buffer.from(frame.payload);
            payload[payload.length - 1] = payload.at(-1)! ^ 1;
            wire = Buffer.from(encodeClientFrame({ ...frame, payload }, v11));
          }
          if (remote.readyState === WebSocket.OPEN) remote.send(wire);
          else if (remote.readyState === WebSocket.CONNECTING) {
            pendingBytes += wire.length;
            if (pendingBytes > 8 * 1024 * 1024) return close();
            pending.push(wire);
          }
        } catch {
          close();
        }
      });
    });
  });
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      done();
    });
  });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      for (const socket of options.sockets) socket.terminate();
      for (const socket of relays) socket.destroy();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
