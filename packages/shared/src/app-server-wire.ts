/**
 * Pure TypeScript 18-byte big-endian hybrid wire frame codec, streaming
 * reassembler, seq/ack replay window, and MessagePort bridge protocol shared
 * across CLI, Electron Main, utilityProcess (`app-server-bridge`), Preload,
 * and Renderer.
 *
 * Matches `apps/cli-rs/crates/lody-app-protocol/src/{frame,handshake,jsonrpc}.rs`
 * byte-for-byte with zero Node-specific dependencies.
 */

export const WIRE_FRAME_HEADER_BYTES = 18 as const;
export const MAX_WIRE_FRAME_PAYLOAD_BYTES = 64 * 1024;
export const MAX_WIRE_FRAME_HEADER_BYTES = 16 * 1024;
export const MAX_REASSEMBLED_MESSAGE_BYTES = 16 * 1024 * 1024;
export const OUTBOUND_BYTE_BUDGET_BYTES = 16 * 1024 * 1024;
export const OUTBOUND_MESSAGE_BUDGET = 4096;
export const CAS_BYPASS_THRESHOLD_BYTES = 1024 * 1024;
export const MAX_ACTIVE_REASSEMBLY_STREAMS = 256 as const;
export const MAX_WIRE_STREAM_READ_BUFFER_BYTES =
  WIRE_FRAME_HEADER_BYTES + MAX_WIRE_FRAME_HEADER_BYTES + MAX_WIRE_FRAME_PAYLOAD_BYTES;

export const WIRE_FLAG_FIN = 0x01 as const;
export const WIRE_FLAG_CONTINUATION = 0x02 as const;
export const WIRE_FLAG_CREDIT_ACK = 0x04 as const;
export const WIRE_FLAG_COMPRESSED = 0x08 as const;
export const WIRE_FLAG_CAS_REF = 0x10 as const;
export const WIRE_FLAGS_KNOWN_MASK =
  WIRE_FLAG_FIN |
  WIRE_FLAG_CONTINUATION |
  WIRE_FLAG_CREDIT_ACK |
  WIRE_FLAG_COMPRESSED |
  WIRE_FLAG_CAS_REF;

export const FrameFlags = {
  FIN: WIRE_FLAG_FIN,
  CONTINUATION: WIRE_FLAG_CONTINUATION,
  CREDIT_ACK: WIRE_FLAG_CREDIT_ACK,
  COMPRESSED: WIRE_FLAG_COMPRESSED,
  CAS_REF: WIRE_FLAG_CAS_REF,
  KNOWN_MASK: WIRE_FLAGS_KNOWN_MASK,
} as const;

export type WireFrameKind =
  | 'rpc_json'
  | 'doc_open_snapshot'
  | 'doc_local_update'
  | 'doc_remote_update'
  | 'encrypted_attachment_chunk'
  | 'ack'
  | 'ping'
  | 'pong'
  | 'close';

export type FrameKind = WireFrameKind;

export const WIRE_FRAME_KIND_TAGS: Record<WireFrameKind, number> = {
  rpc_json: 1,
  doc_open_snapshot: 2,
  doc_local_update: 3,
  doc_remote_update: 4,
  encrypted_attachment_chunk: 5,
  ack: 6,
  ping: 7,
  pong: 8,
  close: 9,
};

export const WIRE_TAG_TO_FRAME_KIND: Record<number, WireFrameKind> = {
  1: 'rpc_json',
  2: 'doc_open_snapshot',
  3: 'doc_local_update',
  4: 'doc_remote_update',
  5: 'encrypted_attachment_chunk',
  6: 'ack',
  7: 'ping',
  8: 'pong',
  9: 'close',
};

export type WirePriority = 'p0' | 'p1' | 'p2';

export interface CasBlobRef {
  path: string;
  sha256: string;
  byteLength: number;
}

export interface HybridFrameHeader {
  correlationId?: string;
  streamKey?: string;
  workspaceId?: string;
  partIndex?: number;
  totalBytes?: number;
  chunkIndex?: number;
  priority?: WirePriority;
  creditBytes?: number;
  casRef?: CasBlobRef;
  compression?: string;
  closeReason?: string;
}

export interface WireFrame {
  kind: WireFrameKind;
  flags: number;
  seqId: number;
  ackId: number;
  streamId: number;
  header?: HybridFrameHeader;
  payload: Uint8Array;
}

export type AppServerFrame = WireFrame;

export interface ReassembledWireMessage {
  kind: WireFrameKind;
  flags: number;
  seqId: number;
  ackId: number;
  streamId: number;
  header?: HybridFrameHeader;
  payload: Uint8Array;
}

export interface DecodedWireFramePrefix {
  frame: WireFrame;
  consumed: number;
}

export const APP_PROTOCOL_NAME = 'lody-app-protocol' as const;
export const APP_PROTOCOL_VERSION = 1 as const;
export const APP_SERVER_TRANSPORT_RAW_PIPE_V1 = 'raw-pipe-v1' as const;

export const METHOD_INITIALIZE = 'initialize' as const;
export const METHOD_INITIALIZED = 'initialized' as const;
export const METHOD_INITIALIZED_LEGACY = 'notifications/initialized' as const;

export const METHOD_DAEMON_START = 'daemon/start' as const;
export const METHOD_DAEMON_STOP = 'daemon/stop' as const;
export const METHOD_DAEMON_STATUS = 'daemon/status' as const;
export const METHOD_SERVER_SHUTDOWN = 'server/shutdown' as const;
export const METHOD_UI_MINT_TOKEN = 'ui/mint-token' as const;
export const METHOD_RUNNER_MINT_TOKEN = 'runner/mint-token' as const;

export const METHOD_CLIENT_EXECUTE = 'client/execute' as const;
export const METHOD_DESKTOP_WORKSPACE_EVENT = 'desktop-workspace/event' as const;

export const METHOD_WORKSPACE_ATTACH = 'workspace/attach' as const;
export const METHOD_WORKSPACE_DETACH = 'workspace/detach' as const;
export const METHOD_VIEW_WATCH = 'view/watch' as const;
export const METHOD_VIEW_READ = 'view/read' as const;
export const METHOD_WATCH_CLOSE = 'watch/close' as const;
export const METHOD_CALL_CANCEL = 'call/cancel' as const;
export const METHOD_INPUT_SUBMIT = 'input/submit' as const;
export const METHOD_INPUT_RETRY = 'input/retry' as const;
export const METHOD_INPUT_ABANDON = 'input/abandon' as const;
export const METHOD_QUEUE_MOVE = 'queue/move' as const;
export const METHOD_QUEUE_EDIT = 'queue/edit' as const;
export const METHOD_QUEUE_PROMOTE = 'queue/promote' as const;
export const METHOD_QUEUE_WITHDRAW = 'queue/withdraw' as const;
export const METHOD_INTERACTION_RESPOND = 'interaction/respond' as const;
export const METHOD_INTERACTION_HOLD = 'interaction/hold' as const;
export const METHOD_DRAFT_SAVE = 'draft/save' as const;
export const METHOD_DRAFT_CLEAR = 'draft/clear' as const;
export const METHOD_TURN_STOP = 'turn/stop' as const;
export const METHOD_ATTACHMENT_STAGE = 'attachment/stage' as const;
export const METHOD_ATTACHMENT_CANCEL = 'attachment/cancel' as const;
export const METHOD_VIEW_CHANGED = 'view/changed' as const;
export const METHOD_VIEW_ACK = 'view/ack' as const;
export const METHOD_SCOPE_INVALIDATED = 'scope/invalidated' as const;

export const METHOD_SESSION_CREATE = 'session/create' as const;
export const METHOD_SESSION_RENAME = 'session/rename' as const;
export const METHOD_SESSION_SET_ARCHIVED = 'session/setArchived' as const;
export const METHOD_SESSION_SET_PINNED = 'session/setPinned' as const;
export const METHOD_SESSION_DELETE = 'session/delete' as const;
export const METHOD_SESSION_BATCH = 'session/batch' as const;
export const METHOD_SESSION_CREATE_TAB = 'session/createTab' as const;
export const METHOD_SESSION_NEW_CHILD = 'session/newChild' as const;
export const METHOD_NAVIGATION_MOVE_SESSION = 'navigation/moveSession' as const;
export const METHOD_NAVIGATION_MOVE_SECTION = 'navigation/moveSection' as const;
export const METHOD_SETTINGS_CHANGE = 'settings/change' as const;
export const METHOD_SCHEDULE_SAVE = 'schedule/save' as const;
export const METHOD_SCHEDULE_RUN = 'schedule/run' as const;
export const METHOD_AUTOMATION_CONFIGURE = 'automation/configure' as const;
export const METHOD_AUTOMATION_CANCEL = 'automation/cancel' as const;
export const METHOD_PROVIDER_INSTALL = 'provider/install' as const;
export const METHOD_PROVIDER_PROBE = 'provider/probe' as const;
export const METHOD_PROVIDER_AUTHENTICATE = 'provider/authenticate' as const;
export const METHOD_CATALOG_CREATE = 'catalog/create' as const;
export const METHOD_CATALOG_UPDATE = 'catalog/update' as const;
export const METHOD_CATALOG_DELETE = 'catalog/delete' as const;
export const METHOD_PROJECT_ADD = 'project/add' as const;
export const METHOD_PROJECT_REMOVE = 'project/remove' as const;
export const METHOD_PROJECT_ARCHIVE = 'project/archive' as const;
export const METHOD_PROJECT_ENABLE = 'project/enable' as const;
export const METHOD_PROJECT_STOP = 'project/stop' as const;
export const METHOD_AGENT_RENAME = 'agent/rename' as const;
export const METHOD_AGENT_DELETE = 'agent/delete' as const;
export const METHOD_AGENT_SELECT_SESSION_MODEL = 'agent/selectSessionModel' as const;

export const METHOD_AUTH_START = 'auth/start' as const;
export const METHOD_AUTH_CANCEL = 'auth/cancel' as const;
export const METHOD_AUTH_RETRY = 'auth/retry' as const;
export const METHOD_AUTH_SIGN_OUT = 'auth/signOut' as const;
export const METHOD_WORKSPACE_SELECT = 'workspace/select' as const;
export const METHOD_WORKSPACE_CREATE = 'workspace/create' as const;
export const METHOD_WORKSPACE_RECONNECT = 'workspace/reconnect' as const;
export const METHOD_PAIRING_START = 'pairing/start' as const;
export const METHOD_ADMISSION_DECIDE = 'admission/decide' as const;
export const METHOD_MACHINE_RESOLVE_CONFLICTS = 'machine/resolveConflicts' as const;
export const METHOD_LEDGER_AUDIT = 'ledger/audit' as const;
export const METHOD_LEDGER_COMPARE = 'ledger/compare' as const;

export const METHOD_SESSION_RETRY_SYNC = 'session/retrySync' as const;
export const METHOD_SESSION_EDIT_AND_RESEND = 'session/editAndResend' as const;
export const METHOD_SESSION_FORK = 'session/fork' as const;
export const METHOD_SESSION_GOAL = 'session/goal' as const;
export const METHOD_PROPOSAL_DECIDE = 'proposal/decide' as const;
export const METHOD_SESSION_MARK_READ = 'session/markRead' as const;
export const METHOD_SESSION_MARK_UNREAD = 'session/markUnread' as const;
export const METHOD_SESSION_ACKNOWLEDGE_FAILURE = 'session/acknowledgeFailure' as const;
export const METHOD_SESSION_SUGGEST_TITLE = 'session/suggestTitle' as const;
export const METHOD_SESSION_SET_TAB_CLOSED = 'session/setTabClosed' as const;
export const METHOD_SESSION_SET_COLLABORATION_STOPPED = 'session/setCollaborationStopped' as const;
export const METHOD_SESSION_SET_PARENT = 'session/setParent' as const;
export const METHOD_SESSION_SET_STATUS = 'session/setStatus' as const;
export const METHOD_SESSION_UNDO_STATUS = 'session/undoStatus' as const;
export const METHOD_SESSION_TERMINATE = 'session/terminate' as const;
export const METHOD_SESSION_UPSERT_TURN = 'session/upsertTurn' as const;

export const METHOD_DOC_OPEN = 'doc/open' as const;
export const METHOD_DOC_READ = 'doc/read' as const;
export const METHOD_DOC_EDIT = 'doc/edit' as const;
export const METHOD_DOC_CLOSE = 'doc/close' as const;
export const METHOD_PLUGIN_INVOKE = 'plugin/invoke' as const;
export const METHOD_MACHINE_PING = 'machine/ping' as const;
export const METHOD_MACHINE_SAMPLE = 'machine/sample' as const;
export const METHOD_MACHINE_RESTART = 'machine/restart' as const;
export const METHOD_MACHINE_UPGRADE = 'machine/upgrade' as const;
export const METHOD_SURFACE_UPDATE = 'surface/update' as const;
export const METHOD_PUSH_REGISTER = 'push/register' as const;
export const METHOD_PUSH_UNREGISTER = 'push/unregister' as const;
export const METHOD_SHARE_INTAKE = 'share/intake' as const;
export const METHOD_SHARE_PUBLISH = 'share/publish' as const;

export const CANONICAL_UI_REQUEST_METHODS: ReadonlySet<string> = new Set<string>([
  METHOD_WORKSPACE_ATTACH,
  METHOD_WORKSPACE_DETACH,
  METHOD_VIEW_WATCH,
  METHOD_VIEW_READ,
  METHOD_WATCH_CLOSE,
  METHOD_CALL_CANCEL,
  METHOD_INPUT_SUBMIT,
  METHOD_INPUT_RETRY,
  METHOD_INPUT_ABANDON,
  METHOD_QUEUE_MOVE,
  METHOD_QUEUE_EDIT,
  METHOD_QUEUE_PROMOTE,
  METHOD_QUEUE_WITHDRAW,
  METHOD_INTERACTION_RESPOND,
  METHOD_INTERACTION_HOLD,
  METHOD_DRAFT_SAVE,
  METHOD_DRAFT_CLEAR,
  METHOD_TURN_STOP,
  METHOD_ATTACHMENT_STAGE,
  METHOD_ATTACHMENT_CANCEL,
  METHOD_SESSION_CREATE,
  METHOD_SESSION_RENAME,
  METHOD_SESSION_SET_ARCHIVED,
  METHOD_SESSION_SET_PINNED,
  METHOD_SESSION_DELETE,
  METHOD_SESSION_BATCH,
  METHOD_SESSION_CREATE_TAB,
  METHOD_SESSION_NEW_CHILD,
  METHOD_NAVIGATION_MOVE_SESSION,
  METHOD_NAVIGATION_MOVE_SECTION,
  METHOD_SETTINGS_CHANGE,
  METHOD_SCHEDULE_SAVE,
  METHOD_SCHEDULE_RUN,
  METHOD_AUTOMATION_CONFIGURE,
  METHOD_AUTOMATION_CANCEL,
  METHOD_PROVIDER_INSTALL,
  METHOD_PROVIDER_PROBE,
  METHOD_PROVIDER_AUTHENTICATE,
  METHOD_CATALOG_CREATE,
  METHOD_CATALOG_UPDATE,
  METHOD_CATALOG_DELETE,
  METHOD_PROJECT_ADD,
  METHOD_PROJECT_REMOVE,
  METHOD_PROJECT_ARCHIVE,
  METHOD_PROJECT_ENABLE,
  METHOD_PROJECT_STOP,
  METHOD_AGENT_RENAME,
  METHOD_AGENT_DELETE,
  METHOD_AGENT_SELECT_SESSION_MODEL,
  METHOD_AUTH_START,
  METHOD_AUTH_CANCEL,
  METHOD_AUTH_RETRY,
  METHOD_AUTH_SIGN_OUT,
  METHOD_WORKSPACE_SELECT,
  METHOD_WORKSPACE_CREATE,
  METHOD_WORKSPACE_RECONNECT,
  METHOD_PAIRING_START,
  METHOD_ADMISSION_DECIDE,
  METHOD_MACHINE_RESOLVE_CONFLICTS,
  METHOD_LEDGER_AUDIT,
  METHOD_LEDGER_COMPARE,
  METHOD_SESSION_RETRY_SYNC,
  METHOD_SESSION_EDIT_AND_RESEND,
  METHOD_SESSION_FORK,
  METHOD_SESSION_GOAL,
  METHOD_PROPOSAL_DECIDE,
  METHOD_SESSION_MARK_READ,
  METHOD_SESSION_MARK_UNREAD,
  METHOD_SESSION_ACKNOWLEDGE_FAILURE,
  METHOD_SESSION_SUGGEST_TITLE,
  METHOD_SESSION_SET_TAB_CLOSED,
  METHOD_SESSION_SET_COLLABORATION_STOPPED,
  METHOD_SESSION_SET_PARENT,
  METHOD_SESSION_SET_STATUS,
  METHOD_SESSION_UNDO_STATUS,
  METHOD_SESSION_TERMINATE,
  METHOD_SESSION_UPSERT_TURN,
  METHOD_DOC_OPEN,
  METHOD_DOC_READ,
  METHOD_DOC_EDIT,
  METHOD_DOC_CLOSE,
  METHOD_PLUGIN_INVOKE,
  METHOD_MACHINE_PING,
  METHOD_MACHINE_SAMPLE,
  METHOD_MACHINE_RESTART,
  METHOD_MACHINE_UPGRADE,
  METHOD_SURFACE_UPDATE,
  METHOD_SHARE_PUBLISH,
]);

export const CANONICAL_UI_CLIENT_NOTIFICATIONS: ReadonlySet<string> = new Set<string>([
  METHOD_VIEW_ACK,
]);

export const CANONICAL_UI_SERVER_NOTIFICATIONS: ReadonlySet<string> = new Set<string>([
  METHOD_VIEW_CHANGED,
  METHOD_SCOPE_INVALIDATED,
]);

export const CANONICAL_UI_CONTROL_METHODS: ReadonlySet<string> = new Set<string>([
  METHOD_WORKSPACE_DETACH,
  METHOD_WATCH_CLOSE,
  METHOD_CALL_CANCEL,
  METHOD_TURN_STOP,
  METHOD_ATTACHMENT_CANCEL,
  METHOD_INPUT_ABANDON,
  METHOD_AUTOMATION_CANCEL,
  METHOD_AUTH_CANCEL,
  METHOD_AUTH_SIGN_OUT,
  METHOD_SESSION_TERMINATE,
  METHOD_DOC_CLOSE,
  METHOD_VIEW_ACK,
]);

export const MAX_CONTROL_MESSAGE_BYTES = 4096 as const;

export type ClientRole = 'desktop_host' | 'ui_client' | 'agent_runner';

export interface RunnerInvocationScope {
  workspaceId: string;
  sessionId: string;
  turnId?: string;
}

export interface InitializeParams {
  protocolVersion: number;
  role: ClientRole;
  token: string;
  clientInstanceId: string;
  invocationToken?: string;
  capabilities?: string[];
  clientName?: string;
  clientVersion?: string;
  resumeConnectionId?: string;
  lastAckId?: number;
}

export interface InitializeResult {
  protocolVersion: number;
  serverName: string;
  serverVersion: string;
  role: ClientRole;
  connectionEpoch: number;
  assignedConnectionId: string;
  serverInstanceId?: string;
  capabilities: string[];
  boundScope?: RunnerInvocationScope;
  resumed?: boolean;
  replayedFrames?: number;
}

export interface InitializedNotification {
  protocolVersion?: number;
  role?: ClientRole;
}

export const JSONRPC_VERSION = '2.0' as const;

export const JSONRPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  NOT_INITIALIZED: -32000,
  BUSY: -32001,
  FORBIDDEN: -32002,
  TIMEOUT: -32003,
  CONFLICT: -32004,
  UNAVAILABLE: -32005,
  UNAUTHORIZED: -32006,
  PAYLOAD_TOO_LARGE: -32007,
  NOT_FOUND: -32008,
  CANCELLED: -32009,
} as const;

/**
 * The utility process answers this itself when a window's connection to the app server is gone.
 * Unless the user signed out, a new connection follows, so the page waits for it. The app
 * server never sends this code.
 */
export const WINDOW_CONNECTION_LOST = -32050;

export type RequestId = number | string;
export type JsonRpcRequestId = RequestId;

export interface JsonRpcRequest<P = unknown> {
  jsonrpc: typeof JSONRPC_VERSION;
  id: RequestId;
  method: string;
  params?: P;
}

export interface JsonRpcNotification<P = unknown> {
  jsonrpc: typeof JSONRPC_VERSION;
  method: string;
  params?: P;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse<R = unknown> {
  jsonrpc: typeof JSONRPC_VERSION;
  id: RequestId;
  result?: R;
  error?: JsonRpcError;
}

export type JsonRpcFrame = JsonRpcRequest | JsonRpcResponse | JsonRpcNotification;

export const APP_SERVER_PORT_WINDOW_BYTES = 1024 * 1024;
export const APP_SERVER_PORT_REPLENISH_THRESHOLD = 256 * 1024;
export const APP_SERVER_PORT_MAX_CHUNK_BYTES = 64 * 1024;
export const APP_SERVER_PORT_MAX_QUEUE_BYTES = 4 * 1024 * 1024;
export const APP_SERVER_PORT_MAX_QUEUE_MESSAGES = 1024;

export const APP_SERVER_BRIDGE_ACQUIRE_CHANNEL = 'lody:acquire-bridge-port' as const;
export const APP_SERVER_BRIDGE_PORT_CHANNEL = 'lody:bridge-port' as const;
export const APP_SERVER_BRIDGE_REISSUE_CHANNEL = 'lody:bridge-port-reissue' as const;

export type BridgeBinaryOutboundKind = 'doc_local_update' | 'encrypted_attachment_chunk';
export type BridgeBinaryInboundKind =
  | 'doc_open_snapshot'
  | 'doc_remote_update'
  | 'encrypted_attachment_chunk';

/** In `workspaceIds`: every local workspace. They belong to this machine, so they open
 * without an account. */
export const LOCAL_WORKSPACES_SCOPE = 'lw_*';

export interface AppServerWindowScope {
  accountId: string;
  workspaceIds: readonly string[];
  accountEpoch: number;
  workspaceEpoch: number;
}

export type AppServerPortClientMessage =
  | {
      type: 'rpc-request';
      id: RequestId;
      method: string;
      params?: unknown;
      creditBytes?: number;
      creditEpoch?: number;
      control?: boolean;
    }
  | {
      type: 'rpc-notification';
      method: string;
      params?: unknown;
      creditBytes?: number;
      creditEpoch?: number;
      control?: boolean;
    }
  | {
      type: 'binary';
      kind: BridgeBinaryOutboundKind;
      header?: HybridFrameHeader;
      payload: Uint8Array;
      streamId?: number;
      creditBytes?: number;
      creditEpoch?: number;
    }
  | {
      type: 'credit';
      bytes: number;
      connectionEpoch?: number;
      totalConsumedBytes?: number;
    };

export type AppServerPortServerMessage =
  | {
      type: 'ready';
      connectionEpoch: number;
      accountEpoch: number;
      workspaceEpoch: number;
      creditBytes?: number;
      creditEpoch?: number;
    }
  | {
      type: 'rpc-response';
      id: RequestId;
      result?: unknown;
      error?: JsonRpcError;
      creditBytes?: number;
      creditEpoch?: number;
    }
  | {
      type: 'rpc-notification';
      method: string;
      params?: unknown;
      creditBytes?: number;
      creditEpoch?: number;
      control?: boolean;
    }
  | {
      type: 'binary';
      kind: BridgeBinaryInboundKind;
      header?: HybridFrameHeader;
      payload: Uint8Array;
      streamId: number;
      seqId: number;
      creditBytes?: number;
      creditEpoch?: number;
    }
  | {
      type: 'credit';
      bytes: number;
      connectionEpoch?: number;
      totalConsumedBytes?: number;
    }
  | {
      type: 'fence-updated';
      accountEpoch: number;
      workspaceEpoch: number;
      reason?: string;
      creditBytes?: number;
      creditEpoch?: number;
    }
  | {
      type: 'error';
      code: string;
      message: string;
      creditBytes?: number;
      creditEpoch?: number;
    };

/** Error thrown when a wire frame violates framing, header, or stream-reassembly bounds. */
export class WireProtocolError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WireProtocolError';
  }
}

const wireTextEncoder = new TextEncoder();
const wireTextDecoder = new TextDecoder('utf-8', { fatal: true });

/** Return true for `ack`, `ping`, `pong`, and `close` transport control frames. */
export function isControlWireFrameKind(kind: WireFrameKind): boolean {
  return kind === 'ack' || kind === 'ping' || kind === 'pong' || kind === 'close';
}

/** Reject empty, NUL-containing, or loopback TCP/HTTP/WebSocket endpoint strings. */
export function assertLocalPipeEndpoint(
  endpoint: string,
  createError: (message: string) => Error = (message) => new WireProtocolError(message)
): void {
  const trimmed = endpoint.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    throw createError(
      'App-server endpoint must be a non-empty unix:// or pipe:// URI without NUL bytes.'
    );
  }
  if (/^(?:https?|wss?|tcp):\/\//i.test(trimmed)) {
    throw createError(
      `Unsupported app-server endpoint "${trimmed}": loopback TCP/HTTP/WebSocket endpoints are forbidden; use unix:// or pipe://.`
    );
  }
  if (/(?:^|[:/])(127\.0\.0\.1|localhost|\[::1\])(?:[:/]|$)/i.test(trimmed)) {
    throw createError(
      `Unsupported app-server endpoint "${trimmed}": loopback host addresses are forbidden; use unix:// or pipe://.`
    );
  }
}

/** Extract the local UDS / Windows Named Pipe path from a `unix://`, `pipe://`, or bare path string. */
export function extractPipeIpcPath(endpoint: string): string {
  const trimmed = endpoint.trim();
  assertLocalPipeEndpoint(trimmed);
  if (trimmed.startsWith('unix://')) {
    const ipcPath = trimmed.slice('unix://'.length).trim();
    if (!ipcPath) {
      throw new WireProtocolError('App-server unix:// endpoint requires a non-empty socket path.');
    }
    return ipcPath;
  }
  if (trimmed.startsWith('pipe://')) {
    const rawPipe = trimmed.slice('pipe://'.length).trim();
    if (!rawPipe) {
      throw new WireProtocolError('App-server pipe:// endpoint requires a non-empty pipe name.');
    }
    if (rawPipe.startsWith('\\\\.\\pipe\\') || rawPipe.startsWith('//./pipe/')) {
      return rawPipe.replaceAll('/', '\\');
    }
    const stripped = rawPipe.replace(/^[/\\]+/, '');
    if (!stripped) {
      throw new WireProtocolError('App-server pipe:// endpoint requires a non-empty pipe name.');
    }
    return `\\\\.\\pipe\\${stripped}`;
  }
  if (trimmed.includes('://')) {
    throw new WireProtocolError(`Unsupported app-server endpoint scheme in "${trimmed}"`);
  }
  if (trimmed.startsWith('\\\\.\\pipe\\') || trimmed.startsWith('//./pipe/')) {
    return trimmed.replaceAll('/', '\\');
  }
  return trimmed;
}

/** Encode UTF-8 text into wire bytes without Node Buffer dependencies. */
export function encodeWireText(text: string): Uint8Array {
  return wireTextEncoder.encode(text);
}

/** Decode UTF-8 wire bytes strictly, throwing on invalid byte sequences. */
export function decodeWireText(bytes: Uint8Array): string {
  return wireTextDecoder.decode(bytes);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isValidCasBlobRef(value: unknown): value is CasBlobRef {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.path === 'string' &&
    value.path.length > 0 &&
    typeof value.sha256 === 'string' &&
    value.sha256.length > 0 &&
    isNonNegativeInt(value.byteLength)
  );
}

function isHybridHeaderEmpty(header?: HybridFrameHeader): boolean {
  if (!header) return true;
  return (
    header.correlationId === undefined &&
    header.streamKey === undefined &&
    header.workspaceId === undefined &&
    header.partIndex === undefined &&
    header.totalBytes === undefined &&
    header.chunkIndex === undefined &&
    header.priority === undefined &&
    header.creditBytes === undefined &&
    header.casRef === undefined &&
    header.compression === undefined &&
    header.closeReason === undefined
  );
}

function assertValidWireFlags(flags: number): void {
  if (
    !Number.isInteger(flags) ||
    flags < 0 ||
    flags > 0xff ||
    (flags & ~WIRE_FLAGS_KNOWN_MASK) !== 0
  ) {
    throw new WireProtocolError(`unknown wire frame flags: 0x${flags.toString(16)}`);
  }
}

function assertCasRefInvariant(
  flags: number,
  header: HybridFrameHeader | undefined,
  payloadLen: number
): void {
  if ((flags & WIRE_FLAG_CAS_REF) !== 0) {
    if (!header?.casRef || !isValidCasBlobRef(header.casRef) || payloadLen !== 0) {
      throw new WireProtocolError(
        'WIRE_FLAG_CAS_REF requires valid header.casRef and empty inline payload'
      );
    }
  }
}

/** Construct a P0 transport control frame (`ack`, `ping`, `pong`, or `close`). */
export function createControlWireFrame(
  kind: Extract<WireFrameKind, 'ack' | 'ping' | 'pong' | 'close'>,
  ackId = 0,
  header?: HybridFrameHeader
): WireFrame {
  let flags: number = WIRE_FLAG_FIN;
  if (kind === 'ack' || ackId > 0) {
    flags |= WIRE_FLAG_CREDIT_ACK;
  }
  return {
    kind,
    flags,
    seqId: 0,
    ackId: ackId >>> 0,
    streamId: 0,
    header,
    payload: new Uint8Array(0),
  };
}

/** Encode a single wire frame into an 18-byte big-endian header + optional JSON header + payload. */
export function encodeWireFrame(frame: WireFrame): Uint8Array {
  const kindTag = WIRE_FRAME_KIND_TAGS[frame.kind];
  if (kindTag === undefined) {
    throw new WireProtocolError(`unknown wire frame kind: ${String(frame.kind)}`);
  }
  assertValidWireFlags(frame.flags);
  if (
    isControlWireFrameKind(frame.kind) &&
    ((frame.flags & WIRE_FLAG_CONTINUATION) !== 0 || (frame.flags & WIRE_FLAG_FIN) === 0)
  ) {
    throw new WireProtocolError('control frames must set FIN and must not set CONTINUATION');
  }
  assertCasRefInvariant(frame.flags, frame.header, frame.payload.byteLength);
  if (frame.payload.byteLength > MAX_WIRE_FRAME_PAYLOAD_BYTES) {
    throw new WireProtocolError(
      `wire frame payload ${frame.payload.byteLength} exceeds 64 KiB ceiling (${MAX_WIRE_FRAME_PAYLOAD_BYTES})`
    );
  }
  if (!Number.isInteger(frame.seqId) || frame.seqId < 0 || frame.seqId > 0xffffffff) {
    throw new WireProtocolError(`invalid seqId: ${frame.seqId}`);
  }
  if (!Number.isInteger(frame.ackId) || frame.ackId < 0 || frame.ackId > 0xffffffff) {
    throw new WireProtocolError(`invalid ackId: ${frame.ackId}`);
  }
  if (!Number.isInteger(frame.streamId) || frame.streamId < 0 || frame.streamId > 0xffff) {
    throw new WireProtocolError(`invalid streamId: ${frame.streamId}`);
  }

  const headerBytes = isHybridHeaderEmpty(frame.header)
    ? new Uint8Array(0)
    : wireTextEncoder.encode(JSON.stringify(frame.header));
  if (headerBytes.byteLength > MAX_WIRE_FRAME_HEADER_BYTES) {
    throw new WireProtocolError(
      `wire frame header ${headerBytes.byteLength} exceeds ceiling (${MAX_WIRE_FRAME_HEADER_BYTES})`
    );
  }

  const totalBytes = WIRE_FRAME_HEADER_BYTES + headerBytes.byteLength + frame.payload.byteLength;
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, kindTag);
  view.setUint8(1, frame.flags & 0xff);
  view.setUint32(2, frame.seqId >>> 0, false);
  view.setUint32(6, frame.ackId >>> 0, false);
  view.setUint16(10, frame.streamId & 0xffff, false);
  view.setUint16(12, headerBytes.byteLength & 0xffff, false);
  view.setUint32(14, frame.payload.byteLength >>> 0, false);
  if (headerBytes.byteLength > 0) {
    out.set(headerBytes, WIRE_FRAME_HEADER_BYTES);
  }
  if (frame.payload.byteLength > 0) {
    out.set(frame.payload, WIRE_FRAME_HEADER_BYTES + headerBytes.byteLength);
  }
  return out;
}

/** Validate the optional JSON hybrid header object without requiring Zod JIT in CSP contexts. */
export function isValidHybridHeaderShape(value: unknown): value is HybridFrameHeader | undefined {
  if (value === undefined) return true;
  if (!isPlainRecord(value)) return false;
  if (value.correlationId !== undefined && typeof value.correlationId !== 'string') return false;
  if (value.streamKey !== undefined && typeof value.streamKey !== 'string') return false;
  if (value.workspaceId !== undefined && typeof value.workspaceId !== 'string') return false;
  if (value.partIndex !== undefined && !isNonNegativeInt(value.partIndex)) return false;
  if (value.totalBytes !== undefined && !isNonNegativeInt(value.totalBytes)) return false;
  if (value.chunkIndex !== undefined && !isNonNegativeInt(value.chunkIndex)) return false;
  if (
    value.priority !== undefined &&
    value.priority !== 'p0' &&
    value.priority !== 'p1' &&
    value.priority !== 'p2'
  ) {
    return false;
  }
  if (value.creditBytes !== undefined && !isNonNegativeInt(value.creditBytes)) return false;
  if (value.casRef !== undefined && !isValidCasBlobRef(value.casRef)) return false;
  if (value.compression !== undefined && typeof value.compression !== 'string') return false;
  if (value.closeReason !== undefined && typeof value.closeReason !== 'string') return false;
  return true;
}

/** Incrementally decode one 18-byte hybrid frame prefix from `raw`, returning `null` when incomplete. */
export function tryDecodeWireFramePrefix(raw: Uint8Array): DecodedWireFramePrefix | null {
  if (raw.byteLength < WIRE_FRAME_HEADER_BYTES) {
    return null;
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const kindTag = view.getUint8(0);
  const kind = WIRE_TAG_TO_FRAME_KIND[kindTag];
  if (!kind) {
    throw new WireProtocolError(`unknown wire frame kind tag: ${kindTag}`);
  }
  const flags = view.getUint8(1);
  if ((flags & ~WIRE_FLAGS_KNOWN_MASK) !== 0) {
    throw new WireProtocolError(`unknown wire frame flags: 0x${flags.toString(16)}`);
  }
  if (
    isControlWireFrameKind(kind) &&
    ((flags & WIRE_FLAG_CONTINUATION) !== 0 || (flags & WIRE_FLAG_FIN) === 0)
  ) {
    throw new WireProtocolError('control frame cannot be fragmented');
  }

  const seqId = view.getUint32(2, false);
  const ackId = view.getUint32(6, false);
  const streamId = view.getUint16(10, false);
  const headerLen = view.getUint16(12, false);
  const payloadLen = view.getUint32(14, false);

  if (headerLen > MAX_WIRE_FRAME_HEADER_BYTES) {
    throw new WireProtocolError(
      `wire frame header_len ${headerLen} exceeds limit ${MAX_WIRE_FRAME_HEADER_BYTES}`
    );
  }
  if (payloadLen > MAX_WIRE_FRAME_PAYLOAD_BYTES) {
    throw new WireProtocolError(
      `wire frame payload_len ${payloadLen} exceeds 64 KiB limit ${MAX_WIRE_FRAME_PAYLOAD_BYTES}`
    );
  }

  const totalLen = WIRE_FRAME_HEADER_BYTES + headerLen + payloadLen;
  if (raw.byteLength < totalLen) {
    return null;
  }

  let header: HybridFrameHeader | undefined;
  if (headerLen > 0) {
    const hdrSlice = raw.subarray(WIRE_FRAME_HEADER_BYTES, WIRE_FRAME_HEADER_BYTES + headerLen);
    let hdrJson: string;
    try {
      hdrJson = wireTextDecoder.decode(hdrSlice);
    } catch (error) {
      throw new WireProtocolError('Invalid UTF-8 wire frame header', { cause: error });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(hdrJson);
    } catch (error) {
      throw new WireProtocolError('Invalid JSON wire frame header', { cause: error });
    }
    if (!isValidHybridHeaderShape(parsed) || parsed === undefined) {
      throw new WireProtocolError(
        'wire frame JSON header must be a valid HybridFrameHeader object'
      );
    }
    header = parsed;
  }

  const payloadStart = WIRE_FRAME_HEADER_BYTES + headerLen;
  const payload = raw.slice(payloadStart, payloadStart + payloadLen);
  assertCasRefInvariant(flags, header, payload.byteLength);

  return {
    frame: { kind, flags, seqId, ackId, streamId, header, payload },
    consumed: totalLen,
  };
}

/** Decode exactly one complete wire frame, rejecting truncated or trailing bytes. */
export function decodeWireFrame(raw: Uint8Array): WireFrame {
  const decoded = tryDecodeWireFramePrefix(raw);
  if (!decoded) {
    throw new WireProtocolError(`wire frame truncated: got ${raw.byteLength} bytes`);
  }
  if (decoded.consumed !== raw.byteLength) {
    throw new WireProtocolError(
      `wire frame trailing bytes: consumed ${decoded.consumed} of ${raw.byteLength} bytes`
    );
  }
  return decoded.frame;
}

/** Split a logical payload up to 16 MiB into `<= 64 KiB` frames with FIN/CONTINUATION flags. */
export function splitIntoWireChunks(opts: {
  kind: WireFrameKind;
  baseFlags?: number;
  streamId: number;
  ackId: number;
  header?: HybridFrameHeader;
  payload: Uint8Array;
  nextSeq: () => number;
}): WireFrame[] {
  const baseFlags = opts.baseFlags ?? 0;
  assertValidWireFlags(baseFlags);
  if (opts.payload.byteLength > MAX_REASSEMBLED_MESSAGE_BYTES) {
    throw new WireProtocolError(
      `logical payload ${opts.payload.byteLength} exceeds max message size (${MAX_REASSEMBLED_MESSAGE_BYTES})`
    );
  }
  if (isControlWireFrameKind(opts.kind) && opts.payload.byteLength > MAX_WIRE_FRAME_PAYLOAD_BYTES) {
    throw new WireProtocolError('control frame cannot exceed single-frame limit');
  }

  const cleanBase = baseFlags & ~(WIRE_FLAG_FIN | WIRE_FLAG_CONTINUATION);
  if (opts.payload.byteLength <= MAX_WIRE_FRAME_PAYLOAD_BYTES) {
    const seqId = isControlWireFrameKind(opts.kind) ? 0 : opts.nextSeq();
    return [
      {
        kind: opts.kind,
        flags: cleanBase | WIRE_FLAG_FIN,
        seqId,
        ackId: opts.ackId,
        streamId: opts.streamId,
        header: opts.header,
        payload: opts.payload,
      },
    ];
  }

  if (opts.streamId === 0) {
    throw new WireProtocolError('multi-chunk wire message requires non-zero streamId');
  }

  const totalChunks = Math.ceil(opts.payload.byteLength / MAX_WIRE_FRAME_PAYLOAD_BYTES);
  const frames: WireFrame[] = [];
  for (let idx = 0; idx < totalChunks; idx += 1) {
    const start = idx * MAX_WIRE_FRAME_PAYLOAD_BYTES;
    const end = Math.min(start + MAX_WIRE_FRAME_PAYLOAD_BYTES, opts.payload.byteLength);
    let flags = cleanBase;
    if (idx > 0) {
      flags |= WIRE_FLAG_CONTINUATION;
    }
    if (idx + 1 === totalChunks) {
      flags |= WIRE_FLAG_FIN;
    }
    frames.push({
      kind: opts.kind,
      flags,
      seqId: opts.nextSeq(),
      ackId: opts.ackId,
      streamId: opts.streamId,
      header: idx === 0 ? opts.header : undefined,
      payload: opts.payload.subarray(start, end),
    });
  }
  return frames;
}

interface PartialStreamAssembly {
  kind: WireFrameKind;
  baseFlags: number;
  firstSeqId: number;
  header?: HybridFrameHeader;
  chunks: Uint8Array[];
  totalLen: number;
}

/**
 * Bounded per-connection reassembler merging `<= 64 KiB` multi-chunk streams
 * back into complete logical messages (`<= 16 MiB`, max 256 active streams).
 */
export class WireFrameReassembler {
  private readonly streams = new Map<number, PartialStreamAssembly>();
  private totalBufferedBytes = 0;

  get bufferedBytes(): number {
    return this.totalBufferedBytes;
  }

  get activeStreamCount(): number {
    return this.streams.size;
  }

  reset(): void {
    this.streams.clear();
    this.totalBufferedBytes = 0;
  }

  push(frame: WireFrame): ReassembledWireMessage | null {
    const isFin = (frame.flags & WIRE_FLAG_FIN) !== 0;
    const isCont = (frame.flags & WIRE_FLAG_CONTINUATION) !== 0;

    if (isControlWireFrameKind(frame.kind)) {
      if (!isFin || isCont) {
        throw new WireProtocolError('control frame must be single-frame FIN without CONTINUATION');
      }
      return {
        kind: frame.kind,
        flags: frame.flags,
        seqId: frame.seqId,
        ackId: frame.ackId,
        streamId: frame.streamId,
        header: frame.header,
        payload: frame.payload,
      };
    }

    if (isFin && !isCont) {
      if (frame.streamId !== 0 && this.streams.has(frame.streamId)) {
        throw new WireProtocolError(
          `stream_id ${frame.streamId} received single-frame FIN while fragmented assembly is active`
        );
      }
      return {
        kind: frame.kind,
        flags: frame.flags,
        seqId: frame.seqId,
        ackId: frame.ackId,
        streamId: frame.streamId,
        header: frame.header,
        payload: frame.payload,
      };
    }

    if (!isFin && !isCont) {
      if (frame.streamId === 0) {
        throw new WireProtocolError('fragmented message start must use non-zero streamId');
      }
      if (this.streams.has(frame.streamId)) {
        throw new WireProtocolError(`duplicate start frame for active streamId ${frame.streamId}`);
      }
      if (this.streams.size >= MAX_ACTIVE_REASSEMBLY_STREAMS) {
        throw new WireProtocolError('exceeded maximum concurrent reassembly streams');
      }
      const nextTotal = this.totalBufferedBytes + frame.payload.byteLength;
      if (nextTotal > MAX_REASSEMBLED_MESSAGE_BYTES) {
        throw new WireProtocolError('reassembled message exceeds 16 MiB cap');
      }
      this.totalBufferedBytes = nextTotal;
      this.streams.set(frame.streamId, {
        kind: frame.kind,
        baseFlags: frame.flags,
        firstSeqId: frame.seqId,
        header: frame.header,
        chunks: [frame.payload],
        totalLen: frame.payload.byteLength,
      });
      return null;
    }

    if (!isHybridHeaderEmpty(frame.header)) {
      throw new WireProtocolError('continuation chunk must not carry a non-empty JSON header');
    }
    const entry = this.streams.get(frame.streamId);
    if (!entry) {
      throw new WireProtocolError(`continuation chunk for unknown streamId ${frame.streamId}`);
    }
    if (entry.kind !== frame.kind) {
      throw new WireProtocolError('continuation chunk WireFrameKind mismatch');
    }
    const newStreamLen = entry.totalLen + frame.payload.byteLength;
    const nextTotal = this.totalBufferedBytes + frame.payload.byteLength;
    if (newStreamLen > MAX_REASSEMBLED_MESSAGE_BYTES || nextTotal > MAX_REASSEMBLED_MESSAGE_BYTES) {
      throw new WireProtocolError('reassembled message exceeds 16 MiB cap');
    }

    entry.chunks.push(frame.payload);
    entry.totalLen = newStreamLen;
    this.totalBufferedBytes = nextTotal;

    if (!isFin) {
      return null;
    }

    this.streams.delete(frame.streamId);
    this.totalBufferedBytes -= entry.totalLen;
    const merged = new Uint8Array(entry.totalLen);
    let offset = 0;
    for (const chunk of entry.chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      kind: entry.kind,
      flags: entry.baseFlags | WIRE_FLAG_FIN,
      seqId: Math.max(frame.seqId, entry.firstSeqId),
      ackId: frame.ackId,
      streamId: frame.streamId,
      header: entry.header,
      payload: merged,
    };
  }
}

/**
 * Incremental byte-stream frame decoder handling arbitrary UDS/Named Pipe chunk
 * splitting and coalescing without O(N^2) copying.
 */
export class WireFrameStreamDecoder {
  private buffer = new Uint8Array(0);
  private readOffset = 0;
  private writeOffset = 0;

  get bufferedBytes(): number {
    return this.writeOffset - this.readOffset;
  }

  reset(): void {
    this.buffer = new Uint8Array(0);
    this.readOffset = 0;
    this.writeOffset = 0;
  }

  pushChunk(chunk: Uint8Array): WireFrame[] {
    if (chunk.byteLength > 0) {
      this.append(chunk);
    }
    const frames: WireFrame[] = [];
    while (this.writeOffset > this.readOffset) {
      const view = this.buffer.subarray(this.readOffset, this.writeOffset);
      const decoded = tryDecodeWireFramePrefix(view);
      if (!decoded) {
        if (view.byteLength > MAX_WIRE_STREAM_READ_BUFFER_BYTES) {
          throw new WireProtocolError(
            `wire read buffer ${view.byteLength} exceeds single-frame ceiling (${MAX_WIRE_STREAM_READ_BUFFER_BYTES})`
          );
        }
        break;
      }
      this.readOffset += decoded.consumed;
      frames.push(decoded.frame);
    }
    this.compactIfNeeded();
    return frames;
  }

  private append(chunk: Uint8Array): void {
    const unread = this.writeOffset - this.readOffset;
    if (this.buffer.byteLength - this.writeOffset >= chunk.byteLength) {
      this.buffer.set(chunk, this.writeOffset);
      this.writeOffset += chunk.byteLength;
      return;
    }
    if (this.buffer.byteLength - unread >= chunk.byteLength) {
      if (unread > 0) {
        this.buffer.copyWithin(0, this.readOffset, this.writeOffset);
      }
      this.readOffset = 0;
      this.writeOffset = unread;
      this.buffer.set(chunk, this.writeOffset);
      this.writeOffset += chunk.byteLength;
      return;
    }
    const required = unread + chunk.byteLength;
    let nextCap = Math.max(256, this.buffer.byteLength * 2);
    while (nextCap < required) {
      nextCap *= 2;
    }
    const next = new Uint8Array(nextCap);
    if (unread > 0) {
      next.set(this.buffer.subarray(this.readOffset, this.writeOffset), 0);
    }
    next.set(chunk, unread);
    this.buffer = next;
    this.readOffset = 0;
    this.writeOffset = required;
  }

  private compactIfNeeded(): void {
    if (this.readOffset === this.writeOffset) {
      this.readOffset = 0;
      this.writeOffset = 0;
      return;
    }
    if (this.readOffset >= 64 * 1024) {
      const unread = this.writeOffset - this.readOffset;
      this.buffer.copyWithin(0, this.readOffset, this.writeOffset);
      this.readOffset = 0;
      this.writeOffset = unread;
    }
  }
}

/**
 * Combined incremental byte-stream decoder and multi-chunk reassembler
 * producing complete logical `ReassembledWireMessage` values.
 */
export class WireMessageStreamDecoder {
  private readonly frameDecoder = new WireFrameStreamDecoder();
  private readonly reassembler = new WireFrameReassembler();

  get bufferedStreamBytes(): number {
    return this.frameDecoder.bufferedBytes;
  }

  get reassemblyBufferedBytes(): number {
    return this.reassembler.bufferedBytes;
  }

  get activeStreamCount(): number {
    return this.reassembler.activeStreamCount;
  }

  reset(): void {
    this.frameDecoder.reset();
    this.reassembler.reset();
  }

  pushChunk(chunk: Uint8Array): ReassembledWireMessage[] {
    const messages: ReassembledWireMessage[] = [];
    for (const frame of this.frameDecoder.pushChunk(chunk)) {
      const assembled = this.reassembler.push(frame);
      if (assembled) {
        messages.push(assembled);
      }
    }
    return messages;
  }
}

function estimateWireFrameBytes(frame: WireFrame): number {
  const headerEstimate = isHybridHeaderEmpty(frame.header)
    ? 0
    : wireTextEncoder.encode(JSON.stringify(frame.header)).byteLength;
  return WIRE_FRAME_HEADER_BYTES + headerEstimate + frame.payload.byteLength;
}

interface ReplayEntry {
  seqId: number;
  bytes: number;
  frame: WireFrame;
}

/**
 * Tracks monotonic `seqId`/`streamId` allocation, inbound `ackId` watermark,
 * peer acknowledgement progress, and bounded `seq/ack` replay history.
 */
export class WireSeqAckWindow {
  private nextSeqIdValue: number;
  private nextStreamIdValue: number;
  private lastReceivedSeqIdValue: number;
  private lastSentAckIdValue: number;
  private peerAckIdValue: number;
  private framesSinceLastAckValue = 0;
  private readonly autoAckThreshold: number;
  private readonly maxReplayBytes: number;
  private readonly maxReplayFrames: number;
  private readonly replayEntries: ReplayEntry[] = [];
  private replayBytesTotal = 0;

  constructor(
    options: {
      initialSeqId?: number;
      initialStreamId?: number;
      initialLastReceivedSeqId?: number;
      initialLastSentAckId?: number;
      initialPeerAckId?: number;
      autoAckThreshold?: number;
      maxReplayBytes?: number;
      maxReplayFrames?: number;
    } = {}
  ) {
    this.nextSeqIdValue = options.initialSeqId ?? 1;
    this.nextStreamIdValue = options.initialStreamId ?? 1;
    this.lastReceivedSeqIdValue = options.initialLastReceivedSeqId ?? 0;
    this.lastSentAckIdValue = options.initialLastSentAckId ?? 0;
    this.peerAckIdValue = options.initialPeerAckId ?? 0;
    this.autoAckThreshold = options.autoAckThreshold ?? 16;
    this.maxReplayBytes = options.maxReplayBytes ?? OUTBOUND_BYTE_BUDGET_BYTES;
    this.maxReplayFrames = options.maxReplayFrames ?? OUTBOUND_MESSAGE_BUDGET;
  }

  get lastReceivedSeqId(): number {
    return this.lastReceivedSeqIdValue;
  }

  get lastSentAckId(): number {
    return this.lastSentAckIdValue;
  }

  get peerAckId(): number {
    return this.peerAckIdValue;
  }

  get framesSinceLastAck(): number {
    return this.framesSinceLastAckValue;
  }

  get replayBufferedCount(): number {
    return this.replayEntries.length;
  }

  get replayBufferedBytes(): number {
    return this.replayBytesTotal;
  }

  allocateSeqId(): number {
    const current = this.nextSeqIdValue;
    this.nextSeqIdValue = this.nextSeqIdValue >= 0xffffffff ? 1 : this.nextSeqIdValue + 1;
    return current;
  }

  allocateStreamId(): number {
    const current = this.nextStreamIdValue;
    this.nextStreamIdValue = this.nextStreamIdValue >= 0xffff ? 1 : this.nextStreamIdValue + 1;
    return current;
  }

  recordOutgoing(frame: WireFrame): void {
    if (frame.seqId <= 0 || isControlWireFrameKind(frame.kind)) {
      return;
    }
    const bytes = estimateWireFrameBytes(frame);
    if (bytes > this.maxReplayBytes) {
      return;
    }
    this.replayEntries.push({ seqId: frame.seqId, bytes, frame });
    this.replayBytesTotal += bytes;
    this.trimReplayWindow();
  }

  recordIncoming(seqId: number, ackId: number): { advancedSeq: boolean; ackedFrames: number } {
    let advancedSeq = false;
    if (seqId > this.lastReceivedSeqIdValue) {
      this.lastReceivedSeqIdValue = seqId;
      this.framesSinceLastAckValue += 1;
      advancedSeq = true;
    }
    let ackedFrames = 0;
    if (ackId > this.peerAckIdValue) {
      this.peerAckIdValue = ackId;
      ackedFrames = this.pruneAckedFrames(ackId);
    }
    return { advancedSeq, ackedFrames };
  }

  markAckSent(ackId: number = this.lastReceivedSeqIdValue): number {
    if (ackId > this.lastSentAckIdValue) {
      this.lastSentAckIdValue = ackId;
    }
    this.framesSinceLastAckValue = 0;
    return this.lastSentAckIdValue;
  }

  shouldSendAck(): boolean {
    return (
      this.framesSinceLastAckValue >= this.autoAckThreshold &&
      this.lastReceivedSeqIdValue > this.lastSentAckIdValue
    );
  }

  framesAfter(lastAckId: number): WireFrame[] {
    return this.replayEntries
      .filter((entry) => entry.seqId > lastAckId)
      .map((entry) => entry.frame);
  }

  private pruneAckedFrames(ackId: number): number {
    let removed = 0;
    while (this.replayEntries.length > 0 && this.replayEntries[0]!.seqId <= ackId) {
      const shifted = this.replayEntries.shift()!;
      this.replayBytesTotal -= shifted.bytes;
      removed += 1;
    }
    return removed;
  }

  private trimReplayWindow(): void {
    while (
      this.replayEntries.length > this.maxReplayFrames ||
      this.replayBytesTotal > this.maxReplayBytes
    ) {
      const shifted = this.replayEntries.shift();
      if (!shifted) break;
      this.replayBytesTotal -= shifted.bytes;
    }
  }
}

/** Validate JSON-RPC 2.0 request id (non-empty string or integer number). */
export function isValidRequestId(value: unknown): value is RequestId {
  return (
    (typeof value === 'string' && value.length > 0) ||
    (typeof value === 'number' && Number.isInteger(value))
  );
}

function toUint8ArrayView(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function parseOptionalCreditMeta(raw: Record<string, unknown>): {
  ok: boolean;
  creditBytes?: number;
  creditEpoch?: number;
} {
  let creditBytes: number | undefined;
  if (raw.creditBytes !== undefined) {
    if (
      typeof raw.creditBytes !== 'number' ||
      !Number.isInteger(raw.creditBytes) ||
      raw.creditBytes <= 0 ||
      raw.creditBytes > MAX_REASSEMBLED_MESSAGE_BYTES
    ) {
      return { ok: false };
    }
    creditBytes = raw.creditBytes;
  }
  let creditEpoch: number | undefined;
  if (raw.creditEpoch !== undefined) {
    if (!isNonNegativeInt(raw.creditEpoch)) {
      return { ok: false };
    }
    creditEpoch = raw.creditEpoch;
  }
  return { ok: true, creditBytes, creditEpoch };
}

/**
 * Validate an untrusted message arriving from a Renderer `MessagePortMain`.
 * Fails closed (`null`) on empty frames, unknown shapes, or invalid fields.
 */
export function parsePortClientMessage(raw: unknown): AppServerPortClientMessage | null {
  if (!isPlainRecord(raw) || typeof raw.type !== 'string') {
    return null;
  }
  if (raw.type === 'credit') {
    if (
      typeof raw.bytes !== 'number' ||
      !Number.isInteger(raw.bytes) ||
      raw.bytes <= 0 ||
      raw.bytes > APP_SERVER_PORT_WINDOW_BYTES * 4
    ) {
      return null;
    }
    if (raw.connectionEpoch !== undefined && !isNonNegativeInt(raw.connectionEpoch)) {
      return null;
    }
    if (raw.totalConsumedBytes !== undefined && !isNonNegativeInt(raw.totalConsumedBytes)) {
      return null;
    }
    return {
      type: 'credit',
      bytes: raw.bytes,
      ...(raw.connectionEpoch !== undefined ? { connectionEpoch: raw.connectionEpoch } : {}),
      ...(raw.totalConsumedBytes !== undefined
        ? { totalConsumedBytes: raw.totalConsumedBytes }
        : {}),
    };
  }

  const creditMeta = parseOptionalCreditMeta(raw);
  if (!creditMeta.ok) return null;
  const metaFields = {
    ...(creditMeta.creditBytes !== undefined ? { creditBytes: creditMeta.creditBytes } : {}),
    ...(creditMeta.creditEpoch !== undefined ? { creditEpoch: creditMeta.creditEpoch } : {}),
  };

  switch (raw.type) {
    case 'rpc-request': {
      if (
        !isValidRequestId(raw.id) ||
        typeof raw.method !== 'string' ||
        raw.method.trim().length === 0
      ) {
        return null;
      }
      if (raw.control !== undefined && typeof raw.control !== 'boolean') {
        return null;
      }
      return {
        type: 'rpc-request',
        id: raw.id,
        method: raw.method,
        ...(raw.params !== undefined ? { params: raw.params } : {}),
        ...(raw.control !== undefined ? { control: raw.control } : {}),
        ...metaFields,
      };
    }
    case 'rpc-notification': {
      if (typeof raw.method !== 'string' || raw.method.trim().length === 0) {
        return null;
      }
      if (raw.control !== undefined && typeof raw.control !== 'boolean') {
        return null;
      }
      return {
        type: 'rpc-notification',
        method: raw.method,
        ...(raw.params !== undefined ? { params: raw.params } : {}),
        ...(raw.control !== undefined ? { control: raw.control } : {}),
        ...metaFields,
      };
    }
    case 'binary': {
      if (raw.kind !== 'doc_local_update' && raw.kind !== 'encrypted_attachment_chunk') {
        return null;
      }
      if (!isValidHybridHeaderShape(raw.header)) {
        return null;
      }
      if (
        raw.streamId !== undefined &&
        (typeof raw.streamId !== 'number' ||
          !Number.isInteger(raw.streamId) ||
          raw.streamId < 0 ||
          raw.streamId > 0xffff)
      ) {
        return null;
      }
      const payload = toUint8ArrayView(raw.payload);
      if (!payload || payload.byteLength > MAX_REASSEMBLED_MESSAGE_BYTES) {
        return null;
      }
      return {
        type: 'binary',
        kind: raw.kind,
        ...(raw.header !== undefined ? { header: raw.header } : {}),
        payload,
        ...(raw.streamId !== undefined ? { streamId: raw.streamId } : {}),
        ...metaFields,
      };
    }
    default:
      return null;
  }
}

/** Validate an untrusted server message arriving on the Renderer `MessagePort`. */
export function parsePortServerMessage(raw: unknown): AppServerPortServerMessage | null {
  if (!isPlainRecord(raw) || typeof raw.type !== 'string') {
    return null;
  }
  if (raw.type === 'credit') {
    if (typeof raw.bytes !== 'number' || !Number.isInteger(raw.bytes) || raw.bytes <= 0) {
      return null;
    }
    if (raw.connectionEpoch !== undefined && !isNonNegativeInt(raw.connectionEpoch)) {
      return null;
    }
    if (raw.totalConsumedBytes !== undefined && !isNonNegativeInt(raw.totalConsumedBytes)) {
      return null;
    }
    return {
      type: 'credit',
      bytes: raw.bytes,
      ...(raw.connectionEpoch !== undefined ? { connectionEpoch: raw.connectionEpoch } : {}),
      ...(raw.totalConsumedBytes !== undefined
        ? { totalConsumedBytes: raw.totalConsumedBytes }
        : {}),
    };
  }

  const creditMeta = parseOptionalCreditMeta(raw);
  if (!creditMeta.ok) return null;
  const metaFields = {
    ...(creditMeta.creditBytes !== undefined ? { creditBytes: creditMeta.creditBytes } : {}),
    ...(creditMeta.creditEpoch !== undefined ? { creditEpoch: creditMeta.creditEpoch } : {}),
  };

  switch (raw.type) {
    case 'ready': {
      if (
        typeof raw.connectionEpoch !== 'number' ||
        typeof raw.accountEpoch !== 'number' ||
        typeof raw.workspaceEpoch !== 'number'
      ) {
        return null;
      }
      return {
        type: 'ready',
        connectionEpoch: raw.connectionEpoch,
        accountEpoch: raw.accountEpoch,
        workspaceEpoch: raw.workspaceEpoch,
        ...metaFields,
      };
    }
    case 'rpc-response': {
      if (!isValidRequestId(raw.id)) {
        return null;
      }
      if (raw.error !== undefined) {
        if (
          !isPlainRecord(raw.error) ||
          typeof raw.error.code !== 'number' ||
          typeof raw.error.message !== 'string'
        ) {
          return null;
        }
      }
      return {
        type: 'rpc-response',
        id: raw.id,
        ...(raw.result !== undefined ? { result: raw.result } : {}),
        ...(raw.error !== undefined ? { error: raw.error as unknown as JsonRpcError } : {}),
        ...metaFields,
      };
    }
    case 'rpc-notification': {
      if (typeof raw.method !== 'string' || raw.method.length === 0) {
        return null;
      }
      if (raw.control !== undefined && typeof raw.control !== 'boolean') {
        return null;
      }
      return {
        type: 'rpc-notification',
        method: raw.method,
        ...(raw.params !== undefined ? { params: raw.params } : {}),
        ...(raw.control !== undefined ? { control: raw.control } : {}),
        ...metaFields,
      };
    }
    case 'binary': {
      if (
        raw.kind !== 'doc_open_snapshot' &&
        raw.kind !== 'doc_remote_update' &&
        raw.kind !== 'encrypted_attachment_chunk'
      ) {
        return null;
      }
      if (
        typeof raw.streamId !== 'number' ||
        typeof raw.seqId !== 'number' ||
        !isValidHybridHeaderShape(raw.header)
      ) {
        return null;
      }
      const payload = toUint8ArrayView(raw.payload);
      if (!payload) {
        return null;
      }
      return {
        type: 'binary',
        kind: raw.kind,
        ...(raw.header !== undefined ? { header: raw.header } : {}),
        payload,
        streamId: raw.streamId,
        seqId: raw.seqId,
        ...metaFields,
      };
    }
    case 'fence-updated': {
      if (typeof raw.accountEpoch !== 'number' || typeof raw.workspaceEpoch !== 'number') {
        return null;
      }
      return {
        type: 'fence-updated',
        accountEpoch: raw.accountEpoch,
        workspaceEpoch: raw.workspaceEpoch,
        ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
        ...metaFields,
      };
    }
    case 'error': {
      if (typeof raw.code !== 'string' || typeof raw.message !== 'string') {
        return null;
      }
      return { type: 'error', code: raw.code, message: raw.message, ...metaFields };
    }
    default:
      return null;
  }
}

const MAX_ESTIMATE_DEPTH = 64;
const LAZY_CYCLE_SET_DEPTH = 8;

function estimateJsonStringBytes(value: string, cap: number): number {
  let total = 2;
  for (let i = 0; i < value.length && total < cap; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      if (
        code === 0x22 ||
        code === 0x5c ||
        code === 0x08 ||
        code === 0x09 ||
        code === 0x0a ||
        code === 0x0c ||
        code === 0x0d
      ) {
        total += 2;
      } else if (code < 0x20) {
        total += 6;
      } else {
        total += 1;
      }
    } else if (code < 0x800) {
      total += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          total += 4;
          i += 1;
        } else {
          total += 6;
        }
      } else {
        total += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      total += 6;
    } else {
      total += 3;
    }
  }
  return total;
}

function estimateJsonNumberBytes(value: number): number {
  if (!Number.isFinite(value)) return 4;
  if (value === 0) return 1;
  if (Number.isSafeInteger(value)) {
    let n = value < 0 ? -value : value;
    let digits = value < 0 ? 1 : 0;
    while (n >= 10) {
      n = Math.floor(n / 10);
      digits += 1;
    }
    return digits + 1;
  }
  // Conservative non-allocating upper bound for shortest IEEE-754 decimal output.
  return value < 0 ? 25 : 24;
}

function estimateJsonValueBytes(
  value: unknown,
  cap: number,
  depth: number,
  seen: Set<object> | null,
  strictJson: boolean
): number {
  if (cap <= 0 && !strictJson) return 0;
  if (value === null) return 4;
  switch (typeof value) {
    case 'string':
      return cap <= 0 ? 0 : estimateJsonStringBytes(value, cap);
    case 'number':
      return estimateJsonNumberBytes(value);
    case 'boolean':
      return value ? 4 : 5;
    case 'undefined':
    case 'function':
    case 'symbol':
      return 0;
    case 'bigint':
      if (strictJson) {
        throw new TypeError('Do not know how to serialize a BigInt');
      }
      return 24;
    case 'object':
      break;
  }

  if (value instanceof Uint8Array) return value.byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (value instanceof Date) return 26;

  if (depth >= MAX_ESTIMATE_DEPTH) return 2;

  let activeSeen = seen;
  let addedToSeen = false;
  if (strictJson || activeSeen !== null || depth >= LAZY_CYCLE_SET_DEPTH) {
    if (activeSeen === null) activeSeen = new Set<object>();
    if (activeSeen.has(value)) {
      if (strictJson) {
        throw new TypeError('Converting circular structure to JSON');
      }
      return 4;
    }
    activeSeen.add(value);
    addedToSeen = true;
  }

  try {
    if (Array.isArray(value)) {
      let total = 2;
      for (let i = 0; i < value.length && (strictJson || total < cap); i += 1) {
        if (i > 0) total += 1;
        const item = value[i];
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
          total += 4;
        } else {
          total += estimateJsonValueBytes(item, cap - total, depth + 1, activeSeen, strictJson);
        }
      }
      return total;
    }

    let total = 2;
    let first = true;
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
      const prop = record[key];
      if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue;
      if (!first) total += 1;
      first = false;
      total += (cap - total > 0 ? estimateJsonStringBytes(key, cap - total) : 0) + 1;
      if (!strictJson && total >= cap) break;
      total += estimateJsonValueBytes(prop, cap - total, depth + 1, activeSeen, strictJson);
      if (!strictJson && total >= cap) break;
    }
    return total;
  } finally {
    if (addedToSeen) activeSeen!.delete(value);
  }
}

export interface EstimateJsonWireBytesOptions {
  /** Reject `bigint` and circular object references with `TypeError`, matching `JSON.stringify`. */
  readonly strictJson?: boolean;
}

/**
 * Estimate the UTF-8 JSON wire size of `value` without calling `JSON.stringify` or
 * `TextEncoder.encode`. Exact for strings, safe integers, booleans, null, arrays,
 * and plain objects; conservative for non-integer floats; counts raw `byteLength` for
 * `Uint8Array`/`ArrayBuffer`/views; stops early at `maxBytes` and guards cycles/depth.
 * When `options.strictJson` is `true`, throws `TypeError` on `bigint` or circular objects.
 */
export function estimateJsonWireBytes(
  value: unknown,
  maxBytes: number = MAX_REASSEMBLED_MESSAGE_BYTES,
  options?: EstimateJsonWireBytesOptions
): number {
  const cap =
    Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.trunc(maxBytes)
      : MAX_REASSEMBLED_MESSAGE_BYTES;
  const strictJson = options?.strictJson === true;
  const estimated = estimateJsonValueBytes(value, cap, 0, null, strictJson);
  return estimated > cap ? cap : estimated;
}

/** Measure exact or estimated byte-credit cost of a `MessagePort` message without serialization. */
export function measurePortMessageBytes(
  msg: AppServerPortClientMessage | AppServerPortServerMessage
): number {
  if (msg.type === 'credit') {
    return 0;
  }
  if (typeof msg.creditBytes === 'number' && msg.creditBytes > 0) {
    return msg.creditBytes;
  }
  if (msg.type === 'binary') {
    return Math.max(1, msg.payload.byteLength);
  }
  return Math.max(1, estimateJsonWireBytes(msg));
}

/** Estimate byte-credit cost of a server-to-renderer `MessagePort` payload. */
export function estimatePortServerMessageBytes(msg: AppServerPortServerMessage): number {
  return measurePortMessageBytes(msg);
}

export interface CreditAckPayload {
  readonly connectionEpoch: number;
  readonly totalConsumedBytes: number;
  readonly bytes: number;
}

export interface CreditChannelOptions {
  readonly connectionEpoch?: number;
  readonly windowBytes?: number;
  readonly replenishThreshold?: number;
  readonly maxQueueBytes?: number;
  readonly maxQueueMessages?: number;
}

export type CreditSendOutcome =
  | { readonly status: 'sent'; readonly chargeBytes: number; readonly connectionEpoch: number }
  | { readonly status: 'queued'; readonly chargeBytes: number; readonly connectionEpoch: number }
  | { readonly status: 'overflow'; readonly chargeBytes: number; readonly connectionEpoch: number }
  | { readonly status: 'closed'; readonly chargeBytes: 0; readonly connectionEpoch: number };

interface QueuedCreditEntry<T> {
  readonly id?: string;
  readonly item: T;
  readonly chargeBytes: number;
  readonly rawBytes: number;
}

/**
 * Single deep-module byte-credit flow-control ledger for one direction of one
 * `MessagePort` in a specific `connectionEpoch`. Maintains `available + inFlight == windowBytes`,
 * idempotent `(connectionEpoch, totalConsumedBytes)` ACKs, and a bounded per-window queue.
 */
export class CreditChannel<TQueued = unknown> {
  readonly windowBytes: number;
  readonly replenishThreshold: number;
  readonly maxQueueBytes: number;
  readonly maxQueueMessages: number;

  private connectionEpochValue: number;
  private availableBytes: number;
  private inFlightBytes = 0;
  private ackedConsumedBytes = 0;
  private consumedBytes = 0;
  private lastSentAckBytes = 0;
  private queuedBytesValue = 0;
  private closedValue = false;
  private readonly queue: Array<QueuedCreditEntry<TQueued>> = [];

  constructor(options: CreditChannelOptions = {}) {
    this.windowBytes = options.windowBytes ?? APP_SERVER_PORT_WINDOW_BYTES;
    this.replenishThreshold = options.replenishThreshold ?? APP_SERVER_PORT_REPLENISH_THRESHOLD;
    this.maxQueueBytes = options.maxQueueBytes ?? APP_SERVER_PORT_MAX_QUEUE_BYTES;
    this.maxQueueMessages = options.maxQueueMessages ?? APP_SERVER_PORT_MAX_QUEUE_MESSAGES;
    this.connectionEpochValue = options.connectionEpoch ?? 0;
    this.availableBytes = this.windowBytes;
  }

  get connectionEpoch(): number {
    return this.connectionEpochValue;
  }

  get available(): number {
    return this.availableBytes;
  }

  get inFlight(): number {
    return this.inFlightBytes;
  }

  get queuedBytes(): number {
    return this.queuedBytesValue;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  get totalConsumed(): number {
    return this.consumedBytes;
  }

  get ackedTotal(): number {
    return this.ackedConsumedBytes;
  }

  get hasPendingAck(): boolean {
    return !this.closedValue && this.consumedBytes > this.lastSentAckBytes;
  }

  get isClosed(): boolean {
    return this.closedValue;
  }

  /** Reset ledger and queue for a fresh connection epoch. */
  resetEpoch(nextEpoch: number): void {
    this.connectionEpochValue = nextEpoch;
    this.availableBytes = this.windowBytes;
    this.inFlightBytes = 0;
    this.ackedConsumedBytes = 0;
    this.consumedBytes = 0;
    this.lastSentAckBytes = 0;
    this.queuedBytesValue = 0;
    this.queue.length = 0;
  }

  /**
   * Bind an initial non-zero `connectionEpoch` reported by `ready` without dropping
   * credits already in-flight from epoch 0; resets cleanly on real epoch changes.
   */
  adoptEpoch(nextEpoch: number): void {
    if (nextEpoch === this.connectionEpochValue) return;
    if (this.connectionEpochValue === 0 && nextEpoch > 0) {
      this.connectionEpochValue = nextEpoch;
      return;
    }
    this.resetEpoch(nextEpoch);
  }

  /** Clamp a single logical message cost into `[1, windowBytes]` so `available + inFlight == windowBytes`. */
  normalizeCharge(rawBytes: number): number {
    if (!Number.isFinite(rawBytes) || rawBytes <= 1) return 1;
    return Math.min(this.windowBytes, Math.trunc(rawBytes));
  }

  /**
   * Attempt to charge and send immediately, or queue in this port's independent
   * bounded queue if credit is exhausted. Clears queue and reports `overflow` on cap breach.
   */
  trySendOrEnqueue(item: TQueued, rawBytes: number, id?: string): CreditSendOutcome {
    if (this.closedValue) {
      return { status: 'closed', chargeBytes: 0, connectionEpoch: this.connectionEpochValue };
    }
    const chargeBytes = this.normalizeCharge(rawBytes);
    if (this.queue.length === 0 && this.availableBytes >= chargeBytes) {
      this.availableBytes -= chargeBytes;
      this.inFlightBytes += chargeBytes;
      return { status: 'sent', chargeBytes, connectionEpoch: this.connectionEpochValue };
    }
    const normalizedRaw = Math.max(1, Math.trunc(rawBytes));
    // One message larger than the whole budget still has to get through once it is next.
    if (
      this.queue.length > 0 &&
      (this.queue.length >= this.maxQueueMessages ||
        this.queuedBytesValue + normalizedRaw > this.maxQueueBytes)
    ) {
      this.queue.length = 0;
      this.queuedBytesValue = 0;
      return { status: 'overflow', chargeBytes, connectionEpoch: this.connectionEpochValue };
    }
    this.queue.push({ id, item, chargeBytes, rawBytes: normalizedRaw });
    this.queuedBytesValue += normalizedRaw;
    return { status: 'queued', chargeBytes, connectionEpoch: this.connectionEpochValue };
  }

  /** Withdraw queued outbound items matching `id` before they are sent (e.g., RPC timeout). */
  removeQueuedById(id: string): boolean {
    let removed = false;
    for (let idx = this.queue.length - 1; idx >= 0; idx -= 1) {
      if (this.queue[idx]!.id === id) {
        const [entry] = this.queue.splice(idx, 1);
        this.queuedBytesValue -= entry!.rawBytes;
        removed = true;
      }
    }
    return removed;
  }

  /**
   * Apply an idempotent credit ACK keyed by `(connectionEpoch, totalConsumedBytes)`
   * and drain queued items up to available credit.
   */
  applyAck(ack: {
    connectionEpoch?: number;
    totalConsumedBytes?: number;
    bytes: number;
  }): Array<{ item: TQueued; chargeBytes: number; connectionEpoch: number }> {
    if (this.closedValue) return [];
    if (
      ack.connectionEpoch !== undefined &&
      this.connectionEpochValue !== 0 &&
      ack.connectionEpoch !== 0 &&
      ack.connectionEpoch !== this.connectionEpochValue
    ) {
      return [];
    }

    let newlyAcked = 0;
    if (ack.totalConsumedBytes !== undefined) {
      if (ack.totalConsumedBytes <= this.ackedConsumedBytes) {
        return [];
      }
      newlyAcked = Math.min(this.inFlightBytes, ack.totalConsumedBytes - this.ackedConsumedBytes);
      this.ackedConsumedBytes = Math.max(this.ackedConsumedBytes, ack.totalConsumedBytes);
    } else {
      const legacyDelta = Number.isFinite(ack.bytes) ? Math.max(0, Math.trunc(ack.bytes)) : 0;
      newlyAcked = Math.min(this.inFlightBytes, legacyDelta);
      this.ackedConsumedBytes += newlyAcked;
    }

    this.inFlightBytes -= newlyAcked;
    this.availableBytes += newlyAcked;

    const drained: Array<{ item: TQueued; chargeBytes: number; connectionEpoch: number }> = [];
    while (this.queue.length > 0 && this.availableBytes >= this.queue[0]!.chargeBytes) {
      const next = this.queue.shift()!;
      this.queuedBytesValue -= next.rawBytes;
      this.availableBytes -= next.chargeBytes;
      this.inFlightBytes += next.chargeBytes;
      drained.push({
        item: next.item,
        chargeBytes: next.chargeBytes,
        connectionEpoch: this.connectionEpochValue,
      });
    }
    return drained;
  }

  /** Record exact consumed bytes on receiver `finally` and emit an ACK once threshold is met. */
  recordConsumed(rawBytes: number, emitThreshold = true): CreditAckPayload | null {
    if (this.closedValue) return null;
    const charge = this.normalizeCharge(rawBytes);
    this.consumedBytes += charge;
    if (!emitThreshold) {
      return null;
    }
    const pending = this.consumedBytes - this.lastSentAckBytes;
    if (pending >= this.replenishThreshold) {
      this.lastSentAckBytes = this.consumedBytes;
      return {
        connectionEpoch: this.connectionEpochValue,
        totalConsumedBytes: this.consumedBytes,
        bytes: pending,
      };
    }
    return null;
  }

  /** Force-flush any accumulated receiver consumption as a single cumulative ACK. */
  flushPendingAck(): CreditAckPayload | null {
    if (this.closedValue) return null;
    const pending = this.consumedBytes - this.lastSentAckBytes;
    if (pending <= 0) return null;
    this.lastSentAckBytes = this.consumedBytes;
    return {
      connectionEpoch: this.connectionEpochValue,
      totalConsumedBytes: this.consumedBytes,
      bytes: pending,
    };
  }

  close(): void {
    this.closedValue = true;
    this.queue.length = 0;
    this.queuedBytesValue = 0;
  }
}
