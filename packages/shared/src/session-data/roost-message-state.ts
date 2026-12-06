import { z } from 'zod';
import { automationOriginSchema } from '../automations/contracts';
import { MemoryBindingSchema } from '../memory-provider';
import { normalizeSessionTurnInputConfig, PermissionOutcomeSchema } from '../message-schemas';
import {
  decodeE2eeIntentRecord,
  E2EE_INTENT_KIND,
  hasUnsafePrototypeOrProtoKey,
} from '../e2ee-execution-intent';
import type { PermissionOutcome } from '../message';
import type { SessionEntry } from './domain';

const indexSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const pathSchema = z.array(
  z.union([z.object({ key: z.string() }).strict(), z.object({ index: indexSchema }).strict()])
);

export const ROOST_MESSAGE_STATE_FORMAT = 'lody-message-state' as const;

export const RoostMessageStatePatchSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('set'), path: pathSchema, contentJson: z.string() }).strict(),
  z.object({ kind: z.literal('remove'), path: pathSchema }).strict(),
  z.object({ kind: z.literal('appendText'), path: pathSchema, text: z.string() }).strict(),
  z
    .object({
      kind: z.literal('spliceText'),
      path: pathSchema,
      index: indexSchema,
      delete: indexSchema,
      text: z.string(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('spliceArray'),
      path: pathSchema,
      index: indexSchema,
      delete: indexSchema,
      valuesJson: z.string(),
    })
    .strict(),
]);

export type RoostMessageStatePatch = z.infer<typeof RoostMessageStatePatchSchema>;

export const RoostMessageStateDeltaSchema = z
  .object({
    format: z.literal(ROOST_MESSAGE_STATE_FORMAT),
    version: z.literal(1),
    primaryTurnId: z.string().regex(/^[0-9a-f]{32}$/),
    patches: z.array(RoostMessageStatePatchSchema),
  })
  .strict();

export type RoostMessageStateDelta = z.infer<typeof RoostMessageStateDeltaSchema>;

export type RoostPermissionResponseRecord = {
  readonly requestId: string;
  readonly assistantBusinessId: string;
  readonly outcome: PermissionOutcome;
  readonly sealed?: boolean;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const scalarUtf16Offset = (text: string, scalarIndex: number): number | undefined => {
  if (!Number.isSafeInteger(scalarIndex) || scalarIndex < 0 || scalarIndex > text.length)
    return undefined;
  let utf16Index = 0;
  let count = 0;
  for (const ch of text) {
    if (count === scalarIndex) return utf16Index;
    utf16Index += ch.length;
    count += 1;
  }
  return count === scalarIndex ? utf16Index : undefined;
};

const parseJsonPayload = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Roost state content operation is invalid');
  }
};

const applyRoostStatePatch = (root: unknown, patch: RoostMessageStatePatch): unknown => {
  const removed = Symbol('removed');

  const editLeaf = (value: unknown): { value: unknown } | undefined => {
    if (patch.kind === 'set') return { value: parseJsonPayload(patch.contentJson) };
    if (patch.kind === 'remove') return { value: removed };
    if (patch.kind === 'spliceArray') {
      const values = parseJsonPayload(patch.valuesJson);
      if (
        !Array.isArray(value) ||
        !Array.isArray(values) ||
        patch.index > value.length ||
        patch.delete > value.length - patch.index
      )
        return undefined;
      return {
        value: value.slice(0, patch.index).concat(values, value.slice(patch.index + patch.delete)),
      };
    }
    if (typeof value !== 'string') return undefined;
    if (patch.kind === 'appendText') return { value: value + patch.text };
    const from = scalarUtf16Offset(value, patch.index);
    const to = scalarUtf16Offset(value, patch.index + patch.delete);
    if (from === undefined || to === undefined) return undefined;
    return { value: value.slice(0, from) + patch.text + value.slice(to) };
  };

  const visit = (parent: unknown, depth: number): { value: unknown } | undefined => {
    if (depth === patch.path.length) return editLeaf(parent);
    const part = patch.path[depth];
    if (!part) return undefined;
    const isArray = Array.isArray(parent);
    if (isArray) {
      if (!('index' in part) || part.index < 0 || part.index >= parent.length) return undefined;
    } else if (!isPlainObject(parent) || !('key' in part)) {
      return undefined;
    }
    const key: string | number = 'key' in part ? part.key : part.index;
    const exists = Object.hasOwn(parent as object, key);
    if (!exists && (depth !== patch.path.length - 1 || patch.kind !== 'set')) return undefined;
    const existing = exists ? Reflect.get(parent as object, key) : undefined;
    const changed = visit(existing, depth + 1);
    if (!changed || (isArray && changed.value === removed)) return undefined;
    const copy = isArray ? parent.slice() : { ...(parent as Record<string, unknown>) };
    if (changed.value === removed) {
      Reflect.deleteProperty(copy, key);
    } else {
      Object.defineProperty(copy, key, {
        value: changed.value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return { value: copy };
  };

  const staged = visit(root, 0);
  if (!staged || staged.value === removed) {
    throw new Error('Roost state content operation is invalid');
  }
  return staged.value;
};

export function applyRoostMessageState(
  primary: unknown,
  primaryTurnId: string,
  stored: unknown
): unknown {
  if (isPlainObject(stored) && typeof stored.id === 'string') {
    return structuredClone(stored);
  }
  const delta = RoostMessageStateDeltaSchema.parse(stored);
  if (delta.primaryTurnId !== primaryTurnId) {
    throw new Error('Roost state primary mismatch');
  }
  let current: unknown = primary;
  for (const patch of delta.patches) {
    current = applyRoostStatePatch(current, patch);
  }
  return current;
}

export function parseRoostPermissionResponse(
  requestId: string,
  content: unknown,
  sealed: boolean
): RoostPermissionResponseRecord | undefined {
  if (!sealed || !isPlainObject(content)) return undefined;
  const assistantBusinessId = content.assistantBusinessId;
  if (typeof assistantBusinessId !== 'string' || !assistantBusinessId.trim()) return undefined;
  if (hasUnsafePrototypeOrProtoKey(content.outcome)) return undefined;
  const outcome = PermissionOutcomeSchema.safeParse(content.outcome);
  if (!outcome.success) return undefined;
  return {
    requestId,
    assistantBusinessId,
    outcome: outcome.data as PermissionOutcome,
    sealed: true,
  };
}

export function collectPendingPermissionRequestIds(entry: unknown): string[] {
  if (!isPlainObject(entry) || entry.role !== 'assistant' || !Array.isArray(entry.items)) {
    return [];
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of entry.items) {
    if (!isPlainObject(item) || item.type !== 'tool_call') continue;
    const req = item.permissionRequest;
    if (!isPlainObject(req) || req.outcome !== undefined) continue;
    if (typeof req.requestId !== 'string' || !req.requestId.trim() || seen.has(req.requestId))
      continue;
    seen.add(req.requestId);
    ids.push(req.requestId);
  }
  return ids;
}

/**
 * Overlay sealed permission responses onto pending assistant tool calls.
 * An outcome already recorded on the assistant body or its state record is
 * authoritative (written by the execution machine) and is never overwritten.
 */
export function applyRoostPermissionResponses<T>(
  entry: T,
  permissionResponses: readonly RoostPermissionResponseRecord[],
  options?: { readonly requireE2eeIntent?: boolean }
): T {
  if (
    !permissionResponses.length ||
    !isPlainObject(entry) ||
    entry.role !== 'assistant' ||
    typeof entry.id !== 'string' ||
    !Array.isArray(entry.items)
  ) {
    return entry;
  }
  const earliestByRequest = new Map<string, PermissionOutcome>();
  for (const response of permissionResponses) {
    if (response.sealed === false) continue;
    if (response.assistantBusinessId !== entry.id) continue;
    if (earliestByRequest.has(response.requestId)) continue;
    if (hasUnsafePrototypeOrProtoKey(response.outcome)) continue;
    const parsed = PermissionOutcomeSchema.safeParse(response.outcome);
    if (!parsed.success) continue;
    if (options?.requireE2eeIntent) {
      if (!Object.hasOwn(parsed.data, 'e2eeIntent')) continue;
      const intent = decodeE2eeIntentRecord((parsed.data as { e2eeIntent?: unknown }).e2eeIntent);
      if (!intent || intent.kind !== E2EE_INTENT_KIND.permissionResponse) continue;
    }
    earliestByRequest.set(response.requestId, parsed.data as PermissionOutcome);
  }
  if (!earliestByRequest.size) return entry;

  let changed = false;
  const nextItems = entry.items.map((item) => {
    if (!isPlainObject(item) || item.type !== 'tool_call') return item;
    const req = item.permissionRequest;
    if (!isPlainObject(req) || req.outcome !== undefined || typeof req.requestId !== 'string') {
      return item;
    }
    const outcome = earliestByRequest.get(req.requestId);
    if (!outcome) return item;
    changed = true;
    return {
      ...item,
      permissionRequest: {
        ...req,
        outcome: sanitizeRoostBigInts(structuredClone(outcome)) as PermissionOutcome,
      },
    };
  });
  if (!changed) return entry;
  return { ...entry, items: nextItems } as T;
}

function roostValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!roostValuesEqual(left[i], right[i])) return false;
    }
    return true;
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
    const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
      if (!roostValuesEqual(left[key], right[key])) return false;
    }
    return true;
  }
  return false;
}

function sanitizeRoostBigInts(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = sanitizeRoostBigInts(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? mapped : value;
  }
  if (isPlainObject(value)) {
    let changed = false;
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__') {
        changed = true;
        continue;
      }
      const next = sanitizeRoostBigInts(item);
      if (next !== item) changed = true;
      Object.defineProperty(copy, key, {
        value: next,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return changed ? copy : value;
  }
  return value;
}

function sanitizeRoostInputConfigValue(value: unknown): unknown {
  if (!isPlainObject(value)) return undefined;
  try {
    normalizeSessionTurnInputConfig(value);
    return value;
  } catch {
    const sanitized: Record<string, unknown> = { ...value };
    if (
      sanitized.memory !== undefined &&
      !MemoryBindingSchema.safeParse(sanitized.memory).success
    ) {
      delete sanitized.memory;
    }
    if (
      sanitized._lodyAutomation !== undefined &&
      !automationOriginSchema.safeParse(sanitized._lodyAutomation).success
    ) {
      delete sanitized._lodyAutomation;
    }
    try {
      normalizeSessionTurnInputConfig(sanitized);
      return sanitized;
    } catch {
      delete sanitized.inputBlocks;
      try {
        normalizeSessionTurnInputConfig(sanitized);
        return sanitized;
      } catch {
        return undefined;
      }
    }
  }
}

function stripDeliveryKind(value: unknown): unknown {
  if (!isPlainObject(value) || !('_lodyDeliveryKind' in value)) return value;
  const { _lodyDeliveryKind: _, ...rest } = value;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function isDispatchScalarFieldValid(key: string, value: unknown): boolean {
  if (value === undefined) return true;
  switch (key) {
    case 'status':
      return typeof value === 'string' && VALID_ROOST_TURN_STATUSES.has(value);
    case 'read':
    case 'finished':
      return typeof value === 'boolean';
    case 'userTurnId':
    case 'acpTurnId':
      return typeof value === 'string';
    case 'endedAt':
    case 'startedAt':
    case 'permissionWaitMs':
      return typeof value === 'number' && Number.isFinite(value);
    case 'cancellationReason':
      return value === 'user_stop' || value === 'machine_update';
    case 'sendStatus':
      return value === 'timeout';
    default:
      return true;
  }
}

const ROOST_DISPATCH_SCALAR_KEYS = [
  'status',
  'read',
  'userTurnId',
  'endedAt',
  'startedAt',
  'permissionWaitMs',
  'finished',
  'acpTurnId',
  'cancellationReason',
  'sendStatus',
] as const;

export function sanitizeInheritedInvalidRoostFields(
  primary: unknown,
  next: Record<string, unknown>
): Record<string, unknown> {
  if (!isPlainObject(primary)) return next;
  let copy: Record<string, unknown> | undefined;
  for (const key of ROOST_DISPATCH_SCALAR_KEYS) {
    if (
      !isDispatchScalarFieldValid(key, next[key]) &&
      roostValuesEqual(sanitizeRoostBigInts(next[key]), sanitizeRoostBigInts(primary[key]))
    ) {
      copy ??= { ...next };
      delete copy[key];
    }
  }
  if (next.items !== undefined) {
    if (!Array.isArray(next.items)) {
      if (roostValuesEqual(sanitizeRoostBigInts(next.items), sanitizeRoostBigInts(primary.items))) {
        copy ??= { ...next };
        delete copy.items;
      }
    } else if (
      !next.items.every(isPlainObject) &&
      Array.isArray(primary.items) &&
      roostValuesEqual(sanitizeRoostBigInts(next.items), sanitizeRoostBigInts(primary.items))
    ) {
      copy ??= { ...next };
      copy.items = next.items.filter(isPlainObject);
    }
  }
  return copy ?? next;
}

export function preservesImmutableEncryptedUserFields(
  primary: unknown,
  next: Record<string, unknown>
): boolean {
  if (!isPlainObject(primary) || primary.role !== 'user') return true;
  if (next.timestamp !== primary.timestamp) return false;
  if (
    !roostValuesEqual(
      sanitizeRoostBigInts(next.e2eeIntent),
      sanitizeRoostBigInts(primary.e2eeIntent)
    )
  ) {
    return false;
  }
  if (!roostValuesEqual(sanitizeRoostBigInts(next.userId), sanitizeRoostBigInts(primary.userId))) {
    return false;
  }
  if (!roostValuesEqual(sanitizeRoostBigInts(next.author), sanitizeRoostBigInts(primary.author)))
    return false;
  if (
    !roostValuesEqual(
      sanitizeRoostBigInts(next.derivedFrom),
      sanitizeRoostBigInts(primary.derivedFrom)
    )
  )
    return false;
  if (
    !roostValuesEqual(
      sanitizeRoostBigInts(next.scheduleRun),
      sanitizeRoostBigInts(primary.scheduleRun)
    )
  )
    return false;
  const primaryItems = Array.isArray(primary.items)
    ? primary.items.filter(isPlainObject)
    : undefined;
  const nextItems = Array.isArray(next.items) ? next.items.filter(isPlainObject) : undefined;
  if (!roostValuesEqual(sanitizeRoostBigInts(nextItems), sanitizeRoostBigInts(primaryItems)))
    return false;
  if (
    !roostValuesEqual(
      stripDeliveryKind(sanitizeRoostInputConfigValue(sanitizeRoostBigInts(next.inputConfig))),
      stripDeliveryKind(sanitizeRoostInputConfigValue(sanitizeRoostBigInts(primary.inputConfig)))
    )
  ) {
    return false;
  }
  return true;
}

const ENCRYPTED_PROPOSAL_OUTCOMES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['agent_role_proposal', new Set(['saved', 'dismissed'])],
  ['schedule_proposal', new Set(['created', 'dismissed'])],
  ['schedule_edit_proposal', new Set(['applied', 'dismissed'])],
]);

export function isValidEncryptedProposalOutcomeUpdate(
  primary: unknown,
  next: Record<string, unknown>
): boolean {
  if (!isPlainObject(primary) || primary.role !== 'system' || next.role !== 'system') return false;
  const topKeys = new Set([
    ...Object.keys(primary).filter((key) => primary[key] !== undefined),
    ...Object.keys(next).filter((key) => next[key] !== undefined),
  ]);
  for (const key of topKeys) {
    if (key === 'items' || key === '__lody_roost_clear_fields_v1') continue;
    if (key === 'fileDiff') {
      const primaryDiff = Array.isArray(primary.fileDiff) ? primary.fileDiff : [];
      const nextDiff = Array.isArray(next.fileDiff) ? next.fileDiff : [];
      if (!roostValuesEqual(sanitizeRoostBigInts(nextDiff), sanitizeRoostBigInts(primaryDiff)))
        return false;
      continue;
    }
    if (!roostValuesEqual(sanitizeRoostBigInts(next[key]), sanitizeRoostBigInts(primary[key]))) {
      return false;
    }
  }
  const primaryItems = Array.isArray(primary.items) ? primary.items.filter(isPlainObject) : [];
  const nextItems = Array.isArray(next.items) ? next.items.filter(isPlainObject) : [];
  if (primaryItems.length === 0 || nextItems.length !== primaryItems.length) return false;
  let updatedProposal = false;
  for (let i = 0; i < primaryItems.length; i += 1) {
    const primaryItem = primaryItems[i]!;
    const nextItem = nextItems[i]!;
    if (roostValuesEqual(sanitizeRoostBigInts(nextItem), sanitizeRoostBigInts(primaryItem))) {
      continue;
    }
    if (primaryItem.type !== 'system_notice' || nextItem.type !== 'system_notice') return false;
    if (typeof primaryItem.name !== 'string' || nextItem.name !== primaryItem.name) return false;
    const allowedOutcomes = ENCRYPTED_PROPOSAL_OUTCOMES.get(primaryItem.name);
    const primaryMeta = primaryItem.meta;
    const nextMeta = nextItem.meta;
    if (!allowedOutcomes || !isPlainObject(primaryMeta) || !isPlainObject(nextMeta)) {
      return false;
    }
    const itemKeys = new Set([
      ...Object.keys(primaryItem).filter((key) => primaryItem[key] !== undefined),
      ...Object.keys(nextItem).filter((key) => nextItem[key] !== undefined),
    ]);
    for (const key of itemKeys) {
      if (key === 'meta') continue;
      if (
        !roostValuesEqual(
          sanitizeRoostBigInts(nextItem[key]),
          sanitizeRoostBigInts(primaryItem[key])
        )
      ) {
        return false;
      }
    }
    if (typeof nextMeta.outcome !== 'string' || !allowedOutcomes.has(nextMeta.outcome)) {
      return false;
    }
    const metaKeys = new Set([
      ...Object.keys(primaryMeta).filter((key) => primaryMeta[key] !== undefined),
      ...Object.keys(nextMeta).filter((key) => nextMeta[key] !== undefined),
    ]);
    for (const key of metaKeys) {
      if (key === 'outcome') continue;
      if (key === 'scheduleId' && primaryItem.name === 'schedule_proposal') {
        if (
          nextMeta.outcome === 'created' &&
          typeof nextMeta.scheduleId === 'string' &&
          nextMeta.scheduleId.trim().length > 0
        ) {
          continue;
        }
        if (
          roostValuesEqual(
            sanitizeRoostBigInts(nextMeta.scheduleId),
            sanitizeRoostBigInts(primaryMeta.scheduleId)
          )
        ) {
          continue;
        }
        return false;
      }
      if (
        !roostValuesEqual(
          sanitizeRoostBigInts(nextMeta[key]),
          sanitizeRoostBigInts(primaryMeta[key])
        )
      ) {
        return false;
      }
    }
    updatedProposal = true;
  }
  return updatedProposal;
}

/**
 * Project one logical Roost entry from its immutable primary, ascending state
 * records, and ascending sealed permission responses.
 *
 * Each `lody-message-state` v1 record is baseline-relative to `primary`, so the
 * latest valid state record wins without double-applying incremental patches.
 */
export function projectRoostEntry(
  primary: unknown,
  primaryTurnId: string,
  states: readonly unknown[],
  permissionResponses?: readonly RoostPermissionResponseRecord[],
  options?: {
    readonly businessId?: string;
    readonly strictState?: boolean;
    readonly encrypted?: boolean;
    readonly isPrimaryOwnerState?: (index: number) => boolean;
  }
): unknown {
  const expectedBusinessId =
    options?.businessId ??
    (isPlainObject(primary) && typeof primary.id === 'string' ? primary.id : undefined);

  const primaryRole =
    isPlainObject(primary) &&
    (primary.role === 'user' || primary.role === 'assistant' || primary.role === 'system')
      ? primary.role
      : undefined;

  let projected: unknown = structuredClone(primary);
  for (let i = states.length - 1; i >= 0; i -= 1) {
    const candidate = states[i];
    try {
      const rawNext = applyRoostMessageState(primary, primaryTurnId, candidate);
      if (
        !isPlainObject(rawNext) ||
        (expectedBusinessId !== undefined && rawNext.id !== expectedBusinessId)
      ) {
        throw new Error('Roost state record identity mismatch');
      }
      const next = sanitizeInheritedInvalidRoostFields(primary, rawNext);
      if (next.role !== 'user' && next.role !== 'assistant' && next.role !== 'system') {
        throw new Error('Roost state record has no valid role');
      }
      if (primaryRole !== undefined && next.role !== primaryRole) {
        throw new Error('Roost state record role mismatch');
      }
      if (typeof next.timestamp !== 'string') {
        throw new Error('Roost state record has no timestamp');
      }
      if (
        next.items !== undefined &&
        (!Array.isArray(next.items) || !next.items.every(isPlainObject))
      ) {
        throw new Error('Roost state record has invalid items');
      }
      if (!isValidRoostDispatchScalars(next)) {
        throw new Error('Roost state record has invalid scalar fields');
      }
      if (options?.encrypted) {
        if (!preservesImmutableEncryptedUserFields(primary, next)) {
          throw new Error('Roost state record modified immutable encrypted user fields');
        }
        if (
          primaryRole === 'system' &&
          options.isPrimaryOwnerState?.(i) !== true &&
          !isValidEncryptedProposalOutcomeUpdate(primary, next)
        ) {
          throw new Error('Roost state record modified immutable encrypted system fields');
        }
      }
      projected = next;
      break;
    } catch (error) {
      if (options?.strictState) throw error;
    }
  }

  return permissionResponses?.length
    ? applyRoostPermissionResponses(projected, permissionResponses)
    : projected;
}

const VALID_ROOST_TURN_ROLES = new Set(['user', 'assistant', 'system']);
const VALID_ROOST_TURN_STATUSES = new Set([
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

export function isValidRoostBusinessId(businessId: unknown): businessId is string {
  return typeof businessId === 'string' && businessId.length > 0 && businessId.trim() === businessId;
}

export function isValidRoostPrimaryContent(
  value: unknown,
  businessId?: unknown
): value is Record<string, unknown> {
  if (businessId !== undefined && !isValidRoostBusinessId(businessId)) return false;
  return (
    isPlainObject(value) &&
    typeof value.role === 'string' &&
    VALID_ROOST_TURN_ROLES.has(value.role) &&
    typeof value.timestamp === 'string'
  );
}

function hasEncryptedUserIntent(content: Record<string, unknown>): boolean {
  if (content.role !== 'user') return false;
  const intent = decodeE2eeIntentRecord(content.e2eeIntent);
  return (
    intent !== undefined &&
    (intent.kind === E2EE_INTENT_KIND.memberInput || intent.kind === E2EE_INTENT_KIND.machineInput)
  );
}

/**
 * Shared multi-writer primary selection across CLI node, CLI remote, and browser
 * replicas. Plaintext uses last-writer-wins; encrypted streams prefer local-owner
 * assistant (when `preferLocalAssistant`) and local-owner non-assistant primaries,
 * then signed user primaries carrying an execution intent, and otherwise pin the
 * earliest valid primary (`valid[0]`) so peer duplicates cannot hijack turns or
 * diverge across replicas.
 */
export function selectAuthoritativeRoostPrimary<T>(
  candidates: readonly T[],
  options: {
    readonly encrypted: boolean;
    readonly getContent: (candidate: T) => unknown;
    readonly getBusinessId?: (candidate: T) => unknown;
    readonly isLocalOwner?: (candidate: T) => boolean;
    readonly preferLocalAssistant?: boolean;
    readonly isVerifiedUserPrimary?: (
      candidate: T,
      content: Record<string, unknown>
    ) => boolean | number;
  }
): T | undefined {
  const valid: Array<{
    readonly candidate: T;
    readonly role: string;
    readonly content: Record<string, unknown>;
  }> = [];
  for (const candidate of candidates) {
    const content = options.getContent(candidate);
    const businessId = options.getBusinessId ? options.getBusinessId(candidate) : undefined;
    if (!isValidRoostPrimaryContent(content, businessId)) continue;
    valid.push({ candidate, role: content.role as string, content });
  }
  if (valid.length === 0) return undefined;
  if (valid.length === 1 || !options.encrypted) {
    return valid[valid.length - 1]!.candidate;
  }
  const isLocal = options.isLocalOwner;
  let latestLocalAssistant: T | undefined;
  let latestLocalNonAssistant: T | undefined;
  if (isLocal) {
    for (const item of valid) {
      if (!isLocal(item.candidate)) continue;
      if (item.role === 'assistant') {
        if (options.preferLocalAssistant) latestLocalAssistant = item.candidate;
      } else {
        latestLocalNonAssistant = item.candidate;
      }
    }
  }
  if (latestLocalAssistant !== undefined) return latestLocalAssistant;
  if (latestLocalNonAssistant !== undefined) return latestLocalNonAssistant;
  if (options.isVerifiedUserPrimary && valid[0]!.role === 'user') {
    let bestCandidate: T | undefined;
    let bestScore = 0;
    for (const item of valid) {
      if (item.role !== 'user') continue;
      const verdict = options.isVerifiedUserPrimary(item.candidate, item.content);
      const score = typeof verdict === 'number' ? verdict : verdict ? 1 : 0;
      if (score > bestScore) {
        bestScore = score;
        bestCandidate = item.candidate;
      }
    }
    if (bestCandidate !== undefined) return bestCandidate;
  }
  if (valid[0]!.role === 'user' && !hasEncryptedUserIntent(valid[0]!.content)) {
    const signedUser = valid.find((item) => hasEncryptedUserIntent(item.content));
    if (signedUser !== undefined) return signedUser.candidate;
  }
  return valid[0]!.candidate;
}

export function jsonStringifyRoostSafe(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    typeof item === 'bigint' ? { integer: item.toString() } : item
  );
}

export function isValidRoostDispatchScalars(value: Record<string, unknown>): boolean {
  if (
    value.status !== undefined &&
    (typeof value.status !== 'string' || !VALID_ROOST_TURN_STATUSES.has(value.status))
  ) {
    return false;
  }
  if (value.read !== undefined && typeof value.read !== 'boolean') return false;
  if (value.userTurnId !== undefined && typeof value.userTurnId !== 'string') return false;
  if (
    value.endedAt !== undefined &&
    (typeof value.endedAt !== 'number' || !Number.isFinite(value.endedAt))
  ) {
    return false;
  }
  if (
    value.startedAt !== undefined &&
    (typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt))
  ) {
    return false;
  }
  if (
    value.permissionWaitMs !== undefined &&
    (typeof value.permissionWaitMs !== 'number' || !Number.isFinite(value.permissionWaitMs))
  ) {
    return false;
  }
  if (value.finished !== undefined && typeof value.finished !== 'boolean') return false;
  if (value.acpTurnId !== undefined && typeof value.acpTurnId !== 'string') return false;
  if (
    value.cancellationReason !== undefined &&
    value.cancellationReason !== 'user_stop' &&
    value.cancellationReason !== 'machine_update'
  ) {
    return false;
  }
  if (value.sendStatus !== undefined && value.sendStatus !== 'timeout') return false;
  return true;
}

export function normalizeRoostSessionEntry(businessId: string, value: unknown): SessionEntry {
  if (!isPlainObject(value)) {
    throw new Error(`Invalid Roost history projection: ${businessId} content must be an object`);
  }
  if (value.role !== 'user' && value.role !== 'assistant' && value.role !== 'system') {
    throw new Error(`Invalid Roost history projection: ${businessId} has no valid role`);
  }
  if (typeof value.timestamp !== 'string') {
    throw new Error(`Invalid Roost history projection: ${businessId} has no timestamp`);
  }
  const items = Array.isArray(value.items) ? value.items.filter(isPlainObject) : undefined;
  const fileDiff = Array.isArray(value.fileDiff) ? [...value.fileDiff] : [];
  const normalized: Record<string, unknown> = {
    ...value,
    id: businessId,
    role: value.role,
    timestamp: value.timestamp,
    fileDiff,
  };
  if (items) normalized.items = items;
  else delete normalized.items;
  delete normalized.__lody_roost_clear_fields_v1;
  for (const key of ROOST_DISPATCH_SCALAR_KEYS) {
    if (!isDispatchScalarFieldValid(key, normalized[key])) {
      delete normalized[key];
    }
  }
  if (normalized.inputConfig !== undefined) {
    const sanitizedInputConfig = sanitizeRoostInputConfigValue(normalized.inputConfig);
    if (sanitizedInputConfig !== undefined) {
      normalized.inputConfig = sanitizedInputConfig;
    } else {
      delete normalized.inputConfig;
    }
  }
  return sanitizeRoostBigInts(normalized) as SessionEntry;
}

export function stripMutableUserTurnFields(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const record: Record<string, unknown> = { ...value };
  delete record.status;
  delete record.cancellationReason;
  delete record.read;
  if (
    record.fileDiff === undefined ||
    (Array.isArray(record.fileDiff) && record.fileDiff.length === 0)
  ) {
    delete record.fileDiff;
  }
  if (isPlainObject(record.inputConfig)) {
    const nextConfig: Record<string, unknown> = { ...record.inputConfig };
    delete nextConfig._lodyDeliveryKind;
    if (Object.keys(nextConfig).length === 0) {
      delete record.inputConfig;
    } else {
      record.inputConfig = nextConfig;
    }
  }
  return record;
}
