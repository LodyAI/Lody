/**
 * Pure ACP v2 -> `AgentDomain` mapper (`drivers/v2/v2-event-mapper.ts`).
 *
 * Maps `@agentclientprotocol/sdk/experimental/v2/unstable` notifications, capabilities,
 * config options, commands/skills, permissions, and auth methods into canonical
 * `@lody/shared/agent-domain` structures.
 *
 * Strictly provider-neutral: zero `agentType` branches or V1 quirks live here.
 */

import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { parseLodyMessagePhase, type AcpSessionNotification } from '@lody/shared';
import {
  clearPatch,
  keepPatch,
  patchFromWire,
  rootSessionScope,
  setPatch,
  type AgentDomainEvent,
  type BackgroundEntityRef,
  type CanonicalDiff,
  type DomainAuthMethod,
  type DomainAuthStatusSnapshot,
  type DomainAvailableCommand,
  type DomainConfigOption,
  type DomainConfigSelectChoice,
  type DomainContentBlock,
  type DomainPlanEntry,
  type DomainStopReason,
  type DomainToolCallContentBlock,
  type DomainToolCallLocation,
  type DomainToolCallStatus,
  type DomainToolKind,
  type NegotiatedAgentCapabilities,
  type Patch,
  type PermissionInteraction,
  type SessionActivitySnapshot,
  type SessionActivityState,
  type SessionScope,
} from '@lody/shared/agent-domain';
import type { LodyExtensionCapabilities } from 'acp-extension-core';

/**
 * Strip `v2.UnknownVariant<...>` and `_${string}` catch-all index-signature branches
 * when narrowing ACP v2 open discriminated unions; unrecognized runtime tags fall
 * safely into `default:` branches.
 */
export type KnownV2Variant<T> =
  T extends v2.UnknownVariant<infer _>
    ? never
    : T extends { type: `_${string}` }
      ? never
      : T extends { sessionUpdate: `_${string}` }
        ? never
        : T extends { operation: `_${string}` }
          ? never
          : T extends { state: `_${string}` }
            ? never
            : T;

export const asKnownV2 = <T>(value: T): KnownV2Variant<T> => value as KnownV2Variant<T>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const normalizeMetaPatch = (
  meta: Record<string, unknown> | null | undefined
): Record<string, unknown> | null | undefined => {
  if (meta === undefined) return undefined;
  if (meta === null) return null;
  return isRecord(meta) ? meta : undefined;
};

/** Map a V2 `ContentBlock` into a canonical `DomainContentBlock`. */
export const mapV2ContentBlock = (rawBlock: v2.ContentBlock): DomainContentBlock => {
  const block = asKnownV2(rawBlock);
  switch (block.type) {
    case 'text':
      return {
        type: 'text',
        text: block.text,
        ...(isRecord(block._meta) ? { meta: block._meta } : {}),
      };
    case 'image':
      return {
        type: 'image',
        data: block.data,
        mimeType: block.mimeType,
        ...(block.uri !== undefined ? { uri: block.uri } : {}),
        ...(isRecord(block._meta) ? { meta: block._meta } : {}),
      };
    case 'audio':
      return {
        type: 'audio',
        data: block.data,
        mimeType: block.mimeType,
        ...(isRecord(block._meta) ? { meta: block._meta } : {}),
      };
    case 'resource_link':
      return {
        type: 'resource_link',
        name: block.name,
        uri: block.uri,
        ...(block.title !== undefined ? { title: block.title } : {}),
        ...(block.description !== undefined ? { description: block.description } : {}),
        ...(block.mimeType !== undefined ? { mimeType: block.mimeType } : {}),
        ...(block.size !== undefined ? { size: block.size } : {}),
        ...(isRecord(block._meta) ? { meta: block._meta } : {}),
      };
    case 'resource': {
      const res = block.resource;
      return {
        type: 'resource',
        resource:
          'text' in res
            ? {
                kind: 'text',
                uri: res.uri,
                text: res.text,
                ...(res.mimeType !== undefined ? { mimeType: res.mimeType } : {}),
                ...(isRecord(res._meta) ? { meta: res._meta } : {}),
              }
            : {
                kind: 'blob',
                uri: res.uri,
                blobBase64: res.blob,
                ...(res.mimeType !== undefined ? { mimeType: res.mimeType } : {}),
                ...(isRecord(res._meta) ? { meta: res._meta } : {}),
              },
        ...(isRecord(block._meta) ? { meta: block._meta } : {}),
      };
    }
    case 'skill':
      return {
        type: 'skill',
        name: block.name,
        ...(isRecord(block._meta) ? { meta: block._meta } : {}),
      };
    default:
      return {
        type: 'text',
        text: '',
      };
  }
};

/** Encode a `DomainContentBlock` into V2 `ContentBlock`s for `session/prompt`. */
export const encodeDomainContentBlockToV2 = (
  block: DomainContentBlock,
  allowSkillBlocks = true
): v2.ContentBlock[] => {
  switch (block.type) {
    case 'text':
      return [
        {
          type: 'text',
          text: block.text,
          ...(block.meta ? { _meta: block.meta } : {}),
        },
      ];
    case 'image':
      return [
        {
          type: 'image',
          data: block.data,
          mimeType: block.mimeType,
          ...(block.uri != null ? { uri: block.uri } : {}),
          ...(block.meta ? { _meta: block.meta } : {}),
        },
      ];
    case 'audio':
      return [
        {
          type: 'audio',
          data: block.data,
          mimeType: block.mimeType,
          ...(block.meta ? { _meta: block.meta } : {}),
        },
      ];
    case 'resource_link':
      return [
        {
          type: 'resource_link',
          name: block.name,
          uri: block.uri,
          ...(block.title != null ? { title: block.title } : {}),
          ...(block.description != null ? { description: block.description } : {}),
          ...(block.mimeType != null ? { mimeType: block.mimeType } : {}),
          ...(block.size != null ? { size: block.size } : {}),
          ...(block.meta ? { _meta: block.meta } : {}),
        },
      ];
    case 'resource':
      return [
        {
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
        },
      ];
    case 'skill': {
      if (!allowSkillBlocks) {
        return [
          {
            type: 'text',
            text: block.argumentsText ? `/${block.name} ${block.argumentsText}` : `/${block.name}`,
          },
        ];
      }
      const blocks: v2.ContentBlock[] = [
        {
          type: 'skill',
          name: block.name,
          ...(block.meta ? { _meta: block.meta } : {}),
        },
      ];
      if (block.argumentsText && block.argumentsText.trim().length > 0) {
        blocks.push({ type: 'text', text: block.argumentsText });
      }
      return blocks;
    }
  }
};

/** Map a V2 `SessionConfigOption` into a canonical `DomainConfigOption`. */
export const mapV2ConfigOption = (rawOption: v2.SessionConfigOption): DomainConfigOption | null => {
  const option = asKnownV2(rawOption);
  if (option.type === 'boolean') {
    return {
      configId: option.configId,
      name: option.name,
      ...(typeof option.description === 'string' ? { description: option.description } : {}),
      ...(typeof option.category === 'string' ? { category: option.category } : {}),
      type: 'boolean',
      currentValue: option.currentValue,
      options: [],
      ...(isRecord(option._meta) ? { meta: option._meta } : {}),
    };
  }
  if (option.type === 'select') {
    const flattened: DomainConfigSelectChoice[] = [];
    for (const entry of option.options) {
      if ('value' in entry) {
        flattened.push({
          value: entry.value,
          name: entry.name,
          ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
          ...(isRecord(entry._meta) ? { meta: entry._meta } : {}),
        });
      } else {
        for (const child of entry.options) {
          flattened.push({
            value: child.value,
            name: child.name,
            ...(typeof child.description === 'string' ? { description: child.description } : {}),
            groupId: entry.groupId,
            groupName: entry.name,
            ...(isRecord(child._meta) ? { meta: child._meta } : {}),
          });
        }
      }
    }
    return {
      configId: option.configId,
      name: option.name,
      ...(typeof option.description === 'string' ? { description: option.description } : {}),
      ...(typeof option.category === 'string' ? { category: option.category } : {}),
      type: 'select',
      currentValue: option.currentValue,
      options: flattened,
      ...(isRecord(option._meta) ? { meta: option._meta } : {}),
    };
  }
  return null;
};

/** Map an array of V2 `SessionConfigOption`s into `DomainConfigOption`s. */
export const mapV2ConfigOptions = (
  options: readonly v2.SessionConfigOption[] | undefined
): readonly DomainConfigOption[] =>
  (options ?? []).map(mapV2ConfigOption).filter((opt): opt is DomainConfigOption => opt !== null);

/** Map V2 `AvailableCommand` entries (`command` and `skill`) into `DomainAvailableCommand`s. */
export const mapV2AvailableCommands = (
  commands: readonly v2.AvailableCommand[] | undefined
): readonly DomainAvailableCommand[] => {
  if (!commands) return [];
  const out: DomainAvailableCommand[] = [];
  for (const rawCmd of commands) {
    const cmd = asKnownV2(rawCmd);
    if (cmd.type === 'skill') {
      out.push({
        kind: 'skill',
        name: cmd.name,
        description: cmd.description,
        ...(typeof cmd.path === 'string' ? { path: cmd.path } : {}),
        ...(isRecord(cmd._meta) ? { meta: cmd._meta } : {}),
      });
    } else if (cmd.type === 'command') {
      const input = cmd.input ? asKnownV2(cmd.input) : undefined;
      out.push({
        kind: 'command',
        name: cmd.name,
        description: cmd.description,
        ...(input?.type === 'text' ? { inputHint: input.hint } : {}),
        ...(isRecord(cmd._meta) ? { meta: cmd._meta } : {}),
      });
    }
  }
  return out;
};

/** Map a V2 `AuthMethod` into a canonical `DomainAuthMethod`. */
export const mapV2AuthMethod = (rawMethod: v2.AuthMethod): DomainAuthMethod => {
  const raw = rawMethod as Record<string, unknown>;
  const type = typeof raw.type === 'string' ? raw.type : 'agent';
  const id =
    typeof raw.methodId === 'string' ? raw.methodId : typeof raw.id === 'string' ? raw.id : type;
  const name = typeof raw.name === 'string' ? raw.name : id;
  return {
    id,
    type,
    name,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    ...(Array.isArray(raw.args)
      ? { args: raw.args.filter((a): a is string => typeof a === 'string') }
      : {}),
    ...(isRecord(raw._meta) ? { meta: raw._meta } : {}),
  };
};

/** Map V2 `AuthStatusResponse` into `DomainAuthStatusSnapshot`. */
export const mapV2AuthStatus = (res: v2.AuthStatusResponse): DomainAuthStatusSnapshot => {
  const state =
    res.state === 'authenticated' || res.state === 'not_required'
      ? 'authenticated'
      : res.state === 'unauthenticated'
        ? 'unauthenticated'
        : 'unknown';
  const firstLabel = res.accounts?.[0]?.label;
  return {
    state,
    ...(typeof firstLabel === 'string' ? { accountLabel: firstLabel } : {}),
    ...(isRecord(res._meta) ? { meta: res._meta } : {}),
  };
};

const mapV2DiffToCanonical = (diff: v2.Diff): CanonicalDiff => {
  const changes: Extract<CanonicalDiff, { kind: 'changes' }>['changes'][number][] = [];
  for (const rawCh of diff.changes) {
    const ch = asKnownV2(rawCh);
    if (ch.operation === 'add') {
      changes.push({ type: 'create', path: ch.path, newText: diff.patch?.text ?? '' });
    } else if (ch.operation === 'delete') {
      changes.push({ type: 'delete', path: ch.path, oldText: '' });
    } else if (ch.operation === 'modify') {
      changes.push({ type: 'modify', path: ch.path, oldText: '', newText: diff.patch?.text ?? '' });
    } else if (ch.operation === 'move') {
      changes.push({ type: 'rename', oldPath: ch.oldPath, newPath: ch.path });
    } else if (ch.operation === 'copy') {
      changes.push({ type: 'create', path: ch.path, newText: diff.patch?.text ?? '' });
    }
  }
  if (changes.length === 0 && diff.patch?.text) {
    return {
      kind: 'git_patch',
      patch: diff.patch.text,
      ...(isRecord(diff._meta) ? { meta: diff._meta } : {}),
    };
  }
  return {
    kind: 'changes',
    changes,
    ...(isRecord(diff._meta) ? { meta: diff._meta } : {}),
  };
};

const mapV2ToolContentBlock = (rawBlock: v2.ToolCallContent): DomainToolCallContentBlock | null => {
  const block = asKnownV2(rawBlock);
  if (block.type === 'content') {
    return {
      type: 'content',
      content: mapV2ContentBlock(block.content),
      ...(isRecord(block._meta) ? { meta: block._meta } : {}),
    };
  }
  if (block.type === 'diff') {
    return {
      type: 'diff',
      diff: mapV2DiffToCanonical(block),
      ...(isRecord(block._meta) ? { meta: block._meta } : {}),
    };
  }
  if (block.type === 'terminal') {
    return {
      type: 'terminal',
      terminalId: block.terminalId,
      ...(isRecord(block._meta) ? { meta: block._meta } : {}),
    };
  }
  return null;
};

const normalizeToolKind = (kind: string | null | undefined): Patch<DomainToolKind> => {
  if (kind === undefined) return keepPatch();
  if (kind === null) return clearPatch();
  const known: ReadonlySet<string> = new Set([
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
  ]);
  return setPatch((known.has(kind) ? kind : 'other') as DomainToolKind);
};

const normalizeToolStatus = (status: string | null | undefined): Patch<DomainToolCallStatus> => {
  if (status === undefined) return keepPatch();
  if (status === null) return clearPatch();
  const known: ReadonlySet<string> = new Set([
    'pending',
    'in_progress',
    'paused',
    'completed',
    'failed',
    'cancelled',
  ]);
  return setPatch((known.has(status) ? status : 'in_progress') as DomainToolCallStatus);
};

const mapV2BackgroundList = (
  background: ReadonlyArray<v2.BackgroundWork> | null | undefined
): readonly BackgroundEntityRef[] => {
  if (!background) return [];
  const entries: BackgroundEntityRef[] = [];
  for (const rawItem of background) {
    const item = asKnownV2(rawItem);
    if (item.type === 'terminal') {
      entries.push({ kind: 'terminal', id: item.terminalId });
    } else if (item.type === 'tool_call') {
      entries.push({ kind: 'tool_call', id: item.toolCallId });
    } else if (item.type === 'subagent') {
      entries.push({ kind: 'subagent', id: item.sessionId });
    }
  }
  return entries;
};

const normalizeStopReason = (raw: string | null | undefined): DomainStopReason | undefined => {
  if (!raw) return undefined;
  switch (raw) {
    case 'end_turn':
    case 'max_tokens':
    case 'max_turn_requests':
    case 'refusal':
    case 'cancelled':
    case 'error':
      return raw;
    default:
      return 'end_turn';
  }
};

/** Map a V2 `StateUpdate` into a canonical `SessionActivitySnapshot`. */
export const mapV2StateUpdateToSnapshot = (rawUpdate: v2.StateUpdate): SessionActivitySnapshot => {
  const update = asKnownV2(rawUpdate);
  const normalizedState: SessionActivityState =
    update.state === 'running' ||
    update.state === 'idle' ||
    update.state === 'requires_action' ||
    update.state === 'unknown'
      ? update.state
      : 'unknown';

  const background = mapV2BackgroundList(
    'background' in update
      ? (update.background as ReadonlyArray<v2.BackgroundWork> | null | undefined)
      : undefined
  );

  if (normalizedState !== 'idle') {
    return {
      state: normalizedState,
      background,
    };
  }

  const idle = update as KnownV2Variant<v2.IdleStateUpdate>;
  const stopReason = normalizeStopReason(idle.stopReason);
  const rawErr =
    idle.stopReason === 'error' && 'error' in idle && isRecord(idle.error) ? idle.error : undefined;
  const errorObj =
    rawErr && typeof rawErr.code === 'number' && typeof rawErr.message === 'string'
      ? {
          code: rawErr.code,
          message: rawErr.message,
          ...(rawErr.data !== undefined ? { data: rawErr.data } : {}),
        }
      : undefined;

  const usage = idle.usage
    ? {
        inputTokens: idle.usage.inputTokens,
        outputTokens: idle.usage.outputTokens,
        totalTokens: idle.usage.totalTokens,
        ...(idle.usage.thoughtTokens != null ? { thoughtTokens: idle.usage.thoughtTokens } : {}),
        ...(idle.usage.cachedReadTokens != null
          ? { cachedReadTokens: idle.usage.cachedReadTokens }
          : {}),
        ...(idle.usage.cachedWriteTokens != null
          ? { cachedWriteTokens: idle.usage.cachedWriteTokens }
          : {}),
      }
    : undefined;

  return {
    state: 'idle',
    background,
    ...(stopReason ? { stopReason } : {}),
    ...(errorObj ? { error: errorObj } : {}),
    ...(usage ? { usage } : {}),
  };
};

/** Map a V2 `ToolCallUpdate` into a `tool_call_upserted` domain event. */
export const mapV2ToolCallUpdateEvent = (
  scope: SessionScope,
  update: v2.ToolCallUpdate,
  isInitial = false
): Extract<AgentDomainEvent, { kind: 'tool_call_upserted' }> => {
  const contentPatch: Patch<readonly DomainToolCallContentBlock[]> =
    update.content === undefined
      ? keepPatch()
      : update.content === null
        ? clearPatch()
        : setPatch(
            update.content
              .map(mapV2ToolContentBlock)
              .filter((b): b is DomainToolCallContentBlock => b !== null)
          );

  const locationsPatch: Patch<readonly DomainToolCallLocation[]> =
    update.locations === undefined
      ? keepPatch()
      : update.locations === null
        ? clearPatch()
        : setPatch(
            update.locations.map((loc) => ({
              path: loc.path,
              ...(loc.line != null ? { line: loc.line } : {}),
              ...(isRecord(loc._meta) ? { meta: loc._meta } : {}),
            }))
          );

  const cancellablePatch: Patch<boolean> =
    update.capabilities === undefined
      ? keepPatch()
      : update.capabilities === null
        ? setPatch(false)
        : setPatch(update.capabilities.cancel != null);

  let mergedMeta = normalizeMetaPatch(update._meta);
  if (update.name !== undefined) {
    mergedMeta = {
      ...(isRecord(mergedMeta) ? mergedMeta : {}),
      'ai.lody/tool_name': update.name,
    };
  }

  return {
    kind: 'tool_call_upserted',
    scope,
    toolCallId: update.toolCallId,
    isInitial,
    title: patchFromWire(update.title),
    toolKind: normalizeToolKind(update.kind),
    status: normalizeToolStatus(update.status),
    content: contentPatch,
    locations: locationsPatch,
    rawInput: update.rawInput !== undefined ? setPatch(update.rawInput) : keepPatch(),
    rawOutput: update.rawOutput !== undefined ? setPatch(update.rawOutput) : keepPatch(),
    cancellable: cancellablePatch,
    ...(mergedMeta !== undefined ? { meta: mergedMeta } : {}),
  };
};

const mapV2CursorTarget = (
  rawAnchor: v2.CursorAnchor | null | undefined
): { readonly targetType: 'message' | 'tool_call' | 'turn'; readonly targetId: string } | null => {
  if (!rawAnchor) return null;
  const anchor = asKnownV2(rawAnchor);
  switch (anchor.type) {
    case 'user_message':
    case 'agent_message':
    case 'agent_thought':
    case 'session_message':
      return { targetType: 'message', targetId: anchor.messageId };
    case 'tool_call':
      return { targetType: 'tool_call', targetId: anchor.toolCallId };
    case 'compaction':
      return { targetType: 'turn', targetId: anchor.compactionId };
    default:
      return null;
  }
};

/**
 * Map a V2 `UpdateSessionNotification` into canonical `AgentDomainEvent`s.
 * Resolves `scope` via `resolveScope` so child session IDs announced via `subagent_update`
 * carry their parent lineage automatically.
 */
export const mapV2SessionNotification = (
  notification: v2.UpdateSessionNotification,
  resolveScope: (sessionId: string) => SessionScope = rootSessionScope
): readonly AgentDomainEvent[] => {
  const scope = resolveScope(notification.sessionId);
  const update = asKnownV2(notification.update);

  switch (update.sessionUpdate) {
    case 'user_message':
    case 'agent_message':
    case 'agent_thought': {
      const role =
        update.sessionUpdate === 'user_message'
          ? 'user'
          : update.sessionUpdate === 'agent_thought'
            ? 'thought'
            : 'assistant';
      const contentPatch: Patch<readonly DomainContentBlock[]> =
        update.content === undefined
          ? keepPatch()
          : update.content === null
            ? clearPatch()
            : setPatch(update.content.map(mapV2ContentBlock));
      const phase =
        role === 'assistant'
          ? parseLodyMessagePhase(isRecord(update._meta) ? update._meta : undefined)
          : undefined;
      return [
        {
          kind: 'message_upserted',
          scope,
          messageId: update.messageId,
          role,
          content: contentPatch,
          ...(phase ? { phase } : {}),
          meta: normalizeMetaPatch(update._meta),
        },
      ];
    }

    case 'user_message_chunk':
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const role =
        update.sessionUpdate === 'user_message_chunk'
          ? 'user'
          : update.sessionUpdate === 'agent_thought_chunk'
            ? 'thought'
            : 'assistant';
      const phase =
        role === 'assistant'
          ? parseLodyMessagePhase(isRecord(update._meta) ? update._meta : undefined)
          : undefined;
      return [
        {
          kind: 'message_chunk',
          scope,
          role,
          messageId: update.messageId,
          block: mapV2ContentBlock(update.content),
          ...(phase ? { phase } : {}),
          ...(isRecord(update._meta) ? { meta: update._meta } : {}),
        },
      ];
    }

    case 'session_message': {
      const contentPatch: Patch<readonly DomainContentBlock[]> =
        update.content === undefined
          ? keepPatch()
          : update.content === null
            ? clearPatch()
            : setPatch(update.content.map(mapV2ContentBlock));
      return [
        {
          kind: 'message_upserted',
          scope,
          messageId: update.messageId,
          role: 'session_message',
          content: contentPatch,
          ...(typeof update.senderSessionId === 'string'
            ? { senderSessionId: update.senderSessionId }
            : {}),
          ...(typeof update.recipientSessionId === 'string'
            ? { recipientSessionId: update.recipientSessionId }
            : {}),
          meta: normalizeMetaPatch(update._meta),
        },
      ];
    }

    case 'session_message_chunk':
      return [
        {
          kind: 'message_chunk',
          scope,
          role: 'assistant',
          messageId: update.messageId,
          block: mapV2ContentBlock(update.content),
          ...(isRecord(update._meta) ? { meta: update._meta } : {}),
        },
      ];

    case 'state_update':
      return [
        {
          kind: 'activity_changed',
          scope,
          snapshot: mapV2StateUpdateToSnapshot(update),
        },
      ];

    case 'tool_call_update':
      return [mapV2ToolCallUpdateEvent(scope, update, false)];

    case 'tool_call_content_chunk': {
      const block = mapV2ToolContentBlock(update.content);
      if (block?.type === 'content' && block.content.type === 'text') {
        return [
          {
            kind: 'tool_call_chunk',
            scope,
            toolCallId: update.toolCallId,
            deltaText: block.content.text,
          },
        ];
      }
      return [];
    }

    case 'terminal_update': {
      const exitStatusPatch =
        update.exitStatus === undefined
          ? keepPatch<never>()
          : update.exitStatus === null
            ? clearPatch<never>()
            : setPatch({
                ...(update.exitStatus.exitCode !== undefined
                  ? { exitCode: update.exitStatus.exitCode }
                  : {}),
                ...(update.exitStatus.signal !== undefined
                  ? { signal: update.exitStatus.signal }
                  : {}),
              });
      const statusPatch =
        update.exitStatus !== undefined && update.exitStatus !== null
          ? setPatch(
              update.exitStatus.exitCode === 0 || update.exitStatus.exitCode == null
                ? ('completed' as const)
                : ('failed' as const)
            )
          : keepPatch<'running' | 'completed' | 'failed' | 'cancelled'>();
      const events: AgentDomainEvent[] = [
        {
          kind: 'terminal_upserted',
          scope,
          terminalId: update.terminalId,
          toolCallId: keepPatch(),
          command: patchFromWire(update.command),
          args: keepPatch(),
          cwd: patchFromWire(update.cwd),
          status: statusPatch,
          exitStatus: exitStatusPatch,
          cancellable:
            update.capabilities === undefined
              ? keepPatch()
              : update.capabilities === null
                ? setPatch(false)
                : setPatch(update.capabilities.cancel != null),
          meta: normalizeMetaPatch(update._meta),
        },
      ];
      if (update.output?.data) {
        events.push({
          kind: 'terminal_output_chunk',
          scope,
          terminalId: update.terminalId,
          dataBase64: update.output.data,
        });
      }
      return events;
    }

    case 'terminal_output_chunk':
      return [
        {
          kind: 'terminal_output_chunk',
          scope,
          terminalId: update.terminalId,
          dataBase64: update.data,
        },
      ];

    case 'plan_update': {
      const plan = asKnownV2(update.plan);
      if (plan.type === 'items') {
        const entries: DomainPlanEntry[] = plan.entries.map((entry) => ({
          content: entry.content,
          priority:
            entry.priority === 'high' || entry.priority === 'medium' || entry.priority === 'low'
              ? entry.priority
              : 'medium',
          status:
            entry.status === 'pending' ||
            entry.status === 'in_progress' ||
            entry.status === 'completed'
              ? entry.status
              : 'pending',
          ...(isRecord(entry._meta) ? { meta: entry._meta } : {}),
        }));
        return [
          {
            kind: 'plan_upserted',
            scope,
            plan: {
              type: 'items',
              planId: plan.planId,
              entries,
            },
            ...(isRecord(update._meta) ? { meta: update._meta } : {}),
          },
        ];
      }
      if (plan.type === 'markdown') {
        return [
          {
            kind: 'plan_upserted',
            scope,
            plan: {
              type: 'markdown',
              planId: plan.planId,
              content: plan.content,
              status: 'completed',
            },
            ...(isRecord(update._meta) ? { meta: update._meta } : {}),
          },
        ];
      }
      return [];
    }

    case 'plan_removed':
      return [
        {
          kind: 'plan_removed',
          scope,
          planId: update.planId,
        },
      ];

    case 'available_commands_update':
      return [
        {
          kind: 'commands_updated',
          scope,
          commands: mapV2AvailableCommands(update.availableCommands),
        },
      ];

    case 'config_option_update':
      return [
        {
          kind: 'config_options_updated',
          scope,
          configOptions: mapV2ConfigOptions(update.configOptions),
        },
      ];

    case 'session_info_update':
      return [
        {
          kind: 'session_info_updated',
          scope,
          title: patchFromWire(update.title),
          updatedAt: patchFromWire(update.updatedAt),
          archived: keepPatch(),
          meta: normalizeMetaPatch(update._meta),
        },
      ];

    case 'usage_update':
      return [
        {
          kind: 'usage_updated',
          scope,
          usage: {
            contextUsedTokens: update.used,
            contextWindowSizeTokens: update.size,
            ...(update.cost
              ? { cost: { amount: update.cost.amount, currency: update.cost.currency } }
              : {}),
          },
        },
      ];

    case 'notice': {
      const level =
        update.severity === 'warning' || update.severity === 'error' ? update.severity : 'info';
      const message = update.description ? `${update.title}: ${update.description}` : update.title;
      return [
        {
          kind: 'notice',
          scope,
          level,
          message,
          ...(isRecord(update._meta) ? { meta: update._meta } : {}),
        },
      ];
    }

    case 'compaction_update': {
      const statusPatch: Patch<'in_progress' | 'completed' | 'failed' | 'cancelled'> =
        update.status === undefined
          ? keepPatch()
          : update.status === null
            ? setPatch('in_progress')
            : setPatch(
                update.status === 'completed' ||
                  update.status === 'failed' ||
                  update.status === 'cancelled'
                  ? update.status
                  : 'in_progress'
              );
      const summaryPatch: Patch<readonly DomainContentBlock[]> =
        update.summary === undefined
          ? keepPatch()
          : update.summary === null
            ? clearPatch()
            : setPatch(update.summary.map(mapV2ContentBlock));
      return [
        {
          kind: 'compaction_upserted',
          scope,
          compactionId: update.compactionId,
          status: statusPatch,
          trigger: keepPatch(),
          preTokens: keepPatch(),
          summary: summaryPatch,
          meta: normalizeMetaPatch(update._meta),
        },
      ];
    }

    case 'compaction_summary_chunk':
      return [
        {
          kind: 'compaction_summary_chunk',
          scope,
          compactionId: update.compactionId,
          block: mapV2ContentBlock(update.content),
        },
      ];

    case 'replay_complete':
      return [{ kind: 'replay_completed', scope }];

    case 'cursor_update': {
      const target = mapV2CursorTarget(update.anchor);
      if (!target) return [];
      return [
        {
          kind: 'cursor_updated',
          scope,
          cursorId: update.cursorId,
          targetType: target.targetType,
          targetId: target.targetId,
          canFork: update.capabilities?.fork != null,
        },
      ];
    }

    case 'subagent_update': {
      const childState = update.state ? mapV2StateUpdateToSnapshot(update.state) : undefined;
      const mappedStatus =
        update.state === undefined
          ? keepPatch<'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'>()
          : update.state === null
            ? setPatch<'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'>('pending')
            : childState?.state === 'running' || childState?.state === 'requires_action'
              ? setPatch<'in_progress'>('in_progress')
              : childState?.state === 'idle'
                ? setPatch(
                    childState.stopReason === 'cancelled'
                      ? ('cancelled' as const)
                      : childState.stopReason === 'error'
                        ? ('failed' as const)
                        : ('completed' as const)
                  )
                : setPatch<'pending'>('pending');

      return [
        {
          kind: 'subagent_upserted',
          scope,
          subagentId: update.sessionId,
          childSessionId: update.sessionId,
          name: patchFromWire(update.title),
          role: keepPatch(),
          description: patchFromWire(update.description),
          status: mappedStatus,
          toolCallId: keepPatch(),
          cwd: patchFromWire(update.cwd),
          modelId: keepPatch(),
          cancellable:
            update.capabilities === undefined
              ? keepPatch()
              : update.capabilities === null
                ? setPatch(false)
                : setPatch(update.capabilities.cancel != null),
          summary: keepPatch(),
          error:
            childState?.error?.message !== undefined
              ? setPatch(childState.error.message)
              : keepPatch(),
          meta: normalizeMetaPatch(update._meta),
        },
      ];
    }

    default:
      return [];
  }
};

/** Map a V2 `InitializeResponse` + Lody extensions into `NegotiatedAgentCapabilities`. */
export const mapV2NegotiatedCapabilities = (args: {
  readonly initResponse: v2.InitializeResponse;
  readonly lodyCapabilities: LodyExtensionCapabilities;
}): NegotiatedAgentCapabilities => {
  const caps = args.initResponse.capabilities;
  const session = caps?.session;
  const promptCaps = session?.prompt;
  const mcpCaps = session?.mcp;
  const lody = args.lodyCapabilities;

  return {
    protocolVersion: 2,
    agentInfo: {
      name: args.initResponse.info.name,
      ...(args.initResponse.info.title !== undefined
        ? { title: args.initResponse.info.title }
        : {}),
      version: args.initResponse.info.version,
    },
    authMethods: (args.initResponse.authMethods ?? []).map(mapV2AuthMethod),
    promptContent: {
      image: promptCaps?.image != null,
      audio: promptCaps?.audio != null,
      embeddedContext: promptCaps?.embeddedContext != null,
      skillBlock: promptCaps?.skill != null,
      inlineSkillBlock: promptCaps?.skill?.inline != null,
    },
    mcpTransports: {
      stdio: mcpCaps?.stdio != null,
      http: mcpCaps?.http != null,
      sse: false,
      acpChannel: mcpCaps?.acp != null,
    },
    session: {
      resume: session != null,
      loadLegacy: false,
      list: session != null,
      fork: session?.fork != null,
      close: session != null,
      delete: session?.delete != null,
      optionsProbe: session?.options != null,
      archive: session?.archive != null,
      setTitle: session?.title != null,
      statusQuery: session?.status != null,
      skillCommands: promptCaps?.skill != null,
      systemPromptReplace: session?.systemPrompt?.mode?.override != null,
    },
    authStatus: caps?.auth?.status != null,
    llmProviders: caps?.providers != null,
    lodyExtensions: {
      sessionConfigSeed: false,
      sessionTitleAuto: lody.sessionTitle?.version === 1,
      ...(lody.sessionArchive?.mode ? { sessionArchiveMode: lody.sessionArchive.mode } : {}),
      forkAtTurn: lody.forkAtTurn?.version === 1,
      acknowledgedSteerLegacy: false,
      sessionActivityLegacy: false,
      subagentsLegacy: {
        events: false,
        cancel: lody.subagents?.cancel === true,
      },
      goalActions: lody.goal?.actions ?? [],
      ...(lody.rateLimits ? { rateLimits: lody.rateLimits } : {}),
      mcpApps: Boolean((caps?._meta as Record<string, unknown> | undefined)?.['ai.lody/mcp_apps']),
      worktreeProject: lody.worktreeProject?.version === 1,
      answerNotes: true,
      usageLedger: lody.usage?.version === 1,
      ...(isRecord(caps?._meta) ? { rawMeta: caps._meta } : {}),
    },
  };
};

/** Map a V2 `RequestPermissionRequest` into `PermissionInteraction` + optional `tool_call_upserted` side event. */
export const mapV2PermissionRequest = (
  requestId: string,
  params: v2.RequestPermissionRequest,
  resolveScope: (sessionId: string) => SessionScope = rootSessionScope
): {
  readonly interaction: PermissionInteraction;
  readonly toolUpsertEvent?: Extract<AgentDomainEvent, { kind: 'tool_call_upserted' }>;
} => {
  const scope = resolveScope(params.sessionId);
  let subject: PermissionInteraction['subject'] = {
    kind: 'unstructured',
    syntheticId: requestId,
  };
  let toolUpsertEvent: Extract<AgentDomainEvent, { kind: 'tool_call_upserted' }> | undefined;

  const rawSubject = params.subject ? asKnownV2(params.subject) : undefined;
  if (rawSubject?.type === 'tool_call') {
    const tc = rawSubject.toolCall;
    toolUpsertEvent = mapV2ToolCallUpdateEvent(scope, tc, false);
    subject = {
      kind: 'tool_call',
      toolCallId: tc.toolCallId,
      ...(tc.title != null ? { title: tc.title } : {}),
      ...(tc.kind != null ? { toolKind: tc.kind as DomainToolKind } : {}),
      ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
    };
  } else if (rawSubject?.type === 'command') {
    subject = {
      kind: 'command',
      command: rawSubject.command,
      cwd: rawSubject.cwd,
      ...(rawSubject.toolCallId != null ? { toolCallId: rawSubject.toolCallId } : {}),
    };
  }

  return {
    interaction: {
      requestId,
      scope,
      promptTitle: params.title,
      ...(params.description != null ? { promptDescription: params.description } : {}),
      subject,
      options: params.options.map((opt) => ({
        optionId: opt.optionId,
        name: opt.name,
        kind: opt.kind,
        ...(isRecord(opt._meta) ? { meta: opt._meta } : {}),
      })),
      ...(isRecord(params._meta) ? { meta: params._meta } : {}),
    },
    ...(toolUpsertEvent ? { toolUpsertEvent } : {}),
  };
};

/**
 * Compatibility adapter projecting a V2 `UpdateSessionNotification` into zero or more
 * legacy `AcpSessionNotification` items so unmigrated L4/L5 `onUpdateMessage` listeners
 * continue rendering messages, tools, plans, commands, and config options during migration.
 */
export const projectV2NotificationToLegacyNotifications = (
  notification: v2.UpdateSessionNotification,
  seenToolCallIds: Set<string>
): readonly AcpSessionNotification[] => {
  const sessionId = notification.sessionId;
  const u = asKnownV2(notification.update);

  switch (u.sessionUpdate) {
    case 'user_message_chunk':
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const content = asKnownV2(u.content);
      if (content.type === 'skill') return [];
      return [
        {
          sessionId,
          update: {
            sessionUpdate: u.sessionUpdate,
            messageId: u.messageId,
            content: content as never,
            ...(isRecord(u._meta) ? { _meta: u._meta } : {}),
          },
        },
      ];
    }

    case 'user_message':
    case 'agent_message':
    case 'agent_thought': {
      const chunkTag =
        u.sessionUpdate === 'user_message'
          ? ('user_message_chunk' as const)
          : u.sessionUpdate === 'agent_thought'
            ? ('agent_thought_chunk' as const)
            : ('agent_message_chunk' as const);
      if (!u.content || u.content.length === 0) return [];
      return u.content
        .map(asKnownV2)
        .filter((b) => b.type !== 'skill')
        .map((block) => ({
          sessionId,
          update: {
            sessionUpdate: chunkTag,
            messageId: u.messageId,
            content: block as never,
            ...(isRecord(u._meta) ? { _meta: u._meta } : {}),
          },
        }));
    }

    case 'tool_call_update': {
      const isFirst = !seenToolCallIds.has(u.toolCallId);
      if (isFirst) seenToolCallIds.add(u.toolCallId);

      const legacyContent = u.content
        ?.map((rawItem) => {
          const item = asKnownV2(rawItem);
          if (item.type === 'content') {
            const inner = asKnownV2(item.content);
            if (inner.type !== 'skill') {
              return { type: 'content' as const, content: inner as never };
            }
            return null;
          }
          if (item.type === 'diff') {
            const firstChange = item.changes[0] ? asKnownV2(item.changes[0]) : undefined;
            const firstPath = firstChange && 'path' in firstChange ? firstChange.path : 'patch';
            return {
              type: 'diff' as const,
              path: firstPath,
              oldText: firstChange?.operation === 'add' ? null : '',
              newText: item.patch?.text ?? '',
            };
          }
          if (item.type === 'terminal') {
            return { type: 'terminal' as const, terminalId: item.terminalId };
          }
          return null;
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);

      const metaObj = isRecord(u._meta)
        ? {
            ...u._meta,
            ...(typeof u.name === 'string' && u.name.length > 0
              ? {
                  lody: {
                    ...(isRecord(u._meta.lody) ? u._meta.lody : {}),
                    toolName: u.name,
                  },
                }
              : {}),
          }
        : typeof u.name === 'string' && u.name.length > 0
          ? { lody: { toolName: u.name } }
          : undefined;

      if (isFirst) {
        return [
          {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: u.toolCallId,
              title: u.title ?? u.name ?? 'Tool call',
              ...(u.kind ? { kind: u.kind as never } : {}),
              ...(u.status ? { status: u.status as never } : {}),
              ...(legacyContent !== undefined ? { content: legacyContent } : {}),
              ...(u.rawInput !== undefined ? { rawInput: u.rawInput } : {}),
              ...(u.rawOutput !== undefined ? { rawOutput: u.rawOutput } : {}),
              ...(metaObj ? { _meta: metaObj } : {}),
            },
          },
        ];
      }

      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: u.toolCallId,
            ...(u.title !== undefined ? { title: u.title } : {}),
            ...(u.kind !== undefined ? { kind: u.kind as never } : {}),
            ...(u.status !== undefined ? { status: u.status as never } : {}),
            ...(legacyContent !== undefined ? { content: legacyContent } : {}),
            ...(u.rawInput !== undefined ? { rawInput: u.rawInput } : {}),
            ...(u.rawOutput !== undefined ? { rawOutput: u.rawOutput } : {}),
            ...(metaObj ? { _meta: metaObj } : {}),
          },
        },
      ];
    }

    case 'plan_update': {
      const plan = asKnownV2(u.plan);
      if (plan.type === 'items' || plan.type === 'markdown') {
        return [
          {
            sessionId,
            update: {
              sessionUpdate: 'plan_update',
              plan: plan as never,
            },
          },
        ];
      }
      return [];
    }

    case 'plan_removed':
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'plan_removed',
            planId: u.planId,
          },
        },
      ];

    case 'available_commands_update':
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: u.availableCommands.map((rawCmd) => {
              const cmd = asKnownV2(rawCmd);
              const cmdInput =
                cmd.type === 'command' && cmd.input ? asKnownV2(cmd.input) : undefined;
              return {
                name: cmd.name,
                description: cmd.description,
                ...(cmdInput?.type === 'text' ? { input: { hint: cmdInput.hint } } : {}),
              };
            }),
          },
        },
      ];

    case 'config_option_update':
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: toLegacyConfigOptions(u.configOptions) as never,
          },
        },
      ];

    case 'session_info_update':
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            ...(typeof u.title === 'string' || u.title === null ? { title: u.title } : {}),
            ...(typeof u.updatedAt === 'string' || u.updatedAt === null
              ? { updatedAt: u.updatedAt }
              : {}),
            ...(isRecord(u._meta) ? { _meta: u._meta } : {}),
          },
        },
      ];

    case 'usage_update':
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: u.used,
            size: u.size,
            ...(u.cost ? { cost: { amount: u.cost.amount, currency: u.cost.currency } } : {}),
          },
        },
      ];

    default:
      return [];
  }
};

/** Convert V2 `SessionConfigOption[]` (`configId` / `groupId`) into V1 `id` / `group` shape for unmigrated UI readers. */
export const toLegacyConfigOptions = (
  options: readonly v2.SessionConfigOption[] | undefined
): Array<Record<string, unknown>> => {
  if (!options) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const rawOpt of options) {
    const opt = asKnownV2(rawOpt);
    if (opt.type === 'boolean') {
      out.push({
        id: opt.configId,
        name: opt.name,
        ...(opt.description != null ? { description: opt.description } : {}),
        ...(opt.category != null ? { category: opt.category } : {}),
        type: 'boolean',
        currentValue: opt.currentValue,
        ...(isRecord(opt._meta) ? { _meta: opt._meta } : {}),
      });
    } else if (opt.type === 'select') {
      out.push({
        id: opt.configId,
        name: opt.name,
        ...(opt.description != null ? { description: opt.description } : {}),
        ...(opt.category != null ? { category: opt.category } : {}),
        type: 'select',
        currentValue: opt.currentValue,
        options: opt.options.map((entry) =>
          'value' in entry
            ? entry
            : {
                group: entry.groupId,
                name: entry.name,
                options: entry.options,
                ...(isRecord(entry._meta) ? { _meta: entry._meta } : {}),
              }
        ),
        ...(isRecord(opt._meta) ? { _meta: opt._meta } : {}),
      });
    }
  }
  return out;
};
