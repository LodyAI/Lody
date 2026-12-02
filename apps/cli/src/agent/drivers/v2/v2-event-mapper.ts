/**
 * Pure ACP v2 -> `AgentDomain` mapper (`drivers/v2/v2-event-mapper.ts`).
 *
 * Maps `@agentclientprotocol/sdk/experimental/v2/unstable` notifications, capabilities,
 * config options, commands/skills, permissions, and auth methods into canonical
 * `@lody/shared/agent-domain` structures.
 *
 * Strictly provider-neutral: zero `agentType` branches or V1 quirks live here.
 * Transitional V2 -> Legacy V1 compatibility projection lives separately in `v2-legacy-compat.ts`.
 */

import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { parseLodyMessagePhase } from '@lody/shared';
import {
  asAgentWireSessionId,
  patchFromWire,
  rootSessionScope,
  type AgentDomainEvent,
  type BackgroundEntityRef,
  type CanonicalDiff,
  type DomainAuthMethod,
  type DomainAvailableCommand,
  type DomainConfigOption,
  type DomainContentBlock,
  type DomainPlanEntry,
  type DomainStopReason,
  type DomainToolCallContentBlock,
  type DomainToolCallLocation,
  type DomainToolKind,
  type NegotiatedAgentCapabilities,
  type PermissionInteraction,
  type SessionActivitySnapshot,
  type SessionScope,
} from '@lody/shared/agent-domain';
import type { LodyExtensionCapabilities } from 'acp-extension-core';
import {
  encodeNonSkillContentBlockToWire,
  isPlainRecord,
  mapWireAuthMethod,
  mapWireConfigOption,
  mapWireContentBlock,
  normalizeDomainToolKind,
  normalizeDomainToolStatus,
  normalizeMetaPatch,
  projectLodyExtensionCapabilities,
  type WireContentBlockLike,
} from '../shared/wire-codecs';

/**
 * Narrow ACP v2 open discriminated unions for `switch` dispatch; callers must always
 * provide a `default:` branch to safely ignore unknown runtime tags.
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

/** Map a V2 `ContentBlock` into a canonical `DomainContentBlock`. */
export const mapV2ContentBlock = (rawBlock: v2.ContentBlock): DomainContentBlock =>
  mapWireContentBlock(asKnownV2(rawBlock) as WireContentBlockLike);

/** Encode a `DomainContentBlock` into V2 `ContentBlock`s for `session/prompt`. */
export const encodeDomainContentBlockToV2 = (
  block: DomainContentBlock,
  allowSkillBlocks = true
): v2.ContentBlock[] => {
  if (block.type === 'skill') {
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
  return [encodeNonSkillContentBlockToWire(block) as unknown as v2.ContentBlock];
};

/** Map an array of V2 `SessionConfigOption`s into `DomainConfigOption`s. */
export const mapV2ConfigOptions = (
  options: readonly v2.SessionConfigOption[] | undefined
): readonly DomainConfigOption[] =>
  (options ?? []).map(mapWireConfigOption).filter((opt): opt is DomainConfigOption => opt !== null);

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
        ...(isPlainRecord(cmd._meta) ? { meta: cmd._meta } : {}),
      });
    } else if (cmd.type === 'command') {
      const input = cmd.input ? asKnownV2(cmd.input) : undefined;
      out.push({
        kind: 'command',
        name: cmd.name,
        description: cmd.description,
        ...(input?.type === 'text' ? { inputHint: input.hint } : {}),
        ...(isPlainRecord(cmd._meta) ? { meta: cmd._meta } : {}),
      });
    }
  }
  return out;
};

/** Map a V2 `AuthMethod` into a canonical `DomainAuthMethod`. */
export const mapV2AuthMethod = (rawMethod: v2.AuthMethod): DomainAuthMethod =>
  mapWireAuthMethod(rawMethod);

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
      ...(isPlainRecord(diff._meta) ? { meta: diff._meta } : {}),
    };
  }
  return {
    kind: 'changes',
    changes,
    ...(isPlainRecord(diff._meta) ? { meta: diff._meta } : {}),
  };
};

const mapV2ToolContentBlock = (rawBlock: v2.ToolCallContent): DomainToolCallContentBlock | null => {
  const block = asKnownV2(rawBlock);
  if (block.type === 'content') {
    return {
      type: 'content',
      content: mapV2ContentBlock(block.content),
      ...(isPlainRecord(block._meta) ? { meta: block._meta } : {}),
    };
  }
  if (block.type === 'diff') {
    return {
      type: 'diff',
      diff: mapV2DiffToCanonical(block),
      ...(isPlainRecord(block._meta) ? { meta: block._meta } : {}),
    };
  }
  if (block.type === 'terminal') {
    return {
      type: 'terminal',
      terminalId: block.terminalId,
      ...(isPlainRecord(block._meta) ? { meta: block._meta } : {}),
    };
  }
  return null;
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
  const background = mapV2BackgroundList(
    'background' in update
      ? (update.background as ReadonlyArray<v2.BackgroundWork> | null | undefined)
      : undefined
  );

  if (update.state !== 'idle') {
    const state =
      update.state === 'running' || update.state === 'requires_action' ? update.state : 'unknown';
    return { state, background };
  }

  const stopReason = normalizeStopReason(update.stopReason);
  const rawErr =
    update.stopReason === 'error' && 'error' in update && isPlainRecord(update.error)
      ? update.error
      : undefined;
  const errorObj =
    rawErr && typeof rawErr.code === 'number' && typeof rawErr.message === 'string'
      ? {
          code: rawErr.code,
          message: rawErr.message,
          ...(rawErr.data !== undefined ? { data: rawErr.data } : {}),
        }
      : undefined;

  const usage = update.usage
    ? {
        inputTokens: update.usage.inputTokens,
        outputTokens: update.usage.outputTokens,
        totalTokens: update.usage.totalTokens,
        ...(update.usage.thoughtTokens != null
          ? { thoughtTokens: update.usage.thoughtTokens }
          : {}),
        ...(update.usage.cachedReadTokens != null
          ? { cachedReadTokens: update.usage.cachedReadTokens }
          : {}),
        ...(update.usage.cachedWriteTokens != null
          ? { cachedWriteTokens: update.usage.cachedWriteTokens }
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
  const content =
    update.content === undefined
      ? undefined
      : update.content === null
        ? null
        : update.content
            .map(mapV2ToolContentBlock)
            .filter((b): b is DomainToolCallContentBlock => b !== null);

  const locations: readonly DomainToolCallLocation[] | null | undefined =
    update.locations === undefined
      ? undefined
      : update.locations === null
        ? null
        : update.locations.map((loc) => ({
            path: loc.path,
            ...(loc.line != null ? { line: loc.line } : {}),
            ...(isPlainRecord(loc._meta) ? { meta: loc._meta } : {}),
          }));

  const cancellable =
    update.capabilities === undefined
      ? undefined
      : update.capabilities === null
        ? false
        : update.capabilities.cancel != null;

  let mergedMeta = normalizeMetaPatch(update._meta);
  if (update.name !== undefined) {
    mergedMeta = {
      ...(isPlainRecord(mergedMeta) ? mergedMeta : {}),
      'ai.lody/tool_name': update.name,
    };
  }

  const toolKind = normalizeDomainToolKind(update.kind);
  const status = normalizeDomainToolStatus(update.status);
  const rawInput = patchFromWire(update.rawInput);
  const rawOutput = patchFromWire(update.rawOutput);

  return {
    kind: 'tool_call_upserted',
    scope,
    toolCallId: update.toolCallId,
    isInitial,
    ...(update.title !== undefined ? { title: update.title } : {}),
    ...(toolKind !== undefined ? { toolKind } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(locations !== undefined ? { locations } : {}),
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(rawOutput !== undefined ? { rawOutput } : {}),
    ...(cancellable !== undefined ? { cancellable } : {}),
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
  resolveScope: (sessionId: string) => SessionScope = (id) =>
    rootSessionScope(asAgentWireSessionId(id))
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
      const content =
        update.content === undefined
          ? undefined
          : update.content === null
            ? null
            : update.content.map(mapV2ContentBlock);
      const phase =
        role === 'assistant'
          ? parseLodyMessagePhase(isPlainRecord(update._meta) ? update._meta : undefined)
          : undefined;
      const meta = normalizeMetaPatch(update._meta);
      return [
        {
          kind: 'message_upserted',
          scope,
          messageId: update.messageId,
          role,
          ...(content !== undefined ? { content } : {}),
          ...(phase ? { phase } : {}),
          ...(meta !== undefined ? { meta } : {}),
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
          ? parseLodyMessagePhase(isPlainRecord(update._meta) ? update._meta : undefined)
          : undefined;
      return [
        {
          kind: 'message_chunk',
          scope,
          role,
          messageId: update.messageId,
          block: mapV2ContentBlock(update.content),
          ...(phase ? { phase } : {}),
          ...(isPlainRecord(update._meta) ? { meta: update._meta } : {}),
        },
      ];
    }

    case 'session_message': {
      const content =
        update.content === undefined
          ? undefined
          : update.content === null
            ? null
            : update.content.map(mapV2ContentBlock);
      const meta = normalizeMetaPatch(update._meta);
      return [
        {
          kind: 'message_upserted',
          scope,
          messageId: update.messageId,
          role: 'session_message',
          ...(content !== undefined ? { content } : {}),
          ...(typeof update.senderSessionId === 'string'
            ? { senderSessionId: asAgentWireSessionId(update.senderSessionId) }
            : {}),
          ...(typeof update.recipientSessionId === 'string'
            ? { recipientSessionId: asAgentWireSessionId(update.recipientSessionId) }
            : {}),
          ...(meta !== undefined ? { meta } : {}),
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
          ...(isPlainRecord(update._meta) ? { meta: update._meta } : {}),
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
      const exitStatus =
        update.exitStatus === undefined
          ? undefined
          : update.exitStatus === null
            ? null
            : {
                ...(update.exitStatus.exitCode !== undefined
                  ? { exitCode: update.exitStatus.exitCode }
                  : {}),
                ...(update.exitStatus.signal !== undefined
                  ? { signal: update.exitStatus.signal }
                  : {}),
              };
      const status =
        update.exitStatus !== undefined && update.exitStatus !== null
          ? update.exitStatus.exitCode === 0 || update.exitStatus.exitCode == null
            ? ('completed' as const)
            : ('failed' as const)
          : undefined;
      const cancellable =
        update.capabilities === undefined
          ? undefined
          : update.capabilities === null
            ? false
            : update.capabilities.cancel != null;
      const meta = normalizeMetaPatch(update._meta);

      const events: AgentDomainEvent[] = [
        {
          kind: 'terminal_upserted',
          scope,
          terminalId: update.terminalId,
          ...(update.command !== undefined ? { command: update.command } : {}),
          ...(update.cwd !== undefined ? { cwd: update.cwd } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(exitStatus !== undefined ? { exitStatus } : {}),
          ...(cancellable !== undefined ? { cancellable } : {}),
          ...(meta !== undefined ? { meta } : {}),
        },
      ];
      if (update.output?.data) {
        events.push({
          kind: 'terminal_output_chunk',
          scope,
          terminalId: update.terminalId,
          payload: { encoding: 'base64', dataBase64: update.output.data },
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
          payload: { encoding: 'base64', dataBase64: update.data },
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
          ...(isPlainRecord(entry._meta) ? { meta: entry._meta } : {}),
        }));
        return [
          {
            kind: 'plan_upserted',
            scope,
            plan: { type: 'items', planId: plan.planId, entries },
            ...(isPlainRecord(update._meta) ? { meta: update._meta } : {}),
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
            ...(isPlainRecord(update._meta) ? { meta: update._meta } : {}),
          },
        ];
      }
      return [];
    }

    case 'plan_removed':
      return [{ kind: 'plan_removed', scope, planId: update.planId }];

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

    case 'session_info_update': {
      const meta = normalizeMetaPatch(update._meta);
      return [
        {
          kind: 'session_info_updated',
          scope,
          ...(update.title !== undefined ? { title: update.title } : {}),
          ...(update.updatedAt !== undefined ? { updatedAt: update.updatedAt } : {}),
          ...(meta !== undefined ? { meta } : {}),
        },
      ];
    }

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
          ...(isPlainRecord(update._meta) ? { meta: update._meta } : {}),
        },
      ];
    }

    case 'compaction_update': {
      const status =
        update.status === undefined
          ? undefined
          : update.status === 'completed' ||
              update.status === 'failed' ||
              update.status === 'cancelled'
            ? update.status
            : ('in_progress' as const);
      const summary =
        update.summary === undefined
          ? undefined
          : update.summary === null
            ? null
            : update.summary.map(mapV2ContentBlock);
      const meta = normalizeMetaPatch(update._meta);
      return [
        {
          kind: 'compaction_upserted',
          scope,
          compactionId: update.compactionId,
          ...(status !== undefined ? { status } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(meta !== undefined ? { meta } : {}),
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
          ? undefined
          : update.state === null
            ? ('pending' as const)
            : childState?.state === 'running' || childState?.state === 'requires_action'
              ? ('in_progress' as const)
              : childState?.state === 'idle'
                ? childState.stopReason === 'cancelled'
                  ? ('cancelled' as const)
                  : childState.stopReason === 'error'
                    ? ('failed' as const)
                    : ('completed' as const)
                : ('pending' as const);
      const cancellable =
        update.capabilities === undefined
          ? undefined
          : update.capabilities === null
            ? false
            : update.capabilities.cancel != null;
      const errorMessage = childState?.state === 'idle' ? childState.error?.message : undefined;
      const meta = normalizeMetaPatch(update._meta);

      return [
        {
          kind: 'subagent_upserted',
          scope,
          subagentId: update.sessionId,
          childSessionId: asAgentWireSessionId(update.sessionId),
          ...(update.title !== undefined ? { name: update.title } : {}),
          ...(update.description !== undefined ? { description: update.description } : {}),
          ...(mappedStatus !== undefined ? { status: mappedStatus } : {}),
          ...(update.cwd !== undefined ? { cwd: update.cwd } : {}),
          ...(cancellable !== undefined ? { cancellable } : {}),
          ...(errorMessage !== undefined ? { error: errorMessage } : {}),
          ...(meta !== undefined ? { meta } : {}),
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
      skillCommands: promptCaps?.skill != null,
      systemPromptReplace: session?.systemPrompt?.mode?.override != null,
    },
    lodyExtensions: projectLodyExtensionCapabilities(
      args.lodyCapabilities,
      caps?._meta as Record<string, unknown> | null | undefined,
      {
        sessionConfigSeed: false,
        acknowledgedSteerLegacy: false,
        sessionActivityLegacy: false,
        subagentEventsLegacy: false,
      }
    ),
  };
};

/** Map a V2 `RequestPermissionRequest` into `PermissionInteraction` + optional `tool_call_upserted` side event. */
export const mapV2PermissionRequest = (
  requestId: string,
  params: v2.RequestPermissionRequest,
  resolveScope: (sessionId: string) => SessionScope = (id) =>
    rootSessionScope(asAgentWireSessionId(id))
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
        ...(isPlainRecord(opt._meta) ? { meta: opt._meta } : {}),
      })),
      ...(isPlainRecord(params._meta) ? { meta: params._meta } : {}),
    },
    ...(toolUpsertEvent ? { toolUpsertEvent } : {}),
  };
};
