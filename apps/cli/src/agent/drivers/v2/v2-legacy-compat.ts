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
import { isPlainRecord } from '../shared/wire-codecs';
import { asKnownV2 } from './v2-event-mapper';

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
