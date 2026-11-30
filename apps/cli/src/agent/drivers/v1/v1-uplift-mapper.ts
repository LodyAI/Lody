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
  childSessionScope,
  keepPatch,
  patchFromOptional,
  patchFromWire,
  rootSessionScope,
  setPatch,
  type AgentDomainEvent,
  type DomainAuthMethod,
  type DomainAvailableCommand,
  type DomainConfigOption,
  type DomainConfigSelectChoice,
  type DomainContentBlock,
  type DomainToolCallContentBlock,
  type DomainToolCallLocation,
  type NegotiatedAgentCapabilities,
} from '@lody/shared/agent-domain';
import type { LodyExtensionCapabilities, LodySessionActivityUpdate } from 'acp-extension-core';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Uplift a V1 `SessionConfigOption` into a canonical `DomainConfigOption`. */
export const upliftV1ConfigOption = (option: acp.SessionConfigOption): DomainConfigOption => {
  if (option.type === 'boolean') {
    return {
      configId: option.id,
      name: option.name,
      ...(option.description ? { description: option.description } : {}),
      ...(option.category ? { category: option.category } : {}),
      type: 'boolean',
      currentValue: option.currentValue,
      options: [],
      ...(option._meta ? { meta: option._meta } : {}),
    };
  }

  const flattened: DomainConfigSelectChoice[] = [];
  for (const entry of option.options) {
    if ('value' in entry) {
      flattened.push({
        value: entry.value,
        name: entry.name,
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry._meta ? { meta: entry._meta } : {}),
      });
    } else {
      for (const child of entry.options) {
        flattened.push({
          value: child.value,
          name: child.name,
          ...(child.description ? { description: child.description } : {}),
          groupId: entry.group,
          groupName: entry.name,
          ...(child._meta ? { meta: child._meta } : {}),
        });
      }
    }
  }

  return {
    configId: option.id,
    name: option.name,
    ...(option.description ? { description: option.description } : {}),
    ...(option.category ? { category: option.category } : {}),
    type: 'select',
    currentValue: option.currentValue,
    options: flattened,
    ...(option._meta ? { meta: option._meta } : {}),
  };
};

/** Uplift an array of V1 `SessionConfigOption`s. */
export const upliftV1ConfigOptions = (
  options: readonly acp.SessionConfigOption[]
): readonly DomainConfigOption[] => options.map(upliftV1ConfigOption);

/** Uplift a V1 `AuthMethod` into a canonical `DomainAuthMethod`. */
export const upliftV1AuthMethod = (method: acp.AuthMethod): DomainAuthMethod => {
  const raw = method as Record<string, unknown>;
  const type = typeof raw.type === 'string' ? raw.type : 'agent';
  return {
    id: method.id,
    type,
    name: method.name,
    ...(method.description ? { description: method.description } : {}),
    ...(Array.isArray(raw.args)
      ? { args: raw.args.filter((a): a is string => typeof a === 'string') }
      : {}),
    ...(isRecord(method._meta) ? { meta: method._meta } : {}),
  };
};

/** Uplift a V1 `ContentBlock` into a canonical `DomainContentBlock`. */
export const upliftV1ContentBlock = (block: acp.ContentBlock): DomainContentBlock => {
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
  }
};

/** Convert a `DomainContentBlock` into a V1 `acp.ContentBlock` for V1 wire requests. */
export const downcastDomainContentBlockToV1 = (block: DomainContentBlock): acp.ContentBlock => {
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
        mimeType: block.mimeType,
        ...(block.uri !== undefined ? { uri: block.uri } : {}),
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
        ...(block.title !== undefined ? { title: block.title } : {}),
        ...(block.description !== undefined ? { description: block.description } : {}),
        ...(block.mimeType !== undefined ? { mimeType: block.mimeType } : {}),
        ...(block.size !== undefined ? { size: block.size } : {}),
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
                ...(block.resource.mimeType !== undefined
                  ? { mimeType: block.resource.mimeType }
                  : {}),
                ...(block.resource.meta ? { _meta: block.resource.meta } : {}),
              }
            : {
                uri: block.resource.uri,
                blob: block.resource.blobBase64,
                ...(block.resource.mimeType !== undefined
                  ? { mimeType: block.resource.mimeType }
                  : {}),
                ...(block.resource.meta ? { _meta: block.resource.meta } : {}),
              },
        ...(block.meta ? { _meta: block.meta } : {}),
      };
    case 'skill':
      return {
        type: 'text',
        text: block.argumentsText ? `/${block.name} ${block.argumentsText}` : `/${block.name}`,
      };
  }
};

const upliftV1ToolContentBlock = (
  block: acp.ToolCallContent
): DomainToolCallContentBlock | null => {
  if (block.type === 'content') {
    return {
      type: 'content',
      content: upliftV1ContentBlock(block.content),
      ...(isRecord(block._meta) ? { meta: block._meta } : {}),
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
        ...(isRecord(block._meta) ? { meta: block._meta } : {}),
      },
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

const upliftV1ToolLocations = (
  locations: readonly acp.ToolCallLocation[]
): readonly DomainToolCallLocation[] =>
  locations.map((loc) => ({
    path: loc.path,
    ...(loc.line !== undefined ? { line: loc.line } : {}),
    ...(isRecord(loc._meta) ? { meta: loc._meta } : {}),
  }));

/** Uplift a V1 `AcpSessionNotification` into zero or more `AgentDomainEvent`s. */
export const upliftV1SessionNotification = (
  notification: AcpSessionNotification
): readonly AgentDomainEvent[] => {
  const scope = rootSessionScope(notification.sessionId);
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
          ? parseLodyMessagePhase(isRecord(update._meta) ? update._meta : undefined)
          : undefined;
      return [
        {
          kind: 'message_chunk',
          scope,
          role,
          ...(typeof update.messageId === 'string' ? { messageId: update.messageId } : {}),
          block: upliftV1ContentBlock(update.content),
          ...(phase ? { phase } : {}),
          ...(isRecord(update._meta) ? { meta: update._meta } : {}),
        },
      ];
    }

    case 'tool_call': {
      const contentBlocks = update.content
        ?.map(upliftV1ToolContentBlock)
        .filter((b): b is DomainToolCallContentBlock => b !== null);
      return [
        {
          kind: 'tool_call_upserted',
          scope,
          toolCallId: update.toolCallId,
          isInitial: true,
          title: setPatch(update.title),
          toolKind: patchFromOptional(update.kind),
          status: patchFromOptional(update.status),
          content: contentBlocks !== undefined ? setPatch(contentBlocks) : keepPatch(),
          locations:
            update.locations !== undefined
              ? setPatch(upliftV1ToolLocations(update.locations))
              : keepPatch(),
          rawInput: patchFromOptional(update.rawInput),
          rawOutput: patchFromOptional(update.rawOutput),
          cancellable: keepPatch(),
          ...(isRecord(update._meta) ? { meta: update._meta } : {}),
        },
      ];
    }

    case 'tool_call_update': {
      const contentPatch =
        update.content === undefined
          ? keepPatch<readonly DomainToolCallContentBlock[]>()
          : update.content === null
            ? setPatch<readonly DomainToolCallContentBlock[]>([])
            : setPatch(
                update.content
                  .map(upliftV1ToolContentBlock)
                  .filter((b): b is DomainToolCallContentBlock => b !== null)
              );
      const locPatch =
        update.locations === undefined
          ? keepPatch<readonly DomainToolCallLocation[]>()
          : update.locations === null
            ? setPatch<readonly DomainToolCallLocation[]>([])
            : setPatch(upliftV1ToolLocations(update.locations));

      return [
        {
          kind: 'tool_call_upserted',
          scope,
          toolCallId: update.toolCallId,
          isInitial: false,
          title: patchFromWire(update.title),
          toolKind: patchFromWire(update.kind),
          status: patchFromWire(update.status),
          content: contentPatch,
          locations: locPatch,
          rawInput: patchFromOptional(update.rawInput),
          rawOutput: patchFromOptional(update.rawOutput),
          cancellable: keepPatch(),
          ...(isRecord(update._meta) ? { meta: update._meta } : {}),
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
              ...(isRecord(entry._meta) ? { meta: entry._meta } : {}),
            })),
          },
          ...(isRecord(update._meta) ? { meta: update._meta } : {}),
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
                ...(isRecord(entry._meta) ? { meta: entry._meta } : {}),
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
      return [
        {
          kind: 'plan_removed',
          scope,
          planId: update.planId,
        },
      ];

    case 'available_commands_update': {
      const commands: DomainAvailableCommand[] = update.availableCommands.map((cmd) => ({
        kind: 'command',
        name: cmd.name,
        description: cmd.description,
        ...(cmd.input?.hint ? { inputHint: cmd.input.hint } : {}),
        ...(isRecord(cmd._meta) ? { meta: cmd._meta } : {}),
      }));
      return [{ kind: 'commands_updated', scope, commands }];
    }

    case 'config_option_update': {
      const parsedOptions = (update.configOptions as unknown as acp.SessionConfigOption[]).filter(
        (opt) => isRecord(opt) && typeof opt.id === 'string' && typeof opt.type === 'string'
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
          title: patchFromWire(update.title),
          updatedAt: patchFromWire(update.updatedAt),
          archived: keepPatch(),
          ...(isRecord(update._meta) ? { meta: update._meta } : {}),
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
      const childSessionId = `v1-subagent:${ev.sessionId}:${ev.runId}`;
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
            name: patchFromOptional(ev.snapshot.name),
            role: keepPatch(),
            description: patchFromOptional(ev.snapshot.description),
            status: setPatch(mappedStatus),
            toolCallId: patchFromOptional(ev.snapshot.parentToolCallId),
            cwd: keepPatch(),
            modelId: patchFromOptional(ev.snapshot.modelId),
            cancellable: setPatch(ev.snapshot.support.cancel),
            summary: patchFromOptional(ev.snapshot.summary),
            error: patchFromOptional(ev.snapshot.reason?.message),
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
  scope: rootSessionScope(update.sessionId),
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
  const lody = args.lodyCapabilities;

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
    authMethods: (args.initResponse.authMethods ?? []).map(upliftV1AuthMethod),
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
      statusQuery: false,
      skillCommands: false,
      systemPromptReplace: false,
    },
    authStatus: false,
    llmProviders: false,
    lodyExtensions: {
      sessionConfigSeed: true,
      sessionTitleAuto: lody.sessionTitle?.version === 1,
      ...(lody.sessionArchive?.mode ? { sessionArchiveMode: lody.sessionArchive.mode } : {}),
      forkAtTurn: lody.forkAtTurn?.version === 1,
      acknowledgedSteerLegacy: args.hasAcknowledgedSteer,
      sessionActivityLegacy: lody.sessionActivity?.version === 1,
      subagentsLegacy: {
        events: lody.subagentEvents?.version === 1,
        cancel: lody.subagents?.cancel === true,
      },
      goalActions: lody.goal?.actions ?? [],
      ...(lody.rateLimits ? { rateLimits: lody.rateLimits } : {}),
      mcpApps: false,
      worktreeProject: lody.worktreeProject?.version === 1,
      answerNotes: true,
      usageLedger: lody.usage?.version === 1,
      ...(isRecord(caps?._meta) ? { rawMeta: caps._meta } : {}),
    },
  };
};
