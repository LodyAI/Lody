/**
 * Pure V1 -> V2-native `AgentDomain` uplift mapper (`drivers/v1/v1-uplift-mapper.ts`).
 *
 * Translates ACP v1 notifications, config options, auth methods, and capabilities
 * from `@agentclientprotocol/sdk/unstable` into canonical `@lody/shared/agent-domain`
 * structures so upper layers operate on one V2-native domain model.
 */

import type * as acp from '@agentclientprotocol/sdk/unstable';
import { parseLodyMessagePhase, type AcpSessionNotification } from '@lody/shared';
import {
  asAgentWireSessionId,
  childSessionScope,
  patchFromWire,
  rootSessionScope,
  type AgentDomainEvent,
  type DomainAvailableCommand,
  type DomainConfigOption,
  type DomainContentBlock,
  type DomainToolCallContentBlock,
  type DomainToolCallLocation,
  type NegotiatedAgentCapabilities,
} from '@lody/shared/agent-domain';
import type { LodyExtensionCapabilities, LodySessionActivityUpdate } from 'acp-extension-core';
import {
  encodeNonSkillContentBlockToWire,
  isPlainRecord,
  mapWireAuthMethod,
  mapWireConfigOption,
  mapWireContentBlock,
  normalizeDomainToolKind,
  normalizeDomainToolStatus,
  projectLodyExtensionCapabilities,
  type WireContentBlockLike,
} from '../shared/wire-codecs';

/** Uplift an array of V1 `SessionConfigOption`s. */
export const upliftV1ConfigOptions = (
  options: readonly acp.SessionConfigOption[]
): readonly DomainConfigOption[] =>
  options.map(mapWireConfigOption).filter((opt): opt is DomainConfigOption => opt !== null);

/** Uplift a V1 `ContentBlock` into a canonical `DomainContentBlock`. */
export const upliftV1ContentBlock = (block: acp.ContentBlock): DomainContentBlock =>
  mapWireContentBlock(block as WireContentBlockLike);

/** Convert a `DomainContentBlock` into a V1 `acp.ContentBlock` for V1 wire requests. */
export const downcastDomainContentBlockToV1 = (block: DomainContentBlock): acp.ContentBlock => {
  if (block.type === 'skill') {
    return {
      type: 'text',
      text: block.argumentsText ? `/${block.name} ${block.argumentsText}` : `/${block.name}`,
    };
  }
  return encodeNonSkillContentBlockToWire(block) as unknown as acp.ContentBlock;
};

const upliftV1ToolContentBlock = (
  block: acp.ToolCallContent
): DomainToolCallContentBlock | null => {
  if (block.type === 'content') {
    return {
      type: 'content',
      content: upliftV1ContentBlock(block.content),
      ...(isPlainRecord(block._meta) ? { meta: block._meta } : {}),
    };
  }
  if (block.type === 'diff') {
    return {
      type: 'diff',
      diff: {
        kind: 'changes',
        changes: [
          block.oldText == null
            ? { type: 'create', path: block.path, newText: block.newText }
            : {
                type: 'modify',
                path: block.path,
                oldText: block.oldText,
                newText: block.newText,
              },
        ],
        ...(isPlainRecord(block._meta) ? { meta: block._meta } : {}),
      },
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

const upliftV1ToolLocations = (
  locations: readonly acp.ToolCallLocation[]
): readonly DomainToolCallLocation[] =>
  locations.map((loc) => ({
    path: loc.path,
    ...(loc.line !== undefined ? { line: loc.line } : {}),
    ...(isPlainRecord(loc._meta) ? { meta: loc._meta } : {}),
  }));

/** Uplift a V1 `AcpSessionNotification` into zero or more `AgentDomainEvent`s. */
export const upliftV1SessionNotification = (
  notification: AcpSessionNotification
): readonly AgentDomainEvent[] => {
  const scope = rootSessionScope(asAgentWireSessionId(notification.sessionId));
  const update = notification.update;

  switch (update.sessionUpdate) {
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
          ...(typeof update.messageId === 'string' ? { messageId: update.messageId } : {}),
          block: upliftV1ContentBlock(update.content),
          ...(phase ? { phase } : {}),
          ...(isPlainRecord(update._meta) ? { meta: update._meta } : {}),
        },
      ];
    }

    case 'tool_call': {
      const contentBlocks = update.content
        ?.map(upliftV1ToolContentBlock)
        .filter((b): b is DomainToolCallContentBlock => b !== null);
      const toolKind = normalizeDomainToolKind(update.kind);
      const status = normalizeDomainToolStatus(update.status);
      const rawInput = patchFromWire(update.rawInput);
      const rawOutput = patchFromWire(update.rawOutput);
      return [
        {
          kind: 'tool_call_upserted',
          scope,
          toolCallId: update.toolCallId,
          isInitial: true,
          title: update.title,
          ...(toolKind !== undefined ? { toolKind } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(contentBlocks !== undefined ? { content: contentBlocks } : {}),
          ...(update.locations !== undefined
            ? { locations: upliftV1ToolLocations(update.locations) }
            : {}),
          ...(rawInput !== undefined ? { rawInput } : {}),
          ...(rawOutput !== undefined ? { rawOutput } : {}),
          ...(isPlainRecord(update._meta) ? { meta: update._meta } : {}),
        },
      ];
    }

    case 'tool_call_update': {
      const content =
        update.content === undefined
          ? undefined
          : update.content === null
            ? []
            : update.content
                .map(upliftV1ToolContentBlock)
                .filter((b): b is DomainToolCallContentBlock => b !== null);
      const locations =
        update.locations === undefined
          ? undefined
          : update.locations === null
            ? []
            : upliftV1ToolLocations(update.locations);
      const toolKind = normalizeDomainToolKind(update.kind);
      const status = normalizeDomainToolStatus(update.status);
      const rawInput = patchFromWire(update.rawInput);
      const rawOutput = patchFromWire(update.rawOutput);

      return [
        {
          kind: 'tool_call_upserted',
          scope,
          toolCallId: update.toolCallId,
          isInitial: false,
          ...(update.title !== undefined ? { title: update.title } : {}),
          ...(toolKind !== undefined ? { toolKind } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(content !== undefined ? { content } : {}),
          ...(locations !== undefined ? { locations } : {}),
          ...(rawInput !== undefined ? { rawInput } : {}),
          ...(rawOutput !== undefined ? { rawOutput } : {}),
          ...(isPlainRecord(update._meta) ? { meta: update._meta } : {}),
        },
      ];
    }

    case 'plan':
      return [
        {
          kind: 'plan_upserted',
          scope,
          plan: {
            type: 'items',
            planId: 'v1-default-plan',
            entries: update.entries.map((entry) => ({
              content: entry.content,
              priority: entry.priority,
              status: entry.status,
              ...(isPlainRecord(entry._meta) ? { meta: entry._meta } : {}),
            })),
          },
          ...(isPlainRecord(update._meta) ? { meta: update._meta } : {}),
        },
      ];

    case 'plan_update': {
      if (update.plan.type === 'items') {
        return [
          {
            kind: 'plan_upserted',
            scope,
            plan: {
              type: 'items',
              planId: update.plan.planId,
              entries: update.plan.entries.map((entry) => ({
                content: entry.content,
                priority: entry.priority,
                status: entry.status,
                ...(isPlainRecord(entry._meta) ? { meta: entry._meta } : {}),
              })),
            },
          },
        ];
      }
      if (update.plan.type === 'markdown') {
        return [
          {
            kind: 'plan_upserted',
            scope,
            plan: {
              type: 'markdown',
              planId: update.plan.planId,
              content: update.plan.content,
              status: 'delta',
            },
          },
        ];
      }
      return [];
    }

    case 'plan_removed':
      return [{ kind: 'plan_removed', scope, planId: update.planId }];

    case 'available_commands_update': {
      const commands: DomainAvailableCommand[] = update.availableCommands.map((cmd) => ({
        kind: 'command',
        name: cmd.name,
        description: cmd.description,
        ...(cmd.input?.hint ? { inputHint: cmd.input.hint } : {}),
        ...(isPlainRecord(cmd._meta) ? { meta: cmd._meta } : {}),
      }));
      return [{ kind: 'commands_updated', scope, commands }];
    }

    case 'config_option_update': {
      const parsedOptions = (update.configOptions as unknown as acp.SessionConfigOption[]).filter(
        (opt) => isPlainRecord(opt) && typeof opt.id === 'string' && typeof opt.type === 'string'
      );
      return [
        {
          kind: 'config_options_updated',
          scope,
          configOptions: upliftV1ConfigOptions(parsedOptions),
        },
      ];
    }

    case 'session_info_update':
      return [
        {
          kind: 'session_info_updated',
          scope,
          ...(update.title !== undefined ? { title: update.title } : {}),
          ...(update.updatedAt !== undefined ? { updatedAt: update.updatedAt } : {}),
          ...(isPlainRecord(update._meta) ? { meta: update._meta } : {}),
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

    case 'subagent_event': {
      const ev = update.event;
      const childSessionId = asAgentWireSessionId(`v1-subagent:${ev.sessionId}:${ev.runId}`);
      const childScope = childSessionScope(scope, childSessionId);
      if (ev.type === 'snapshot') {
        const mappedStatus =
          ev.snapshot.state === 'running'
            ? 'in_progress'
            : ev.snapshot.state === 'unknown'
              ? 'failed'
              : ev.snapshot.state;
        return [
          {
            kind: 'subagent_upserted',
            scope,
            subagentId: ev.runId,
            childSessionId,
            ...(ev.snapshot.name !== undefined ? { name: ev.snapshot.name } : {}),
            ...(ev.snapshot.description !== undefined
              ? { description: ev.snapshot.description }
              : {}),
            status: mappedStatus,
            ...(ev.snapshot.parentToolCallId !== undefined
              ? { toolCallId: ev.snapshot.parentToolCallId }
              : {}),
            ...(ev.snapshot.modelId !== undefined ? { modelId: ev.snapshot.modelId } : {}),
            cancellable: ev.snapshot.support.cancel,
            ...(ev.snapshot.summary !== undefined ? { summary: ev.snapshot.summary } : {}),
            ...(ev.snapshot.reason?.message !== undefined
              ? { error: ev.snapshot.reason.message }
              : {}),
          },
        ];
      }
      if (ev.type === 'output') {
        const innerEvents = upliftV1SessionNotification({
          sessionId: childSessionId,
          update: ev.update,
        });
        return innerEvents.map((inner) => ({ ...inner, scope: childScope }));
      }
      return [];
    }

    default:
      return [];
  }
};

/** Uplift a V1 `_lody/session/activity_update` into an `activity_changed` domain event. */
export const upliftV1SessionActivityUpdate = (
  update: LodySessionActivityUpdate
): AgentDomainEvent => ({
  kind: 'activity_changed',
  scope: rootSessionScope(asAgentWireSessionId(update.sessionId)),
  snapshot: {
    state: update.state,
    background: Array.from({ length: update.backgroundTaskCount }, (_, idx) => ({
      kind: 'tool_call' as const,
      id: `v1-bg-${idx + 1}`,
    })),
  },
});

/** Construct `NegotiatedAgentCapabilities` (`protocolVersion: 1`) from V1 `InitializeResponse`. */
export const upliftV1NegotiatedCapabilities = (args: {
  readonly initResponse: acp.InitializeResponse;
  readonly lodyCapabilities: LodyExtensionCapabilities;
  readonly hasAcknowledgedSteer: boolean;
}): NegotiatedAgentCapabilities => {
  const caps = args.initResponse.agentCapabilities;
  const sessionCaps = caps?.sessionCapabilities;
  const mcpCaps = caps?.mcpCapabilities;
  const promptCaps = caps?.promptCapabilities;

  return {
    protocolVersion: 1,
    ...(args.initResponse.agentInfo
      ? {
          agentInfo: {
            name: args.initResponse.agentInfo.name,
            title: args.initResponse.agentInfo.title,
            version: args.initResponse.agentInfo.version,
          },
        }
      : {}),
    authMethods: (args.initResponse.authMethods ?? []).map(mapWireAuthMethod),
    promptContent: {
      image: promptCaps?.image === true,
      audio: promptCaps?.audio === true,
      embeddedContext: promptCaps?.embeddedContext === true,
      skillBlock: false,
      inlineSkillBlock: false,
    },
    mcpTransports: {
      stdio: true,
      http: mcpCaps?.http === true,
      sse: mcpCaps?.sse === true,
      acpChannel: false,
    },
    session: {
      resume: sessionCaps?.resume != null,
      loadLegacy: caps?.loadSession === true,
      list: sessionCaps?.list != null,
      fork: sessionCaps?.fork != null,
      close: sessionCaps?.close != null,
      delete: sessionCaps?.delete != null,
      optionsProbe: false,
      archive: false,
      setTitle: false,
      skillCommands: false,
      systemPromptReplace: false,
    },
    lodyExtensions: projectLodyExtensionCapabilities(args.lodyCapabilities, caps?._meta, {
      sessionConfigSeed: true,
      acknowledgedSteerLegacy: args.hasAcknowledgedSteer,
      sessionActivityLegacy: args.lodyCapabilities.sessionActivity?.version === 1,
      subagentEventsLegacy: args.lodyCapabilities.subagentEvents?.version === 1,
    }),
  };
};
