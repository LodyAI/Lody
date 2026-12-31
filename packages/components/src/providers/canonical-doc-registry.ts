/**
 * Platform-neutral canonical document transport contracts mirroring
 * `lody-app-protocol::ext_commands` (`doc/{open,read,edit,close}`) and
 * `lody-client::desktop_workspace::next_doc` (Spec §3.5, §7).
 *
 * Security boundary: zero Electron, Node, or Loro imports. Clients never
 * supply room names, raw CRDT updates, causal vectors, or writer identities.
 */

export const DOC_CMD_MAX_ID_BYTES = 256 as const;
export const DOC_MAX_READ_LIMIT = 40 as const;
export const DOC_MAX_OPERATION_IDS = 16 as const;
export const DOC_MAX_TEXT_BYTES = 64 * 1024;

export type CanonicalDocErrorCode =
  | 'unauthorized'
  | 'unconfirmed'
  | 'invalidRequest'
  | 'unsupported'
  | 'budgetTooSmall'
  | 'busy'
  | 'catchingUp'
  | 'stale'
  | 'closed'
  | 'gap'
  | 'cancelled'
  | 'notFound';

export interface CanonicalDocRpcErrorOptions {
  readonly rpcCode?: number;
  readonly retryable?: boolean;
  readonly cause?: unknown;
}

/**
 * Typed error raised by canonical document transports carrying the stable
 * camelCase `lody-app-protocol::next::Error` wire code, optional JSON-RPC
 * error code, and whether the rejection is safe to retry automatically.
 */
export class CanonicalDocRpcError extends Error {
  readonly code: CanonicalDocErrorCode;
  readonly rpcCode: number | undefined;
  readonly retryable: boolean;

  constructor(
    code: CanonicalDocErrorCode,
    message?: string,
    options?: CanonicalDocRpcErrorOptions
  ) {
    super(message ?? code, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'CanonicalDocRpcError';
    this.code = code;
    this.rpcCode = options?.rpcCode;
    this.retryable = options?.retryable ?? (code === 'busy' || code === 'catchingUp');
  }
}

export type CanonicalDocBinding = 'dailyOutline';

export type CanonicalDocTodo = 'todo' | 'done' | 'none';

export type CanonicalDocChange =
  | { readonly kind: 'append'; readonly text: string }
  | {
      readonly kind: 'replace';
      readonly anchor: string;
      readonly start: number;
      readonly end: number;
      readonly text: string;
    }
  | { readonly kind: 'setTodo'; readonly anchor: string; readonly state: CanonicalDocTodo };

export interface CanonicalDocOpenParams {
  readonly workspaceId: string;
  readonly binding: CanonicalDocBinding;
  readonly date: string;
}

export interface CanonicalDocOpenResult {
  readonly handle: string;
}

export interface CanonicalDocReadParams {
  readonly workspaceId: string;
  readonly handle: string;
  readonly after?: string;
  readonly anchor?: string;
  readonly limit?: number;
  readonly version?: string;
  readonly operationIds?: readonly string[];
}

export interface CanonicalDocRow {
  readonly anchor: string;
  readonly editable: boolean;
  readonly depth: number;
  readonly text: string;
  readonly truncated: boolean;
  readonly todo: CanonicalDocTodo | null;
  readonly collapsed: boolean;
  readonly hasChildren: boolean;
}

export interface CanonicalDocReadResult {
  readonly version: string;
  readonly items: readonly CanonicalDocRow[];
  readonly writable: boolean;
  readonly appliedOperationIds: readonly string[];
  readonly registered: boolean;
  readonly next: string | null;
  readonly operationId: string | null;
}

export type CanonicalDocEditState = 'saved' | 'conflict' | 'unknown';

export interface CanonicalDocEditParams {
  readonly workspaceId: string;
  readonly handle: string;
  readonly version: string;
  readonly operationId: string;
  readonly change: CanonicalDocChange;
}

export interface CanonicalDocEditResult {
  readonly operationId: string;
  readonly state: CanonicalDocEditState;
  readonly anchor: string | null;
}

export interface CanonicalDocCloseParams {
  readonly workspaceId: string;
  readonly handle: string;
}

/**
 * Renderer/client transport exposing all 4 canonical `doc/*` methods over
 * `lody-app-protocol`. `close` rides the P0 control lane.
 */
export interface CanonicalDocTransport {
  open(params: CanonicalDocOpenParams): Promise<CanonicalDocOpenResult>;
  read(params: CanonicalDocReadParams): Promise<CanonicalDocReadResult>;
  edit(params: CanonicalDocEditParams): Promise<CanonicalDocEditResult>;
  close(params: CanonicalDocCloseParams): Promise<void>;
}

/**
 * Returns true when an error explicitly indicates the canonical document
 * method is unsupported (`'unsupported'`, JSON-RPC `-32601`, or `-32005`
 * without a conflicting `'unconfirmed'` / `'catchingUp'` wire code).
 */
export function isCanonicalDocUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; rpcCode?: unknown; data?: unknown };
  if (candidate.code === 'unsupported') return true;
  if (candidate.code === -32601 || candidate.rpcCode === -32601) return true;
  const dataCode =
    typeof candidate.data === 'object' && candidate.data !== null
      ? (candidate.data as { code?: unknown }).code
      : undefined;
  if (dataCode === 'unsupported') return true;
  if (candidate.code === -32005) {
    return dataCode === undefined || dataCode === 'unsupported';
  }
  if (candidate.rpcCode === -32005) {
    return (
      candidate.code !== 'unconfirmed' &&
      candidate.code !== 'catchingUp' &&
      (dataCode === undefined || dataCode === 'unsupported')
    );
  }
  return false;
}

let canonicalDocTransport: CanonicalDocTransport | null = null;

/** Registers (or clears) the active canonical document renderer transport. */
export function setCanonicalDocTransport(transport: CanonicalDocTransport | null): void {
  canonicalDocTransport = transport;
}

export function getCanonicalDocTransport(): CanonicalDocTransport | null {
  return canonicalDocTransport;
}
