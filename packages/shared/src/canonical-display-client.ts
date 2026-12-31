/**
 * Platform-neutral trusted display client adapter over `lody-next-wasm`
 * (`NextClient` / `WindowClient`).
 *
 * Drives an abstract JSON-RPC transport strictly through canonical top-level
 * display methods (`workspace/attach`, `workspace/detach`, `view/watch`,
 * `view/read`, `view/ack`, `watch/close`, `call/cancel`, and capability-gated
 * `input/submit` and `turn/stop`) with zero Electron, Node, DOM, React, or
 * Loro dependencies.
 */

import {
  JSONRPC_ERROR_CODES,
  METHOD_CALL_CANCEL,
  METHOD_INPUT_SUBMIT,
  METHOD_SCOPE_INVALIDATED,
  METHOD_TURN_STOP,
  METHOD_VIEW_ACK,
  METHOD_VIEW_CHANGED,
  METHOD_VIEW_READ,
  METHOD_VIEW_WATCH,
  METHOD_WATCH_CLOSE,
  METHOD_WORKSPACE_ATTACH,
  METHOD_WORKSPACE_DETACH,
} from './app-server-wire';

const MAX_U32_ID = 0xffff_ffff;
const DEFAULT_WATCH_PUSH_BYTES = 65_536;
const MAX_BUFFERED_NOTICES_PER_WATCH = 128;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

const ALLOWED_DISPLAY_REQUEST_METHODS: ReadonlySet<string> = new Set<string>([
  METHOD_WORKSPACE_ATTACH,
  METHOD_WORKSPACE_DETACH,
  METHOD_VIEW_WATCH,
  METHOD_VIEW_READ,
  METHOD_WATCH_CLOSE,
  METHOD_CALL_CANCEL,
  METHOD_INPUT_SUBMIT,
  METHOD_TURN_STOP,
]);

const ALLOWED_DISPLAY_NOTIFICATION_METHODS: ReadonlySet<string> = new Set<string>([
  METHOD_VIEW_ACK,
]);

export type CanonicalDisplayErrorCode =
  | 'unauthorized'
  | 'unconfirmed'
  | 'invalidRequest'
  | 'unsupported'
  | 'budgetTooSmall'
  | 'busy'
  | 'catchingUp'
  | 'stale'
  | 'closed'
  | 'gap';

const CANONICAL_ERROR_CODES: ReadonlySet<string> = new Set<string>([
  'unauthorized',
  'unconfirmed',
  'invalidRequest',
  'unsupported',
  'budgetTooSmall',
  'busy',
  'catchingUp',
  'stale',
  'closed',
  'gap',
]);

/** Error thrown by the platform-neutral trusted display client. */
export class CanonicalDisplayError extends Error {
  readonly code: CanonicalDisplayErrorCode;

  constructor(code: CanonicalDisplayErrorCode, message?: string, options?: { cause?: unknown }) {
    super(message ?? code, options);
    this.name = 'CanonicalDisplayError';
    this.code = code;
  }
}

export interface CanonicalDisplayRpcRequestOptions {
  control?: boolean;
  signal?: AbortSignal;
  requestId?: number;
}

export interface CanonicalDisplayRpcNotifyOptions {
  control?: boolean;
}

/** Platform-neutral JSON-RPC transport consumed by a trusted display surface. */
export interface CanonicalDisplayRpcTransport {
  request(
    method: string,
    params: unknown,
    options?: CanonicalDisplayRpcRequestOptions
  ): Promise<unknown>;
  notify(method: string, params: unknown, options?: CanonicalDisplayRpcNotifyOptions): void;
  onNotification(handler: (method: string, params: unknown) => void): () => void;
  isClosed?(): boolean;
}

export interface CanonicalDisplayCapabilities {
  readonly history: boolean;
  readonly inputSubmit: boolean;
  readonly inputReceipt: boolean;
  readonly turnStop: boolean;
  readonly pageReplace?: boolean;
  readonly viewDelta?: number | null;
  readonly rangeRead?: boolean;
  readonly replaceWatch?: boolean;
}

export interface CanonicalDisplayAttachResult {
  readonly scopeId: number;
  readonly workspaceId: string;
  readonly machineId?: string;
  readonly userId?: string;
  readonly capabilities: CanonicalDisplayCapabilities;
}

export interface CanonicalDisplayPushBudget {
  readonly frames: number;
  readonly bytes: number;
  readonly replace?: boolean;
}

export interface CanonicalDisplayWindow {
  readonly at: unknown;
  readonly rows: number;
  readonly bytes: number;
}

export interface CanonicalDisplayRow {
  readonly id: string;
  readonly version: number;
  readonly body: string;
  readonly detail?: Record<string, unknown> | null;
}

export type CanonicalDisplayCoverage = 'complete' | 'partial' | 'limited';
export type CanonicalDisplaySyncKind = 'local' | 'catchingUp' | 'pendingUpload' | 'failed';

export interface CanonicalDisplayPageInfo {
  readonly before: string | null;
  readonly after: string | null;
  readonly consistency: 'snapshot' | 'live';
  readonly coverage: CanonicalDisplayCoverage;
  readonly coverageReason?: string | null;
  readonly anchor?: unknown;
  readonly sync: CanonicalDisplaySyncKind;
  readonly syncDetail?: string | null;
}

export interface CanonicalDisplayPage {
  readonly revision: number;
  readonly items: readonly CanonicalDisplayRow[];
  readonly before: string | null;
  readonly after: string | null;
  readonly consistency: 'snapshot' | 'live';
  readonly coverage: CanonicalDisplayCoverage;
  readonly coverageReason?: string | null;
  readonly anchor?: unknown;
  readonly sync: CanonicalDisplaySyncKind;
  readonly syncDetail?: string | null;
}

export interface CanonicalDisplayAppendRow {
  readonly id: string;
  readonly version: number;
  readonly offset: number;
  readonly text: string;
}

export interface CanonicalDisplayAppendOutcome {
  readonly base: number;
  readonly revision: number;
  readonly info: CanonicalDisplayPageInfo;
  readonly rows: readonly CanonicalDisplayAppendRow[];
}

export type CanonicalDisplayWatchEvent =
  | { readonly kind: 'snapshot'; readonly page: CanonicalDisplayPage }
  | {
      readonly kind: 'append';
      readonly append: CanonicalDisplayAppendOutcome;
      readonly page?: CanonicalDisplayPage;
    }
  | { readonly kind: 'replaceRow'; readonly revision: number; readonly row: CanonicalDisplayRow }
  | { readonly kind: 'replacePage'; readonly page: CanonicalDisplayPage }
  | { readonly kind: 'closed'; readonly reason?: string }
  | { readonly kind: 'invalidated'; readonly scopeId: number; readonly reason?: string };

export interface CanonicalDisplayWatchHandle {
  readonly watchId: number;
  close(): Promise<void>;
}

export interface CanonicalDisplayWatchOptions {
  readonly push?: CanonicalDisplayPushBudget | null;
}

export type CanonicalDisplayReceipt =
  | 'unknown'
  | 'accepted'
  | 'savedInOrder'
  | 'taken'
  | 'rejected'
  | 'abandoned';

export type CanonicalDisplayStopOutcome = 'applied' | 'stale';

export interface CanonicalDisplayTarget {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly machineId: string;
}

export interface CanonicalDisplayInputKey {
  readonly target: CanonicalDisplayTarget;
  readonly inputId: string;
}

/**
 * Structural contract matching the generated `lody-next-wasm` window client
 * (`NextClient` wrapping `lody_client_sdk::window::WindowClient`).
 */
export interface CanonicalDisplayWasmWindowClient {
  watch(json: string): string;
  read(json: string): string;
  receive(json: string): string;
  notice(json: string): string;
  submit(json: string): string;
  lookup(json: string): string;
  stop(json: string): string;
  finish(id: number, json: string): string;
  watch_close?(watchId: number): string;
  call_cancel?(id: number): string;
  receive_refresh?(json: string): string;
  read_range?(json: string): string;
  receive_range?(json: string): string;
  disconnect?(retentionJson: string): string;
  close(watchId: number): void;
  fail(id: number): void;
  free(): void;
}

/** Factory contract for constructing a scoped `lody-next-wasm` window client. */
export interface CanonicalDisplayWasmModule {
  createClient(
    scopeId: number,
    capabilities: CanonicalDisplayCapabilities
  ): CanonicalDisplayWasmWindowClient;
}

export interface CreateCanonicalDisplayClientOptions {
  readonly transport: CanonicalDisplayRpcTransport;
  readonly wasm: CanonicalDisplayWasmModule;
}

export interface CanonicalDisplayClient {
  getAttachInfo(): CanonicalDisplayAttachResult | null;
  isAttached(): boolean;
  isInvalidated(): boolean;
  isClosed(): boolean;
  attach(workspaceId: string): Promise<CanonicalDisplayAttachResult>;
  detach(): Promise<void>;
  watch(
    query: Record<string, unknown>,
    window: CanonicalDisplayWindow,
    listener: (event: CanonicalDisplayWatchEvent) => void,
    options?: CanonicalDisplayWatchOptions
  ): Promise<CanonicalDisplayWatchHandle>;
  read(
    query: Record<string, unknown>,
    window: CanonicalDisplayWindow,
    signal?: AbortSignal
  ): Promise<CanonicalDisplayPage>;
  lookupReceipt(
    inputKey: CanonicalDisplayInputKey,
    signal?: AbortSignal
  ): Promise<CanonicalDisplayReceipt>;
  submit(intent: Record<string, unknown>, signal?: AbortSignal): Promise<CanonicalDisplayReceipt>;
  stopTurn(
    request: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<CanonicalDisplayStopOutcome>;
}

interface ParsedCall {
  readonly id: number;
  readonly method: string;
  readonly params: unknown;
}

interface ParsedNoticeOutcome {
  readonly watchId?: number;
  readonly page?: unknown;
  readonly append?: CanonicalDisplayAppendOutcome;
  readonly replaceRow?: { readonly revision: number; readonly row: CanonicalDisplayRow };
  readonly ack?: { readonly method: string; readonly params: unknown };
  readonly refresh?: ParsedCall;
  readonly closed?: boolean | { readonly reason?: string };
  readonly invalidated?: boolean;
}

interface ActiveWatchEntry {
  readonly watchId: number;
  readonly listener: (event: CanonicalDisplayWatchEvent) => void;
  initialReceived: boolean;
  closed: boolean;
  bufferedNotices: string[];
  currentPage: CanonicalDisplayPage | null;
  pendingRefreshId: number | null;
}

interface InFlightCall {
  readonly reject: (reason: Error) => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidU32Id(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_U32_ID;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function createAbortError(message = 'Canonical display request aborted'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function decodeOutcomeText(value: string | Uint8Array): string {
  return typeof value === 'string' ? value : utf8Decoder.decode(value);
}

function assertAllowedRequestMethod(method: string): void {
  if (!ALLOWED_DISPLAY_REQUEST_METHODS.has(method)) {
    throw new CanonicalDisplayError(
      'unauthorized',
      `Disallowed display RPC request method '${method}'`
    );
  }
}

function assertAllowedNotificationMethod(method: string): void {
  if (!ALLOWED_DISPLAY_NOTIFICATION_METHODS.has(method)) {
    throw new CanonicalDisplayError(
      'unauthorized',
      `Disallowed display RPC notification method '${method}'`
    );
  }
}

function toCanonicalDisplayError(reason: unknown): Error {
  if (reason instanceof CanonicalDisplayError) return reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  if (typeof reason === 'string' && CANONICAL_ERROR_CODES.has(reason)) {
    return new CanonicalDisplayError(reason as CanonicalDisplayErrorCode, reason);
  }
  if (isPlainRecord(reason) && typeof reason.code === 'number') {
    const message = typeof reason.message === 'string' ? reason.message : undefined;
    const wireCode =
      isPlainRecord(reason.data) && typeof reason.data.code === 'string'
        ? reason.data.code
        : message;
    if (
      reason.code === JSONRPC_ERROR_CODES.UNAUTHORIZED ||
      reason.code === JSONRPC_ERROR_CODES.FORBIDDEN
    ) {
      return new CanonicalDisplayError('unauthorized', message, { cause: reason });
    }
    if (reason.code === JSONRPC_ERROR_CODES.CANCELLED) {
      return createAbortError(message);
    }
    if (reason.code === JSONRPC_ERROR_CODES.CONFLICT) {
      const normalized =
        wireCode === 'closed' || wireCode === 'gap' || wireCode === 'stale' ? wireCode : 'stale';
      return new CanonicalDisplayError(normalized, message, { cause: reason });
    }
    if (reason.code === JSONRPC_ERROR_CODES.METHOD_NOT_FOUND) {
      return new CanonicalDisplayError('unsupported', message, { cause: reason });
    }
    if (reason.code === JSONRPC_ERROR_CODES.UNAVAILABLE) {
      const normalized =
        wireCode === 'unsupported' || wireCode === 'unconfirmed' || wireCode === 'catchingUp'
          ? wireCode
          : 'unconfirmed';
      return new CanonicalDisplayError(normalized, message, { cause: reason });
    }
    if (reason.code === JSONRPC_ERROR_CODES.BUSY) {
      return new CanonicalDisplayError('busy', message, { cause: reason });
    }
    if (
      reason.code === JSONRPC_ERROR_CODES.INVALID_PARAMS ||
      reason.code === JSONRPC_ERROR_CODES.INVALID_REQUEST
    ) {
      return new CanonicalDisplayError('invalidRequest', message, { cause: reason });
    }
  }
  return reason instanceof Error ? reason : new Error(String(reason));
}

function parseJsonCall(raw: string, expectedMethod: string): ParsedCall {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new CanonicalDisplayError('invalidRequest', `Invalid JSON call for '${expectedMethod}'`, {
      cause,
    });
  }
  if (
    !isPlainRecord(parsed) ||
    !isValidU32Id(parsed.id) ||
    typeof parsed.method !== 'string' ||
    parsed.method !== expectedMethod
  ) {
    throw new CanonicalDisplayError(
      'invalidRequest',
      `Malformed Wasm call envelope for '${expectedMethod}'`
    );
  }
  return {
    id: parsed.id,
    method: parsed.method,
    params: parsed.params,
  };
}

function parseOptionalBoolean(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new CanonicalDisplayError(
      'invalidRequest',
      `workspace/attach capability '${field}' must be a boolean`
    );
  }
  return value;
}

function parseAttachResult(
  raw: unknown,
  expectedWorkspaceId: string
): CanonicalDisplayAttachResult {
  if (!isPlainRecord(raw)) {
    throw new CanonicalDisplayError(
      'invalidRequest',
      'workspace/attach returned non-object result'
    );
  }
  if (!isValidU32Id(raw.scopeId)) {
    throw new CanonicalDisplayError('invalidRequest', 'workspace/attach returned invalid scopeId');
  }
  if (raw.workspaceId !== undefined && raw.workspaceId !== expectedWorkspaceId) {
    throw new CanonicalDisplayError(
      'unauthorized',
      'workspace/attach returned mismatched workspaceId'
    );
  }
  if (raw.machineId !== undefined && !isNonEmptyString(raw.machineId)) {
    throw new CanonicalDisplayError(
      'invalidRequest',
      'workspace/attach returned invalid machineId'
    );
  }
  if (raw.userId !== undefined && !isNonEmptyString(raw.userId)) {
    throw new CanonicalDisplayError('invalidRequest', 'workspace/attach returned invalid userId');
  }
  if (!isPlainRecord(raw.capabilities)) {
    throw new CanonicalDisplayError('invalidRequest', 'workspace/attach missing capabilities');
  }
  const caps = raw.capabilities;
  const history = parseOptionalBoolean(caps.history, 'history', true);
  const inputReceipt = parseOptionalBoolean(caps.inputReceipt, 'inputReceipt', false);
  const rawInputSubmit = parseOptionalBoolean(caps.inputSubmit, 'inputSubmit', false);
  const inputSubmit = rawInputSubmit && inputReceipt;
  const turnStop = parseOptionalBoolean(caps.turnStop, 'turnStop', false);
  const pageReplace =
    caps.pageReplace === undefined
      ? undefined
      : parseOptionalBoolean(caps.pageReplace, 'pageReplace', false);
  const rangeRead =
    caps.rangeRead === undefined
      ? undefined
      : parseOptionalBoolean(caps.rangeRead, 'rangeRead', false);
  const replaceWatch =
    caps.replaceWatch === undefined
      ? undefined
      : parseOptionalBoolean(caps.replaceWatch, 'replaceWatch', false);
  let viewDelta: number | null | undefined;
  if (caps.viewDelta !== undefined) {
    if (
      caps.viewDelta !== null &&
      (typeof caps.viewDelta !== 'number' || !Number.isInteger(caps.viewDelta))
    ) {
      throw new CanonicalDisplayError(
        'invalidRequest',
        "workspace/attach capability 'viewDelta' must be an integer or null"
      );
    }
    viewDelta = caps.viewDelta;
  }

  return {
    scopeId: raw.scopeId,
    workspaceId: expectedWorkspaceId,
    ...(typeof raw.machineId === 'string' ? { machineId: raw.machineId } : {}),
    ...(typeof raw.userId === 'string' ? { userId: raw.userId } : {}),
    capabilities: {
      history,
      inputSubmit,
      inputReceipt,
      turnStop,
      ...(pageReplace !== undefined ? { pageReplace } : {}),
      ...(viewDelta !== undefined ? { viewDelta } : {}),
      ...(rangeRead !== undefined ? { rangeRead } : {}),
      ...(replaceWatch !== undefined ? { replaceWatch } : {}),
    },
  };
}

function parseCanonicalPage(raw: unknown): CanonicalDisplayPage {
  if (!isPlainRecord(raw)) {
    throw new CanonicalDisplayError('invalidRequest', 'Malformed canonical page payload');
  }
  const info = isPlainRecord(raw.info) ? raw.info : raw;
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 0) {
    throw new CanonicalDisplayError('invalidRequest', 'Canonical page missing valid revision');
  }
  if (!Array.isArray(raw.items)) {
    throw new CanonicalDisplayError('invalidRequest', 'Canonical page missing items array');
  }
  const before =
    info.before === null ? null : typeof info.before === 'string' ? info.before : undefined;
  const after =
    info.after === null ? null : typeof info.after === 'string' ? info.after : undefined;
  if (before === undefined || after === undefined) {
    throw new CanonicalDisplayError('gap', 'Canonical page missing explicit before/after cursors');
  }
  const consistency = info.consistency === 'live' ? 'live' : 'snapshot';
  const coverage: CanonicalDisplayCoverage =
    info.coverage === 'complete' || info.coverage === 'partial' || info.coverage === 'limited'
      ? info.coverage
      : 'partial';
  const sync: CanonicalDisplaySyncKind =
    info.sync === 'local' ||
    info.sync === 'catchingUp' ||
    info.sync === 'pendingUpload' ||
    info.sync === 'failed'
      ? info.sync
      : 'local';

  return {
    revision: raw.revision,
    items: raw.items as CanonicalDisplayRow[],
    before,
    after,
    consistency,
    coverage,
    ...(info.coverageReason !== undefined
      ? { coverageReason: info.coverageReason as string | null }
      : {}),
    ...(info.anchor !== undefined ? { anchor: info.anchor } : {}),
    sync,
    ...(info.syncDetail !== undefined ? { syncDetail: info.syncDetail as string | null } : {}),
  };
}

function applyCanonicalAppend(
  current: CanonicalDisplayPage,
  append: CanonicalDisplayAppendOutcome
): CanonicalDisplayPage {
  if (
    append.base !== current.revision ||
    append.revision === append.base ||
    append.rows.length === 0 ||
    append.rows.length > current.items.length
  ) {
    throw new CanonicalDisplayError('gap', 'Append baseline mismatch');
  }
  const byId = new Map<string, CanonicalDisplayAppendRow>();
  for (const row of append.rows) {
    if (!isNonEmptyString(row.id) || byId.has(row.id)) {
      throw new CanonicalDisplayError('gap', 'Append row id invalid or duplicated');
    }
    byId.set(row.id, row);
  }
  let applied = 0;
  const items = current.items.map((row) => {
    const patch = byId.get(row.id);
    if (!patch) return row;
    if (patch.version === row.version || patch.offset !== utf8ByteLength(row.body)) {
      throw new CanonicalDisplayError('gap', 'Append row version or UTF-8 byte offset mismatch');
    }
    applied += 1;
    return {
      ...row,
      version: patch.version,
      body: row.body + patch.text,
    };
  });
  if (applied !== byId.size) {
    throw new CanonicalDisplayError('gap', 'Append referenced unknown row');
  }
  return {
    revision: append.revision,
    items,
    before: append.info.before,
    after: append.info.after,
    consistency: append.info.consistency,
    coverage: append.info.coverage,
    ...(append.info.coverageReason !== undefined
      ? { coverageReason: append.info.coverageReason }
      : {}),
    ...(append.info.anchor !== undefined ? { anchor: append.info.anchor } : {}),
    sync: append.info.sync,
    ...(append.info.syncDetail !== undefined ? { syncDetail: append.info.syncDetail } : {}),
  };
}

function applyCanonicalRowReplace(
  current: CanonicalDisplayPage,
  revision: number,
  row: CanonicalDisplayRow
): CanonicalDisplayPage {
  let found = false;
  const items = current.items.map((existing) => {
    if (existing.id !== row.id) return existing;
    found = true;
    return row;
  });
  if (!found) {
    items.push(row);
  }
  return { ...current, revision, items };
}

function parseRefreshOutcome(
  rawJson: string
): { kind: 'unchanged' } | { kind: 'snapshot'; page: CanonicalDisplayPage } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (cause) {
    throw new CanonicalDisplayError('invalidRequest', 'Invalid JSON from receive_refresh', {
      cause,
    });
  }
  if (parsed === null || parsed === 'unchanged') {
    return { kind: 'unchanged' };
  }
  if (isPlainRecord(parsed)) {
    if (parsed.kind === 'unchanged' || parsed.state === 'unchanged' || parsed.unchanged === true) {
      return { kind: 'unchanged' };
    }
    if (isPlainRecord(parsed.page)) {
      return { kind: 'snapshot', page: parseCanonicalPage(parsed.page) };
    }
  }
  return { kind: 'snapshot', page: parseCanonicalPage(parsed) };
}

function parseReceipt(rawJson: string): CanonicalDisplayReceipt {
  const parsed = JSON.parse(rawJson) as unknown;
  if (
    parsed === 'unknown' ||
    parsed === 'accepted' ||
    parsed === 'savedInOrder' ||
    parsed === 'taken' ||
    parsed === 'rejected' ||
    parsed === 'abandoned'
  ) {
    return parsed;
  }
  throw new CanonicalDisplayError(
    'invalidRequest',
    `Unexpected receipt outcome: ${String(parsed)}`
  );
}

function parseStopOutcome(rawJson: string): CanonicalDisplayStopOutcome {
  const parsed = JSON.parse(rawJson) as unknown;
  if (parsed === 'applied' || parsed === 'stale') return parsed;
  throw new CanonicalDisplayError(
    'invalidRequest',
    `Unexpected turn/stop outcome: ${String(parsed)}`
  );
}

function wrapCommandReply(id: number, rawResult: unknown): string {
  return JSON.stringify(
    isPlainRecord(rawResult) && 'result' in rawResult && 'key' in rawResult
      ? 'id' in rawResult
        ? rawResult
        : { id, ...rawResult }
      : { id, result: rawResult }
  );
}

/**
 * Creates a platform-neutral trusted display client backed by a
 * `lody-next-wasm` window client and an abstract JSON-RPC transport.
 */
export function createCanonicalDisplayClient(
  options: CreateCanonicalDisplayClientOptions
): CanonicalDisplayClient {
  const { transport, wasm } = options;

  let attachInfo: CanonicalDisplayAttachResult | null = null;
  let attachPromise: Promise<CanonicalDisplayAttachResult> | null = null;
  let detachPromise: Promise<void> | null = null;
  let wasmClient: CanonicalDisplayWasmWindowClient | null = null;
  let stopNotifications: (() => void) | null = null;
  let invalidated = false;
  let detached = false;

  const watches = new Map<number, ActiveWatchEntry>();
  const inFlight = new Map<number, InFlightCall>();

  const transportRequest = (
    method: string,
    params: unknown,
    requestOptions?: CanonicalDisplayRpcRequestOptions
  ): Promise<unknown> => {
    assertAllowedRequestMethod(method);
    return transport.request(method, params, requestOptions);
  };

  const transportNotify = (
    method: string,
    params: unknown,
    notifyOptions?: CanonicalDisplayRpcNotifyOptions
  ): void => {
    assertAllowedNotificationMethod(method);
    transport.notify(method, params, notifyOptions);
  };

  const isClosed = (): boolean => invalidated || detached || (transport.isClosed?.() ?? false);

  const getAliveError = (): CanonicalDisplayError | null => {
    if (invalidated) {
      return new CanonicalDisplayError('closed', 'Canonical display scope invalidated');
    }
    if (detached) {
      return new CanonicalDisplayError('closed', 'Canonical display client detached');
    }
    if (transport.isClosed?.()) {
      return new CanonicalDisplayError('closed', 'Canonical display transport closed');
    }
    return null;
  };

  const requireOpenClient = (): {
    client: CanonicalDisplayWasmWindowClient;
    info: CanonicalDisplayAttachResult;
  } => {
    const aliveErr = getAliveError();
    if (aliveErr) throw aliveErr;
    if (!wasmClient || !attachInfo) {
      throw new CanonicalDisplayError('closed', 'Canonical display client is not attached');
    }
    return { client: wasmClient, info: attachInfo };
  };

  const cleanupSubscriptions = (): void => {
    const unsub = stopNotifications;
    stopNotifications = null;
    if (unsub) {
      try {
        unsub();
      } catch {
        // Teardown must not mask the primary invalidation or detach path.
      }
    }
  };

  const freeWasmClient = (): void => {
    const handle = wasmClient;
    wasmClient = null;
    if (!handle) return;
    try {
      handle.free();
    } catch {
      // Idempotent teardown must not mask the primary invalidation or detach path.
    }
  };

  const rejectAllInFlight = (error: Error): void => {
    const pending = [...inFlight.values()];
    inFlight.clear();
    for (const entry of pending) {
      entry.reject(error);
    }
  };

  const closeWatchLocally = (entry: ActiveWatchEntry): void => {
    entry.closed = true;
    entry.bufferedNotices.length = 0;
    entry.pendingRefreshId = null;
    watches.delete(entry.watchId);
  };

  const poisonInvalidated = (reason?: string): void => {
    if (invalidated) return;
    invalidated = true;
    const scopeId = attachInfo?.scopeId ?? 0;
    const activeWatches = [...watches.values()];
    watches.clear();
    for (const entry of activeWatches) {
      closeWatchLocally(entry);
    }
    cleanupSubscriptions();
    freeWasmClient();
    attachInfo = null;
    rejectAllInFlight(
      new CanonicalDisplayError('closed', reason ?? 'Canonical display scope invalidated')
    );
    for (const entry of activeWatches) {
      try {
        entry.listener({
          kind: 'invalidated',
          scopeId,
          ...(reason !== undefined ? { reason } : {}),
        });
      } catch {
        // Listener failures must not prevent clearing remaining watches.
      }
    }
  };

  const sendCallCancel = (targetId: number): void => {
    if (getAliveError()) return;
    const handle = wasmClient;
    if (!handle) return;
    try {
      if (typeof handle.call_cancel === 'function') {
        const call = parseJsonCall(handle.call_cancel(targetId), METHOD_CALL_CANCEL);
        void transportRequest(METHOD_CALL_CANCEL, call.params, {
          control: true,
          requestId: call.id,
        }).catch(() => {});
        return;
      }
      void transportRequest(METHOD_CALL_CANCEL, { id: targetId }, { control: true }).catch(
        () => {}
      );
    } catch {
      // Best-effort cancel; the original read still settles normally.
    }
  };

  const executeCancelableRead = async <T>(
    call: ParsedCall,
    signal: AbortSignal | undefined,
    decodeResult: (rawResult: unknown) => T
  ): Promise<T> => {
    if (signal?.aborted) {
      wasmClient?.fail(call.id);
      throw createAbortError();
    }

    let aborted = false;
    let settled = false;

    const onAbort = (): void => {
      if (settled || aborted) return;
      aborted = true;
      sendCallCancel(call.id);
    };

    return new Promise<T>((resolve, reject) => {
      inFlight.set(call.id, {
        reject: (err) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
      signal?.addEventListener('abort', onAbort, { once: true });

      void transportRequest(call.method, call.params, {
        signal,
        requestId: call.id,
      }).then(
        (rawResult) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          inFlight.delete(call.id);
          const aliveErr = getAliveError();
          if (aliveErr) {
            reject(aliveErr);
            return;
          }
          try {
            resolve(decodeResult(rawResult));
          } catch (err) {
            reject(toCanonicalDisplayError(err));
          }
        },
        (rawError) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          inFlight.delete(call.id);
          try {
            wasmClient?.fail(call.id);
          } catch {
            // Ignore cleanup failure when handle was already released.
          }
          const aliveErr = getAliveError();
          if (aliveErr) {
            reject(aliveErr);
            return;
          }
          if (aborted) {
            reject(createAbortError());
            return;
          }
          reject(toCanonicalDisplayError(rawError));
        }
      );
    });
  };

  const runWatchRefresh = (entry: ActiveWatchEntry, refresh: ParsedCall): void => {
    if (entry.closed || getAliveError()) return;
    entry.pendingRefreshId = refresh.id;

    void transportRequest(METHOD_VIEW_READ, refresh.params, {
      requestId: refresh.id,
    }).then(
      (rawResult) => {
        if (entry.pendingRefreshId === refresh.id) {
          entry.pendingRefreshId = null;
        }
        if (entry.closed || getAliveError()) return;
        const handle = wasmClient;
        if (!handle) return;
        const replyJson = JSON.stringify({ id: refresh.id, result: rawResult });
        try {
          if (typeof handle.receive_refresh === 'function') {
            const outcome = parseRefreshOutcome(
              decodeOutcomeText(handle.receive_refresh(replyJson))
            );
            if (outcome.kind === 'unchanged') {
              return;
            }
            entry.currentPage = outcome.page;
            entry.listener({ kind: 'replacePage', page: outcome.page });
            return;
          }
          const page = parseCanonicalPage(JSON.parse(decodeOutcomeText(handle.receive(replyJson))));
          entry.currentPage = page;
          entry.listener({ kind: 'replacePage', page });
        } catch (err) {
          const normalized = toCanonicalDisplayError(err);
          closeWatchLocally(entry);
          try {
            handle.close(entry.watchId);
          } catch {
            // Ignore close error on malformed refresh.
          }
          entry.listener({ kind: 'closed', reason: normalized.message });
        }
      },
      (rawError) => {
        if (entry.pendingRefreshId === refresh.id) {
          entry.pendingRefreshId = null;
        }
        if (entry.closed || getAliveError()) return;
        const handle = wasmClient;
        closeWatchLocally(entry);
        try {
          handle?.fail(refresh.id);
        } catch {
          // Ignore cleanup failure after transport error.
        }
        entry.listener({ kind: 'closed', reason: toCanonicalDisplayError(rawError).message });
      }
    );
  };

  const processWatchNoticeJson = (entry: ActiveWatchEntry, noticeJson: string): void => {
    if (entry.closed || getAliveError()) return;
    const handle = wasmClient;
    if (!handle) return;

    let rawOutcome: string;
    try {
      rawOutcome = decodeOutcomeText(handle.notice(noticeJson));
    } catch (err) {
      const normalized = toCanonicalDisplayError(err);
      closeWatchLocally(entry);
      try {
        handle.close(entry.watchId);
      } catch {
        // Ignore close error after failed notice.
      }
      entry.listener({ kind: 'closed', reason: normalized.message });
      return;
    }

    let outcome: ParsedNoticeOutcome;
    try {
      outcome = JSON.parse(rawOutcome) as ParsedNoticeOutcome;
    } catch (err) {
      closeWatchLocally(entry);
      try {
        handle.close(entry.watchId);
      } catch {
        // Ignore close error on invalid outcome JSON.
      }
      entry.listener({ kind: 'closed', reason: toCanonicalDisplayError(err).message });
      return;
    }

    if (outcome.closed) {
      closeWatchLocally(entry);
      try {
        handle.close(entry.watchId);
      } catch {
        // Ignore close error when server already closed watch.
      }
      const reason =
        typeof outcome.closed === 'object' && outcome.closed !== null
          ? outcome.closed.reason
          : undefined;
      entry.listener({
        kind: 'closed',
        ...(reason !== undefined ? { reason } : {}),
      });
      return;
    }

    if (outcome.ack && outcome.ack.method === METHOD_VIEW_ACK) {
      try {
        transportNotify(METHOD_VIEW_ACK, outcome.ack.params, { control: true });
      } catch {
        // Transport closure is handled separately.
      }
    }

    if (outcome.append) {
      let updatedPage: CanonicalDisplayPage | undefined;
      if (entry.currentPage) {
        try {
          updatedPage = applyCanonicalAppend(entry.currentPage, outcome.append);
          entry.currentPage = updatedPage;
        } catch (err) {
          closeWatchLocally(entry);
          try {
            handle.close(entry.watchId);
          } catch {
            // Ignore close error on append gap.
          }
          entry.listener({ kind: 'closed', reason: toCanonicalDisplayError(err).message });
          return;
        }
      }
      entry.listener({
        kind: 'append',
        append: outcome.append,
        ...(updatedPage ? { page: updatedPage } : {}),
      });
    }

    if (outcome.replaceRow) {
      if (entry.currentPage) {
        entry.currentPage = applyCanonicalRowReplace(
          entry.currentPage,
          outcome.replaceRow.revision,
          outcome.replaceRow.row
        );
      }
      entry.listener({
        kind: 'replaceRow',
        revision: outcome.replaceRow.revision,
        row: outcome.replaceRow.row,
      });
    }

    if (outcome.page !== undefined) {
      let page: CanonicalDisplayPage;
      try {
        page = parseCanonicalPage(outcome.page);
      } catch (err) {
        closeWatchLocally(entry);
        try {
          handle.close(entry.watchId);
        } catch {
          // Ignore close error on malformed page replacement.
        }
        entry.listener({ kind: 'closed', reason: toCanonicalDisplayError(err).message });
        return;
      }
      entry.currentPage = page;
      entry.listener({ kind: 'replacePage', page });
    }

    if (outcome.refresh) {
      runWatchRefresh(entry, outcome.refresh);
    }
  };

  const handleNotification = (method: string, params: unknown): void => {
    if (getAliveError()) return;
    const handle = wasmClient;
    if (!handle) return;

    if (method === METHOD_SCOPE_INVALIDATED) {
      const noticeJson = JSON.stringify({ method: METHOD_SCOPE_INVALIDATED, params });
      try {
        const outcome = JSON.parse(decodeOutcomeText(handle.notice(noticeJson))) as {
          invalidated?: boolean;
        };
        if (outcome.invalidated === true) {
          poisonInvalidated();
        }
      } catch (err) {
        if (isPlainRecord(params) && attachInfo && params.scopeId === attachInfo.scopeId) {
          poisonInvalidated(toCanonicalDisplayError(err).message);
        }
      }
      return;
    }

    if (method !== METHOD_VIEW_CHANGED || !isPlainRecord(params)) {
      return;
    }
    const watchId = params.watchId;
    if (!isValidU32Id(watchId)) return;
    const entry = watches.get(watchId);
    if (!entry || entry.closed) return;

    const noticeJson = JSON.stringify({ method: METHOD_VIEW_CHANGED, params });
    if (!entry.initialReceived) {
      if (entry.bufferedNotices.length >= MAX_BUFFERED_NOTICES_PER_WATCH) {
        closeWatchLocally(entry);
        try {
          handle.close(watchId);
        } catch {
          // Ignore close error on buffer overflow.
        }
        entry.listener({ kind: 'closed', reason: 'notice_buffer_overflow' });
        return;
      }
      entry.bufferedNotices.push(noticeJson);
      return;
    }
    processWatchNoticeJson(entry, noticeJson);
  };

  const sendWatchClose = async (entry: ActiveWatchEntry): Promise<void> => {
    if (entry.closed) return;
    const { watchId } = entry;
    closeWatchLocally(entry);

    const handle = wasmClient;
    if (!handle || getAliveError()) return;

    try {
      if (typeof handle.watch_close === 'function') {
        const call = parseJsonCall(handle.watch_close(watchId), METHOD_WATCH_CLOSE);
        await transportRequest(METHOD_WATCH_CLOSE, call.params, {
          control: true,
          requestId: call.id,
        });
        return;
      }
      handle.close(watchId);
      await transportRequest(METHOD_WATCH_CLOSE, { watchId }, { control: true });
    } catch {
      // Best-effort watch release on teardown/disconnect.
    }
  };

  const attach = async (workspaceId: string): Promise<CanonicalDisplayAttachResult> => {
    const aliveErr = getAliveError();
    if (aliveErr) throw aliveErr;
    if (!isNonEmptyString(workspaceId)) {
      throw new CanonicalDisplayError('invalidRequest', 'workspaceId must be a non-empty string');
    }
    if (attachInfo && wasmClient) {
      if (attachInfo.workspaceId !== workspaceId) {
        throw new CanonicalDisplayError(
          'invalidRequest',
          'Display client is already attached to a different workspace'
        );
      }
      return attachInfo;
    }
    if (attachPromise) return attachPromise;

    const pending = (async (): Promise<CanonicalDisplayAttachResult> => {
      const raw = await transportRequest(METHOD_WORKSPACE_ATTACH, { workspaceId });
      const postErr = getAliveError();
      if (postErr) throw postErr;

      const parsed = parseAttachResult(raw, workspaceId);
      const client = wasm.createClient(parsed.scopeId, parsed.capabilities);
      const afterCreateErr = getAliveError();
      if (afterCreateErr) {
        try {
          client.free();
        } catch {
          // Ignore teardown error.
        }
        throw afterCreateErr;
      }

      attachInfo = parsed;
      wasmClient = client;
      stopNotifications = transport.onNotification(handleNotification);
      return parsed;
    })().finally(() => {
      attachPromise = null;
    });

    attachPromise = pending;
    return pending;
  };

  const detach = async (): Promise<void> => {
    if (detachPromise) return detachPromise;
    if (detached) return;

    detachPromise = (async () => {
      detached = true;
      const info = attachInfo;
      const activeWatches = [...watches.values()];
      watches.clear();
      for (const entry of activeWatches) {
        closeWatchLocally(entry);
      }
      rejectAllInFlight(new CanonicalDisplayError('closed', 'Canonical display client detached'));
      cleanupSubscriptions();

      if (info && !invalidated && !(transport.isClosed?.() ?? false)) {
        try {
          await transportRequest(
            METHOD_WORKSPACE_DETACH,
            { scopeId: info.scopeId },
            { control: true }
          );
        } catch {
          // Detach must complete local cleanup even if the transport closed concurrently.
        }
      }

      freeWasmClient();
      attachInfo = null;
      for (const entry of activeWatches) {
        try {
          entry.listener({ kind: 'closed', reason: 'detached' });
        } catch {
          // Listener errors must not prevent detach completion.
        }
      }
    })();

    return detachPromise;
  };

  const watch = async (
    query: Record<string, unknown>,
    window: CanonicalDisplayWindow,
    listener: (event: CanonicalDisplayWatchEvent) => void,
    watchOptions?: CanonicalDisplayWatchOptions
  ): Promise<CanonicalDisplayWatchHandle> => {
    const { client, info } = requireOpenClient();
    const push =
      watchOptions?.push !== undefined
        ? watchOptions.push
        : {
            frames: 2,
            bytes: Math.min(Math.max(1, window.bytes), DEFAULT_WATCH_PUSH_BYTES),
            ...(info.capabilities.pageReplace ? { replace: true } : {}),
          };

    let call: ParsedCall;
    try {
      call = parseJsonCall(
        client.watch(JSON.stringify({ query, window, push })),
        METHOD_VIEW_WATCH
      );
    } catch (err) {
      throw toCanonicalDisplayError(err);
    }

    const entry: ActiveWatchEntry = {
      watchId: call.id,
      listener,
      initialReceived: false,
      closed: false,
      bufferedNotices: [],
      currentPage: null,
      pendingRefreshId: null,
    };
    // Register before awaiting view/watch so early view/changed notices buffer in arrival order.
    watches.set(entry.watchId, entry);

    let rawResult: unknown;
    try {
      rawResult = await transportRequest(METHOD_VIEW_WATCH, call.params, {
        requestId: call.id,
      });
    } catch (err) {
      if (!entry.closed) {
        closeWatchLocally(entry);
        try {
          wasmClient?.fail(entry.watchId);
        } catch {
          // Ignore cleanup failure after open error.
        }
      }
      throw getAliveError() ?? toCanonicalDisplayError(err);
    }

    const aliveErr = getAliveError();
    if (aliveErr) {
      closeWatchLocally(entry);
      throw aliveErr;
    }
    if (entry.closed) {
      throw new CanonicalDisplayError('closed', 'Watch closed before initial snapshot arrived');
    }

    const activeClient = wasmClient;
    if (!activeClient) {
      closeWatchLocally(entry);
      throw new CanonicalDisplayError('closed', 'Canonical display client closed');
    }

    let initialPage: CanonicalDisplayPage;
    try {
      const replyJson = JSON.stringify({ id: entry.watchId, result: rawResult });
      initialPage = parseCanonicalPage(
        JSON.parse(decodeOutcomeText(activeClient.receive(replyJson)))
      );
    } catch (err) {
      closeWatchLocally(entry);
      try {
        activeClient.close(entry.watchId);
      } catch {
        // Ignore close error on malformed snapshot.
      }
      const normalized = toCanonicalDisplayError(err);
      listener({ kind: 'closed', reason: normalized.message });
      throw normalized;
    }

    entry.initialReceived = true;
    entry.currentPage = initialPage;
    listener({ kind: 'snapshot', page: initialPage });

    const pendingNotices = entry.bufferedNotices.splice(0, entry.bufferedNotices.length);
    for (const noticeJson of pendingNotices) {
      if (entry.closed || getAliveError()) break;
      processWatchNoticeJson(entry, noticeJson);
    }

    let closePromise: Promise<void> | null = null;
    return {
      watchId: entry.watchId,
      close(): Promise<void> {
        if (!closePromise) {
          closePromise = sendWatchClose(entry);
        }
        return closePromise;
      },
    };
  };

  const read = async (
    query: Record<string, unknown>,
    window: CanonicalDisplayWindow,
    signal?: AbortSignal
  ): Promise<CanonicalDisplayPage> => {
    const { client } = requireOpenClient();
    if (signal?.aborted) {
      throw createAbortError();
    }
    let call: ParsedCall;
    try {
      call = parseJsonCall(client.read(JSON.stringify({ query, window })), METHOD_VIEW_READ);
    } catch (err) {
      throw toCanonicalDisplayError(err);
    }
    return executeCancelableRead(call, signal, (rawResult) => {
      const handle = wasmClient;
      if (!handle) {
        throw new CanonicalDisplayError('closed', 'Canonical display client closed');
      }
      const replyJson = JSON.stringify({ id: call.id, result: rawResult });
      return parseCanonicalPage(JSON.parse(decodeOutcomeText(handle.receive(replyJson))));
    });
  };

  const lookupReceipt = async (
    inputKey: CanonicalDisplayInputKey,
    signal?: AbortSignal
  ): Promise<CanonicalDisplayReceipt> => {
    const { client } = requireOpenClient();
    if (signal?.aborted) {
      throw createAbortError();
    }
    let call: ParsedCall;
    try {
      call = parseJsonCall(client.lookup(JSON.stringify(inputKey)), METHOD_VIEW_READ);
    } catch (err) {
      throw toCanonicalDisplayError(err);
    }
    return executeCancelableRead(call, signal, (rawResult) => {
      const handle = wasmClient;
      if (!handle) {
        throw new CanonicalDisplayError('closed', 'Canonical display client closed');
      }
      return parseReceipt(
        decodeOutcomeText(handle.finish(call.id, wrapCommandReply(call.id, rawResult)))
      );
    });
  };

  const submit = async (
    intent: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<CanonicalDisplayReceipt> => {
    const { client, info } = requireOpenClient();
    if (!info.capabilities.inputSubmit || !info.capabilities.inputReceipt) {
      throw new CanonicalDisplayError(
        'unsupported',
        'Display session does not grant inputSubmit capability'
      );
    }
    if (signal?.aborted) {
      throw createAbortError();
    }
    let call: ParsedCall;
    try {
      call = parseJsonCall(client.submit(JSON.stringify(intent)), METHOD_INPUT_SUBMIT);
    } catch (err) {
      throw toCanonicalDisplayError(err);
    }

    return new Promise<CanonicalDisplayReceipt>((resolve, reject) => {
      inFlight.set(call.id, { reject });
      void transportRequest(METHOD_INPUT_SUBMIT, call.params, {
        signal,
        requestId: call.id,
      }).then(
        (rawResult) => {
          inFlight.delete(call.id);
          const aliveErr = getAliveError();
          if (aliveErr) {
            reject(aliveErr);
            return;
          }
          const handle = wasmClient;
          if (!handle) {
            reject(new CanonicalDisplayError('closed', 'Canonical display client closed'));
            return;
          }
          try {
            resolve(
              parseReceipt(
                decodeOutcomeText(handle.finish(call.id, wrapCommandReply(call.id, rawResult)))
              )
            );
          } catch (err) {
            reject(toCanonicalDisplayError(err));
          }
        },
        (rawError) => {
          inFlight.delete(call.id);
          try {
            wasmClient?.fail(call.id);
          } catch {
            // Ignore cleanup failure when handle was already released.
          }
          reject(getAliveError() ?? toCanonicalDisplayError(rawError));
        }
      );
    });
  };

  const stopTurn = async (
    request: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<CanonicalDisplayStopOutcome> => {
    const { client, info } = requireOpenClient();
    if (!info.capabilities.turnStop) {
      throw new CanonicalDisplayError(
        'unsupported',
        'Display session does not grant turnStop capability'
      );
    }
    if (signal?.aborted) {
      throw createAbortError();
    }
    let call: ParsedCall;
    try {
      call = parseJsonCall(client.stop(JSON.stringify(request)), METHOD_TURN_STOP);
    } catch (err) {
      throw toCanonicalDisplayError(err);
    }

    return new Promise<CanonicalDisplayStopOutcome>((resolve, reject) => {
      inFlight.set(call.id, { reject });
      void transportRequest(METHOD_TURN_STOP, call.params, {
        control: true,
        signal,
        requestId: call.id,
      }).then(
        (rawResult) => {
          inFlight.delete(call.id);
          const aliveErr = getAliveError();
          if (aliveErr) {
            reject(aliveErr);
            return;
          }
          const handle = wasmClient;
          if (!handle) {
            reject(new CanonicalDisplayError('closed', 'Canonical display client closed'));
            return;
          }
          try {
            resolve(
              parseStopOutcome(
                decodeOutcomeText(handle.finish(call.id, wrapCommandReply(call.id, rawResult)))
              )
            );
          } catch (err) {
            reject(toCanonicalDisplayError(err));
          }
        },
        (rawError) => {
          inFlight.delete(call.id);
          try {
            wasmClient?.fail(call.id);
          } catch {
            // Ignore cleanup failure when handle was already released.
          }
          reject(getAliveError() ?? toCanonicalDisplayError(rawError));
        }
      );
    });
  };

  return {
    getAttachInfo: () => attachInfo,
    isAttached: () => attachInfo !== null && !invalidated && !detached,
    isInvalidated: () => invalidated,
    isClosed,
    attach,
    detach,
    watch,
    read,
    lookupReceipt,
    submit,
    stopTurn,
  };
}
