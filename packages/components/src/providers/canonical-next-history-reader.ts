import type {
  MessageAuthor,
  MessageContent,
  ModelInfo,
  RoostHistorySyncState,
  SessionGoalMessage,
} from '@lody/shared';
import type {
  SessionDataChange,
  SessionDataChangeListener,
  SessionDirectoryRow,
  SessionDirectoryScalars,
  SessionFactsProposedPlan,
  SessionFactsScheduledTaskRef,
  SessionFieldRangeRead,
  SessionHistoryDirectoryPage,
  SessionHistoryReader,
  SessionObservation,
  SessionSubagentRun,
  SessionTurn,
  SessionTurnFactsSnapshot,
  SessionTurnRead,
  SessionTurnRole,
  SessionTurnStatus,
  SessionTurnTokenUsage,
  SessionUnavailableReason,
} from '@lody/shared/session-data';
import { jsonValueEqual } from '@/lib/json-value-equal';

const DEFAULT_MAX_ROWS = 128;
const DEFAULT_INITIAL_WATCH_ROWS = 24;
const HARD_MAX_DIRECTORY_PAGE_LIMIT = 128;
const DEFAULT_MAX_BYTES = 65_536;
const DEFAULT_MAX_CONCURRENCY = 8;
const MAX_HYDRATE_RANGE_CHUNKS = 64;

const VALID_ROLES = new Set<SessionTurnRole>(['user', 'assistant', 'system']);
const VALID_STATUSES = new Set<SessionTurnStatus>([
  'prepared',
  'pending',
  'pending_apply',
  'delivery_unknown',
  'seen',
  'processing',
  'handled',
  'failed',
  'canceled',
]);
const REFUSED_SYNC_DETAIL_RE =
  /\b(403|refused|forbidden|denied|revoked|e2ee_upgrade_required|write[_\s-]?blocked)\b/i;

/** Canonical `lody-app-protocol::next::TurnSummaryDetail` (`RowDetail::Turn`). */
export interface NextTurnSummaryDetail {
  readonly kind: 'turn';
  readonly role: string;
  readonly userTurnId?: string | null;
  readonly acpTurnId?: string | null;
  readonly timestampMs?: number | null;
  readonly startedAtMs?: number | null;
  readonly endedAtMs?: number | null;
  readonly permissionWaitMs?: number | null;
  readonly status?: string | null;
  readonly cancellationReason?: string | null;
  readonly finished?: boolean | null;
  readonly read?: boolean | null;
  readonly itemCount: number;
  readonly planCount: number;
  readonly toolCallCount: number;
  readonly thoughtCount: number;
  readonly hasPendingPermission?: boolean | null;
  readonly hasProposedPlan?: boolean | null;
  readonly hasGoal?: boolean | null;
  readonly hasSubagentTask?: boolean | null;
  readonly userId?: string | null;
  readonly authorName?: string | null;
  readonly authorKind?: string | null;
  readonly modelId?: string | null;
  readonly modelName?: string | null;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadInputTokens?: number | null;
  readonly cacheCreationInputTokens?: number | null;
  readonly reasoningOutputTokens?: number | null;
  readonly fileDiffCount: number;
  readonly fileDiffAdd: number;
  readonly fileDiffDel: number;
  readonly agentConfigId?: string | null;
  readonly agentRoleId?: string | null;
  readonly modeId?: string | null;
  readonly deliveryKind?: string | null;
  readonly hasTurnMetadata?: boolean | null;
  readonly truncated?: boolean | null;
}

/** Canonical `lody-app-protocol::next::RowDetail::Message`. */
export interface NextHistoryMessageRowDetail {
  readonly kind: 'message';
  readonly role: string;
  readonly turnId?: string | null;
  readonly truncated?: boolean | null;
}

/** Canonical `lody-app-protocol::next::RowDetail::Unavailable`. */
export interface NextHistoryUnavailableRowDetail {
  readonly kind: 'unavailable';
}

export type NextHistoryRowDetail =
  | NextTurnSummaryDetail
  | NextHistoryMessageRowDetail
  | NextHistoryUnavailableRowDetail;

export interface NextMessageRow {
  readonly id: string;
  readonly version: number;
  readonly body: string;
  readonly detail: NextHistoryRowDetail;
}

export type NextHistorySyncKind = 'local' | 'catchingUp' | 'pendingUpload' | 'failed';
export type NextHistoryCoverage = 'complete' | 'partial' | 'limited';
export type NextHistoryAnchorState =
  | 'hit'
  | { readonly missing: { readonly neighbor?: string | null } }
  | 'unavailable';

export interface NextHistoryPageInfo {
  readonly before: string | null;
  readonly after: string | null;
  readonly consistency: 'snapshot' | 'live';
  readonly coverage: NextHistoryCoverage;
  readonly coverageReason?: string | null;
  readonly anchor?: NextHistoryAnchorState | null;
  readonly sync: NextHistorySyncKind;
  readonly syncDetail?: string | null;
}

export interface NextHistoryPage {
  readonly revision: number;
  readonly items: readonly NextMessageRow[];
  readonly info: NextHistoryPageInfo;
}

export type NextFieldTarget =
  | { readonly kind: 'body' }
  | { readonly kind: 'blocks' }
  | { readonly kind: 'blockDetail'; readonly itemIndex: number; readonly subField: string }
  | { readonly kind: 'fileDiffs' }
  | { readonly kind: 'plan' }
  | { readonly kind: 'assets' }
  | { readonly kind: 'assetBytes'; readonly assetId: string }
  | { readonly kind: 'subagentRun'; readonly sessionId: string; readonly runId: string }
  | { readonly kind: 'userInput' };

export type NextRangeStart = { readonly offset: number } | { readonly cursor: string };

export interface NextRangeResult {
  readonly scopeId: number;
  readonly id: string;
  readonly version: number;
  readonly start: number | NextRangeStart;
  readonly data: string;
  readonly next: NextRangeStart | null;
}

export type NextTurnOrdering = 'before' | 'equal' | 'after' | 'unknown';

export interface NextSessionFactsResult {
  readonly sessionId: string;
  readonly turnCount: number;
  readonly lastTurnId?: string | null;
  readonly lastUserTurnId?: string | null;
  readonly activeTurnId?: string | null;
  readonly latestGoal?: unknown;
  readonly latestProposedPlan?: unknown;
  readonly pendingPermissionIds: readonly string[];
  readonly scheduledTaskRefs: readonly unknown[];
  readonly editedFileCount: number;
  readonly sync: NextHistorySyncKind;
  readonly coverage: NextHistoryCoverage;
  readonly coverageReason?: string | null;
}

export type NextHistoryPosition =
  | 'tail'
  | 'head'
  | { readonly before: string }
  | { readonly after: string }
  | { readonly anchor: string }
  | { readonly around: string };

export type NextHistoryWatchEvent =
  | { readonly kind: 'snapshot'; readonly page: NextHistoryPage }
  | {
      readonly kind: 'append';
      readonly revision: number;
      readonly items: readonly NextMessageRow[];
      readonly info?: Partial<NextHistoryPageInfo>;
    }
  | { readonly kind: 'replaceRow'; readonly revision: number; readonly row: NextMessageRow }
  | { readonly kind: 'replacePage'; readonly page: NextHistoryPage }
  | { readonly kind: 'closed'; readonly reason?: string }
  | { readonly kind: 'invalidated'; readonly scopeId?: number; readonly reason?: string };

export interface NextUpsertTurnResult {
  readonly sessionId: string;
  readonly turnId: string;
  readonly matched: boolean;
  readonly created: boolean;
}

export interface CanonicalWatchHandle {
  close(): void | Promise<void>;
}

/**
 * Injected canonical wire transport over `view/watch`, `view/read`, and
 * `watch/close` (implemented by the Wasm `NextClient` wrapper).
 */
export interface CanonicalHistoryTransport {
  watchHistory(
    params: {
      readonly workspaceId: string;
      readonly sessionId: string;
      readonly projection: 'turns';
      readonly rows: number;
      readonly bytes: number;
    },
    onEvent: (event: NextHistoryWatchEvent) => void
  ): Promise<CanonicalWatchHandle>;
  readHistoryPage(params: {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly projection: 'turns';
    readonly at: NextHistoryPosition;
    readonly rows: number;
    readonly bytes: number;
  }): Promise<NextHistoryPage>;
  readRange(params: {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly id: string;
    readonly version: number;
    readonly field: NextFieldTarget;
    readonly start: NextRangeStart;
    readonly bytes: number;
    readonly rows?: number;
  }): Promise<NextRangeResult>;
  readTurnOrder(params: {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly left: string;
    readonly right: string;
  }): Promise<NextTurnOrdering>;
  readSessionFacts(params: {
    readonly workspaceId: string;
    readonly sessionId: string;
  }): Promise<NextSessionFactsResult | null>;
  upsertTurn?(params: {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly turn: Record<string, unknown>;
  }): Promise<NextUpsertTurnResult>;
}

export interface CreateCanonicalNextHistoryReaderOptions {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly transport: CanonicalHistoryTransport;
  readonly initialWatchRows?: number;
  readonly maxRows?: number;
  readonly maxBytes?: number;
  readonly maxConcurrency?: number;
}

export interface CanonicalNextHistoryReader extends SessionHistoryReader {
  readonly maxDirectoryPageLimit: number;
  readTurns(turnIds: readonly string[]): Promise<readonly SessionTurnRead[]>;
  getHistorySync(): RoostHistorySyncState;
  subscribeHistorySync(listener: () => void): () => void;
  isInvalidated(): boolean;
  dispose(): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const nonNegativeInt = (value: unknown): number => {
  const n = finiteNumber(value);
  return n !== undefined && n > 0 ? Math.trunc(n) : 0;
};

const normalizeRole = (raw: string): SessionTurnRole =>
  VALID_ROLES.has(raw as SessionTurnRole) ? (raw as SessionTurnRole) : 'system';

const normalizeStatus = (raw: unknown): SessionTurnStatus | undefined =>
  typeof raw === 'string' && VALID_STATUSES.has(raw as SessionTurnStatus)
    ? (raw as SessionTurnStatus)
    : undefined;

const normalizeCancellationReason = (raw: unknown): 'user_stop' | 'machine_update' | undefined =>
  raw === 'user_stop' || raw === 'machine_update' ? raw : undefined;

const formatTimestamp = (timestampMs: unknown): string => {
  const ms = finiteNumber(timestampMs);
  if (ms === undefined) return '';
  try {
    return new Date(ms).toISOString();
  } catch {
    return '';
  }
};

/**
 * Tool-only, thought-only, permission-only, proposed-plan-only, goal-only, and
 * subagent-only assistant turns must never look empty to `isEmptyAssistantIndexRow`.
 */
const effectiveItemCount = (detail: NextTurnSummaryDetail): number => {
  const raw = nonNegativeInt(detail.itemCount);
  const structured = nonNegativeInt(detail.toolCallCount) + nonNegativeInt(detail.thoughtCount);
  const hasNonTextMarker =
    detail.hasPendingPermission === true ||
    detail.hasProposedPlan === true ||
    detail.hasGoal === true ||
    detail.hasSubagentTask === true;
  return Math.max(raw, structured, hasNonTextMarker ? 1 : 0);
};

const buildSummaryInputConfig = (
  detail: NextTurnSummaryDetail
): Record<string, unknown> | undefined => {
  const config: Record<string, unknown> = {};
  const agentConfigId = nonEmptyString(detail.agentConfigId);
  const agentRoleId = nonEmptyString(detail.agentRoleId);
  const modeId = nonEmptyString(detail.modeId);
  const modelId = nonEmptyString(detail.modelId);
  const deliveryKind = nonEmptyString(detail.deliveryKind);
  if (agentConfigId) config.agentConfigId = agentConfigId;
  if (agentRoleId) config.agentRoleId = agentRoleId;
  if (modeId) config.modeId = modeId;
  if (modelId) config.modelId = modelId;
  if (deliveryKind) config._lodyDeliveryKind = deliveryKind;
  return Object.keys(config).length > 0 ? config : undefined;
};

const buildModelInfo = (detail: NextTurnSummaryDetail): ModelInfo | undefined => {
  const modelId = nonEmptyString(detail.modelId);
  if (!modelId) return undefined;
  const name = nonEmptyString(detail.modelName) ?? modelId;
  return { modelId, name };
};

const nonNegativeIntOrUndefined = (value: unknown): number | undefined => {
  const n = finiteNumber(value);
  return n !== undefined && Number.isInteger(n) && n >= 0 ? n : undefined;
};

const buildTokenUsage = (detail: NextTurnSummaryDetail): SessionTurnTokenUsage | undefined => {
  const inputTokens = nonNegativeIntOrUndefined(detail.inputTokens);
  const outputTokens = nonNegativeIntOrUndefined(detail.outputTokens);
  const cacheReadInputTokens = nonNegativeIntOrUndefined(detail.cacheReadInputTokens);
  const cacheCreationInputTokens = nonNegativeIntOrUndefined(detail.cacheCreationInputTokens);
  const reasoningOutputTokens = nonNegativeIntOrUndefined(detail.reasoningOutputTokens);
  if (
    inputTokens === undefined ||
    outputTokens === undefined ||
    cacheReadInputTokens === undefined ||
    cacheCreationInputTokens === undefined ||
    reasoningOutputTokens === undefined
  ) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    reasoningOutputTokens,
  };
};

const parseCanonicalAuthor = (raw: unknown): MessageAuthor | undefined => {
  if (!isRecord(raw) || raw.v !== 1 || typeof raw.kind !== 'string') return undefined;
  switch (raw.kind) {
    case 'human': {
      const userId = nonEmptyString(raw.userId);
      if (!userId) return undefined;
      const name = nonEmptyString(raw.name);
      return { v: 1, kind: 'human', userId, ...(name ? { name } : {}) };
    }
    case 'agent': {
      const sessionId = nonEmptyString(raw.sessionId);
      const turnId = nonEmptyString(raw.turnId);
      const name = nonEmptyString(raw.name);
      if (!sessionId || !turnId || !name) return undefined;
      return raw as MessageAuthor;
    }
    case 'external': {
      const source = nonEmptyString(raw.source);
      if (!source) return undefined;
      return raw as MessageAuthor;
    }
    case 'system':
      return { v: 1, kind: 'system' };
    default:
      return undefined;
  }
};

const buildAuthor = (
  detail: NextTurnSummaryDetail,
  role: SessionTurnRole,
  metadataAuthor?: unknown
): MessageAuthor | undefined => {
  const parsed = parseCanonicalAuthor(metadataAuthor);
  if (parsed) return parsed;
  if (detail.authorKind === 'system') return { v: 1, kind: 'system' };
  if (role !== 'user') return undefined;
  const userId = nonEmptyString(detail.userId);
  if (!userId) return undefined;
  const name = nonEmptyString(detail.authorName);
  return { v: 1, kind: 'human', userId, ...(name ? { name } : {}) };
};

const mapRowToDirectoryRow = (row: NextMessageRow): SessionDirectoryRow => {
  const detail = row.detail;
  if (detail.kind === 'unavailable') {
    return {
      cursor: row.id,
      turnId: row.id,
      state: 'unavailable',
      reason: 'incomplete' satisfies SessionUnavailableReason,
    };
  }
  if (detail.kind === 'message') {
    const role = normalizeRole(detail.role);
    const userTurnId = role !== 'user' ? nonEmptyString(detail.turnId) : undefined;
    const scalars: SessionDirectoryScalars = {
      id: row.id,
      role,
      timestamp: '',
      ...(userTurnId ? { userTurnId } : {}),
    };
    return {
      cursor: row.id,
      turnId: row.id,
      state: 'ready',
      scalars,
      ...(row.body.length > 0 ? { itemCount: 1 } : {}),
    };
  }

  const role = normalizeRole(detail.role);
  const status = normalizeStatus(detail.status);
  const cancellationReason = normalizeCancellationReason(detail.cancellationReason);
  const userTurnId = nonEmptyString(detail.userTurnId);
  const acpTurnId = nonEmptyString(detail.acpTurnId);
  const startedAt = finiteNumber(detail.startedAtMs);
  const endedAt = finiteNumber(detail.endedAtMs);
  const permissionWaitMs = finiteNumber(detail.permissionWaitMs);
  const userId = nonEmptyString(detail.userId);
  const inputConfig = role === 'user' ? buildSummaryInputConfig(detail) : undefined;

  const scalars: SessionDirectoryScalars = {
    id: row.id,
    role,
    timestamp: formatTimestamp(detail.timestampMs),
    ...(status ? { status } : {}),
    ...(typeof detail.read === 'boolean' ? { read: detail.read } : {}),
    ...(cancellationReason ? { cancellationReason } : {}),
    ...(typeof detail.finished === 'boolean' ? { finished: detail.finished } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(userTurnId ? { userTurnId } : {}),
    ...(acpTurnId ? { acpTurnId } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(permissionWaitMs !== undefined ? { permissionWaitMs } : {}),
  };

  return {
    cursor: row.id,
    turnId: row.id,
    state: 'ready',
    scalars,
    ...(inputConfig ? { inputConfig } : {}),
    ...(userId ? { userId } : {}),
    itemCount: effectiveItemCount(detail),
    planCount: nonNegativeInt(detail.planCount),
  };
};

const syncStateEqual = (left: RoostHistorySyncState, right: RoostHistorySyncState): boolean =>
  left.source === right.source &&
  left.phase === right.phase &&
  left.httpStatus === right.httpStatus &&
  left.newerVersionPending === right.newerVersionPending &&
  left.writeBlocked === right.writeBlocked;

const mapSyncState = (
  sync: NextHistorySyncKind,
  syncDetail?: string | null
): RoostHistorySyncState => {
  const detail = typeof syncDetail === 'string' ? syncDetail : '';
  const refusedByDetail = detail.length > 0 && REFUSED_SYNC_DETAIL_RE.test(detail);
  if (sync === 'failed' || refusedByDetail) {
    if (refusedByDetail) {
      const has403 = /\b403\b/.test(detail);
      return {
        source: 'streams',
        phase: 'refused',
        ...(has403 ? { httpStatus: 403 } : {}),
        writeBlocked: true,
      };
    }
    return { source: 'streams', phase: 'retrying' };
  }
  switch (sync) {
    case 'local':
      return { source: 'machine', phase: 'ready' };
    case 'catchingUp':
      return { source: 'streams', phase: 'syncing' };
    case 'pendingUpload':
      return { source: 'streams', phase: 'pending' };
  }
};

const parseJsonSafe = (raw: string): unknown => {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
};

const copyPresentProps = (
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  keys: readonly string[]
) => {
  for (const key of keys) {
    const val = source[key];
    if (val !== undefined && val !== null) target[key] = val;
  }
};

const normalizeCanonicalImagePayload = (
  raw: Record<string, unknown>,
  fallbackId: string
): Record<string, unknown> => {
  const imageId = nonEmptyString(raw.imageId) ?? nonEmptyString(raw.id) ?? fallbackId;
  const mimeType = nonEmptyString(raw.mimeType) ?? 'image/png';
  const sizeBytes = nonNegativeInt(raw.sizeBytes);
  const fileName = nonEmptyString(raw.fileName) ?? nonEmptyString(raw.name);
  const out: Record<string, unknown> = {
    imageId,
    mimeType,
    sizeBytes,
    ...(fileName ? { fileName } : {}),
  };
  copyPresentProps(out, raw, [
    'width',
    'height',
    'transport',
    'machineId',
    'localImageId',
    'encryption',
    'storageSessionId',
  ]);
  return out;
};

const normalizeCanonicalBlock = (
  raw: unknown,
  fallbackIndex: number,
  timestampMs?: number
): unknown => {
  if (!isRecord(raw)) return null;
  if (typeof raw.type === 'string') return raw;
  const kind = nonEmptyString(raw.kind);
  if (!kind) return null;
  const index = finiteNumber(raw.index) ?? fallbackIndex;
  switch (kind) {
    case 'markdown': {
      const out: Record<string, unknown> = {
        type: 'text',
        text: typeof raw.text === 'string' ? raw.text : '',
      };
      if (raw.messagePhase === 'commentary' || raw.messagePhase === 'final_answer') {
        out.messagePhase = raw.messagePhase;
      }
      if (Array.isArray(raw.spans)) out.spans = raw.spans;
      return out;
    }
    case 'thought':
      return { type: 'thought', text: typeof raw.text === 'string' ? raw.text : '' };
    case 'toolCall': {
      const toolCallId = nonEmptyString(raw.id) ?? `tool-${index}`;
      const title = nonEmptyString(raw.title);
      const status = nonEmptyString(raw.status) ?? 'completed';
      const toolKind = nonEmptyString(raw.toolKind);
      const out: Record<string, unknown> = {
        type: 'tool_call',
        toolCallId,
        status,
        ...(title ? { title } : {}),
        ...(toolKind ? { kind: toolKind } : {}),
      };
      copyPresentProps(out, raw, [
        'permissionRequest',
        'content',
        'locations',
        'rawInput',
        'rawOutput',
        '_meta',
        'activityKind',
        'toolName',
        'schedulingTimeZone',
        'recordedAtMs',
        'startedAtMs',
        'endedAtMs',
      ]);
      return out;
    }
    case 'permission': {
      const requestId = nonEmptyString(raw.id) ?? nonEmptyString(raw.requestId);
      if (!requestId) return null;
      const toolCallId = nonEmptyString(raw.toolCallId) ?? `perm-${requestId}`;
      const title = nonEmptyString(raw.title);
      const status = nonEmptyString(raw.status) ?? 'pending';
      const toolKind = nonEmptyString(raw.toolKind);
      const permissionRequest: Record<string, unknown> = {
        requestId,
        options: Array.isArray(raw.options) ? raw.options : [],
      };
      if (isRecord(raw._meta)) permissionRequest._meta = raw._meta;
      if (isRecord(raw.outcome)) permissionRequest.outcome = raw.outcome;
      const out: Record<string, unknown> = {
        type: 'tool_call',
        toolCallId,
        status,
        ...(title ? { title } : {}),
        ...(toolKind ? { kind: toolKind } : {}),
        permissionRequest,
      };
      copyPresentProps(out, raw, ['content', 'locations', 'rawInput']);
      return out;
    }
    case 'media': {
      const mediaKind = nonEmptyString(raw.mediaKind) ?? 'file';
      const name = nonEmptyString(raw.name) ?? 'attachment';
      const mimeType =
        nonEmptyString(raw.mimeType) ??
        (mediaKind === 'image' ? 'image/png' : 'application/octet-stream');
      const sizeBytes = nonNegativeInt(raw.sizeBytes);
      if (raw.sourceKind === 'local_attachment') {
        return {
          type: 'local_attachment',
          kind: mediaKind === 'image' ? 'image' : 'file',
          path: nonEmptyString(raw.path) ?? '',
          machineId: nonEmptyString(raw.machineId) ?? '',
          fileName: name,
          mimeType,
          sizeBytes,
        };
      }
      if (mediaKind === 'image') {
        return {
          type: 'image',
          ...normalizeCanonicalImagePayload(raw, `media-${index}`),
        };
      }
      const transport = raw.transport === 'local' ? 'local' : 'r2';
      const machineId = nonEmptyString(raw.machineId);
      const uploadedAt =
        finiteNumber(raw.uploadedAt) ??
        (typeof raw.uploadedAt === 'string' && Number.isFinite(Date.parse(raw.uploadedAt))
          ? Date.parse(raw.uploadedAt)
          : undefined) ??
        finiteNumber(timestampMs) ??
        0;
      const out: Record<string, unknown> = {
        type: 'file',
        fileId: nonEmptyString(raw.id) ?? `media-${index}`,
        fileName: name,
        mimeType,
        sizeBytes,
        sha256: nonEmptyString(raw.sha256) ?? '',
        textPreview: raw.textPreview === true,
        transport,
        ...(machineId ? { machineId } : {}),
        uploadedAt,
      };
      copyPresentProps(out, raw, ['sourcePath', 'encryption', 'storageSessionId']);
      return out;
    }
    case 'image_group': {
      if (!Array.isArray(raw.images)) return null;
      const images: Record<string, unknown>[] = [];
      for (let imgIdx = 0; imgIdx < raw.images.length; imgIdx += 1) {
        const entry = raw.images[imgIdx];
        if (!isRecord(entry)) continue;
        images.push(normalizeCanonicalImagePayload(entry, `media-${index}-${imgIdx}`));
      }
      return images.length > 0 ? { type: 'image_group', images } : null;
    }
    case 'plan':
      return {
        type: 'plan',
        entries: Array.isArray(raw.entries) ? raw.entries : [],
      };
    case 'proposed_plan': {
      const turnId = nonEmptyString(raw.turnId);
      const markdown = typeof raw.markdown === 'string' ? raw.markdown : undefined;
      const status = nonEmptyString(raw.status);
      if (!turnId || markdown === undefined || !status) return null;
      return {
        type: 'proposed_plan',
        turnId,
        markdown,
        status,
        isLatest: raw.isLatest === true,
      };
    }
    case 'goal': {
      const threadId = nonEmptyString(raw.threadId);
      const objective = typeof raw.objective === 'string' ? raw.objective : undefined;
      const status = nonEmptyString(raw.status);
      if (!threadId || objective === undefined || !status) return null;
      const out: Record<string, unknown> = {
        type: 'goal',
        threadId,
        objective,
        status,
      };
      copyPresentProps(out, raw, [
        'turnId',
        'tokenBudget',
        'tokensUsed',
        'timeUsedSeconds',
        'createdAt',
        'updatedAt',
      ]);
      return out;
    }
    case 'system_notice': {
      const name = nonEmptyString(raw.name);
      if (!name) return null;
      const out: Record<string, unknown> = {
        type: 'system_notice',
        name,
        ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
      };
      if (isRecord(raw.meta)) out.meta = raw.meta;
      return out;
    }
    case 'subagent_task': {
      const taskId = nonEmptyString(raw.taskId) ?? nonEmptyString(raw.id) ?? `subagent-${index}`;
      const status = nonEmptyString(raw.status) ?? 'completed';
      const title = nonEmptyString(raw.title);
      const sessionId = nonEmptyString(raw.sessionId);
      const out: Record<string, unknown> = {
        type: 'subagent_task',
        taskId,
        status,
        ...(title ? { title } : {}),
        ...(sessionId ? { sessionId } : {}),
      };
      copyPresentProps(out, raw, [
        'run',
        'taskKind',
        'actor',
        'parentTaskId',
        'modelId',
        'startedAtEpochSeconds',
        'endedAtEpochSeconds',
        'event',
        'toolUseId',
        'subagentType',
        'taskType',
        'workflowName',
        'description',
        'summary',
        'rawStatus',
        'usage',
        'lastToolName',
        'isBackgrounded',
        'error',
        'skipTranscript',
        'hasOutputFile',
      ]);
      return out;
    }
    default: {
      if (isRecord(raw.block) && typeof raw.block.type === 'string') {
        return raw.block;
      }
      const rest: Record<string, unknown> = {};
      let hasExtra = false;
      for (const [k, v] of Object.entries(raw)) {
        if (k === 'index' || k === 'kind') continue;
        rest[k] = v;
        hasExtra = true;
      }
      return hasExtra ? { ...rest, type: kind } : null;
    }
  }
};

const normalizeBlockList = (rawItems: readonly unknown[], timestampMs?: number): unknown[] => {
  const out: unknown[] = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const normalized = normalizeCanonicalBlock(rawItems[i], i, timestampMs);
    if (normalized !== null) out.push(normalized);
  }
  return out;
};

const parseItemsPayload = (raw: string, timestampMs?: number): unknown[] | undefined => {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = parseJsonSafe(trimmed);
  if (Array.isArray(parsed)) return normalizeBlockList(parsed, timestampMs);
  if (isRecord(parsed)) {
    if (Array.isArray(parsed.items)) return normalizeBlockList(parsed.items, timestampMs);
    const single = normalizeCanonicalBlock(parsed, 0, timestampMs);
    if (single !== null) return [single];
    return undefined;
  }
  const lines = trimmed.split('\n');
  if (lines.length <= 1) return undefined;
  const collected: unknown[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const item = parseJsonSafe(lines[i]!);
    const normalized = normalizeCanonicalBlock(item, i, timestampMs);
    if (normalized !== null) collected.push(normalized);
  }
  return collected.length > 0 ? collected : undefined;
};

const parsePlanPayload = (raw: string): unknown[] | undefined => {
  const parsed = parseJsonSafe(raw);
  if (Array.isArray(parsed)) return parsed;
  if (isRecord(parsed) && Array.isArray(parsed.plan)) return parsed.plan;
  return undefined;
};

const parseFileDiffsPayload = (raw: string): unknown[] | undefined => {
  const parsed = parseJsonSafe(raw);
  if (!Array.isArray(parsed)) return undefined;
  return parsed.map((entry) => {
    if (!isRecord(entry)) return entry;
    const filePath = nonEmptyString(entry.filePath) ?? nonEmptyString(entry.path);
    if (!filePath) return entry;
    const add = finiteNumber(entry.add) ?? finiteNumber(entry.additions) ?? 0;
    const del = finiteNumber(entry.del) ?? finiteNumber(entry.deletions) ?? 0;
    const out: Record<string, unknown> = {
      filePath,
      add,
      del,
    };
    copyPresentProps(out, entry, [
      'status',
      'patch',
      'oldPath',
      'newPath',
      'binary',
      'isBinary',
      'isNew',
      'isDeleted',
      'isRenamed',
      'hunks',
      'beforeHash',
      'afterHash',
    ]);
    return out;
  });
};

const parseFieldTarget = (field: string): NextFieldTarget | null => {
  if (field === 'body') return { kind: 'body' };
  if (field === 'blocks' || field === 'items') return { kind: 'blocks' };
  if (field === 'fileDiffs' || field === 'fileDiff') return { kind: 'fileDiffs' };
  if (field === 'plan') return { kind: 'plan' };
  if (field === 'assets') return { kind: 'assets' };
  if (field === 'userInput') return { kind: 'userInput' };
  if (field.startsWith('asset:')) {
    const assetId = field.slice('asset:'.length);
    return assetId ? { kind: 'assetBytes', assetId } : null;
  }
  if (field.startsWith('block:')) {
    const parts = field.split(':');
    if (parts.length >= 3) {
      const itemIndex = Number(parts[1]);
      const subField = parts.slice(2).join(':');
      if (Number.isSafeInteger(itemIndex) && itemIndex >= 0 && subField) {
        return { kind: 'blockDetail', itemIndex, subField };
      }
    }
    return null;
  }
  if (field.startsWith('subagent:')) {
    const rest = field.slice('subagent:'.length);
    const sep = rest.indexOf(':');
    if (sep > 0 && sep < rest.length - 1) {
      return {
        kind: 'subagentRun',
        sessionId: rest.slice(0, sep),
        runId: rest.slice(sep + 1),
      };
    }
    return null;
  }
  return null;
};

const isGoalPayload = (value: unknown): value is SessionGoalMessage =>
  isRecord(value) &&
  value.type === 'goal' &&
  typeof value.threadId === 'string' &&
  typeof value.objective === 'string' &&
  typeof value.status === 'string';

const isProposedPlanPayload = (value: unknown): value is SessionFactsProposedPlan =>
  isRecord(value) &&
  typeof value.key === 'string' &&
  typeof value.entryId === 'string' &&
  typeof value.turnId === 'string';

const mapScheduledTaskRefs = (raw: readonly unknown[]): SessionFactsScheduledTaskRef[] => {
  const refs: SessionFactsScheduledTaskRef[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || !Array.isArray(entry.items)) continue;
    const turnId = nonEmptyString(entry.turnId);
    const timestamp =
      typeof entry.timestamp === 'string'
        ? entry.timestamp
        : finiteNumber(entry.timestampMs) !== undefined
          ? formatTimestamp(entry.timestampMs)
          : undefined;
    const startedAt = finiteNumber(entry.startedAt) ?? finiteNumber(entry.startedAtMs);
    const endedAt = finiteNumber(entry.endedAt) ?? finiteNumber(entry.endedAtMs);
    refs.push({
      ...(turnId ? { turnId } : {}),
      ...(timestamp ? { timestamp } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
      items: entry.items as MessageContent[],
    });
  }
  return refs;
};

const unsupported = (command: string) => async (): Promise<never> => {
  throw new Error(`remote_session_command_unsupported:${command}`);
};

const invalidatedError = (reason?: string): Error =>
  new Error(reason ? `next_scope_invalidated:${reason}` : 'next_scope_invalidated');

const runBounded = async <T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> => {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.min(limit, items.length);
  let cursor = 0;
  const runWorker = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
};

const rowContentEqual = (left: NextMessageRow, right: NextMessageRow): boolean =>
  left.id === right.id &&
  left.version === right.version &&
  left.body === right.body &&
  jsonValueEqual(left.detail, right.detail);

/**
 * Canonical `SessionHistoryReader` adapter for `packages/components`
 * `ConversationView`, backed solely by bounded cursor pages, targeted ranges,
 * O(1) point queries, and one shared `view/watch` stream.
 */
export function createCanonicalNextHistoryReader(
  options: CreateCanonicalNextHistoryReaderOptions
): CanonicalNextHistoryReader {
  const { workspaceId, sessionId, transport } = options;
  const requestedMaxRows =
    options.maxRows !== undefined && Number.isFinite(options.maxRows) && options.maxRows >= 1
      ? Math.trunc(options.maxRows)
      : DEFAULT_MAX_ROWS;
  const maxDirectoryPageLimit = Math.min(requestedMaxRows, HARD_MAX_DIRECTORY_PAGE_LIMIT);
  const initialWatchRows =
    options.initialWatchRows !== undefined &&
    Number.isFinite(options.initialWatchRows) &&
    options.initialWatchRows >= 1
      ? Math.min(Math.trunc(options.initialWatchRows), maxDirectoryPageLimit)
      : options.maxRows !== undefined && Number.isFinite(options.maxRows) && options.maxRows >= 1
        ? maxDirectoryPageLimit
        : Math.min(DEFAULT_INITIAL_WATCH_ROWS, maxDirectoryPageLimit);
  const maxBytes =
    options.maxBytes !== undefined && Number.isFinite(options.maxBytes) && options.maxBytes >= 1
      ? Math.trunc(options.maxBytes)
      : DEFAULT_MAX_BYTES;
  const maxConcurrency =
    options.maxConcurrency !== undefined &&
    Number.isFinite(options.maxConcurrency) &&
    options.maxConcurrency >= 1
      ? Math.min(Math.trunc(options.maxConcurrency), DEFAULT_MAX_CONCURRENCY)
      : DEFAULT_MAX_CONCURRENCY;
  const maxCachedRows = Math.max(256, maxDirectoryPageLimit * 4);

  let invalidated = false;
  let invalidationReason: string | undefined;
  let disposed = false;
  let historySync: RoostHistorySyncState = { source: 'streams', phase: 'idle' };
  const historySyncListeners = new Set<() => void>();

  // Bounded LRU cache of the latest observed canonical row headers.
  const rowCache = new Map<string, NextMessageRow>();
  // Monotonic sequence assigned to live watch row updates so older in-flight
  // readHistoryPage RPCs never downgrade rowCache or returned directory rows.
  let watchSeq = 0;
  const rowWatchSeq = new Map<string, number>();
  const inFlightHeaders = new Map<string, Promise<NextMessageRow | undefined>>();
  const inFlightHydrations = new Map<string, Promise<SessionTurnRead>>();

  // Bound total concurrent non-watch RPCs so hydration, anchor lookups, and
  // directory paging never exhaust WindowClient::MAX_PENDING (32).
  let activeRpcCalls = 0;
  const highRpcWaiters: (() => void)[] = [];
  const normalRpcWaiters: (() => void)[] = [];
  const wakeNextRpcWaiter = () => {
    const next = highRpcWaiters.shift() ?? normalRpcWaiters.shift();
    if (next) next();
  };
  const withRpcSlot = async <T>(
    fn: () => Promise<T>,
    priority: 'high' | 'normal' = 'normal'
  ): Promise<T> => {
    assertAlive();
    if (activeRpcCalls >= maxConcurrency) {
      await new Promise<void>((resolve) => {
        if (priority === 'high') highRpcWaiters.push(resolve);
        else normalRpcWaiters.push(resolve);
      });
    }
    if (invalidated || disposed) {
      wakeNextRpcWaiter();
      assertAlive();
    }
    activeRpcCalls += 1;
    try {
      return await fn();
    } finally {
      activeRpcCalls -= 1;
      wakeNextRpcWaiter();
    }
  };
  const callReadRange = (
    params: Parameters<CanonicalHistoryTransport['readRange']>[0]
  ): Promise<NextRangeResult> => withRpcSlot(() => transport.readRange(params));

  // Shared watch state.
  const changeListeners = new Set<SessionDataChangeListener>();
  let watchGeneration = 0;
  let activeWatchHandle: CanonicalWatchHandle | null = null;
  let watchStarting = false;
  let hasReceivedSnapshot = false;
  let watchedPageIds: string[] = [];
  let watchedRows = new Map<string, NextMessageRow>();
  let watchedPageInfo: NextHistoryPageInfo | null = null;
  let watchedRevision = 0;
  let watchReconnectPending = false;
  let watchReconnectAttempts = 0;
  let watchReconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let initialPagePromise: Promise<SessionHistoryDirectoryPage> | null = null;
  let resolveInitialPage: ((page: SessionHistoryDirectoryPage) => void) | null = null;
  let rejectInitialPage: ((error: unknown) => void) | null = null;

  const isUnauthorizedReason = (reason?: string): boolean =>
    typeof reason === 'string' &&
    /\bunauthorized\b|\bforbidden\b|\bpermission[_ ]denied\b|\bscope[_ ]invalidated\b|\brevoked\b/i.test(
      reason
    );

  const isUnauthorizedError = (error: unknown): { unauthorized: boolean; reason?: string } => {
    if (!error || typeof error !== 'object') {
      return { unauthorized: false };
    }
    const rec = error as { code?: unknown; data?: unknown };
    const dataCode =
      rec.data && typeof rec.data === 'object'
        ? (rec.data as { code?: unknown }).code
        : undefined;
    const code =
      rec.code === 'unauthorized' || rec.code === 'forbidden'
        ? rec.code
        : dataCode === 'unauthorized' || dataCode === 'forbidden'
          ? dataCode
          : rec.code === -32006 || rec.code === -32002
            ? rec.code
            : undefined;
    if (code !== undefined) {
      return { unauthorized: true, reason: String(code) };
    }
    return { unauthorized: false };
  };

  const clearWatchReconnectTimer = () => {
    if (watchReconnectTimer !== undefined) {
      clearTimeout(watchReconnectTimer);
      watchReconnectTimer = undefined;
    }
  };

  const assertAlive = () => {
    if (invalidated) throw invalidatedError(invalidationReason);
    if (disposed) throw new Error('canonical_next_history_reader_disposed');
  };

  const clampLimit = (limit: number): number => {
    const normalized =
      Number.isFinite(limit) && limit >= 1 ? Math.trunc(limit) : maxDirectoryPageLimit;
    return Math.min(normalized, maxDirectoryPageLimit);
  };

  const clampBytes = (bytes: number): number => {
    const normalized = Number.isFinite(bytes) && bytes >= 1 ? Math.trunc(bytes) : maxBytes;
    return Math.min(normalized, maxBytes);
  };

  const updateHistorySync = (next: RoostHistorySyncState) => {
    if (syncStateEqual(historySync, next)) return;
    historySync = next;
    for (const listener of [...historySyncListeners]) listener();
  };

  const cacheRow = (
    row: NextMessageRow,
    options?: { fromWatch?: boolean; minWatchSeq?: number }
  ): NextMessageRow => {
    if (invalidated || disposed) return row;
    if (options?.fromWatch) {
      watchSeq += 1;
      rowWatchSeq.set(row.id, watchSeq);
    } else if (options?.minWatchSeq !== undefined) {
      const seenSeq = rowWatchSeq.get(row.id) ?? 0;
      if (seenSeq > options.minWatchSeq) {
        return rowCache.get(row.id) ?? watchedRows.get(row.id) ?? row;
      }
    }
    // Row versions are opaque content hashes (FNV-1a u32), not monotonic counters,
    // so newer authoritative snapshots/patches may carry a numerically smaller version.
    rowCache.delete(row.id);
    rowCache.set(row.id, row);
    while (rowCache.size > maxCachedRows) {
      const oldestKey = rowCache.keys().next().value;
      if (oldestKey === undefined) break;
      rowCache.delete(oldestKey);
      if (!watchedRows.has(oldestKey)) rowWatchSeq.delete(oldestKey);
    }
    return row;
  };

  const cacheRows = (
    items: readonly NextMessageRow[],
    options?: { fromWatch?: boolean; minWatchSeq?: number }
  ): NextMessageRow[] => items.map((row) => cacheRow(row, options));

  const toDirectoryPage = (
    page: NextHistoryPage,
    options?: { fromWatch?: boolean; minWatchSeq?: number }
  ): SessionHistoryDirectoryPage => {
    updateHistorySync(mapSyncState(page.info.sync, page.info.syncDetail));
    const effectiveItems = cacheRows(page.items, options);
    const hasMoreOlder = typeof page.info.before === 'string' && page.info.before.length > 0;
    const hasMoreNewer = typeof page.info.after === 'string' && page.info.after.length > 0;
    return {
      rows: effectiveItems.map(mapRowToDirectoryRow),
      hasMoreOlder,
      cursor: hasMoreOlder ? page.info.before : null,
      hasMoreNewer,
      forwardCursor: hasMoreNewer ? page.info.after : null,
    };
  };

  const settleInitialReject = (error: unknown) => {
    const reject = rejectInitialPage;
    resolveInitialPage = null;
    rejectInitialPage = null;
    reject?.(error);
  };

  const settleInitialResolve = (page: SessionHistoryDirectoryPage) => {
    const resolve = resolveInitialPage;
    resolveInitialPage = null;
    rejectInitialPage = null;
    resolve?.(page);
  };

  const closeActiveWatch = () => {
    clearWatchReconnectTimer();
    watchGeneration += 1;
    watchStarting = false;
    hasReceivedSnapshot = false;
    const handle = activeWatchHandle;
    activeWatchHandle = null;
    initialPagePromise = null;
    resolveInitialPage = null;
    rejectInitialPage = null;
    watchedPageIds = [];
    watchedRows.clear();
    watchedPageInfo = null;
    if (handle) {
      try {
        const result = handle.close();
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(() => {});
        }
      } catch {
        // Closing a stale watch must never throw during cleanup or invalidation.
      }
    }
  };

  const scheduleWatchReconnect = () => {
    if (
      disposed ||
      invalidated ||
      changeListeners.size === 0 ||
      watchReconnectTimer !== undefined
    ) {
      return;
    }
    const delayMs = Math.min(200 * 2 ** watchReconnectAttempts, 5_000);
    watchReconnectAttempts = Math.min(watchReconnectAttempts + 1, 5);
    watchReconnectPending = true;
    watchReconnectTimer = setTimeout(() => {
      watchReconnectTimer = undefined;
      if (disposed || invalidated || changeListeners.size === 0) return;
      void ensureSharedWatch();
    }, delayMs);
  };

  const emitChange = (change: SessionDataChange) => {
    for (const listener of [...changeListeners]) listener(change);
  };

  const wakeAllRpcWaiters = () => {
    while (highRpcWaiters.length > 0) {
      highRpcWaiters.shift()?.();
    }
    while (normalRpcWaiters.length > 0) {
      normalRpcWaiters.shift()?.();
    }
  };

  const poisonScope = (reason?: string) => {
    if (invalidated) return;
    invalidated = true;
    invalidationReason = reason;
    rowCache.clear();
    rowWatchSeq.clear();
    inFlightHeaders.clear();
    inFlightHydrations.clear();
    wakeAllRpcWaiters();
    if (reason && REFUSED_SYNC_DETAIL_RE.test(reason)) {
      updateHistorySync(mapSyncState('failed', reason));
    }
    const err = invalidatedError(reason);
    const pendingReject = rejectInitialPage;
    closeActiveWatch();
    pendingReject?.(err);
    emitChange({ kind: 'structure' });
  };

  const currentSnapshotPage = (): SessionHistoryDirectoryPage | null => {
    if (!hasReceivedSnapshot || !watchedPageInfo) return null;
    const items: NextMessageRow[] = [];
    for (const id of watchedPageIds) {
      const row = watchedRows.get(id);
      if (row) items.push(row);
    }
    return toDirectoryPage({
      revision: watchedRevision,
      items,
      info: watchedPageInfo,
    });
  };

  const handleWatchEvent = (gen: number, event: NextHistoryWatchEvent) => {
    if (gen !== watchGeneration || disposed) return;
    if (event.kind === 'invalidated') {
      poisonScope(event.reason);
      return;
    }
    if (invalidated) return;

    switch (event.kind) {
      case 'snapshot': {
        const page = event.page;
        watchReconnectAttempts = 0;
        const wasReconnecting = watchReconnectPending;
        watchReconnectPending = false;
        watchedRevision = page.revision;
        watchedPageInfo = page.info;
        watchedPageIds = page.items.map((row) => row.id);
        watchedRows = new Map(page.items.map((row) => [row.id, row]));
        const dirPage = toDirectoryPage(page, { fromWatch: true });
        if (!hasReceivedSnapshot) {
          hasReceivedSnapshot = true;
          settleInitialResolve(dirPage);
          if (wasReconnecting) emitChange({ kind: 'structure' });
        } else {
          emitChange({ kind: 'structure' });
        }
        return;
      }
      case 'append': {
        watchedRevision = event.revision;
        if (event.info) {
          watchedPageInfo = watchedPageInfo
            ? { ...watchedPageInfo, ...event.info }
            : {
                before: event.info.before ?? null,
                after: event.info.after ?? null,
                consistency: event.info.consistency ?? 'live',
                coverage: event.info.coverage ?? 'complete',
                coverageReason: event.info.coverageReason,
                anchor: event.info.anchor,
                sync: event.info.sync ?? 'local',
                syncDetail: event.info.syncDetail,
              };
          updateHistorySync(mapSyncState(watchedPageInfo.sync, watchedPageInfo.syncDetail));
        }
        const existingIds: string[] = [];
        const newIds: string[] = [];
        const seenBefore = new Set(watchedPageIds);
        for (const row of event.items) {
          cacheRow(row, { fromWatch: true });
          watchedRows.set(row.id, row);
          if (seenBefore.has(row.id)) {
            existingIds.push(row.id);
          } else {
            seenBefore.add(row.id);
            watchedPageIds.push(row.id);
            newIds.push(row.id);
          }
        }
        // Keep tracked watch IDs bounded.
        while (watchedPageIds.length > maxCachedRows) {
          const evicted = watchedPageIds.shift();
          if (evicted !== undefined) watchedRows.delete(evicted);
        }
        if (existingIds.length > 0) emitChange({ kind: 'changed', ids: existingIds });
        // Emit structure with exact ids so ConversationView's `applyCursorAppend`
        // fast path appends unseen turns without a full reload or silently dropping them.
        if (newIds.length > 0) emitChange({ kind: 'structure', ids: newIds });
        return;
      }
      case 'replaceRow': {
        watchedRevision = event.revision;
        const row = event.row;
        const existed = watchedRows.has(row.id);
        cacheRow(row, { fromWatch: true });
        watchedRows.set(row.id, row);
        if (!existed) {
          watchedPageIds.push(row.id);
          while (watchedPageIds.length > maxCachedRows) {
            const evicted = watchedPageIds.shift();
            if (evicted !== undefined) watchedRows.delete(evicted);
          }
          emitChange({ kind: 'structure', ids: [row.id] });
          return;
        }
        emitChange({ kind: 'changed', ids: [row.id] });
        return;
      }
      case 'replacePage': {
        const page = event.page;
        watchReconnectAttempts = 0;
        const wasReconnecting = watchReconnectPending;
        watchReconnectPending = false;
        const previousIds = watchedPageIds;
        const previousRows = watchedRows;
        const nextIds = page.items.map((row) => row.id);
        const sameOrder =
          previousIds.length === nextIds.length &&
          previousIds.every((id, index) => id === nextIds[index]);

        watchedRevision = page.revision;
        watchedPageInfo = page.info;
        watchedPageIds = nextIds;
        watchedRows = new Map(page.items.map((row) => [row.id, row]));
        const dirPage = toDirectoryPage(page, { fromWatch: true });

        if (!hasReceivedSnapshot) {
          hasReceivedSnapshot = true;
          settleInitialResolve(dirPage);
          if (wasReconnecting) emitChange({ kind: 'structure' });
          return;
        }
        if (sameOrder) {
          const changedIds: string[] = [];
          for (const row of page.items) {
            const prev = previousRows.get(row.id);
            if (!prev || !rowContentEqual(prev, row)) changedIds.push(row.id);
          }
          if (changedIds.length > 0) emitChange({ kind: 'changed', ids: changedIds });
          return;
        }
        emitChange({ kind: 'structure' });
        return;
      }
      case 'closed': {
        if (isUnauthorizedReason(event.reason)) {
          poisonScope(event.reason);
          return;
        }
        if (event.reason === 'scope_rebound') {
          watchReconnectAttempts = 0;
        }
        const hadSnapshot = hasReceivedSnapshot;
        const pendingReject = rejectInitialPage;
        closeActiveWatch();
        pendingReject?.(new Error(event.reason ?? 'next_history_watch_closed'));
        if (hadSnapshot || watchReconnectPending) {
          scheduleWatchReconnect();
        }
        return;
      }
    }
  };

  const ensureSharedWatch = (): Promise<SessionHistoryDirectoryPage> => {
    const cachedSnapshot = currentSnapshotPage();
    if (cachedSnapshot) return Promise.resolve(cachedSnapshot);
    if (initialPagePromise) return initialPagePromise;
    clearWatchReconnectTimer();

    const gen = (watchGeneration += 1);
    watchStarting = true;
    const promise = new Promise<SessionHistoryDirectoryPage>((resolve, reject) => {
      resolveInitialPage = resolve;
      rejectInitialPage = reject;
    });
    void promise.catch(() => {});
    initialPagePromise = promise;

    void transport
      .watchHistory(
        {
          workspaceId,
          sessionId,
          projection: 'turns',
          rows: initialWatchRows,
          bytes: maxBytes,
        },
        (event) => handleWatchEvent(gen, event)
      )
      .then(
        (handle) => {
          if (gen !== watchGeneration || invalidated || disposed || changeListeners.size === 0) {
            try {
              const result = handle.close();
              if (result && typeof (result as Promise<void>).catch === 'function') {
                void (result as Promise<void>).catch(() => {});
              }
            } catch {
              // Ignore stale close failures.
            }
            return;
          }
          watchStarting = false;
          activeWatchHandle = handle;
        },
        (error: unknown) => {
          if (gen !== watchGeneration) return;
          watchStarting = false;
          initialPagePromise = null;
          const authFailure = isUnauthorizedError(error);
          if (authFailure.unauthorized) {
            poisonScope(authFailure.reason);
            return;
          }
          if (resolveInitialPage || rejectInitialPage) {
            settleInitialReject(error);
          }
          if (watchReconnectPending) {
            scheduleWatchReconnect();
          }
        }
      );

    return promise;
  };

  const readPageAt = async (
    at: NextHistoryPosition,
    limit: number
  ): Promise<SessionHistoryDirectoryPage> => {
    assertAlive();
    const startWatchSeq = watchSeq;
    const page = await withRpcSlot(
      () =>
        transport.readHistoryPage({
          workspaceId,
          sessionId,
          projection: 'turns',
          at,
          rows: clampLimit(limit),
          bytes: maxBytes,
        }),
      'high'
    );
    assertAlive();
    return toDirectoryPage(page, { minWatchSeq: startWatchSeq });
  };

  const resolveHeaderRow = async (turnId: string): Promise<NextMessageRow | undefined> => {
    assertAlive();
    const cached = rowCache.get(turnId);
    if (cached) {
      rowCache.delete(turnId);
      rowCache.set(turnId, cached);
      return cached;
    }
    const existing = inFlightHeaders.get(turnId);
    if (existing) return await existing;
    const startWatchSeq = watchSeq;
    const promise = (async () => {
      const page = await withRpcSlot(
        () =>
          transport.readHistoryPage({
            workspaceId,
            sessionId,
            projection: 'turns',
            at: { anchor: turnId },
            rows: 1,
            bytes: maxBytes,
          }),
        'high'
      );
      assertAlive();
      updateHistorySync(mapSyncState(page.info.sync, page.info.syncDetail));
      const effectiveItems = cacheRows(page.items, { minWatchSeq: startWatchSeq });
      return effectiveItems.find((row) => row.id === turnId);
    })();
    inFlightHeaders.set(turnId, promise);
    try {
      return await promise;
    } finally {
      if (inFlightHeaders.get(turnId) === promise) inFlightHeaders.delete(turnId);
    }
  };

  const isStaleRangeError = (error: unknown): boolean => {
    if (!error || typeof error !== 'object') return false;
    const rec = error as { code?: unknown; data?: unknown };
    const dataCode =
      rec.data && typeof rec.data === 'object'
        ? (rec.data as { code?: unknown }).code
        : undefined;
    return rec.code === 'stale' || rec.code === -32004 || dataCode === 'stale';
  };

  const readBoundedFieldText = async (
    turnId: string,
    version: number,
    field: NextFieldTarget,
    options?: { readonly propagateStale?: boolean }
  ): Promise<string | undefined> => {
    assertAlive();
    let start: NextRangeStart = { offset: 0 };
    let data = '';
    for (let chunk = 0; chunk < MAX_HYDRATE_RANGE_CHUNKS; chunk += 1) {
      let result: NextRangeResult;
      try {
        result = await callReadRange({
          workspaceId,
          sessionId,
          id: turnId,
          version,
          field,
          start,
          bytes: maxBytes,
        });
      } catch (error) {
        if (invalidated) throw invalidatedError(invalidationReason);
        if (options?.propagateStale && isStaleRangeError(error)) throw error;
        void error;
        return chunk > 0 ? data : undefined;
      }
      assertAlive();
      data += result.data;
      if (result.next === null || data.length >= maxBytes * MAX_HYDRATE_RANGE_CHUNKS) break;
      start = result.next;
    }
    return data;
  };

  const hydrateTurnUncached = async (
    turnId: string,
    allowStaleRetry = true
  ): Promise<SessionTurnRead> => {
    assertAlive();
    const row = await resolveHeaderRow(turnId);
    assertAlive();
    if (!row) return { state: 'missing' };
    if (row.detail.kind === 'unavailable') {
      return { state: 'unavailable', reason: 'incomplete' };
    }

    if (row.detail.kind === 'message') {
      const role = normalizeRole(row.detail.role);
      let bodyText = row.body;
      if (row.detail.truncated) {
        try {
          const fetched = await readBoundedFieldText(
            row.id,
            row.version,
            { kind: 'body' },
            { propagateStale: allowStaleRetry }
          );
          if (fetched !== undefined && fetched.length > 0) bodyText = fetched;
        } catch (error) {
          if (allowStaleRetry && isStaleRangeError(error)) {
            rowCache.delete(turnId);
            return hydrateTurnUncached(turnId, false);
          }
        }
      }
      const userTurnId = role !== 'user' ? nonEmptyString(row.detail.turnId) : undefined;
      const turn: SessionTurn = {
        id: row.id,
        role,
        timestamp: '',
        ...(userTurnId ? { userTurnId } : {}),
        ...(bodyText.length > 0 ? { items: [{ type: 'text', text: bodyText }] } : { items: [] }),
        fileDiff: [],
      };
      return { state: 'ready', turn };
    }

    const detail = row.detail;
    const role = normalizeRole(detail.role);
    const itemCount = effectiveItemCount(detail);
    const planCount = nonNegativeInt(detail.planCount);
    const fileDiffCount = nonNegativeInt(detail.fileDiffCount);
    const needsTurnMetadata =
      detail.hasTurnMetadata === true ||
      (typeof detail.authorKind === 'string' &&
        detail.authorKind.length > 0 &&
        detail.authorKind !== 'human');

    let blocksRaw: string | undefined;
    let planRaw: string | undefined;
    let fileDiffsRaw: string | undefined;
    let userInputRaw: string | undefined;
    try {
      [blocksRaw, planRaw, fileDiffsRaw, userInputRaw] = await Promise.all([
        itemCount > 0
          ? readBoundedFieldText(
              row.id,
              row.version,
              { kind: 'blocks' },
              { propagateStale: allowStaleRetry }
            )
          : Promise.resolve(undefined),
        planCount > 0
          ? readBoundedFieldText(
              row.id,
              row.version,
              { kind: 'plan' },
              { propagateStale: allowStaleRetry }
            )
          : Promise.resolve(undefined),
        fileDiffCount > 0
          ? readBoundedFieldText(
              row.id,
              row.version,
              { kind: 'fileDiffs' },
              { propagateStale: allowStaleRetry }
            )
          : Promise.resolve(undefined),
        needsTurnMetadata
          ? readBoundedFieldText(
              row.id,
              row.version,
              { kind: 'userInput' },
              { propagateStale: allowStaleRetry }
            )
          : Promise.resolve(undefined),
      ]);
    } catch (error) {
      if (allowStaleRetry && isStaleRangeError(error)) {
        const latestWatched = watchedRows.get(turnId);
        if (latestWatched && latestWatched.version !== row.version) {
          cacheRow(latestWatched);
        } else {
          rowCache.delete(turnId);
        }
        return hydrateTurnUncached(turnId, false);
      }
      throw error;
    }
    assertAlive();

    const timestampMs = finiteNumber(detail.timestampMs);
    let items: unknown[] | undefined =
      blocksRaw !== undefined ? parseItemsPayload(blocksRaw, timestampMs) : undefined;
    if (!items || (items.length === 0 && row.body.length > 0 && itemCount > 0)) {
      items = row.body.length > 0 ? [{ type: 'text', text: row.body }] : [];
    }

    const plan = planRaw !== undefined ? parsePlanPayload(planRaw) : undefined;
    const fileDiff = fileDiffsRaw !== undefined ? (parseFileDiffsPayload(fileDiffsRaw) ?? []) : [];
    const parsedMeta = userInputRaw !== undefined ? parseJsonSafe(userInputRaw) : undefined;
    const turnMeta = isRecord(parsedMeta) ? parsedMeta : undefined;

    const status = normalizeStatus(detail.status);
    const cancellationReason = normalizeCancellationReason(detail.cancellationReason);
    const userTurnId = nonEmptyString(detail.userTurnId);
    const acpTurnId = nonEmptyString(detail.acpTurnId);
    const startedAt = finiteNumber(detail.startedAtMs);
    const endedAt = finiteNumber(detail.endedAtMs);
    const permissionWaitMs = finiteNumber(detail.permissionWaitMs);
    const userId = nonEmptyString(detail.userId);
    const author = buildAuthor(detail, role, turnMeta?.author);
    const modelInfo = buildModelInfo(detail);
    const tokenUsage = buildTokenUsage(detail);
    const summaryInputConfig = role === 'user' ? buildSummaryInputConfig(detail) : undefined;
    const metaInputConfig =
      role === 'user' && isRecord(turnMeta?.inputConfig) ? turnMeta.inputConfig : undefined;
    const inputConfig =
      summaryInputConfig || metaInputConfig
        ? { ...(summaryInputConfig ?? {}), ...(metaInputConfig ?? {}) }
        : undefined;
    const sendStatus = turnMeta?.sendStatus === 'timeout' ? 'timeout' : undefined;
    const queueRevisionId = nonEmptyString(turnMeta?.queueRevisionId);
    const threadRoots = nonEmptyString(turnMeta?.threadRoots);

    const turn: SessionTurn = {
      id: row.id,
      role,
      timestamp: formatTimestamp(detail.timestampMs),
      ...(userTurnId ? { userTurnId } : {}),
      ...(acpTurnId ? { acpTurnId } : {}),
      items,
      ...(plan !== undefined ? { plan } : {}),
      ...(typeof detail.read === 'boolean' ? { read: detail.read } : {}),
      ...(userId ? { userId } : {}),
      ...(author ? { author } : {}),
      ...(modelInfo ? { modelInfo } : {}),
      ...(tokenUsage ? { tokenUsage } : {}),
      ...(turnMeta?.scheduleRun !== undefined ? { scheduleRun: turnMeta.scheduleRun } : {}),
      ...(turnMeta?.derivedFrom !== undefined ? { derivedFrom: turnMeta.derivedFrom } : {}),
      ...(typeof turnMeta?.queuedInput === 'boolean' ? { queuedInput: turnMeta.queuedInput } : {}),
      ...(queueRevisionId ? { queueRevisionId } : {}),
      fileDiff,
      ...(status ? { status } : {}),
      ...(cancellationReason ? { cancellationReason } : {}),
      ...(inputConfig ? { inputConfig } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(permissionWaitMs !== undefined ? { permissionWaitMs } : {}),
      ...(threadRoots ? { threadRoots } : {}),
      ...(typeof detail.finished === 'boolean' ? { finished: detail.finished } : {}),
      ...(sendStatus ? { sendStatus } : {}),
    };
    return { state: 'ready', turn };
  };

  const hydrateTurn = async (turnId: string): Promise<SessionTurnRead> => {
    assertAlive();
    const cachedVersion = rowCache.get(turnId)?.version;
    const key = cachedVersion !== undefined ? `${turnId}@${cachedVersion}` : turnId;
    const existing = inFlightHydrations.get(key);
    if (existing) return await existing;
    const promise = hydrateTurnUncached(turnId);
    inFlightHydrations.set(key, promise);
    try {
      return await promise;
    } finally {
      if (inFlightHydrations.get(key) === promise) inFlightHydrations.delete(key);
    }
  };

  const reader: CanonicalNextHistoryReader = {
    maxDirectoryPageLimit,
    count: unsupported('count'),
    readAt: unsupported('readAt'),
    readRange: unsupported('readRange'),
    readDirectory: unsupported('readDirectory'),
    readAll: unsupported('readAll'),
    readTurnOutput: unsupported('readTurnOutput'),

    readTurn: (turnId) => hydrateTurn(turnId),
    readTurnForDisplay: (turnId) => hydrateTurn(turnId),
    readTurns: async (turnIds) => {
      assertAlive();
      return await runBounded(turnIds, maxConcurrency, (turnId) => hydrateTurn(turnId));
    },

    readSubagentRun: async (turnId, subagentSessionId, runId) => {
      assertAlive();
      const row = await resolveHeaderRow(turnId);
      assertAlive();
      if (!row) return undefined;
      try {
        const raw = await readBoundedFieldText(turnId, row.version, {
          kind: 'subagentRun',
          sessionId: subagentSessionId,
          runId,
        });
        assertAlive();
        if (raw === undefined) return undefined;
        const parsed = parseJsonSafe(raw);
        return isRecord(parsed) ? (parsed as SessionSubagentRun) : undefined;
      } catch (error) {
        if (invalidated) throw invalidatedError(invalidationReason);
        void error;
        return undefined;
      }
    },

    readFieldRange: async ({ turnId, field, offset, maxBytes: requestedBytes, version }) => {
      assertAlive();
      const target = parseFieldTarget(field);
      if (!target) return null;
      let resolvedVersion: number;
      if (version !== undefined) {
        const parsed = Number(version);
        resolvedVersion = Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
      } else {
        const header = await resolveHeaderRow(turnId);
        assertAlive();
        if (!header) return null;
        resolvedVersion = header.version;
      }
      const startOffset = Number.isFinite(offset) && offset >= 0 ? Math.trunc(offset) : 0;
      const result: NextRangeResult = await callReadRange({
        workspaceId,
        sessionId,
        id: turnId,
        version: resolvedVersion,
        field: target,
        start: { offset: startOffset },
        bytes: clampBytes(requestedBytes),
      });
      assertAlive();
      const resultStartOffset =
        typeof result.start === 'number'
          ? result.start
          : 'offset' in result.start
            ? result.start.offset
            : startOffset;
      return {
        turnId: result.id,
        field,
        version: String(result.version),
        startOffset: resultStartOffset,
        content: result.data,
        nextOffset: result.next && 'offset' in result.next ? result.next.offset : null,
      } satisfies SessionFieldRangeRead;
    },

    readLatestDirectoryPage: (limit) => readPageAt('tail', limit),
    readOldestDirectoryPage: (limit) => readPageAt('head', limit),
    readOlderDirectoryPage: (cursor, limit) => readPageAt({ before: cursor }, limit),
    readNewerDirectoryPage: (cursor, limit) => readPageAt({ after: cursor }, limit),
    readAnchorPage: async (turnId, limit) => {
      assertAlive();
      const page = await readPageAt({ anchor: turnId }, limit);
      return page.rows.length > 0 ? page : null;
    },

    compareTurnOrder: async (leftTurnId, rightTurnId) => {
      assertAlive();
      const ordering = await withRpcSlot(() =>
        transport.readTurnOrder({
          workspaceId,
          sessionId,
          left: leftTurnId,
          right: rightTurnId,
        })
      );
      assertAlive();
      switch (ordering) {
        case 'before':
          return -1;
        case 'equal':
          return 0;
        case 'after':
          return 1;
        case 'unknown':
          return null;
      }
    },

    readSessionFacts: async () => {
      assertAlive();
      const facts = await withRpcSlot(() => transport.readSessionFacts({ workspaceId, sessionId }));
      assertAlive();
      if (!facts) return null;
      updateHistorySync(mapSyncState(facts.sync));
      const latestGoal = isGoalPayload(facts.latestGoal) ? facts.latestGoal : null;
      const latestProposedPlan = isProposedPlanPayload(facts.latestProposedPlan)
        ? facts.latestProposedPlan
        : null;
      const pendingPermissionIds = Array.isArray(facts.pendingPermissionIds)
        ? facts.pendingPermissionIds.filter((id): id is string => typeof id === 'string')
        : [];
      const scheduledTaskRefs = Array.isArray(facts.scheduledTaskRefs)
        ? mapScheduledTaskRefs(facts.scheduledTaskRefs)
        : [];
      return {
        latestGoal,
        latestProposedPlan,
        pendingPermissionIds,
        scheduledTaskRefs,
        editedFileCount: nonNegativeInt(facts.editedFileCount),
      } satisfies SessionTurnFactsSnapshot;
    },

    observe(listener): SessionObservation {
      if (invalidated || disposed) {
        const err = invalidated
          ? invalidatedError(invalidationReason)
          : new Error('canonical_next_history_reader_disposed');
        const initialPage = Promise.reject<SessionHistoryDirectoryPage>(err);
        const initial = Promise.reject<readonly SessionDirectoryRow[]>(err);
        void initialPage.catch(() => {});
        void initial.catch(() => {});
        return { initial, initialPage, unsubscribe: () => {} };
      }
      changeListeners.add(listener);
      let active = true;
      const sharedInitialPage = ensureSharedWatch();
      const initialPage = sharedInitialPage.then((page) => {
        if (!active) throw new Error('Observation closed');
        assertAlive();
        return page;
      });
      const initial = initialPage.then((page) => page.rows);
      void initialPage.catch(() => {});
      void initial.catch(() => {});
      return {
        initial,
        initialPage,
        unsubscribe: () => {
          if (!active) return;
          active = false;
          changeListeners.delete(listener);
          if (
            changeListeners.size === 0 &&
            (activeWatchHandle || watchStarting || watchReconnectTimer !== undefined)
          ) {
            watchReconnectPending = false;
            const pendingReject = rejectInitialPage;
            closeActiveWatch();
            pendingReject?.(new Error('Observation closed'));
          }
        },
      };
    },

    getHistorySync: () => historySync,
    subscribeHistorySync: (listener) => {
      historySyncListeners.add(listener);
      return () => {
        historySyncListeners.delete(listener);
      };
    },
    isInvalidated: () => invalidated,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      inFlightHeaders.clear();
      inFlightHydrations.clear();
      wakeAllRpcWaiters();
      const pendingReject = rejectInitialPage;
      closeActiveWatch();
      pendingReject?.(new Error('canonical_next_history_reader_disposed'));
      rowCache.clear();
      rowWatchSeq.clear();
      changeListeners.clear();
      historySyncListeners.clear();
    },
  };

  return reader;
}
