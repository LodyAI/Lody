import { IndexedDbStorage, Store, StoreError, type Stream } from '@loro-dev/roost';
import { toApplicationJson } from '@loro-dev/roost/lody-history';
import {
  RoostCloudHistoryTransportError,
  parseLoroSessionHistoryStreamId,
  type PermissionOutcome,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import type {
  LegacyBacklogProgress,
  LegacyBacklogReplay,
} from '@lody/shared/native-legacy-backlog';
import type { SessionTurn } from '@lody/shared/session-data';
import { computeRemoteId, decoder, encoder, hex } from '@/lib/roost-replica/storage';
import type { RendererNativeRoostPort } from './native-workspace-meta';

export const LEGACY_ROOST_BACKLOG_DONE = 'roost-replica-done';
const ROOST_SPACE_PREFIX = 'roost-ts-v1:';
const COVERAGE_SPACE = 'rsync_cov';
const COVERAGE_KEY_TAG = 0x01;
const CLOSED_KEY_TAG = 0x02;
const APP_MARKER_GENERATION_FRAGMENT = Uint8Array.of(0, 1);

const PROPOSAL_NOTICE_OUTCOMES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['agent_role_proposal', new Set(['saved', 'dismissed'])],
  ['schedule_proposal', new Set(['created', 'dismissed'])],
  ['schedule_edit_proposal', new Set(['applied', 'dismissed'])],
]);

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u32be(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

function buildLogicalCoverageScopeBytes(
  remoteId: Uint8Array,
  physicalStreamId: string
): Uint8Array {
  const streamBytes = encoder.encode(physicalStreamId);
  return concatBytes(
    remoteId,
    APP_MARKER_GENERATION_FRAGMENT,
    u32be(streamBytes.length),
    streamBytes
  );
}

/** Extracts the physical stream id from an `@loro-dev/roost` KV space name (`roost-ts-v1:<byteLen>:<id>:<table>`). */
export function parseRoostSpaceStreamId(spaceName: string): string | null {
  if (!spaceName.startsWith(ROOST_SPACE_PREFIX)) return null;
  const afterPrefix = spaceName.slice(ROOST_SPACE_PREFIX.length);
  const lenSep = afterPrefix.indexOf(':');
  if (lenSep <= 0) return null;
  const byteLen = Number(afterPrefix.slice(0, lenSep));
  if (!Number.isSafeInteger(byteLen) || byteLen <= 0) return null;
  const remainder = afterPrefix.slice(lenSep + 1);
  const encoded = encoder.encode(remainder);
  if (encoded.byteLength < byteLen + 1 || encoded[byteLen] !== 0x3a) return null;
  return decoder.decode(encoded.subarray(0, byteLen));
}

/**
 * Classifies Roost replay errors fail-closed: only explicit permanent Roost
 * validation, domain, or write-permission refusals settle `'refused'`. All
 * transient, unpulled, scope, upgrade-required, closed, or unknown failures
 * defer for retry.
 */
export function isPermanentRoostReplayRefusal(error: unknown): boolean {
  if (error instanceof RoostCloudHistoryTransportError) return false;
  if (error instanceof StoreError && error.code === 'closed') return false;
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  if (
    /ENGINE_STARTING|ENGINE_STOPPING|native_access_lost|native_meta_scope_denied|native_meta_view_denied|native_meta_closed|native_meta_ipc_unavailable|native_doc_read_denied|e2ee_upgrade_required|native_roost_meta_unpulled|native_roost_pull_incomplete|native_roost_transport_unavailable|native_roost_unsupported|native_roost_closed/.test(
      message
    )
  ) {
    return false;
  }
  if (
    error instanceof StoreError &&
    (error.code === 'conflict' ||
      error.code === 'invalid' ||
      error.code === 'unauthorized' ||
      error.code === 'sealed')
  ) {
    return true;
  }
  return /native_doc_write_denied|native_doc_deleted|session_deleted|room_deleted|native_roost_conflict|native_roost_invalid|native_roost_unauthorized|native_roost_sealed|native_roost_user_id_mismatch|native_roost_session_mismatch|invalid_roost_[a-z0-9_]+|Cannot replace (?:foreign|unsealed foreign)|Cannot modify immutable encrypted|Cannot change Roost turn|Encrypted (?:user turn|permission response) requires a signed e2eeIntent|Invalid permission outcome|Invalid Roost turn|Native Roost direct write requires|Roost turn .* (?:not found|must include a timestamp)/.test(
    message
  );
}

async function defaultDatabaseExists(name: string): Promise<boolean | undefined> {
  const idb = globalThis.indexedDB;
  if (!idb) return false;
  if (typeof idb.databases !== 'function') return undefined;
  try {
    const list = await idb.databases();
    return list.some((entry) => entry.name === name);
  } catch {
    return undefined;
  }
}

async function isTurnConfirmedInCoverage(
  storage: IndexedDbStorage,
  scopeBytes: Uint8Array,
  turnId: Uint8Array,
  nextSeq: bigint
): Promise<boolean> {
  const closedKey = concatBytes(Uint8Array.of(CLOSED_KEY_TAG), scopeBytes, turnId);
  const coverageKey = concatBytes(Uint8Array.of(COVERAGE_KEY_TAG), scopeBytes, turnId);
  const { closed, coverage } = await storage.transact(false, function* (tx) {
    const closedRow = yield* tx.get(COVERAGE_SPACE, closedKey);
    const covRow = closedRow === undefined ? yield* tx.get(COVERAGE_SPACE, coverageKey) : undefined;
    return { closed: closedRow, coverage: covRow };
  });
  if (closed !== undefined) return true;
  if (coverage === undefined || coverage.byteLength <= 1) return false;
  try {
    const parsed = JSON.parse(decoder.decode(coverage.subarray(1))) as {
      readonly prefix_len?: unknown;
    };
    return (
      typeof parsed.prefix_len === 'number' &&
      Number.isSafeInteger(parsed.prefix_len) &&
      parsed.prefix_len >= 0 &&
      BigInt(parsed.prefix_len) >= nextSeq
    );
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!jsonValuesEqual(left[i], right[i])) return false;
    }
    return true;
  }
  const leftObj = asRecord(left);
  const rightObj = asRecord(right);
  if (!leftObj || !rightObj) return false;
  const leftKeys = Object.keys(leftObj).filter((key) => leftObj[key] !== undefined);
  const rightKeys = Object.keys(rightObj).filter((key) => rightObj[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightObj, key)) return false;
    if (!jsonValuesEqual(leftObj[key], rightObj[key])) return false;
  }
  return true;
}

function wouldOverwriteResolvedProposalOutcome(remoteTurn: unknown, nextTurn: unknown): boolean {
  const remote = asRecord(remoteTurn);
  if (!remote || remote.role !== 'system' || !Array.isArray(remote.items)) return false;
  const next = asRecord(nextTurn);
  const nextItems = Array.isArray(next?.items) ? next.items : [];
  for (let i = 0; i < remote.items.length; i += 1) {
    const remoteItem = asRecord(remote.items[i]);
    if (!remoteItem || remoteItem.type !== 'system_notice' || typeof remoteItem.name !== 'string') {
      continue;
    }
    const allowedOutcomes = PROPOSAL_NOTICE_OUTCOMES.get(remoteItem.name);
    if (!allowedOutcomes) continue;
    const remoteMeta = asRecord(remoteItem.meta);
    if (typeof remoteMeta?.outcome !== 'string' || !allowedOutcomes.has(remoteMeta.outcome)) {
      continue;
    }
    const nextItem = asRecord(nextItems[i]);
    const nextMeta = asRecord(nextItem?.meta);
    if (
      !nextItem ||
      nextItem.type !== 'system_notice' ||
      nextItem.name !== remoteItem.name ||
      nextMeta?.outcome !== remoteMeta.outcome ||
      (remoteItem.name === 'schedule_proposal' && nextMeta?.scheduleId !== remoteMeta.scheduleId)
    ) {
      return true;
    }
  }
  return false;
}

type UnconfirmedRoostTurn = {
  readonly itemKey: string;
  readonly content: Record<string, unknown> | null;
  readonly kind: string | undefined;
  readonly businessId: string | undefined;
  readonly segmentId: string | undefined;
};

export interface ReplayLegacyRoostBacklogInput {
  readonly workspaceId: WorkspaceId;
  readonly dbName: string;
  readonly bucketId: () => string | undefined;
  readonly progress: LegacyBacklogProgress;
  readonly roostSupported: () => Promise<boolean>;
  readonly roostPort: (sessionId: SessionId) => RendererNativeRoostPort;
  readonly sessionVersion: (docId: string) => Promise<{
    readonly pulled: boolean;
    readonly version: Readonly<Record<string, number>>;
    readonly deleted?: boolean;
  }>;
  readonly isSessionDoc?: (docId: string) => boolean;
  readonly onlySessions?: ReadonlySet<string>;
  readonly deferredMetaDocs?: ReadonlySet<string>;
  readonly databaseExists?: (name: string) => Promise<boolean | undefined>;
  readonly signal?: AbortSignal;
  readonly canSettleDone?: () => boolean;
}

/**
 * Replays unconfirmed local turns from a shared browser Roost IndexedDB
 * (`lody-roost-replica-v2:*`) into Electron's native Roost host via ordinary
 * renderer IPC writes, keeping the browser database strictly read-only.
 */
export async function replayLegacyRoostBacklog(
  input: ReplayLegacyRoostBacklogInput
): Promise<LegacyBacklogReplay> {
  const result: LegacyBacklogReplay = { written: 0, refused: [], deferred: [], unrecognized: [] };
  if (input.signal?.aborted) return result;
  if (input.progress.settled.has(LEGACY_ROOST_BACKLOG_DONE)) {
    if (input.canSettleDone && !input.canSettleDone()) {
      result.deferred.push('roost-restart');
    }
    return result;
  }

  const tryFinishDone = async (): Promise<void> => {
    if (input.signal?.aborted || result.deferred.length > 0) return;
    if (input.canSettleDone && !input.canSettleDone()) {
      result.deferred.push('roost-restart');
      return;
    }
    if (!input.onlySessions) {
      try {
        await input.progress.settle(LEGACY_ROOST_BACKLOG_DONE, 'written');
      } catch {
        if (!input.signal?.aborted) result.deferred.push('roost-restart');
      }
    }
  };

  const settleSession = async (
    sessionKey: string,
    outcome: 'written' | 'skipped'
  ): Promise<void> => {
    if (input.signal?.aborted || input.progress.settled.has(sessionKey)) return;
    try {
      await input.progress.settle(sessionKey, outcome);
    } catch {
      result.deferred.push(sessionKey);
    }
  };

  const exists = await (input.databaseExists ?? defaultDatabaseExists)(input.dbName);
  if (input.signal?.aborted) return result;
  if (exists === false) {
    await tryFinishDone();
    return result;
  }

  const storage = await IndexedDbStorage.open(input.dbName);
  let store: Store | undefined;
  try {
    if (input.signal?.aborted) return result;
    const spaces = await storage.transact(false, function* (tx) {
      return yield* tx.spaceNames(ROOST_SPACE_PREFIX);
    });
    if (input.signal?.aborted) return result;
    const sessionStreams = new Map<SessionId, string>();
    for (const space of spaces) {
      const streamId = parseRoostSpaceStreamId(space);
      if (!streamId) continue;
      const parsed = parseLoroSessionHistoryStreamId(streamId);
      if (!parsed || parsed.workspaceId !== input.workspaceId) continue;
      if (input.isSessionDoc && !input.isSessionDoc(`session-${parsed.sessionId}`)) continue;
      if (input.onlySessions && !input.onlySessions.has(parsed.sessionId)) continue;
      sessionStreams.set(parsed.sessionId, streamId);
    }
    if (sessionStreams.size === 0) {
      await tryFinishDone();
      return result;
    }

    const sortedSessions = [...sessionStreams.entries()]
      .filter(([sessionId]) => !input.progress.settled.has(`roost-session:${sessionId}`))
      .sort(([left], [right]) => left.localeCompare(right));
    if (sortedSessions.length === 0) {
      await tryFinishDone();
      return result;
    }

    store = new Store(storage, () => true, {
      clock: () => BigInt(Date.now()),
      randomBytes: () => new Uint8Array(16),
    });

    const sessionsWithLocalTurns: Array<{
      readonly sessionId: SessionId;
      readonly sessionKey: string;
      readonly physicalStreamId: string;
      readonly stream: Stream;
      readonly localTurnOrder: readonly Uint8Array[];
    }> = [];
    for (const [sessionId, physicalStreamId] of sortedSessions) {
      if (input.signal?.aborted) return result;
      const sessionKey = `roost-session:${sessionId}`;
      const stream = store.stream(physicalStreamId);
      const localTurnOrder: Uint8Array[] = [];
      const seenTurns = new Set<string>();
      for (let cursor = 0n; ;) {
        if (input.signal?.aborted) return result;
        const events = await stream.eventsAfter(cursor, 256);
        if (events.length === 0) break;
        for (const record of events) {
          cursor = record.cursor;
          if (record.event.kind !== 'changed' || record.event.origin !== 'local') continue;
          const turnHex = hex(record.event.update.turnId);
          if (seenTurns.has(turnHex)) continue;
          seenTurns.add(turnHex);
          localTurnOrder.push(record.event.update.turnId.slice());
        }
        if (events.length < 256) break;
      }
      if (input.signal?.aborted) return result;
      if (localTurnOrder.length === 0) {
        await settleSession(sessionKey, 'skipped');
        continue;
      }
      sessionsWithLocalTurns.push({
        sessionId,
        sessionKey,
        physicalStreamId,
        stream,
        localTurnOrder,
      });
    }
    if (sessionsWithLocalTurns.length === 0) {
      await tryFinishDone();
      return result;
    }

    const bucketId = input.bucketId();
    if (!bucketId) {
      result.deferred.push(`roost-bucket:${input.workspaceId}`);
      return result;
    }

    const sessionsWithUnconfirmedTurns: Array<{
      readonly sessionId: SessionId;
      readonly sessionKey: string;
      readonly unconfirmedTurns: readonly UnconfirmedRoostTurn[];
    }> = [];
    for (const entry of sessionsWithLocalTurns) {
      if (input.signal?.aborted) return result;
      const remoteId = await computeRemoteId(bucketId, entry.physicalStreamId);
      if (input.signal?.aborted) return result;
      const scopeBytes = buildLogicalCoverageScopeBytes(remoteId, entry.physicalStreamId);
      const unconfirmedTurns: UnconfirmedRoostTurn[] = [];
      for (const turnId of entry.localTurnOrder) {
        if (input.signal?.aborted) return result;
        const turnHex = hex(turnId);
        const itemKey = `roost-turn:${entry.sessionId}:${turnHex}`;
        if (input.progress.settled.has(itemKey)) continue;
        const snap = await entry.stream.readTurn(turnId);
        if (snap.kind !== 'found') continue;
        if (await isTurnConfirmedInCoverage(storage, scopeBytes, turnId, snap.turn.nextSeq)) {
          continue;
        }
        const envelope = asRecord(toApplicationJson(snap.turn.content));
        const meta = asRecord(envelope?.lodyHistory);
        unconfirmedTurns.push({
          itemKey,
          kind: typeof meta?.kind === 'string' ? meta.kind : undefined,
          businessId: typeof meta?.businessId === 'string' ? meta.businessId : undefined,
          segmentId: typeof meta?.segmentId === 'string' ? meta.segmentId : undefined,
          content: asRecord(envelope?.content),
        });
      }
      if (input.signal?.aborted) return result;
      if (unconfirmedTurns.length === 0) {
        await settleSession(entry.sessionKey, 'skipped');
        continue;
      }
      sessionsWithUnconfirmedTurns.push({
        sessionId: entry.sessionId,
        sessionKey: entry.sessionKey,
        unconfirmedTurns,
      });
    }
    if (sessionsWithUnconfirmedTurns.length === 0) {
      await tryFinishDone();
      return result;
    }

    if (input.signal?.aborted) return result;
    let supported = false;
    try {
      supported = await input.roostSupported();
    } catch {
      if (input.signal?.aborted) return result;
      result.deferred.push(`roost-unsupported:${input.workspaceId}`);
      return result;
    }
    if (input.signal?.aborted) return result;
    if (!supported) {
      for (const { sessionKey } of sessionsWithUnconfirmedTurns) {
        result.deferred.push(sessionKey);
      }
      return result;
    }

    const settleItem = async (
      key: string,
      write: () => Promise<'written' | 'skipped' | 'defer'>,
      supersededKeys?: readonly string[]
    ): Promise<'written' | 'skipped' | 'refused' | 'deferred'> => {
      if (input.signal?.aborted) return 'deferred';
      if (input.progress.settled.has(key)) return 'skipped';
      const settleSuperseded = async () => {
        if (!supersededKeys) return;
        for (const oldKey of supersededKeys) {
          if (input.signal?.aborted) return;
          if (!input.progress.settled.has(oldKey)) {
            await input.progress.settle(oldKey, 'skipped');
          }
        }
      };
      try {
        const outcome = await write();
        if (input.signal?.aborted) return 'deferred';
        if (outcome === 'defer') {
          result.deferred.push(key);
          return 'deferred';
        }
        await settleSuperseded();
        if (input.signal?.aborted) return 'deferred';
        await input.progress.settle(key, outcome);
        if (outcome === 'written') result.written += 1;
        return outcome;
      } catch (error) {
        if (input.signal?.aborted) return 'deferred';
        if (!isPermanentRoostReplayRefusal(error)) {
          result.deferred.push(key);
          return 'deferred';
        }
        try {
          await settleSuperseded();
          if (input.signal?.aborted) return 'deferred';
          await input.progress.settle(key, 'refused');
        } catch {
          if (input.signal?.aborted) return 'deferred';
          result.deferred.push(key);
          return 'deferred';
        }
        result.refused.push({
          key,
          reason: String((error as Error)?.message ?? error).slice(0, 200),
        });
        return 'refused';
      }
    };

    for (const { sessionId, sessionKey, unconfirmedTurns } of sessionsWithUnconfirmedTurns) {
      if (input.signal?.aborted) return result;
      if (input.progress.settled.has(sessionKey)) continue;

      const docId = `session-${sessionId}`;
      if (input.deferredMetaDocs?.has(docId)) {
        result.deferred.push(sessionKey);
        continue;
      }
      let engine:
        | {
            readonly pulled: boolean;
            readonly version: Readonly<Record<string, number>>;
            readonly deleted?: boolean;
          }
        | undefined;
      try {
        engine = await input.sessionVersion(docId);
      } catch {}
      if (input.signal?.aborted) return result;
      if (engine?.pulled && engine.deleted) {
        try {
          await input.progress.settle(sessionKey, 'refused');
          result.refused.push({ key: sessionKey, reason: 'session_deleted' });
        } catch {
          result.deferred.push(sessionKey);
        }
        continue;
      }
      if (!engine?.pulled) {
        result.deferred.push(sessionKey);
        continue;
      }

      const port = input.roostPort(sessionId);
      let pulledRoost = false;
      try {
        pulledRoost = await port.sync({ pullOnly: true });
      } catch (error) {
        if (input.signal?.aborted) return result;
        const message = String((error as Error | undefined)?.message ?? error);
        if (message.includes('native_roost_session_mismatch')) {
          try {
            await input.progress.settle(sessionKey, 'refused');
            result.refused.push({ key: sessionKey, reason: 'native_roost_session_mismatch' });
          } catch {
            result.deferred.push(sessionKey);
          }
          continue;
        }
        result.deferred.push(sessionKey);
        continue;
      }
      if (input.signal?.aborted) return result;
      if (!pulledRoost) {
        result.deferred.push(sessionKey);
        continue;
      }

      const latestStateIndexByBusinessId = new Map<string, number>();
      const supersededStateKeysByIndex = new Map<number, string[]>();
      const supersededStateIndices = new Set<number>();
      for (let idx = 0; idx < unconfirmedTurns.length; idx += 1) {
        const entry = unconfirmedTurns[idx]!;
        if (
          entry.kind === 'message' &&
          entry.businessId &&
          entry.segmentId?.startsWith('state:') &&
          entry.content
        ) {
          const previousIdx = latestStateIndexByBusinessId.get(entry.businessId);
          if (previousIdx !== undefined) {
            supersededStateIndices.add(previousIdx);
            const carried = supersededStateKeysByIndex.get(previousIdx) ?? [];
            supersededStateKeysByIndex.delete(previousIdx);
            supersededStateKeysByIndex.set(idx, [
              ...carried,
              unconfirmedTurns[previousIdx]!.itemKey,
            ]);
          }
          latestStateIndexByBusinessId.set(entry.businessId, idx);
        }
      }

      const deferredBeforeSession = result.deferred.length;
      const writtenBeforeSession = result.written;
      const deferredBusinessIds = new Set<string>();
      for (let idx = 0; idx < unconfirmedTurns.length; idx += 1) {
        if (input.signal?.aborted) return result;
        const { itemKey, kind, businessId, segmentId, content } = unconfirmedTurns[idx]!;
        if (
          kind === 'message' &&
          businessId &&
          segmentId &&
          (segmentId === 'primary' || segmentId.startsWith('primary:')) &&
          content?.role === 'user'
        ) {
          const status = await settleItem(itemKey, async () => {
            if (deferredBusinessIds.has(businessId)) return 'defer';
            await port.acceptUserTurn(content as unknown as SessionTurn);
            return 'written';
          });
          if (status === 'deferred') deferredBusinessIds.add(businessId);
          continue;
        }

        if (kind === 'permission_response' && businessId && content) {
          const assistantBusinessId =
            typeof content.assistantBusinessId === 'string'
              ? content.assistantBusinessId
              : undefined;
          const outcome = asRecord(content.outcome);
          if (assistantBusinessId && outcome) {
            const status = await settleItem(itemKey, async () => {
              if (deferredBusinessIds.has(assistantBusinessId)) return 'defer';
              const [target] = await port.readTurns([assistantBusinessId]);
              if (input.signal?.aborted) return 'defer';
              if (target?.state === 'unavailable') return 'defer';
              if (target?.state !== 'ready') return 'skipped';
              const applied = await port.respondPermission(
                businessId,
                outcome as unknown as PermissionOutcome,
                { turnId: assistantBusinessId }
              );
              return applied ? 'written' : 'skipped';
            });
            if (status === 'deferred') deferredBusinessIds.add(assistantBusinessId);
            continue;
          }
        }

        if (kind === 'message' && businessId && segmentId?.startsWith('state:') && content) {
          if (supersededStateIndices.has(idx)) continue;
          const status = await settleItem(
            itemKey,
            async () => {
              if (deferredBusinessIds.has(businessId)) return 'defer';
              const [target] = await port.readTurns([businessId]);
              if (input.signal?.aborted) return 'defer';
              if (target?.state === 'unavailable') return 'defer';
              if (target?.state !== 'ready') return 'skipped';
              if (jsonValuesEqual(target.turn, content)) return 'skipped';
              if (wouldOverwriteResolvedProposalOutcome(target.turn, content)) return 'skipped';
              await port.replaceTurn(businessId, content as unknown as SessionTurn);
              return 'written';
            },
            supersededStateKeysByIndex.get(idx)
          );
          if (status === 'deferred') deferredBusinessIds.add(businessId);
          continue;
        }

        result.unrecognized.push(itemKey);
      }

      if (input.signal?.aborted) return result;
      if (result.deferred.length === deferredBeforeSession) {
        await settleSession(
          sessionKey,
          result.written > writtenBeforeSession ? 'written' : 'skipped'
        );
      }
    }

    await tryFinishDone();
    return result;
  } finally {
    if (store) await store.close().catch(() => {});
    await storage.close().catch(() => {});
  }
}
