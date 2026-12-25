/**
 * Shared protocol-neutral wire codec & port helpers (`drivers/shared/wire-codecs.ts`).
 *
 * Pure structural translators consumed by both `drivers/v1/` and `drivers/v2/`
 * without importing either `@agentclientprotocol/sdk` entrypoint or provider IDs.
 */

import { resolveSessionImageMimeType } from '@lody/shared';
import type {
  DomainAuthMethod,
  DomainConfigOption,
  DomainConfigSelectChoice,
  DomainContentBlock,
  DomainToolCallStatus,
  DomainToolKind,
  NegotiatedAgentCapabilities,
  SubmissionOutcome,
} from '@lody/shared/agent-domain';
import type { LodyExtensionCapabilities } from 'acp-extension-core';
import { readStructuredErrorDataMessages } from '../../../utils/format-error';

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const asRecord = (value: unknown): Record<string, unknown> =>
  isPlainRecord(value) ? value : {};

/** Convert an optional `AbortSignal` into ACP SDK `SendRequestOptions`. */
export const toSendOptions = (
  signal?: AbortSignal
): { readonly cancellationSignal: AbortSignal; readonly stopWaitingOnCancel: true } | undefined =>
  signal ? { cancellationSignal: signal, stopWaitingOnCancel: true } : undefined;

/** Serialize async tasks strictly in arrival order without letting one failure stall the queue. */
export const createSerialQueue = () => {
  let chain: Promise<void> = Promise.resolve();
  return {
    enqueue(task: () => Promise<void>): Promise<void> {
      const next = chain.then(task);
      chain = next.catch(() => {});
      return next;
    },
    drainReceived: (): Promise<void> => chain,
  };
};

export const normalizeMetaPatch = (
  meta: Record<string, unknown> | null | undefined
): Record<string, unknown> | null | undefined => {
  if (meta === undefined) return undefined;
  if (meta === null) return null;
  return isPlainRecord(meta) ? meta : undefined;
};

const KNOWN_TOOL_KINDS: ReadonlySet<string> = new Set([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
  'bash',
  'computer',
  'write',
  'mcp',
]);

const KNOWN_TOOL_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'in_progress',
  'paused',
  'completed',
  'failed',
  'cancelled',
]);

export const normalizeDomainToolKind = (
  kind: string | null | undefined
): DomainToolKind | null | undefined => {
  if (kind === undefined || kind === null) return kind;
  return (KNOWN_TOOL_KINDS.has(kind) ? kind : 'other') as DomainToolKind;
};

export const normalizeDomainToolStatus = (
  status: string | null | undefined
): DomainToolCallStatus | undefined => {
  if (status === undefined || status === null) return undefined;
  return (KNOWN_TOOL_STATUSES.has(status) ? status : 'in_progress') as DomainToolCallStatus;
};

/** Structural wire content block shape common to ACP v1 and v2. */
export interface WireContentBlockLike {
  readonly type: string;
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
  readonly uri?: string | null;
  readonly name?: string;
  readonly title?: string | null;
  readonly description?: string | null;
  readonly size?: number | null;
  readonly resource?: {
    readonly uri: string;
    readonly text?: string;
    readonly blob?: string;
    readonly mimeType?: string | null;
    readonly _meta?: Record<string, unknown> | null;
  };
  readonly _meta?: Record<string, unknown> | null;
}

/** Map a V1 or V2 wire content block into a canonical `DomainContentBlock`. */
export const mapWireContentBlock = (block: WireContentBlockLike): DomainContentBlock => {
  switch (block.type) {
    case 'text':
      return {
        type: 'text',
        text: block.text ?? '',
        ...(isPlainRecord(block._meta) ? { meta: block._meta } : {}),
      };
    case 'image':
      return {
        type: 'image',
        data: block.data ?? '',
        mimeType: block.mimeType ?? 'application/octet-stream',
        ...(block.uri !== undefined ? { uri: block.uri } : {}),
        ...(isPlainRecord(block._meta) ? { meta: block._meta } : {}),
      };
    case 'audio':
      return {
        type: 'audio',
        data: block.data ?? '',
        mimeType: block.mimeType ?? 'application/octet-stream',
        ...(isPlainRecord(block._meta) ? { meta: block._meta } : {}),
      };
    case 'resource_link':
      return {
        type: 'resource_link',
        name: block.name ?? '',
        uri: block.uri ?? '',
        ...(block.title !== undefined ? { title: block.title } : {}),
        ...(block.description !== undefined ? { description: block.description } : {}),
        ...(block.mimeType !== undefined ? { mimeType: block.mimeType } : {}),
        ...(block.size !== undefined ? { size: block.size } : {}),
        ...(isPlainRecord(block._meta) ? { meta: block._meta } : {}),
      };
    case 'resource': {
      const res = block.resource;
      if (!res) return { type: 'text', text: '' };
      return {
        type: 'resource',
        resource:
          'text' in res && typeof res.text === 'string'
            ? {
                kind: 'text',
                uri: res.uri,
                text: res.text,
                ...(res.mimeType !== undefined ? { mimeType: res.mimeType } : {}),
                ...(isPlainRecord(res._meta) ? { meta: res._meta } : {}),
              }
            : {
                kind: 'blob',
                uri: res.uri,
                blobBase64: res.blob ?? '',
                ...(res.mimeType !== undefined ? { mimeType: res.mimeType } : {}),
                ...(isPlainRecord(res._meta) ? { meta: res._meta } : {}),
              },
        ...(isPlainRecord(block._meta) ? { meta: block._meta } : {}),
      };
    }
    case 'skill':
      return {
        type: 'skill',
        name: block.name ?? '',
        ...(isPlainRecord(block._meta) ? { meta: block._meta } : {}),
      };
    default:
      return { type: 'text', text: '' };
  }
};

/** Encode a non-skill `DomainContentBlock` into a V1/V2 wire content block shape. */
export const encodeNonSkillContentBlockToWire = (
  block: Exclude<DomainContentBlock, { readonly type: 'skill' }>
): Record<string, unknown> => {
  switch (block.type) {
    case 'text':
      return {
        type: 'text',
        text: block.text,
        ...(block.meta ? { _meta: block.meta } : {}),
      };
    case 'image':
      return {
        type: 'image',
        data: block.data,
        // Self-heal legacy/external image blocks before crossing the ACP V2 wire.
        mimeType: resolveSessionImageMimeType({ base64: block.data }, block.mimeType),
        ...(block.uri != null ? { uri: block.uri } : {}),
        ...(block.meta ? { _meta: block.meta } : {}),
      };
    case 'audio':
      return {
        type: 'audio',
        data: block.data,
        mimeType: block.mimeType,
        ...(block.meta ? { _meta: block.meta } : {}),
      };
    case 'resource_link':
      return {
        type: 'resource_link',
        name: block.name,
        uri: block.uri,
        ...(block.title != null ? { title: block.title } : {}),
        ...(block.description != null ? { description: block.description } : {}),
        ...(block.mimeType != null ? { mimeType: block.mimeType } : {}),
        ...(block.size != null ? { size: block.size } : {}),
        ...(block.meta ? { _meta: block.meta } : {}),
      };
    case 'resource':
      return {
        type: 'resource',
        resource:
          block.resource.kind === 'text'
            ? {
                uri: block.resource.uri,
                text: block.resource.text,
                ...(block.resource.mimeType != null ? { mimeType: block.resource.mimeType } : {}),
                ...(block.resource.meta ? { _meta: block.resource.meta } : {}),
              }
            : {
                uri: block.resource.uri,
                blob: block.resource.blobBase64,
                ...(block.resource.mimeType != null ? { mimeType: block.resource.mimeType } : {}),
                ...(block.resource.meta ? { _meta: block.resource.meta } : {}),
              },
        ...(block.meta ? { _meta: block.meta } : {}),
      };
  }
};

/** Flatten a V1 (`id`/`group`) or V2 (`configId`/`groupId`) wire config option into `DomainConfigOption`. */
export const mapWireConfigOption = (rawOption: unknown): DomainConfigOption | null => {
  if (!isPlainRecord(rawOption)) return null;
  const configId =
    typeof rawOption.configId === 'string'
      ? rawOption.configId
      : typeof rawOption.id === 'string'
        ? rawOption.id
        : null;
  if (!configId || typeof rawOption.name !== 'string') return null;

  const base = {
    configId,
    name: rawOption.name,
    ...(typeof rawOption.description === 'string' && rawOption.description.length > 0
      ? { description: rawOption.description }
      : {}),
    ...(typeof rawOption.category === 'string' && rawOption.category.length > 0
      ? { category: rawOption.category }
      : {}),
    ...(isPlainRecord(rawOption._meta) ? { meta: rawOption._meta } : {}),
  };

  if (rawOption.type === 'boolean' && typeof rawOption.currentValue === 'boolean') {
    return {
      ...base,
      type: 'boolean',
      currentValue: rawOption.currentValue,
    };
  }

  if (
    rawOption.type === 'select' &&
    typeof rawOption.currentValue === 'string' &&
    Array.isArray(rawOption.options)
  ) {
    const flattened: DomainConfigSelectChoice[] = [];
    for (const entry of rawOption.options) {
      if (!isPlainRecord(entry)) continue;
      if (typeof entry.value === 'string' && typeof entry.name === 'string') {
        flattened.push({
          value: entry.value,
          name: entry.name,
          ...(typeof entry.description === 'string' && entry.description.length > 0
            ? { description: entry.description }
            : {}),
          ...(isPlainRecord(entry._meta) ? { meta: entry._meta } : {}),
        });
      } else if (Array.isArray(entry.options)) {
        const groupId =
          typeof entry.groupId === 'string'
            ? entry.groupId
            : typeof entry.group === 'string'
              ? entry.group
              : undefined;
        const groupName = typeof entry.name === 'string' ? entry.name : undefined;
        for (const child of entry.options) {
          if (
            !isPlainRecord(child) ||
            typeof child.value !== 'string' ||
            typeof child.name !== 'string'
          ) {
            continue;
          }
          flattened.push({
            value: child.value,
            name: child.name,
            ...(typeof child.description === 'string' && child.description.length > 0
              ? { description: child.description }
              : {}),
            ...(groupId !== undefined ? { groupId } : {}),
            ...(groupName !== undefined ? { groupName } : {}),
            ...(isPlainRecord(child._meta) ? { meta: child._meta } : {}),
          });
        }
      }
    }
    return {
      ...base,
      type: 'select',
      currentValue: rawOption.currentValue,
      options: flattened,
    };
  }

  return null;
};

/** Normalize a V1 or V2 wire `AuthMethod` into a canonical `DomainAuthMethod`. */
export const mapWireAuthMethod = (rawMethod: unknown): DomainAuthMethod => {
  const raw = isPlainRecord(rawMethod) ? rawMethod : {};
  const type = typeof raw.type === 'string' ? raw.type : 'agent';
  const id =
    typeof raw.methodId === 'string' ? raw.methodId : typeof raw.id === 'string' ? raw.id : type;
  const name = typeof raw.name === 'string' ? raw.name : id;
  return {
    id,
    type,
    name,
    ...(typeof raw.description === 'string' && raw.description.length > 0
      ? { description: raw.description }
      : {}),
    ...(Array.isArray(raw.args)
      ? { args: raw.args.filter((a): a is string => typeof a === 'string') }
      : {}),
    ...(isPlainRecord(raw._meta) ? { meta: raw._meta } : {}),
  };
};

/** Project parsed `LodyExtensionCapabilities` into `NegotiatedAgentCapabilities['lodyExtensions']`. */
export const projectLodyExtensionCapabilities = (
  lody: LodyExtensionCapabilities,
  rawMeta: Record<string, unknown> | null | undefined,
  overrides: {
    readonly sessionConfigSeed: boolean;
    readonly acknowledgedSteerLegacy: boolean;
    readonly sessionActivityLegacy: boolean;
    readonly subagentEventsLegacy: boolean;
  }
): NegotiatedAgentCapabilities['lodyExtensions'] => ({
  sessionConfigSeed: overrides.sessionConfigSeed,
  sessionTitleAuto: lody.sessionTitle?.version === 1,
  ...(lody.sessionArchive?.mode ? { sessionArchiveMode: lody.sessionArchive.mode } : {}),
  forkAtTurn: lody.forkAtTurn?.version === 1,
  acknowledgedSteerLegacy: overrides.acknowledgedSteerLegacy,
  sessionActivityLegacy: overrides.sessionActivityLegacy,
  subagentsLegacy: {
    events: overrides.subagentEventsLegacy,
    cancel: lody.subagents?.cancel === true,
  },
  goalActions: lody.goal?.actions ?? [],
  ...(lody.rateLimits ? { rateLimits: lody.rateLimits } : {}),
  worktreeProject: lody.worktreeProject?.version === 1,
  answerNotes: true,
  usageLedger: lody.usage?.version === 1,
  ...(isPlainRecord(rawMeta) ? { rawMeta } : {}),
});

const extractWireRejectionReason = (error: unknown): string => {
  if (typeof error === 'object' && error !== null) {
    const [detail] = readStructuredErrorDataMessages((error as { data?: unknown }).data);
    if (detail) return detail;
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim().length > 0) return message;
  }
  return String(error);
};

/** Classify a wire prompt RPC error into `rejected_before_insert` vs `transport_ambiguous`. */
export const classifyPromptSubmissionError = (
  error: unknown,
  options?: { readonly includeCancelledCode?: boolean }
): Exclude<SubmissionOutcome, { readonly status: 'inserted' }> => {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? Number((error as { code?: unknown }).code)
      : Number.NaN;
  const isProvablePreInsert =
    code === -32600 ||
    code === -32602 ||
    code === -32000 ||
    (options?.includeCancelledCode === true && code === -32800);
  if (isProvablePreInsert) {
    return {
      status: 'rejected_before_insert',
      code,
      reason: extractWireRejectionReason(error),
      ...(code === -32800 ? { isCancelled: true } : {}),
      isAuthRequired: code === -32000,
    };
  }
  return {
    status: 'transport_ambiguous',
    message: error instanceof Error ? error.message : String(error),
    cause: error,
  };
};

/** Close a wire connection and release an unlocked stream writable half. */
export const closeWireTarget = (
  conn: { close(error?: unknown): void },
  target: unknown,
  error?: unknown
): void => {
  conn.close(error);
  if (
    isPlainRecord(target) &&
    isPlainRecord(target.writable) &&
    target.writable.locked === false &&
    typeof target.writable.close === 'function'
  ) {
    void (target.writable.close() as Promise<void>).catch(() => {});
  }
};
