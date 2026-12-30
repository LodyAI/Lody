import { randomUUID, createHash } from 'node:crypto';
import { decodeJson, type ParentRef } from '@loro-dev/roost';
import {
  NodeLodyHistory,
  applicationJsonText,
  isPrimarySegmentId,
  toApplicationJson,
} from '@loro-dev/roost/lody-history';
import type {
  RoostNativeClient,
  RoostNodeStream,
  Write,
  IndexPut,
  IndexEntry,
} from '@loro-dev/roost-node';
import {
  getLoroSessionHistoryStreamId,
  roostHistorySourceId,
  type SessionHistoryInput,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { encodeRoostContent } from './roost-history-port';
import {
  AGENT_RECEIPTS_TABLE,
  agentReceiptKey,
  decodeAgentReceipt,
  type AgentReceiptIdentity,
} from './roost-content-patches';
import { roostCommitMetadata } from './roost-history-changes';
import { ROOST_HEAD_KEY, decodeRoostHead, encodeRoostHead } from './roost-history-head';

export const ROOST_HISTORY_GENERATION_NEXT_KEY = {
  table: 'lody_history_generation_v1',
  key: new TextEncoder().encode('next'),
} as const;
const nextKey = ROOST_HISTORY_GENERATION_NEXT_KEY;
const stale = () => Object.assign(new Error('Roost history generation changed'), { code: 'stale' });
type WriteEvidence = {
  raw: RoostNodeStream;
  updates: Map<string, number>;
  indexes: Map<string, number>;
  metadataThrough: bigint | undefined;
  settledThrough: bigint | undefined;
  exclusiveThrough: bigint | undefined;
};
const updateKey = (id: Uint8Array, seq: bigint) => `${Buffer.from(id).toString('hex')}:${seq}`;
const indexKey = (table: string, key: Uint8Array) => `${table}:${Buffer.from(key).toString('hex')}`;
const addEvidence = (counts: Map<string, number>, key: string) =>
  counts.set(key, (counts.get(key) ?? 0) + 1);

/** Generation routing over multi-writer Roost streams; no branch locks remain. */
export class RoostHistoryGeneration {
  private readonly root: string;
  private streamId: string;
  private readonly chain: string[];
  private raw: RoostNodeStream;
  private readonly ancestors: NodeLodyHistory[] = [];
  private readonly checkedReceiptFormats = new WeakSet<RoostNodeStream>();
  private resolveSerial: Promise<void> = Promise.resolve();
  private retireBinding: (() => void) | undefined;
  private writeEvidence: WriteEvidence | undefined;
  externalHistoryCursor: import('@lody/shared').SessionExternalHistoryCursorDocState | undefined;
  history: NodeLodyHistory;

  private readonly isCloudSynced?: () => boolean | Promise<boolean>;

  constructor(
    private readonly client: Pick<RoostNativeClient, 'stream'>,
    private readonly owner: Uint8Array,
    viewId: string,
    workspaceId?: WorkspaceId,
    options?: { readonly isSyncedToCloud?: () => boolean | Promise<boolean> }
  ) {
    this.isCloudSynced = options?.isSyncedToCloud;
    this.root = workspaceId
      ? getLoroSessionHistoryStreamId(workspaceId, viewId as SessionId)
      : roostHistorySourceId(viewId as SessionId, 'root');
    this.streamId = this.root;
    this.chain = [this.root];
    this.raw = client.stream(this.streamId);
    this.history = this.bind(this.raw);
  }

  private scopeFor(streamId: string): string {
    return createHash('sha256').update(this.owner).update(streamId).digest('hex');
  }

  get observationScope(): string {
    return this.scopeFor(this.streamId);
  }

  /** Replacing history copies surviving business IDs into new physical turns.
   * Only the resolved lineage can identify the stream observed by Stop. */
  historyForScope(scope: string): NodeLodyHistory | undefined {
    if (scope === this.observationScope) return this.history;
    const index = this.chain.findIndex((stream) => this.scopeFor(stream) === scope);
    return index < 0 ? undefined : this.ancestors[index];
  }

  get observationStream(): string {
    return this.streamId;
  }

  get generationStreams(): readonly string[] {
    return [...this.chain];
  }

  get observationIndexKeys() {
    return [nextKey];
  }

  get host(): RoostNodeStream {
    return this.history.stream as RoostNodeStream;
  }

  commitPatches(
    writes: Write[],
    receipts: IndexPut[],
    cursor: bigint | undefined,
    changedIds: readonly string[],
    derivedIndexPuts: IndexPut[] = [],
    expectedIndexes: IndexEntry[] = [],
    structuralFrom?: number
  ) {
    const through =
      cursor === undefined
        ? undefined
        : cursor +
          writes.reduce(
            (total, write) => total + (write.kind === 'edit' ? BigInt(write.ops.length) : 1n),
            0n
          );
    return this.host.writeBatch(writes, {
      indexPuts: receipts,
      receiptChecks: receipts.map(({ table, key, value }) => ({ table, key, value })),
      expectedEventCursor: cursor,
      expectedIndexes: [
        ...receipts.map(({ table, key }) => ({ table, key, value: null })),
        ...expectedIndexes,
      ],
      commitMetadata: roostCommitMetadata(this.observationScope, changedIds, structuralFrom),
      ...(through !== undefined && derivedIndexPuts.length
        ? {
            derivedIndexes: {
              through,
              indexPuts: derivedIndexPuts.map(({ table, key, value }) => ({ table, key, value })),
            },
          }
        : {}),
    });
  }

  private async assertReceiptFormat(raw: RoostNodeStream): Promise<void> {
    if (this.checkedReceiptFormats.has(raw)) return;
    const previous = await raw.scanIndex('lody_agent_operation_receipts_v1', new Uint8Array(), 1n);
    if (previous.length)
      throw new Error('Unsupported Roost agent receipt format; create a new test session');
    for (const table of ['lody_renderer_history_changes_v1', 'lody_renderer_history_changes_v2']) {
      if ((await raw.scanIndex(table, new Uint8Array(), 1n)).length)
        throw new Error('Unsupported Roost renderer receipt format; create a new test session');
    }
    this.checkedReceiptFormats.add(raw);
  }

  /** A derived cache may advance only across writes whose receipts we own. */
  trackWrites(after: bigint) {
    const evidence: WriteEvidence = {
      raw: this.raw,
      updates: new Map(),
      indexes: new Map(),
      metadataThrough: after,
      settledThrough: after,
      exclusiveThrough: after,
    };
    this.writeEvidence = evidence;
    return {
      hasCommitted: () =>
        evidence.raw !== this.raw || evidence.updates.size > 0 || evidence.indexes.size > 0,
      metadataCovered: (through: bigint) =>
        evidence.raw === this.raw && evidence.metadataThrough === through,
      verify: async (through: bigint): Promise<boolean> => {
        if (
          evidence.raw === this.raw &&
          (evidence.metadataThrough === through || evidence.exclusiveThrough === through)
        )
          return true;
        if (evidence.raw !== this.raw || through < after || through - after > 256n) return false;
        const events = await evidence.raw.eventsAfter(after, 256n);
        const updates = new Map(evidence.updates);
        const indexes = new Map(evidence.indexes);
        let last = after;
        for (const record of events) {
          if (record.cursor > through) break;
          last = record.cursor;
          const event = record.event;
          const counts = event.kind === 'changed' ? updates : indexes;
          const key =
            event.kind === 'changed'
              ? updateKey(event.update.turnId, event.update.seq)
              : event.kind === 'indexChanged'
                ? indexKey(event.table, event.key)
                : undefined;
          if (key === undefined || !counts.get(key)) return false;
          counts.set(key, (counts.get(key) ?? 0) - 1);
        }
        return last === through && [...updates.values()].every((count) => count === 0);
      },
      stop: () => {
        if (this.writeEvidence === evidence) this.writeEvidence = undefined;
      },
    };
  }

  private recordWrite(
    raw: RoostNodeStream,
    result: {
      updates: Awaited<ReturnType<RoostNodeStream['writeBatch']>>['updates'];
      before?: bigint;
      through?: bigint;
      metadataAttached?: boolean;
      derivedIndexesApplied?: boolean;
    },
    options: Parameters<RoostNodeStream['writeBatch']>[1]
  ) {
    const evidence = this.writeEvidence;
    if (!evidence || evidence.raw !== raw) return;
    if (options?.requireLocalInterval && result.before === evidence.exclusiveThrough) {
      evidence.exclusiveThrough = result.through;
    } else if (result.before !== result.through || result.updates.length) {
      evidence.exclusiveThrough = undefined;
    }
    if (
      result.metadataAttached &&
      result.derivedIndexesApplied &&
      result.before === evidence.settledThrough
    ) {
      evidence.settledThrough = result.through;
    } else if (result.before !== result.through || result.updates.length) {
      evidence.settledThrough = undefined;
    }
    if (result.metadataAttached && result.before === evidence.metadataThrough) {
      evidence.metadataThrough = result.through;
    } else if (result.before !== result.through || result.updates.length) {
      evidence.metadataThrough = undefined;
    }
    for (const update of result.updates)
      addEvidence(evidence.updates, updateKey(update.turnId, update.seq));
    for (const put of options?.indexPuts ?? []) {
      if (!put.emitEvent) continue;
      if (put.onceKey && put.key.length === 0) {
        for (const update of result.updates)
          addEvidence(evidence.indexes, indexKey(put.table, update.turnId));
      } else addEvidence(evidence.indexes, indexKey(put.table, put.key));
    }
  }

  /** Only the current command's exact, fully indexed local commit interval. */
  settledWriteCursor(): bigint | undefined {
    return this.writeEvidence?.raw === this.raw ? this.writeEvidence.settledThrough : undefined;
  }

  exclusiveWriteCursor(): bigint | undefined {
    return this.writeEvidence?.raw === this.raw ? this.writeEvidence.exclusiveThrough : undefined;
  }

  private bind(raw: RoostNodeStream): NodeLodyHistory {
    const generation = this;
    const unguarded = new NodeLodyHistory(raw, this.owner);
    let retired = false;
    this.retireBinding = () => {
      retired = true;
    };
    const checkCurrent = async () => {
      await this.assertReceiptFormat(raw);
      const [next] = await raw.readIndex([nextKey]);
      if (retired || next !== null) throw stale();
    };
    const guardedWrite: RoostNodeStream['writeBatch'] = async (writes, options) => {
      const cursor = options?.expectedEventCursor ?? (await unguarded.observedEventCursor());
      await this.assertReceiptFormat(raw);
      if (retired) throw stale();
      const expectedIndexes = [...(options?.expectedIndexes ?? []), { ...nextKey, value: null }];
      const result = await raw.writeBatch(writes, {
        ...options,
        expectedEventCursor: cursor,
        expectedIndexes,
      });
      this.recordWrite(raw, result, options);
      return result;
    };
    const guarded = new Proxy(raw, {
      get(target, property) {
        if (property === 'compareAndWriteIndex')
          return async (...args: Parameters<RoostNodeStream['compareAndWriteIndex']>) => {
            await generation.assertReceiptFormat(raw);
            const committed = await raw.compareAndWriteIndex(...args);
            const evidence = generation.writeEvidence;
            if (committed && evidence?.raw === raw) {
              if (args[2]?.eventKeys?.length) {
                evidence.metadataThrough = undefined;
                evidence.settledThrough = undefined;
                evidence.exclusiveThrough = undefined;
              }
              for (const key of args[2]?.eventKeys ?? [])
                addEvidence(evidence.indexes, indexKey(key.table, key.key));
            }
            return committed;
          };
        if (property === 'writeBatch') return guardedWrite;
        if (property === 'edit')
          return (
            turnId: Uint8Array,
            expectedNextSeq: bigint,
            ops: Parameters<RoostNodeStream['edit']>[2]
          ) => guardedWrite([{ kind: 'edit', turnId, expectedNextSeq, ops }]);
        if (property === 'seal')
          return (turnId: Uint8Array, expectedNextSeq: bigint) =>
            guardedWrite([{ kind: 'seal', turnId, expectedNextSeq }]);
        if (property === 'createOnce')
          return async (...args: Parameters<RoostNodeStream['createOnce']>) => {
            const cursor = args[3]?.expectedEventCursor ?? (await unguarded.observedEventCursor());
            await checkCurrent();
            const result = await raw.createOnce(args[0], args[1], args[2], {
              ...args[3],
              expectedEventCursor: cursor,
            });
            generation.recordWrite(
              raw,
              { updates: result.created ? [{ turnId: result.turnId, seq: 0n }] : [] },
              undefined
            );
            return result;
          };
        const value: unknown = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return new NodeLodyHistory(guarded, this.owner);
  }

  resolve(): Promise<boolean> {
    const next = this.resolveSerial.then(() => this.resolveCurrent());
    this.resolveSerial = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async resolveCurrent(): Promise<boolean> {
    let changed = false;
    const seen = new Set<string>();
    for (;;) {
      if (seen.has(this.streamId)) throw new Error('Roost history generation cycle');
      seen.add(this.streamId);
      await this.assertReceiptFormat(this.raw);
      const [turnId] = await this.raw.readIndex([nextKey]);
      if (turnId === null || turnId === undefined) return changed;
      const activation = await this.raw.readTurn(turnId);
      if (
        activation.kind !== 'found' ||
        !activation.turn.sealed ||
        !Buffer.from(activation.turn.owner).equals(Buffer.from(this.owner))
      )
        throw new Error('Roost history activation is unavailable');
      const content = toApplicationJson(
        decodeJson(new TextEncoder().encode(activation.turn.contentJson))
      );
      if (!content || typeof content !== 'object' || Array.isArray(content))
        throw new Error('Invalid Roost history activation');
      const value = content as Record<string, unknown>;
      if (
        value.version !== 1 ||
        value.previous !== this.streamId ||
        typeof value.next !== 'string' ||
        !value.next.startsWith(`${this.root}:generation:`)
      )
        throw new Error('Invalid Roost history generation');
      if (value.externalHistoryCursor !== undefined) {
        this.externalHistoryCursor =
          value.externalHistoryCursor as import('@lody/shared').SessionExternalHistoryCursorDocState;
      }
      this.retireBinding?.();
      this.ancestors.push(this.history);
      this.streamId = value.next;
      this.chain.push(this.streamId);
      this.raw = this.client.stream(this.streamId);
      await this.assertReceiptFormat(this.raw);
      this.history = this.bind(this.raw);
      await this.history.catchUpIndex();
      changed = true;
    }
  }

  async lookupOperation(identity: AgentReceiptIdentity) {
    for (const history of [this.history, ...[...this.ancestors].reverse()]) {
      await this.assertReceiptFormat(history.stream as RoostNodeStream);
      if (identity.kind === 'publication') {
        const [receipt] = await history.stream.readIndex([
          { table: AGENT_RECEIPTS_TABLE, key: agentReceiptKey(identity) },
        ]);
        if (receipt) return decodeAgentReceipt(receipt);
        continue;
      }
      const found = await history.lookup(identity);
      if (found?.kind === 'found') {
        return toApplicationJson(decodeJson(new TextEncoder().encode(found.turn.contentJson)));
      }
    }
    return undefined;
  }

  async isSyncedToCloud(): Promise<boolean> {
    if (this.isCloudSynced && (await this.isCloudSynced())) return true;
    for (const stream of [this.raw, ...this.ancestors.map((h) => h.stream as RoostNodeStream)]) {
      const [syncedRows, cursorRows] = await Promise.all([
        stream.scanIndex('lody_streams_explicit_synced_v1', new Uint8Array(), 1n),
        stream.scanIndex('lody_streams_explicit_cursor_v1', new Uint8Array(), 1n),
      ]);
      if (syncedRows.length > 0 || cursorRows.length > 0) return true;
    }
    return false;
  }

  async findAcceptedInput(
    businessId: string,
    matchesContent: (content: unknown) => boolean
  ): Promise<{ content: unknown; active: boolean } | 'conflict' | undefined> {
    const generations = [this.history, ...[...this.ancestors].reverse()];
    let hasAnyPrimary = false;
    let fallbackMatch: { content: unknown; active: boolean } | undefined;
    for (let genIndex = 0; genIndex < generations.length; genIndex += 1) {
      const history = generations[genIndex]!;
      const segments = await history.listSegments('message', businessId);
      const primaries = segments.filter((segment) => isPrimarySegmentId(segment.segmentId));
      if (primaries.length === 0) continue;
      hasAnyPrimary = true;
      for (let i = primaries.length - 1; i >= 0; i -= 1) {
        const candidate = primaries[i]!;
        const content = toApplicationJson(candidate.content);
        if (!matchesContent(content)) continue;
        const active = genIndex === 0 && !(await this.history.isSuperseded(candidate.turnId));
        if (active) return { content, active: true };
        fallbackMatch ??= { content, active: false };
      }
    }
    if (fallbackMatch) return fallbackMatch;
    return hasAnyPrimary ? 'conflict' : undefined;
  }

  /** Prepare privately; one CAS publishes all rows or none. The old stream survives. */
  async replace(
    next: readonly SessionHistoryInput[],
    operationId: string,
    expectedCursor?: bigint,
    options: {
      receipts?: readonly IndexPut[];
      externalHistoryCursor?: import('@lody/shared').SessionExternalHistoryCursorDocState;
    } = {}
  ): Promise<void> {
    const previous = this.raw;
    const previousId = this.streamId;
    const previousHistory = this.history;
    await this.assertReceiptFormat(previous);
    const cursor = expectedCursor ?? (await previousHistory.observedEventCursor());
    const [previousHeadRaw] = await previous.readIndex([ROOST_HEAD_KEY]);
    const previousRevision = previousHeadRaw ? decodeRoostHead(previousHeadRaw).historyRevision : 0;
    if ((await previous.readIndex([nextKey]))[0] !== null) throw stale();
    const nextId = `${this.root}:generation:${randomUUID()}`;
    const staged = new NodeLodyHistory(this.client.stream(nextId), this.owner);
    let parents: ParentRef[] = [];
    for (const [position, entry] of next.entries()) {
      const seal = position < next.length - 1 || entry.role === 'user' || entry.finished === true;
      const accepted = await staged.accept(
        {
          kind: 'message',
          businessId: entry.id,
          segmentId: 'primary',
          parents,
          content: encodeRoostContent(entry),
        },
        { seal }
      );
      if (seal) {
        const header = await staged.stream.readTurnHeader(accepted.turnId);
        if (header.kind !== 'found' || !header.turn?.sealed)
          throw new Error('Roost staged history is incomplete');
        parents = [{ id: accepted.turnId, hash: header.turn.sealed }];
      }
    }
    if ((await staged.countVisiblePrimaries()) !== next.length)
      throw new Error('Roost staged history is incomplete');
    const stagedCursor = await staged.observedEventCursor();
    const stagedHead = encodeRoostHead({
      version: 1,
      scope: createHash('sha256').update(this.owner).update(nextId).digest('hex'),
      cursor: stagedCursor.toString(),
      historyRevision: previousRevision + 1,
      historyCount: next.length,
      change: { kind: 'structure', from: 0, to: next.length },
    });
    await staged.stream.writeBatch([], {
      expectedEventCursor: stagedCursor,
      expectedIndexes: [{ ...ROOST_HEAD_KEY, value: null }],
      indexPuts: [{ ...ROOST_HEAD_KEY, value: stagedHead }, ...(options.receipts ?? [])],
    });
    const key = new TextEncoder().encode(
      `generation:${createHash('sha256').update(nextId).digest('hex')}`
    );
    await previous.writeBatch(
      [
        {
          kind: 'createOnce',
          key,
          parents: [],
          contentJson: applicationJsonText({
            version: 1,
            previous: previousId,
            next: nextId,
            operationId,
            ...((options.externalHistoryCursor ?? this.externalHistoryCursor)
              ? {
                  externalHistoryCursor:
                    options.externalHistoryCursor ?? this.externalHistoryCursor,
                }
              : {}),
          }),
        },
        { kind: 'sealOnce', key, expectedNextSeq: 1n },
      ],
      {
        expectedEventCursor: cursor,
        expectedIndexes: [
          { ...ROOST_HEAD_KEY, value: previousHeadRaw ?? null },
          { ...nextKey, value: null },
        ],
        indexPuts: [{ ...nextKey, value: new Uint8Array(), onceKey: key, emitEvent: true }],
      }
    );
    await this.resolve();
  }
}
