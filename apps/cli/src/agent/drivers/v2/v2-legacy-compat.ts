/**
 * Temporary V2 -> Legacy V1 compatibility projection (`drivers/v2/v2-legacy-compat.ts`).
 *
 * Isolates the transitional bridge that projects ACP v2 `UpdateSessionNotification`
 * and `SessionConfigOption[]` into V1 `AcpSessionNotification` / V1 config shapes for
 * unmigrated L4/L5 listeners (`onUpdateMessage`, `history-apply.ts`).
 *
 * Delete this file once L4/L5 consume `@lody/shared/agent-domain` directly.
 */

import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type { AcpSessionNotification } from '@lody/shared';
import type { DomainAuthMethod, DomainConfigOption } from '@lody/shared/agent-domain';
import { isPlainRecord, mapWireAuthMethod } from '../shared/wire-codecs';
import { asKnownV2 } from './v2-event-mapper';

/** Convert V2 `AuthMethod[]` into legacy V1 `AuthMethod[]` records (shared by `AgentClient` & auth manager). */
export const toLegacyAuthMethods = (
  methods: readonly v2.AuthMethod[] | undefined
): Array<{
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly type: DomainAuthMethod['type'];
  readonly args?: readonly string[];
  readonly _meta?: Record<string, unknown>;
}> =>
  (methods ?? []).map((rawMethod) => {
    const m = mapWireAuthMethod(rawMethod);
    return {
      id: m.id,
      name: m.name,
      ...(m.description ? { description: m.description } : {}),
      type: m.type,
      ...(m.args ? { args: m.args } : {}),
      ...(m.meta ? { _meta: m.meta } : {}),
    };
  });

/** Project a V2 `RequestPermissionRequest` into legacy V1 `RequestPermissionRequest` shape. */
export const toLegacyRequestPermission = (
  requestId: string,
  params: v2.RequestPermissionRequest
): Record<string, unknown> => {
  const rawSubject = params.subject ? asKnownV2(params.subject) : undefined;
  let toolCall: Record<string, unknown> = {
    toolCallId: requestId,
    title: params.title,
    status: 'pending',
  };

  if (rawSubject?.type === 'tool_call') {
    const tc = rawSubject.toolCall;
    toolCall = {
      toolCallId: tc.toolCallId,
      title: tc.title ?? params.title,
      ...(tc.kind ? { kind: tc.kind } : {}),
      ...(tc.status ? { status: tc.status } : { status: 'pending' }),
      ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
      ...(tc.rawOutput !== undefined ? { rawOutput: tc.rawOutput } : {}),
      ...(isPlainRecord(tc._meta) ? { _meta: tc._meta } : {}),
    };
  } else if (rawSubject?.type === 'command') {
    toolCall = {
      toolCallId: rawSubject.toolCallId ?? requestId,
      title: params.title || rawSubject.command,
      kind: 'execute',
      status: 'pending',
      rawInput: { command: rawSubject.command, cwd: rawSubject.cwd },
    };
  }

  return {
    sessionId: params.sessionId,
    toolCall,
    options: params.options.map((opt) => ({
      optionId: opt.optionId,
      name: opt.name,
      kind: opt.kind,
      ...(isPlainRecord(opt._meta) ? { _meta: opt._meta } : {}),
    })),
    ...(isPlainRecord(params._meta) ? { _meta: params._meta } : {}),
  };
};

/** Convert canonical `DomainConfigOption[]` into legacy V1 `SessionConfigOption[]` shape. */
export const domainConfigOptionsToLegacy = (
  options: readonly DomainConfigOption[] | undefined
): Array<Record<string, unknown>> => {
  if (!options) return [];
  return options.map((opt) => {
    if (opt.type === 'boolean') {
      return {
        id: opt.configId,
        name: opt.name,
        ...(opt.description != null ? { description: opt.description } : {}),
        ...(opt.category != null ? { category: opt.category } : {}),
        type: 'boolean',
        currentValue: opt.currentValue,
        ...(opt.meta ? { _meta: opt.meta } : {}),
      };
    }

    const grouped = new Map<
      string,
      {
        readonly group: string;
        readonly name: string;
        readonly options: Array<Record<string, unknown>>;
      }
    >();
    const legacyEntries: Array<Record<string, unknown>> = [];
    for (const choice of opt.options) {
      const choiceObj: Record<string, unknown> = {
        value: choice.value,
        name: choice.name,
        ...(choice.description != null ? { description: choice.description } : {}),
        ...(choice.meta ? { _meta: choice.meta } : {}),
      };
      if (choice.groupId !== undefined) {
        let groupEntry = grouped.get(choice.groupId);
        if (!groupEntry) {
          groupEntry = {
            group: choice.groupId,
            name: choice.groupName ?? choice.groupId,
            options: [],
          };
          grouped.set(choice.groupId, groupEntry);
          legacyEntries.push(groupEntry);
        }
        groupEntry.options.push(choiceObj);
      } else {
        legacyEntries.push(choiceObj);
      }
    }

    return {
      id: opt.configId,
      name: opt.name,
      ...(opt.description != null ? { description: opt.description } : {}),
      ...(opt.category != null ? { category: opt.category } : {}),
      type: 'select',
      currentValue: opt.currentValue,
      options: legacyEntries,
      ...(opt.meta ? { _meta: opt.meta } : {}),
    };
  });
};

/** Convert V2 `SessionConfigOption[]` (`configId` / `groupId`) into V1 `id` / `group` shape. */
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
        ...(isPlainRecord(opt._meta) ? { _meta: opt._meta } : {}),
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
                ...(isPlainRecord(entry._meta) ? { _meta: entry._meta } : {}),
              }
        ),
        ...(isPlainRecord(opt._meta) ? { _meta: opt._meta } : {}),
      });
    }
  }
  return out;
};

/**
 * Project a V2 `UpdateSessionNotification` into zero or more legacy
 * `AcpSessionNotification` items for unmigrated `onUpdateMessage` listeners.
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
            ...(isPlainRecord(u._meta) ? { _meta: u._meta } : {}),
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
            ...(isPlainRecord(u._meta) ? { _meta: u._meta } : {}),
          },
        }));
    }

    case 'tool_call_update': {
      const isFirst = !seenToolCallIds.has(u.toolCallId);
      if (isFirst) seenToolCallIds.add(u.toolCallId);

      const legacyContent = u.content?.flatMap<Record<string, unknown>>((rawItem) => {
        const item = asKnownV2(rawItem);
        if (item.type === 'content') {
          const inner = asKnownV2(item.content);
          if (inner.type !== 'skill') {
            return [{ type: 'content', content: inner }];
          }
          return [];
        }
        if (item.type === 'diff') {
          const patchText = item.patch?.text ?? '';
          if (item.changes.length === 0) {
            return patchText
              ? [{ type: 'diff', path: 'patch', oldText: '', newText: patchText }]
              : [];
          }
          return item.changes.map((rawChange, idx) => {
            const change = asKnownV2(rawChange);
            const changePath = 'path' in change ? change.path : 'patch';
            return {
              type: 'diff',
              path: changePath,
              oldText: change.operation === 'add' ? null : '',
              newText: idx === 0 ? patchText : '',
            };
          });
        }
        if (item.type === 'terminal') {
          return [{ type: 'terminal', terminalId: item.terminalId }];
        }
        return [];
      }) as never;

      const metaObj = isPlainRecord(u._meta)
        ? {
            ...u._meta,
            ...(typeof u.name === 'string' && u.name.length > 0
              ? {
                  lody: {
                    ...(isPlainRecord(u._meta.lody) ? u._meta.lody : {}),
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

    case 'available_commands_update': {
      const availableCommands: Array<{
        name: string;
        description: string;
        input?: { hint: string };
      }> = [];
      for (const rawCmd of u.availableCommands) {
        const cmd = asKnownV2(rawCmd);
        if (cmd.type !== 'command' && cmd.type !== 'skill') continue;
        const cmdInput = cmd.type === 'command' && cmd.input ? asKnownV2(cmd.input) : undefined;
        availableCommands.push({
          name: cmd.name,
          description: cmd.description,
          ...(cmdInput?.type === 'text' ? { input: { hint: cmdInput.hint } } : {}),
        });
      }
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands,
          },
        },
      ];
    }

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
            ...(isPlainRecord(u._meta) ? { _meta: u._meta } : {}),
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
