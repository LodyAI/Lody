import { sha256Hex } from './incremental-sha256';
import { scheduleDefinitionFingerprint } from './schedule-registry';
import type { ScheduleDocument } from './schedule-types';
import { queuedInputEvidence } from './session-input';
import {
  buildToolCallFromPermissionRequest,
  mergeToolCallWithPermission,
} from './session-data/permission-request';
import {
  normalizeLegacyAcpSessionConfig,
  PermissionOutcomeSchema,
  SessionHistoryInputConfigSchema,
} from './message-schemas';
import type { PermissionOutcome } from './message';

type PermissionRequestInput = Parameters<typeof buildToolCallFromPermissionRequest>[1];

/**
 * Encrypted execution intent (owner decision 2026-11-10). Every executable input
 * carries one signature over its message ID and a digest of the content that will
 * run, stored beside that content in the same commit. The signed bytes depend only
 * on the message and its scope, never on a CRDT operation ID, frame or document
 * layout, so a different document engine can keep the same authorization meaning.
 */
export const E2EE_INTENT_KIND = {
  /** A member's own input: a sent turn, a queued item or an edit of either. */
  memberInput: 1,
  /** An input this machine wrote itself: derived work, a scheduled run, an automation. */
  machineInput: 2,
  /** A schedule's definition or manual run, signed by whoever set it. */
  scheduleDeclaration: 3,
  /** A member's response to a pending tool permission or question request. */
  permissionResponse: 4,
} as const;
export type E2eeIntentKind = (typeof E2EE_INTENT_KIND)[keyof typeof E2EE_INTENT_KIND];

/** Everything a v2 signature binds (formats-v1 §14.1). Hex fields are lowercase. */
export type E2eeIntentSubject = {
  readonly kind: E2eeIntentKind;
  /** Workspace genesis hash, 64 hex. */
  readonly genesis: string;
  readonly workspaceId: string;
  /** The only machine that may run it; empty for none (never for an input). */
  readonly targetMachineId: string;
  /** The session for inputs, the schedule for declarations. */
  readonly scope: string;
  /** Stable message ID: the turn ID, or a schedule declaration's key. */
  readonly messageId: string;
  /** SHA-256 of the canonical content, 64 hex. */
  readonly contentDigest: string;
  /** Zero-based verified ledger position (0..2^53-1). */
  readonly ledgerPosition: number;
  /** Verified recordHash at ledgerPosition, 64 hex. */
  readonly ledgerHead: string;
};

export const E2EE_INTENT_RECORD_VERSION = 2;
/** version:u8, kind:u8, signerDeviceId:32, ledgerPosition:u64be, ledgerHead:32,
 * ECDSA-P384 signature:96 (formats-v1 §14.2). Stored as canonical unpadded base64url (227 chars). */
export const E2EE_INTENT_RECORD_BYTES = 170;
export const E2EE_INTENT_RECORD_PATTERN = /^[A-Za-z0-9_-]{227}$/;
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function toBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]!;
    const b = bytes[index + 1];
    const c = bytes[index + 2];
    out += alphabet[a >> 2]! + alphabet[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    if (b !== undefined) out += alphabet[((b & 15) << 2) | ((c ?? 0) >> 6)]!;
    if (c !== undefined) out += alphabet[c & 63]!;
  }
  return out;
}
function fromBase64Url(text: string): Uint8Array | undefined {
  const values: number[] = [];
  for (const char of text) {
    const value = alphabet.indexOf(char);
    if (value < 0) return undefined;
    values.push(value);
  }
  const out: number[] = [];
  for (let index = 0; index < values.length; index += 4) {
    const [a, b, c, d] = values.slice(index, index + 4);
    if (b === undefined) return undefined;
    out.push((a! << 2) | (b >> 4));
    if (c !== undefined) out.push(((b & 15) << 4) | (c >> 2));
    if (d !== undefined) out.push(((c! & 3) << 6) | d);
  }
  const bytes = Uint8Array.from(out);
  // Canonical only: re-encoding must reproduce the exact text.
  return toBase64Url(bytes) === text ? bytes : undefined;
}
export type E2eeIntentRecord = {
  readonly kind: E2eeIntentKind;
  readonly signerDeviceId: Uint8Array;
  readonly ledgerPosition: number;
  readonly ledgerHead: Uint8Array;
  readonly signature: Uint8Array;
};

const kinds = new Set<number>(Object.values(E2EE_INTENT_KIND));
const MAX_LEDGER_POSITION = BigInt(Number.MAX_SAFE_INTEGER);

export function encodeE2eeIntentRecord(record: E2eeIntentRecord): string {
  if (
    !kinds.has(record.kind) ||
    !(record.signerDeviceId instanceof Uint8Array) ||
    record.signerDeviceId.length !== 32 ||
    typeof record.ledgerPosition !== 'number' ||
    !Number.isSafeInteger(record.ledgerPosition) ||
    record.ledgerPosition < 0 ||
    !(record.ledgerHead instanceof Uint8Array) ||
    record.ledgerHead.length !== 32 ||
    !(record.signature instanceof Uint8Array) ||
    record.signature.length !== 96
  )
    throw new Error('e2ee_intent_record_invalid');
  const out = new Uint8Array(E2EE_INTENT_RECORD_BYTES);
  out[0] = E2EE_INTENT_RECORD_VERSION;
  out[1] = record.kind;
  out.set(record.signerDeviceId, 2);
  new DataView(out.buffer).setBigUint64(34, BigInt(record.ledgerPosition), false);
  out.set(record.ledgerHead, 42);
  out.set(record.signature, 74);
  return toBase64Url(out);
}

/** Strict: any other encoding, length, version, kind or position above 2^53-1 is not a record. */
export function decodeE2eeIntentRecord(text: unknown): E2eeIntentRecord | undefined {
  if (typeof text !== 'string' || !E2EE_INTENT_RECORD_PATTERN.test(text)) return undefined;
  const value = fromBase64Url(text);
  if (!value || value.length !== E2EE_INTENT_RECORD_BYTES) return undefined;
  if (value[0] !== E2EE_INTENT_RECORD_VERSION || !kinds.has(value[1]!)) return undefined;
  const pos = new DataView(value.buffer, value.byteOffset, value.byteLength).getBigUint64(
    34,
    false
  );
  if (pos > MAX_LEDGER_POSITION) return undefined;
  return {
    kind: value[1] as E2eeIntentKind,
    signerDeviceId: value.slice(2, 34),
    ledgerPosition: Number(pos),
    ledgerHead: value.slice(42, 74),
    signature: value.slice(74, 170),
  };
}

const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([, item]) => item !== undefined)
            .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
            .map(([key, item]) => [key, sorted(item)])
        )
      : value;
/** One canonical JSON for every signer and verifier: sorted keys, no undefined. */
export const canonicalIntentJson = (value: unknown): string =>
  JSON.stringify(sorted(JSON.parse(JSON.stringify(value)) as unknown));

/**
 * Canonical content of a turn that will run: the author's chosen input (without
 * the `resume` that promotion supplies) and, for machine inputs, what derived or
 * scheduled it. Undefined when the input is not executable.
 */
export function turnExecutionContent(input: {
  readonly inputConfig: unknown;
  readonly derivedFrom?: unknown;
  readonly scheduleRun?: unknown;
}): string | undefined {
  // Exactly what the history writer stores: its legacy normalization, then its schema.
  // Both are idempotent, so a signer and a verifier reading the stored row agree.
  const normalized = normalizeLegacyAcpSessionConfig(input.inputConfig);
  const parsed = SessionHistoryInputConfigSchema.safeParse(normalized);
  const config: unknown = parsed.success ? parsed.data : normalized;
  if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
  // A complete composer input uses its normalized projection; an input that leaves its
  // agent to the Session (a machine-prepared run) signs its own fields as written.
  const evidence = queuedInputEvidence(config);
  const { resume: _resume, ...chosen } = config as Record<string, unknown>;
  try {
    return canonicalIntentJson({
      v: 1,
      input: evidence === undefined ? chosen : (JSON.parse(evidence) as unknown),
      derivedFrom: input.derivedFrom,
      scheduleRun: input.scheduleRun,
    });
  } catch {
    return undefined;
  }
}

/**
 * Whether a member may sign this input: only a complete composer input, whose agent
 * is chosen. Inputs that leave their agent to the Session are machine-authored.
 */
export const isMemberSignableInput = (inputConfig: unknown): boolean =>
  queuedInputEvidence(inputConfig) !== undefined;

export function turnExecutionDigest(input: Parameters<typeof turnExecutionContent>[0]) {
  const content = turnExecutionContent(input);
  return content === undefined ? undefined : sha256Hex(new TextEncoder().encode(content));
}

/** Declaration message IDs: one definition, and one per manual run. */
export const scheduleDeclarationMessageId = (manualRunKey?: string) =>
  manualRunKey ? `manual:${manualRunKey}` : 'definition';

/**
 * What the setter of a schedule signs: the definition fingerprint (every execution-
 * relevant field, prompt and message) for its machine. The signing host computes this
 * from the document itself; a caller never supplies the digest.
 */
export function scheduleDeclarationSubject(
  document: Pick<ScheduleDocument, 'definition' | 'prompt' | 'message'>,
  manualRunKey?: string
) {
  return {
    kind: E2EE_INTENT_KIND.scheduleDeclaration,
    targetMachineId: document.definition.machineId,
    scope: document.definition.scheduleId,
    messageId: scheduleDeclarationMessageId(manualRunKey),
    contentDigest: scheduleDefinitionFingerprint(document),
  } as const;
}

export type PermissionResponsePromptOption = {
  readonly optionId: string;
  readonly name: string;
  readonly kind?: string;
  readonly description?: string;
  readonly _meta?: Record<string, unknown>;
};

export type PermissionResponsePromptBinding = {
  readonly toolCallId: string;
  readonly title?: string;
  readonly kind?: string;
  readonly content?: readonly unknown[];
  readonly locations?: readonly unknown[];
  readonly rawInput?: Record<string, unknown>;
  readonly options: readonly PermissionResponsePromptOption[];
  readonly _meta?: Record<string, unknown>;
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function hasUnsafePrototypeOrProtoKey(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasUnsafePrototypeOrProtoKey);
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return true;
    if (Object.hasOwn(value, '__proto__')) return true;
    for (const item of Object.values(value)) {
      if (hasUnsafePrototypeOrProtoKey(item)) return true;
    }
  }
  return false;
}

const stripMirrorMetadata = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stripMirrorMetadata);
  if (isPlainRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key, item]) => key !== '$cid' && item !== undefined)
        .map(([key, item]) => [key, stripMirrorMetadata(item)])
    );
  }
  return value;
};

export function canonicalizePermissionResponsePrompt(
  input: unknown
): PermissionResponsePromptBinding | undefined {
  if (!isPlainRecord(input) || hasUnsafePrototypeOrProtoKey(input)) return undefined;
  const toolCallId =
    typeof input.toolCallId === 'string' && input.toolCallId.trim().length > 0
      ? input.toolCallId
      : undefined;
  if (!toolCallId || !Array.isArray(input.options)) return undefined;
  if (input.title !== undefined && input.title !== null && typeof input.title !== 'string') {
    return undefined;
  }
  if (input.kind !== undefined && input.kind !== null && typeof input.kind !== 'string') {
    return undefined;
  }
  if (input.content !== undefined && input.content !== null && !Array.isArray(input.content)) {
    return undefined;
  }
  if (
    input.locations !== undefined &&
    input.locations !== null &&
    !Array.isArray(input.locations)
  ) {
    return undefined;
  }
  if (input.rawInput !== undefined && input.rawInput !== null && !isPlainRecord(input.rawInput)) {
    return undefined;
  }
  if (input._meta !== undefined && input._meta !== null && !isPlainRecord(input._meta)) {
    return undefined;
  }
  const options: PermissionResponsePromptOption[] = [];
  for (const rawOption of input.options) {
    if (!isPlainRecord(rawOption)) return undefined;
    if (typeof rawOption.optionId !== 'string' || typeof rawOption.name !== 'string') {
      return undefined;
    }
    if (
      rawOption.kind !== undefined &&
      rawOption.kind !== null &&
      typeof rawOption.kind !== 'string'
    ) {
      return undefined;
    }
    if (
      rawOption.description !== undefined &&
      rawOption.description !== null &&
      typeof rawOption.description !== 'string'
    ) {
      return undefined;
    }
    if (
      rawOption._meta !== undefined &&
      rawOption._meta !== null &&
      !isPlainRecord(rawOption._meta)
    ) {
      return undefined;
    }
    options.push({
      optionId: rawOption.optionId,
      name: rawOption.name,
      ...(typeof rawOption.kind === 'string' ? { kind: rawOption.kind } : {}),
      ...(typeof rawOption.description === 'string' ? { description: rawOption.description } : {}),
      ...(isPlainRecord(rawOption._meta)
        ? { _meta: stripMirrorMetadata(rawOption._meta) as Record<string, unknown> }
        : {}),
    });
  }
  const content =
    Array.isArray(input.content) && input.content.length > 0
      ? (stripMirrorMetadata(input.content) as readonly unknown[])
      : undefined;
  const locations =
    Array.isArray(input.locations) && input.locations.length > 0
      ? (stripMirrorMetadata(input.locations) as readonly unknown[])
      : undefined;
  const rawInput = isPlainRecord(input.rawInput)
    ? (stripMirrorMetadata(input.rawInput) as Record<string, unknown>)
    : undefined;
  const meta = isPlainRecord(input._meta)
    ? (stripMirrorMetadata(input._meta) as Record<string, unknown>)
    : undefined;
  return {
    toolCallId,
    ...(typeof input.title === 'string' ? { title: input.title } : {}),
    ...(typeof input.kind === 'string' ? { kind: input.kind } : {}),
    ...(content ? { content } : {}),
    ...(locations ? { locations } : {}),
    ...(rawInput ? { rawInput } : {}),
    options,
    ...(meta ? { _meta: meta } : {}),
  };
}

export function extractPermissionResponsePrompt(
  toolCall: unknown
): PermissionResponsePromptBinding | undefined {
  if (!isPlainRecord(toolCall)) return undefined;
  if (toolCall.type !== undefined && toolCall.type !== 'tool_call') return undefined;
  const permissionRequest = toolCall.permissionRequest;
  if (!isPlainRecord(permissionRequest)) return undefined;
  return canonicalizePermissionResponsePrompt({
    toolCallId: toolCall.toolCallId,
    title: toolCall.title,
    kind: toolCall.kind,
    content: toolCall.content,
    locations: toolCall.locations,
    rawInput: toolCall.rawInput,
    options: permissionRequest.options,
    _meta: permissionRequest._meta,
  });
}

export function applyPermissionRequestToToolCall(
  requestId: string,
  request: PermissionRequestInput,
  priorToolCall?: unknown
): Extract<import('./ai').MessageContent, { type: 'tool_call' }> {
  if (
    isPlainRecord(priorToolCall) &&
    (priorToolCall.type === undefined || priorToolCall.type === 'tool_call') &&
    priorToolCall.toolCallId === request.toolCall.toolCallId
  ) {
    return mergeToolCallWithPermission(
      {
        ...(priorToolCall as Extract<import('./ai').MessageContent, { type: 'tool_call' }>),
        type: 'tool_call',
        toolCallId: request.toolCall.toolCallId,
      },
      requestId,
      request
    );
  }
  return buildToolCallFromPermissionRequest(requestId, request);
}

export function extractPermissionResponsePromptFromRequest(
  requestId: string,
  request: PermissionRequestInput,
  priorToolCall?: unknown
): PermissionResponsePromptBinding | undefined {
  return extractPermissionResponsePrompt(
    applyPermissionRequestToToolCall(requestId, request, priorToolCall)
  );
}

export function permissionResponsePromptKey(prompt: unknown): string | undefined {
  const canonical = canonicalizePermissionResponsePrompt(prompt);
  if (!canonical) return undefined;
  try {
    return canonicalIntentJson(canonical);
  } catch {
    return undefined;
  }
}

export function findPermissionResponsePromptInEntries(
  entries: readonly unknown[],
  requestId: string
): PermissionResponsePromptBinding | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!isPlainRecord(entry) || entry.role !== 'assistant' || !Array.isArray(entry.items)) {
      continue;
    }
    for (const item of entry.items) {
      if (!isPlainRecord(item) || item.type !== 'tool_call') continue;
      const req = item.permissionRequest;
      if (!isPlainRecord(req) || req.requestId !== requestId) continue;
      return extractPermissionResponsePrompt(item);
    }
  }
  return undefined;
}

/** Return a copy of a permission outcome without any attached `e2eeIntent` signature field. */
export function stripPermissionOutcomeE2eeIntent<T extends PermissionOutcome>(outcome: T): T {
  if (!outcome || typeof outcome !== 'object' || !Object.hasOwn(outcome, 'e2eeIntent'))
    return outcome;
  const { e2eeIntent: _e2eeIntent, ...rest } = outcome as T & { e2eeIntent?: unknown };
  return rest as T;
}

/** Canonical content signed for a permission response: prompt binding + outcome minus `e2eeIntent`. */
export function permissionResponseContent(input: {
  readonly outcome: unknown;
  readonly prompt: unknown;
}): string | undefined {
  if (!isPlainRecord(input) || hasUnsafePrototypeOrProtoKey(input.outcome)) return undefined;
  const parsed = PermissionOutcomeSchema.safeParse(input.outcome);
  if (!parsed.success) return undefined;
  const prompt = canonicalizePermissionResponsePrompt(input.prompt);
  if (!prompt) return undefined;
  const clean = stripMirrorMetadata(
    stripPermissionOutcomeE2eeIntent(parsed.data as PermissionOutcome)
  );
  try {
    return canonicalIntentJson({ v: 1, outcome: clean, prompt });
  } catch {
    return undefined;
  }
}

export function permissionResponseDigest(input: {
  readonly outcome: unknown;
  readonly prompt: unknown;
}): string | undefined {
  const content = permissionResponseContent(input);
  return content === undefined ? undefined : sha256Hex(new TextEncoder().encode(content));
}

/**
 * What a member signs when approving or cancelling a pending permission prompt.
 * Binds the workspace (supplied by host), execution machine, session, request ID,
 * canonical prompt, and canonical outcome without depending on transport or CRDT layout.
 */
export function permissionResponseSubject(input: {
  readonly targetMachineId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly outcome: unknown;
  readonly prompt: PermissionResponsePromptBinding;
}) {
  if (
    !isPlainRecord(input) ||
    typeof input.targetMachineId !== 'string' ||
    !input.targetMachineId.trim() ||
    typeof input.sessionId !== 'string' ||
    !input.sessionId.trim() ||
    typeof input.requestId !== 'string' ||
    !input.requestId.trim()
  ) {
    throw new Error('e2ee_permission_response_invalid');
  }
  const contentDigest = permissionResponseDigest({
    outcome: input.outcome,
    prompt: input.prompt,
  });
  if (!contentDigest) throw new Error('e2ee_permission_response_invalid');
  return {
    kind: E2EE_INTENT_KIND.permissionResponse,
    targetMachineId: input.targetMachineId,
    scope: input.sessionId,
    messageId: input.requestId,
    contentDigest,
  } as const;
}
