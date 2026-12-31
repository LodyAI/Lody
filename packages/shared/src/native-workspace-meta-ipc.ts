import { z } from 'zod';
import type {
  ExternalMetadataCommand,
  IncrementalExternalMetadataUpdate,
  JsonObject,
} from 'loro-repo';
import type { FlockRegisterEntry } from '@loro-dev/loro-repo-client';
import type { WorkspaceId } from './ids';
import { isBotWorkspaceFlockDocId } from './bot-flock';
import { getE2eeDeviceNotesFlockDocId } from './e2ee-device-notes';
import { hasUnsafePrototypeOrProtoKey } from './e2ee-execution-intent';
import { SESSION_HISTORY_READ_MAX_PAGE } from './message-schemas';
import type { SessionDataChange } from './session-data/types';
import { getWorkspaceFlockDocId } from './workspace-flock';
import { getScheduleRegistryFlockDocId } from './schedule-registry';
import { MACHINE_FLOCK_DOC_STREAM_SEGMENT } from './machine-flock';
import { getSessionRoomId, parseCodeCollabFileIndexFlockDocId } from './loro-streams-routing';
export { getSessionRoomId };
import { parseTodayDocId } from './today-types';
import {
  LOCAL_SHORTCUT_LEDGER_PREFIX,
  LOCAL_SHORTCUT_WORKING_DOC_PREFIX,
} from './prompt-shortcuts/access';

/** Fixed named Flock documents the native mode owns in a workspace. */
export const nativeFlockDocIds = (workspaceId: string): string[] => [
  getWorkspaceFlockDocId(workspaceId as WorkspaceId),
  getScheduleRegistryFlockDocId(workspaceId as WorkspaceId),
];

const hasPrefix = (docId: string, prefix: string) =>
  docId.startsWith(prefix) && docId.length > prefix.length;

/**
 * Prompt Shortcut Flock rooms of a workspace: the shared index and each member's
 * device-local outbox ledger (specs/native-engine-cloud-e2ee.md, section 9).
 */
export const isNativeShortcutFlockDocId = (workspaceId: string, flockDocId: string): boolean =>
  flockDocId === `${encodeURIComponent(workspaceId)}:shortcut-index` ||
  hasPrefix(flockDocId, shortcutLedgerPrefix(workspaceId));
const shortcutLedgerPrefix = (workspaceId: string) =>
  `${LOCAL_SHORTCUT_LEDGER_PREFIX}${encodeURIComponent(workspaceId)}:`;
/** The member a Shortcut ledger belongs to; undefined for any other room. */
export const shortcutLedgerUserId = (workspaceId: string, flockDocId: string) => {
  if (!hasPrefix(flockDocId, shortcutLedgerPrefix(workspaceId))) return undefined;
  try {
    return decodeURIComponent(flockDocId.slice(shortcutLedgerPrefix(workspaceId).length));
  } catch {
    return undefined;
  }
};
const SHORTCUT_BODY_DOC_ID = /^[^:]+:shortcut:[^:]+$/;
/** Prompt Shortcut documents: shared bodies and device-local working copies. */
export const isNativeShortcutDocId = (docId: string): boolean =>
  SHORTCUT_BODY_DOC_ID.test(docId) || hasPrefix(docId, LOCAL_SHORTCUT_WORKING_DOC_PREFIX);
/** Rooms that never reach a remote (the SDK route table skips them). */
export const NATIVE_LOCAL_ONLY_DOC_PREFIXES = [LOCAL_SHORTCUT_WORKING_DOC_PREFIX] as const;
export const NATIVE_LOCAL_ONLY_FLOCK_PREFIXES = [LOCAL_SHORTCUT_LEDGER_PREFIX] as const;
/** Shared Shortcut rooms: a write needs the workspace write role. */
export const isNativeSharedShortcutRoom = (room: { kind: string; id: string }) =>
  room.kind === 'flock'
    ? room.id.endsWith(':shortcut-index')
    : room.kind === 'loro_doc' && SHORTCUT_BODY_DOC_ID.test(room.id);

/**
 * A Session's Code Collab file index or its signal (`<ws>:fi:<session>`,
 * `<ws>:fis:<session>`): written by the daemon, read by renderers through main
 * without a replica (specs/native-engine-cloud-e2ee.md, section 9).
 */
export const isNativeFileIndexFlockDocId = (workspaceId: string, flockDocId: string): boolean =>
  parseCodeCollabFileIndexFlockDocId(flockDocId)?.workspaceId === workspaceId;
/** The Session document whose read rules govern a file index room, or undefined. */
export const fileIndexSessionDocId = (workspaceId: string, flockDocId: string) => {
  const index = parseCodeCollabFileIndexFlockDocId(flockDocId);
  return index?.workspaceId === workspaceId ? `session-${index.sessionId}` : undefined;
};

/** Every owned named Flock document: the fixed ones, machine Flocks, Shortcut, file index,
 * device note, and lazy Bot state/requests/avatar rooms. Device notes and Bot rooms are opened
 * on demand and never kept live. */
export const isNativeFlockDocId = (workspaceId: string, flockDocId: string): boolean => {
  const machinePrefix = `${workspaceId}:${MACHINE_FLOCK_DOC_STREAM_SEGMENT}:`;
  return (
    nativeFlockDocIds(workspaceId).includes(flockDocId) ||
    (flockDocId.startsWith(machinePrefix) && flockDocId.length > machinePrefix.length) ||
    flockDocId === getE2eeDeviceNotesFlockDocId(workspaceId) ||
    isNativeShortcutFlockDocId(workspaceId, flockDocId) ||
    isNativeFileIndexFlockDocId(workspaceId, flockDocId) ||
    isBotWorkspaceFlockDocId(workspaceId, flockDocId)
  );
};
/**
 * Session documents (`session-*`): read and patched remotely, never held by a
 * renderer. Legacy `session-comment-*` documents are not Sessions and stay legacy.
 */
export const isNativeSessionDocId = (docId: string): boolean =>
  hasPrefix(docId, 'session-') && !docId.startsWith('session-comment-');
/** Schedule documents (`schedule-*`): small, so every process keeps a replica. */
export const isNativeScheduleDocId = (docId: string): boolean => hasPrefix(docId, 'schedule-');
/** Preview comment documents (`preview-comment-*`): renderer-only, small, kept as replicas. */
export const isNativePreviewCommentDocId = (docId: string): boolean =>
  hasPrefix(docId, 'preview-comment-');
/**
 * Today pages (`today-<user>-<date>`): renderer replicas, so the editor keeps its
 * Loro document, cursor and undo. An encrypted workspace hands them to the
 * engine only while it can route them to `<ws>:td:<user>:<date>` (`route_tail`).
 */
export const isNativeTodayDocId = (docId: string): boolean => parseTodayDocId(docId) !== null;
/** Loro documents the native mode owns. */
export const isNativeDocId = (docId: string): boolean =>
  isNativeSessionDocId(docId) ||
  isNativeScheduleDocId(docId) ||
  isNativePreviewCommentDocId(docId) ||
  isNativeShortcutDocId(docId) ||
  isNativeTodayDocId(docId);
/**
 * Owned documents a renderer may hold as a replica and commit raw Loro updates to.
 * Sessions are never among them: their only renderer write is a checked patch.
 */
export const isNativeReplicaDocId = (docId: string): boolean =>
  isNativeScheduleDocId(docId) ||
  isNativePreviewCommentDocId(docId) ||
  isNativeShortcutDocId(docId) ||
  isNativeTodayDocId(docId);

/** Owned ids among a legacy replica's documents, plus the fixed ones. */
export const ownedLegacyFlockDocIds = (workspaceId: string, stored: readonly string[]) => [
  ...new Set([
    ...nativeFlockDocIds(workspaceId),
    ...stored.filter((id) => isNativeFlockDocId(workspaceId, id)),
  ]),
];

/** Renderer ↔ main contract for native Workspace Meta. No raw engine access. */
const Id = z.string().min(1).max(512);
const Workspace = z.object({ workspaceId: Id }).strict();
const Observation = z.string().uuid();

const JsonPatch = z
  .record(z.string().max(256), z.unknown())
  .refine((patch) => Object.keys(patch).length <= 256, 'too many fields');

export const NativeMetaCommandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('upsert-doc'), docId: Id, patch: JsonPatch }).strict(),
  z
    .object({
      kind: z.enum(['ensure-doc', 'delete-doc', 'restore-doc', 'purge-doc']),
      docId: Id,
    })
    .strict(),
  z
    .object({
      kind: z.literal('ensure-flock'),
      flockDocId: Id,
      expiresAtMs: z.number().finite().nonnegative().optional(),
    })
    .strict(),
  z
    .object({ kind: z.enum(['delete-flock', 'restore-flock', 'purge-flock']), flockDocId: Id })
    .strict(),
]);

export const NativeMetaOpenSchema = Workspace.extend({ observationId: Observation }).strict();
export const NativeMetaReleaseSchema = z.object({ observationId: Observation }).strict();
export const NativeMetaCommitSchema = Workspace.extend({
  command: NativeMetaCommandSchema,
}).strict();
const MAX_COMMIT_BYTES = 8 * 1024 * 1024;
export const NativeFlockOpenSchema = Workspace.extend({
  flockDocId: Id,
  observationId: Observation,
}).strict();
export const NativeFlockCommitSchema = Workspace.extend({
  flockDocId: Id,
  payloads: z
    .array(z.instanceof(Uint8Array))
    .min(1)
    .max(64)
    .refine(
      (payloads) =>
        payloads.reduce((total, bytes) => total + bytes.byteLength, 0) <= MAX_COMMIT_BYTES,
      'payloads too large'
    ),
}).strict();

const MAX_DOC_COMMIT_BYTES = 64 * 1024 * 1024;
const DocTarget = Workspace.extend({
  docId: Id.refine(isNativeReplicaDocId, 'not a replica document'),
});
/** Remote reads and patches serve only Session documents. */
const SessionDocTarget = Workspace.extend({
  docId: Id.refine(isNativeSessionDocId, 'not a Session document'),
});
const LoroVersion = z
  .record(z.string().regex(/^\d{1,20}$/), z.number().int().nonnegative())
  .refine((version) => Object.keys(version).length <= 4096, 'too many peers');
export const NativeDocOpenSchema = DocTarget.extend({
  observationId: Observation,
  /** The replica's retained version: the first load sends only newer ops. */
  since: LoroVersion.optional(),
}).strict();
export const NativeDocCommitSchema = DocTarget.extend({
  updates: z
    .array(z.instanceof(Uint8Array))
    .min(1)
    .max(64)
    .refine(
      (updates) =>
        updates.reduce((total, bytes) => total + bytes.byteLength, 0) <= MAX_DOC_COMMIT_BYTES,
      'updates too large'
    ),
}).strict();
const RendererSource = z.string().regex(/^renderer:[\w.-]{1,128}$/);
export const NativeDocLegacyCheckSchema = DocTarget.extend({ source: RendererSource }).strict();
/** One-time import of this renderer's replica of one document (snapshot + version). */
export const NativeDocLegacySchema = DocTarget.extend({
  source: RendererSource,
  snapshot: z.instanceof(Uint8Array),
  version: LoroVersion,
}).strict();

/** One-time import of this renderer's frozen legacy replica (Flock JSON export). */
/** Whether this window's legacy replica still needs importing (Meta marks the whole import). */
export const NativeMetaLegacyCheckSchema = Workspace.extend({ source: RendererSource }).strict();

export const NativeMetaImportSchema = Workspace.extend({
  /** An owned named Flock document; Workspace Meta when absent. */
  flockDocId: Id.optional(),
  source: z.string().regex(/^renderer:[\w.-]{1,128}$/),
  bundle: z
    .object({
      version: z.number(),
      entries: z.record(z.string(), z.object({ c: z.string(), d: z.unknown().optional() })),
    })
    .passthrough(),
}).strict();

/** A window's key-state view of one Code Collab file index room. No replica. */
export const NativeFileIndexObserveSchema = Workspace.extend({
  flockDocId: Id,
  observationId: Observation,
}).strict();
export type NativeFileIndexEvent = {
  observationId: string;
  event:
    | {
        kind: 'snapshot' | 'changes';
        entries: { key: unknown[]; value?: unknown; deleted: boolean }[];
      }
    | { kind: 'invalidated' };
};
export const NATIVE_FILE_INDEX_CHANNEL = 'nativeWorkspaceMeta.fileIndex' as const;

/** A bounded pull of one Prompt Shortcut room from the workspace's remote. */
export const NativeShortcutSyncSchema = Workspace.extend({
  room: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('flock'), id: Id }).strict(),
    z.object({ kind: z.literal('loro_doc'), id: Id.refine(isNativeShortcutDocId) }).strict(),
  ]),
}).strict();
/** This window's member's write-back handoff file, read or acknowledged after its merge. */
export const NativeShortcutHandoffReadSchema = Workspace.strict();
export const NativeShortcutHandoffAckSchema = Workspace.extend({
  digest: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

export type NativeMetaCommand = ExternalMetadataCommand<JsonObject>;
export type NativeMetaEvent = {
  observationId: string;
  update: IncrementalExternalMetadataUpdate<JsonObject>;
};
export const NATIVE_META_CHANNEL = 'nativeWorkspaceMeta.update' as const;

/** Register view of one owned named Flock document. */
export type NativeFlockEvent = {
  observationId: string;
  event:
    | { kind: 'snapshot'; file: Uint8Array }
    | { kind: 'changes'; registers: FlockRegisterEntry[] }
    | { kind: 'invalidated' };
};
export const NATIVE_FLOCK_CHANNEL = 'nativeWorkspaceMeta.flock' as const;

/** Update view of one owned Loro document. */
export type NativeDocEvent = {
  observationId: string;
  event:
    | { kind: 'snapshot'; file: Uint8Array; delta: boolean }
    | { kind: 'changes'; updates: Uint8Array[] }
    | { kind: 'invalidated' };
};
export const NATIVE_DOC_CHANNEL = 'nativeWorkspaceMeta.doc' as const;

const PathSeg = z.union([z.string().max(256), z.number().int().nonnegative()]);
const DocPath = z.array(PathSeg).max(32);
export const NativeDocReadSchema = SessionDocTarget.extend({ path: DocPath }).strict();
export const NativeDocListFieldsSchema = SessionDocTarget.extend({
  start: z.number().int(),
  end: z.number().int().optional(),
  fields: z
    .array(
      z
        .object({
          path: DocPath,
          shape: z.boolean().optional(),
          where: z
            .object({
              key: z.string().max(256),
              in: z.array(z.string().max(256)).max(32).optional(),
              notIn: z.array(z.string().max(256)).max(32).optional(),
            })
            .strict()
            .optional(),
          omit: z.array(DocPath).max(8).optional(),
        })
        .strict()
    )
    .max(64),
}).strict();
export const NativeDocObservePathsSchema = SessionDocTarget.extend({
  observationId: Observation,
}).strict();
const PatchOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('set'), path: DocPath, value: z.unknown() }).strict(),
  z.object({ op: z.literal('unset'), path: DocPath }).strict(),
  z
    .object({
      op: z.literal('arr_splice'),
      path: DocPath,
      at: z.number().int().nonnegative(),
      del: z.number().int().nonnegative(),
      items: z.array(z.unknown()).max(64),
    })
    .strict(),
  z.object({ op: z.literal('move'), from: DocPath, to: DocPath }).strict(),
]);
/** A renderer replica's legacy backlog: its claim, and each item it settles. */
export const NativeLegacyBacklogSchema = Workspace.extend({ source: RendererSource }).strict();
/** `restart`: the replica was written on the legacy path since its last complete replay. */
export const NativeLegacyBacklogBeginSchema = NativeLegacyBacklogSchema.extend({
  restart: z.boolean().optional(),
}).strict();
export const NativeLegacyBacklogSettleSchema = NativeLegacyBacklogSchema.extend({
  key: z.string().min(1).max(1024),
  outcome: z.enum(['written', 'refused', 'skipped']),
}).strict();
/** A Session's engine version, read before a backlog replay writes into it. */
export const NativeSessionVersionSchema = SessionDocTarget.strict();

/**
 * Conversation full-text search IPC contract (specs/conversation-search.md).
 * The renderer supplies only its query, ordering/paging options, and admitted
 * workspace; it never names rooms or index definitions, and replies carry
 * Session and message ids rather than engine room ids.
 */
export const NativeConversationSearchQuerySchema = Workspace.extend({
  query: z.string().max(1000),
  queryId: z.string().min(1).max(128).optional(),
  order: z.enum(['recent', 'relevant']).optional(),
  typing: z.boolean().optional(),
  limit: z.number().int().positive().max(100).optional(),
  cursor: z.string().max(2048).optional(),
  snippetsPerSession: z.number().int().positive().max(10).optional(),
}).strict();

export const NativeConversationSearchCancelSchema = Workspace.extend({
  queryId: z.string().min(1).max(128),
}).strict();

export const NativeConversationSearchStatusSchema = Workspace.strict();

export const NativeConversationSearchSetEnabledSchema = z
  .object({
    enabled: z.boolean(),
  })
  .strict();

export type ConversationSearchSource = 'user' | 'assistant' | 'plan';

export interface ConversationSearchSnippet {
  readonly text: string;
  readonly highlights: ReadonlyArray<readonly [number, number]>;
}

export interface ConversationSearchHit {
  readonly messageId: string;
  readonly source: ConversationSearchSource;
  readonly time: number;
  readonly score: number;
  readonly snippet?: ConversationSearchSnippet;
}

export interface ConversationSearchGroup {
  readonly sessionId: string;
  readonly latestHitTime: number;
  readonly hitCount: number;
  readonly hitCountCapped: boolean;
  readonly hits: readonly ConversationSearchHit[];
}

export interface ConversationSearchStatus {
  readonly enabled: boolean;
  readonly indexedSessions: number;
  readonly totalLocalSessions: number;
  readonly totalReadableSessions: number;
  readonly unsyncedSessions: number;
  readonly pendingSessions: number;
  readonly coveredSince: number | null;
  readonly building: boolean;
}

export interface ConversationSearchResult {
  readonly groups: readonly ConversationSearchGroup[];
  readonly nextCursor?: string;
  readonly status: ConversationSearchStatus;
  readonly cancelled?: boolean;
}
export const NativeRemoteWaitSchema = Workspace.extend({
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(5 * 60_000),
}).strict();

export const NativeDocPatchSchema = SessionDocTarget.extend({
  ops: z.array(PatchOp).min(1).max(256),
  precondition: z.union([
    z
      .object({ mode: z.literal('rebase'), base_room_tx_id: z.number().int().nonnegative() })
      .strict(),
    z
      .object({ mode: z.literal('cas'), expected_room_tx_id: z.number().int().nonnegative() })
      .strict(),
  ]),
}).strict();
export type NativeDocPatchOp = z.infer<typeof PatchOp>;

/** Changed paths of one remote Session document (`reset`: re-read what is held). */
export type NativeDocPathsEvent = {
  observationId: string;
  event:
    | { kind: 'reset' }
    | {
        kind: 'changes';
        changes: {
          path: (string | number)[];
          kind: string;
          ops?: ({ retain: number } | { insert: number } | { delete: number })[];
          keys?: string[];
        }[];
      };
};
export const NATIVE_DOC_PATHS_CHANNEL = 'nativeWorkspaceMeta.docPaths' as const;

const RoostSessionId = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (id) => !id.includes(':') && !id.includes('\0') && isNativeSessionDocId(`session-${id}`),
    'invalid roost session id'
  );
const RoostSessionTarget = Workspace.extend({ sessionId: RoostSessionId }).strict();

export const NativeRoostSupportedSchema = Workspace.strict();
export const NativeRoostSessionSchema = RoostSessionTarget;
export const NativeRoostObserveSchema = RoostSessionTarget.extend({
  observationId: Observation,
}).strict();
export const NativeRoostReadPageSchema = RoostSessionTarget.extend({
  direction: z.enum(['latest', 'older', 'oldest', 'newer']),
  cursor: z.string().min(1).max(256).optional(),
  appendTurnId: z.string().min(1).max(256).optional(),
  limit: z.number().int().positive().max(SESSION_HISTORY_READ_MAX_PAGE),
}).strict();
export const NativeRoostReadTurnsSchema = RoostSessionTarget.extend({
  turnIds: z.array(z.string().min(1).max(256)).max(256),
}).strict();
export const NativeRoostCompareTurnOrderSchema = RoostSessionTarget.extend({
  leftTurnId: z.string().min(1).max(256),
  rightTurnId: z.string().min(1).max(256),
}).strict();
export const NativeRoostReadTurnOutputSchema = RoostSessionTarget.extend({
  userTurnId: z.string().min(1).max(256),
}).strict();
const MAX_ROOST_PAYLOAD_BYTES = 4 * 1024 * 1024;
const BoundedRoostRecord = z
  .custom<Record<string, unknown>>(
    (value): value is Record<string, unknown> =>
      value !== null && typeof value === 'object' && !Array.isArray(value),
    'roost payload must be an object'
  )
  .superRefine((value, ctx) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
    let serialized: unknown;
    try {
      serialized = JSON.stringify(value);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'roost payload not serializable' });
      return;
    }
    if (typeof serialized !== 'string') {
      ctx.addIssue({ code: 'custom', message: 'roost payload not serializable' });
      return;
    }
    if (new TextEncoder().encode(serialized).byteLength > MAX_ROOST_PAYLOAD_BYTES) {
      ctx.addIssue({ code: 'custom', message: 'roost payload too large' });
      return;
    }
    if (hasUnsafePrototypeOrProtoKey(value)) {
      ctx.addIssue({ code: 'custom', message: 'unsafe roost payload' });
    }
  });

export const NativeRoostAcceptUserTurnSchema = RoostSessionTarget.extend({
  entry: BoundedRoostRecord,
}).strict();
export const NativeRoostLookupUserTurnSchema = RoostSessionTarget.extend({
  entry: BoundedRoostRecord,
}).strict();
export const NativeRoostReplaceTurnSchema = RoostSessionTarget.extend({
  turnId: z.string().min(1).max(256),
  turn: BoundedRoostRecord,
}).strict();
export const NativeRoostRespondPermissionSchema = RoostSessionTarget.extend({
  requestId: z.string().min(1).max(256),
  outcome: BoundedRoostRecord,
  turnId: z.string().min(1).max(256).optional(),
}).strict();
export const NativeRoostApplyHistoryActionSchema = RoostSessionTarget.extend({
  action: BoundedRoostRecord,
}).strict();
export const NativeRoostSyncSchema = RoostSessionTarget.extend({
  pullOnly: z.boolean().optional(),
  timeoutMs: z.number().int().positive().max(60_000).optional(),
}).strict();

export type NativeRoostEvent =
  | {
      observationId: string;
      change: SessionDataChange;
      invalidated?: false;
    }
  | {
      observationId: string;
      invalidated: true;
    };
export const NATIVE_ROOST_CHANNEL = 'nativeWorkspaceMeta.roost' as const;

/** Roots a renderer may write: user input history and the queue/receipt/stop roots. */
const WRITABLE_ROOTS = new Set(['history', 'mq', 'humanInputReceipts', 'cancelRequest']);

/**
 * Checks a renderer patch before it reaches the engine: only writable roots,
 * and a human-input receipt only for the current user, never removed or
 * reassigned (receipts authorize execution of human input).
 */
export function authorizeSessionPatch(ops: readonly NativeDocPatchOp[], userId: string): void {
  const deny = (reason: string): never => {
    throw new Error(`native_doc_patch_denied:${reason}`);
  };
  const isMine = (value: unknown) =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { userId?: unknown }).userId === userId &&
    Object.keys(value).length === 1;
  for (const op of ops) {
    const paths = op.op === 'move' ? [op.from, op.to] : [op.path];
    for (const path of paths) if (!WRITABLE_ROOTS.has(String(path[0]))) deny('root');
    if (paths.some((path) => path[0] !== 'humanInputReceipts')) continue;
    if (op.op !== 'set') deny('receipt_op');
    const { path, value } = op as { path: (string | number)[]; value: unknown };
    if (path.length === 1) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) deny('receipt');
      if (!Object.values(value as object).every(isMine)) deny('receipt_user');
    } else if (path.length === 2) {
      if (!isMine(value)) deny('receipt_user');
    } else if (path.length === 3 && path[2] === 'userId') {
      if (value !== userId) deny('receipt_user');
    } else deny('receipt_path');
  }
}
