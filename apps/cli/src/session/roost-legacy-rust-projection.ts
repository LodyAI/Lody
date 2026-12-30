import {
  applyRoostMessageState,
  isValidRoostBusinessId,
  normalizeRoostSessionEntry,
  type SessionEntry,
} from '@lody/shared/session-data';
import { isLocalWorkspaceId } from '@lody/shared/platform-kind';

/** Deterministic ISO timestamp used when a legacy Rust turn record carries no timestamp. */
export const LEGACY_RUST_DEFAULT_TIMESTAMP = '1970-01-01T00:00:00.000Z';

const LEGACY_RUST_TURN_KEYS = new Set([
  'id',
  'lodyTurnId',
  'authorUserId',
  'userPrompt',
  'assistantBlocks',
  'outcome',
]);

const LEGACY_TEXT_BLOCK_KEYS = new Set(['kind', 'text']);
const LEGACY_TOOL_CALL_BLOCK_KEYS = new Set([
  'kind',
  'tool_call_id',
  'title',
  'status',
  'tool_kind',
  'raw_input',
  'raw_output',
  'content',
  'meta',
  'locations',
  'tool_name',
]);
const LEGACY_PERMISSION_BLOCK_KEYS = new Set([
  'kind',
  'request_id',
  'tool_call_id',
  'resolved_option_id',
]);
const LEGACY_OUTCOMES = new Set(['finished', 'canceled', 'failed']);
const LEGACY_ASSISTANT_CURSOR_PREFIX = 'legacy-assistant:';
const HEX_32 = /^[0-9a-f]{32}$/;

export type LegacyRustOutcome = 'finished' | 'canceled' | 'failed';

export type LegacyRustHistoryBlock =
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'tool_call';
      readonly tool_call_id: string;
      readonly title: string;
      readonly status: string;
      readonly tool_kind?: string | null;
      readonly raw_input?: unknown;
      readonly raw_output?: unknown;
      readonly content?: unknown;
      readonly meta?: unknown;
      readonly locations?: readonly unknown[];
      readonly tool_name?: string | null;
    }
  | {
      readonly kind: 'permission_request';
      readonly request_id: string;
      readonly tool_call_id: string;
      readonly resolved_option_id?: string | null;
    };

export type LegacyRustTurnRecord = {
  readonly id: string;
  readonly lodyTurnId: string;
  readonly authorUserId?: string | null;
  readonly userPrompt: string;
  readonly assistantBlocks: readonly LegacyRustHistoryBlock[];
  readonly outcome?: LegacyRustOutcome | null;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasOnlyKeys = (value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean => {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return false;
  }
  return true;
};

const isOptionalNullableString = (value: unknown): boolean =>
  value === undefined || value === null || typeof value === 'string';

const isValidLegacyRustBlock = (block: unknown): block is LegacyRustHistoryBlock => {
  if (!isPlainObject(block) || typeof block.kind !== 'string') return false;
  switch (block.kind) {
    case 'text':
      return hasOnlyKeys(block, LEGACY_TEXT_BLOCK_KEYS) && typeof block.text === 'string';
    case 'tool_call':
      return (
        hasOnlyKeys(block, LEGACY_TOOL_CALL_BLOCK_KEYS) &&
        typeof block.tool_call_id === 'string' &&
        typeof block.title === 'string' &&
        typeof block.status === 'string' &&
        isOptionalNullableString(block.tool_kind) &&
        isOptionalNullableString(block.tool_name) &&
        (block.locations === undefined || Array.isArray(block.locations))
      );
    case 'permission_request':
      return (
        hasOnlyKeys(block, LEGACY_PERMISSION_BLOCK_KEYS) &&
        typeof block.request_id === 'string' &&
        typeof block.tool_call_id === 'string' &&
        isOptionalNullableString(block.resolved_option_id)
      );
    default:
      return false;
  }
};

/** Only implicit local plaintext owner sessions may project legacy Rust turn primaries. */
export const isLegacyRustProjectionEligible = (options: {
  readonly workspaceId?: string;
  readonly encryptedRepositoryDirectory?: string;
  readonly remotePeerWrite?: boolean;
}): boolean =>
  !options.remotePeerWrite &&
  !options.encryptedRepositoryDirectory &&
  typeof options.workspaceId === 'string' &&
  isLocalWorkspaceId(options.workspaceId);

/**
 * Strictly recognize an unprojected Rust `HistoryTurnRecord` written into a
 * Roost v1 primary (`{id, lodyTurnId, userPrompt, authorUserId, assistantBlocks, outcome}`
 * with no `role` or `timestamp`).
 */
export function isLegacyRustTurnRecord(
  value: unknown,
  businessId?: unknown
): value is LegacyRustTurnRecord {
  if (businessId !== undefined && !isValidRoostBusinessId(businessId)) return false;
  if (!isPlainObject(value)) return false;
  if ('role' in value || 'timestamp' in value) return false;
  if (!hasOnlyKeys(value, LEGACY_RUST_TURN_KEYS)) return false;
  if (!isValidRoostBusinessId(value.id) || !isValidRoostBusinessId(value.lodyTurnId)) return false;
  if (value.id !== value.lodyTurnId) return false;
  if (businessId !== undefined && value.id !== businessId) return false;
  if (!isOptionalNullableString(value.authorUserId)) return false;
  if (typeof value.userPrompt !== 'string') return false;
  if (!Array.isArray(value.assistantBlocks)) return false;
  if (!value.assistantBlocks.every(isValidLegacyRustBlock)) return false;
  if (
    value.outcome !== undefined &&
    value.outcome !== null &&
    (typeof value.outcome !== 'string' || !LEGACY_OUTCOMES.has(value.outcome))
  ) {
    return false;
  }
  return true;
}

/**
 * Resolve the effective legacy Rust turn record from an immutable primary and
 * ascending `lody-message-state` v1 records without mutating stored payloads.
 */
export function resolveLegacyRustTurnRecord(
  primaryContent: unknown,
  primaryTurnId: string,
  businessId: string,
  stateContents: readonly unknown[]
): LegacyRustTurnRecord | undefined {
  if (!isLegacyRustTurnRecord(primaryContent, businessId)) return undefined;
  for (let i = stateContents.length - 1; i >= 0; i -= 1) {
    try {
      const next = applyRoostMessageState(primaryContent, primaryTurnId, stateContents[i]);
      if (isLegacyRustTurnRecord(next, businessId)) {
        return next;
      }
    } catch {
      // Ignore invalid state deltas and fall back to earlier valid state or primary.
    }
  }
  return primaryContent;
}

/** Synthetic pagination cursor distinguishing a projected assistant row from its user row. */
export const legacyAssistantCursor = (turnIdHex: string): string =>
  `${LEGACY_ASSISTANT_CURSOR_PREFIX}${turnIdHex}`;

export const parseLegacyAssistantCursor = (cursor: string): string | undefined => {
  if (!cursor.startsWith(LEGACY_ASSISTANT_CURSOR_PREFIX)) return undefined;
  const hex = cursor.slice(LEGACY_ASSISTANT_CURSOR_PREFIX.length);
  return HEX_32.test(hex) ? hex : undefined;
};

export const hasLegacyRustAssistant = (turn: LegacyRustTurnRecord): boolean =>
  turn.assistantBlocks.length > 0 || turn.outcome === 'finished';

/**
 * Read-only projection mirroring Rust `turn_record_to_raw_entries`, adapted to
 * Node's session-entry and `MessageAuthor` v1 contracts.
 *
 * Unknown outcomes (`null`/`undefined`) map to `delivery_unknown` rather than
 * `pending` so legacy records can never be re-dispatched or re-executed.
 */
export function projectLegacyRustTurnEntries(
  record: LegacyRustTurnRecord,
  businessId: string,
  defaultTimestamp = LEGACY_RUST_DEFAULT_TIMESTAMP
): SessionEntry[] {
  const userStatus =
    record.outcome === 'finished'
      ? 'handled'
      : record.outcome === 'canceled'
        ? 'canceled'
        : record.outcome === 'failed'
          ? 'failed'
          : 'delivery_unknown';

  const trimmedAuthorId = typeof record.authorUserId === 'string' ? record.authorUserId.trim() : '';
  const userEntry: Record<string, unknown> = {
    id: businessId,
    role: 'user',
    status: userStatus,
    timestamp: defaultTimestamp,
    ...(typeof record.authorUserId === 'string' && trimmedAuthorId.length > 0
      ? {
          userId: record.authorUserId,
          ...(trimmedAuthorId.length <= 256
            ? { author: { v: 1, kind: 'human', userId: trimmedAuthorId } }
            : {}),
        }
      : {}),
    items: [{ type: 'text', text: record.userPrompt }],
  };

  const entries: SessionEntry[] = [normalizeRoostSessionEntry(businessId, userEntry)];

  if (hasLegacyRustAssistant(record)) {
    const items: Record<string, unknown>[] = [];
    for (const block of record.assistantBlocks) {
      if (block.kind === 'text') {
        items.push({ type: 'text', text: block.text });
      } else if (block.kind === 'tool_call') {
        items.push({
          type: 'tool_call',
          toolCallId: block.tool_call_id,
          title: block.title,
          status: block.status,
        });
      }
      // `permission_request` blocks are omitted to match `turn_record_to_raw_entries`;
      // the raw Roost frame remains untouched in storage.
    }
    const assistantId = `assistant:${businessId}`;
    entries.push(
      normalizeRoostSessionEntry(assistantId, {
        id: assistantId,
        userTurnId: businessId,
        role: 'assistant',
        timestamp: defaultTimestamp,
        finished: record.outcome !== undefined && record.outcome !== null,
        items,
      })
    );
  }

  return entries;
}
