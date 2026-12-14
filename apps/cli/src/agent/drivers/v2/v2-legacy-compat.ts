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
import type {
  DomainAuthMethod,
  DomainConfigOption,
  DomainContentBlock,
  DomainToolCallContentBlock,
  EntityStoreTransition,
  StoredSubagentEntity,
  StoredTerminalSnapshot,
  StoredToolCallEntity,
} from '@lody/shared/agent-domain';
import type {
  LodySubagentEvent,
  LodySubagentSnapshot,
  LodySubagentState,
} from 'acp-extension-core';
import { isPlainRecord, mapWireAuthMethod } from '../shared/wire-codecs';
import { asKnownV2, mapV2ToolContentBlock } from './v2-event-mapper';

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
    const mappedContent = Array.isArray(tc.content)
      ? domainToolContentToLegacy(
          tc.content
            .map(mapV2ToolContentBlock)
            .filter((block): block is DomainToolCallContentBlock => block !== null),
          exactFileDiffTextFromToolResult(tc.rawOutput)
        )
      : undefined;
    const mappedLocations = Array.isArray(tc.locations)
      ? tc.locations.map((loc) => ({
          path: loc.path,
          ...(loc.line != null ? { line: loc.line } : {}),
          ...(isPlainRecord(loc._meta) ? { _meta: loc._meta } : {}),
        }))
      : undefined;
    const rawMeta = isPlainRecord(tc._meta) ? tc._meta : undefined;
    const mergedMeta =
      typeof tc.name === 'string' && tc.name.length > 0
        ? domainToolMetaToLegacy({ ...(rawMeta ?? {}), 'ai.lody/tool_name': tc.name })
        : domainToolMetaToLegacy(rawMeta);
    toolCall = {
      toolCallId: tc.toolCallId,
      title: tc.title ?? params.title,
      ...(tc.kind ? { kind: tc.kind } : {}),
      ...(tc.status ? { status: tc.status } : { status: 'pending' }),
      ...(mappedContent !== undefined ? { content: mappedContent } : {}),
      ...(mappedLocations !== undefined ? { locations: mappedLocations } : {}),
      ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
      ...(tc.rawOutput !== undefined ? { rawOutput: tc.rawOutput } : {}),
      ...(mergedMeta ? { _meta: mergedMeta } : {}),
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

  const rawParamsMeta = isPlainRecord(params._meta) ? params._meta : undefined;
  const description = typeof params.description === 'string' ? params.description.trim() : '';
  const existingPermissionMeta = isPlainRecord(rawParamsMeta?.permission)
    ? rawParamsMeta.permission
    : undefined;
  const mergedParamsMeta =
    description.length > 0 && typeof existingPermissionMeta?.description !== 'string'
      ? {
          ...rawParamsMeta,
          permission: {
            ...existingPermissionMeta,
            description,
          },
        }
      : rawParamsMeta;

  return {
    sessionId: params.sessionId,
    toolCall,
    options: params.options.map((opt) => ({
      optionId: opt.optionId,
      name: opt.name,
      kind: opt.kind,
      ...(isPlainRecord(opt._meta) ? { _meta: opt._meta } : {}),
    })),
    ...(mergedParamsMeta ? { _meta: mergedParamsMeta } : {}),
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

const domainContentBlockToLegacy = (block: DomainContentBlock): Record<string, unknown> | null => {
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
        ...(block.uri ? { uri: block.uri } : {}),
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
        uri: block.uri,
        name: block.name,
        ...(block.mimeType ? { mimeType: block.mimeType } : {}),
        ...(block.title ? { title: block.title } : {}),
        ...(block.description ? { description: block.description } : {}),
        ...(block.size !== undefined ? { size: block.size } : {}),
        ...(block.meta ? { _meta: block.meta } : {}),
      };
    case 'resource':
      return {
        type: 'resource',
        resource: block.resource,
        ...(block.meta ? { _meta: block.meta } : {}),
      };
    case 'skill':
      return null;
  }
};

interface ExactFileDiffText {
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
}

/**
 * V2 diff content carries operations plus an optional git patch, not the file's
 * full before/after text. A completed edit/write tool result, however, carries
 * exact `details.oldText` / `details.newText`. Prefer those strings over either
 * the patch or the empty change placeholders: projecting the patch as `newText`
 * turns every modified file into a whole-file addition in turn diffs.
 */
const exactFileDiffTextFromToolResult = (rawOutput: unknown): ExactFileDiffText | undefined => {
  if (!isPlainRecord(rawOutput)) return undefined;
  const details = isPlainRecord(rawOutput.details) ? rawOutput.details : undefined;
  if (details === undefined) return undefined;
  const path =
    typeof details.absolutePath === 'string' && details.absolutePath.length > 0
      ? details.absolutePath
      : typeof details.path === 'string' && details.path.length > 0
        ? details.path
        : undefined;
  const newText = typeof details.newText === 'string' ? details.newText : undefined;
  const oldText =
    details.oldText === null
      ? null
      : typeof details.oldText === 'string'
        ? details.oldText
        : undefined;
  if (path === undefined || newText === undefined || oldText === undefined) return undefined;
  return { path, oldText, newText };
};

const legacyDiffBlock = (diff: ExactFileDiffText): Record<string, unknown> => ({
  type: 'diff',
  path: diff.path,
  oldText: diff.oldText,
  newText: diff.newText,
});

const domainToolContentToLegacy = (
  blocks: readonly DomainToolCallContentBlock[] | undefined,
  exactDiff?: ExactFileDiffText
): Array<Record<string, unknown>> | undefined => {
  if (blocks === undefined && exactDiff === undefined) return undefined;
  // An explicit empty list is a clear, even when the result carries diff details.
  if (blocks !== undefined && blocks.length === 0) return [];
  const out: Array<Record<string, unknown>> = [];
  let emittedExactDiff = false;
  let skippedUnrepresentableDiff = false;
  for (const item of blocks ?? []) {
    if (item.type === 'content') {
      const inner = domainContentBlockToLegacy(item.content);
      if (inner) out.push({ type: 'content', content: inner });
    } else if (item.type === 'diff') {
      // A canonical v2 diff has no full file text. Keep exactly one exact diff
      // from the tool result; never project a patch or empty placeholder as the
      // file's newText.
      if (exactDiff !== undefined && !emittedExactDiff) {
        out.push(legacyDiffBlock(exactDiff));
        emittedExactDiff = true;
      } else {
        skippedUnrepresentableDiff = true;
      }
    } else if (item.type === 'terminal') {
      out.push({ type: 'terminal', terminalId: item.terminalId });
    }
  }
  if (exactDiff !== undefined && !emittedExactDiff) {
    out.push(legacyDiffBlock(exactDiff));
  }
  // Preserve an explicit empty content list (a clear), but a diff we could not
  // represent leaves the earlier content untouched instead of clearing it.
  if (out.length === 0) return blocks === undefined || skippedUnrepresentableDiff ? undefined : [];
  return out;
};

const domainToolMetaToLegacy = (
  meta: Record<string, unknown> | undefined
): Record<string, unknown> | undefined => {
  if (!meta) return undefined;
  const toolName = meta['ai.lody/tool_name'];
  if (typeof toolName === 'string' && toolName.length > 0) {
    const existingLody = isPlainRecord(meta.lody) ? meta.lody : {};
    return {
      ...meta,
      lody: {
        ...existingLody,
        toolName,
      },
    };
  }
  return meta;
};

const mapTerminalStatusToToolStatus = (
  status: StoredTerminalSnapshot['status']
): 'in_progress' | 'completed' | 'failed' =>
  status === 'running' ? 'in_progress' : status === 'completed' ? 'completed' : 'failed';

const mapSubagentStatusToLegacyState = (
  status: StoredSubagentEntity['status']
): LodySubagentState => (status === 'in_progress' ? 'running' : status);

const buildSubagentSnapshotEvent = (
  rootSessionId: string,
  entity: StoredSubagentEntity
): AcpSessionNotification => {
  const snapshot: LodySubagentSnapshot = {
    state: mapSubagentStatusToLegacyState(entity.status),
    parentRunId: entity.parentSessionId === rootSessionId ? null : entity.parentSessionId,
    ...(entity.toolCallId ? { parentToolCallId: entity.toolCallId } : {}),
    ...(entity.name ? { name: entity.name } : {}),
    ...(entity.description ? { description: entity.description } : {}),
    ...(entity.modelId ? { modelId: entity.modelId } : {}),
    ...(entity.summary ? { summary: entity.summary } : {}),
    ...(entity.disconnected
      ? { outputIncomplete: true as const, reason: { code: 'disconnected' as const } }
      : entity.error
        ? { reason: { code: 'error' as const, message: entity.error } }
        : entity.status === 'cancelled'
          ? { reason: { code: 'cancelled' as const } }
          : {}),
    support: {
      stream: ['text', 'thought', 'tool', 'plan'],
      progress: false,
      outputRead: 'none',
      cancel: entity.cancellable === true,
    },
  };
  const event: LodySubagentEvent = {
    version: 1,
    sessionId: rootSessionId,
    runId: entity.childSessionId,
    type: 'snapshot',
    snapshot,
  };
  return {
    sessionId: rootSessionId,
    update: {
      sessionUpdate: 'subagent_event',
      event,
    },
  };
};

const wrapSubagentOutput = (
  rootSessionId: string,
  childSessionId: string,
  update: Extract<LodySubagentEvent, { type: 'output' }>['update'],
  messageId?: string
): AcpSessionNotification => ({
  sessionId: rootSessionId,
  update: {
    sessionUpdate: 'subagent_event',
    event: {
      version: 1,
      sessionId: rootSessionId,
      runId: childSessionId,
      type: 'output',
      update,
      ...(messageId ? { messageId } : {}),
    },
  },
});

const buildLegacyToolCallUpdatePayload = (
  entity: StoredToolCallEntity,
  isInitial: boolean,
  linkedTerminal: StoredTerminalSnapshot | undefined,
  isChild: boolean
): Record<string, unknown> => {
  const exactDiff = exactFileDiffTextFromToolResult(entity.rawOutput);
  const legacyContent = domainToolContentToLegacy(entity.content, exactDiff);
  const contentWithTerminal =
    !isChild &&
    linkedTerminal &&
    (linkedTerminal.outputTail.length > 0 || linkedTerminal.exitStatus !== undefined)
      ? [
          ...(legacyContent ?? []),
          {
            type: 'terminal_output',
            output: linkedTerminal.outputTail,
            stream: linkedTerminal.stream,
            truncated: linkedTerminal.truncated,
            ...(linkedTerminal.exitStatus ? { exitStatus: linkedTerminal.exitStatus } : {}),
          },
        ]
      : legacyContent;
  const rawOutput =
    isChild &&
    entity.rawOutput === undefined &&
    linkedTerminal &&
    (linkedTerminal.outputTail.length > 0 || linkedTerminal.exitStatus !== undefined)
      ? {
          output: linkedTerminal.outputTail,
          truncated: linkedTerminal.truncated,
          ...(linkedTerminal.exitStatus?.exitCode != null
            ? { exit_code: linkedTerminal.exitStatus.exitCode }
            : {}),
        }
      : entity.rawOutput;
  const metaObj = domainToolMetaToLegacy(entity.meta);
  const toolName =
    typeof entity.meta?.['ai.lody/tool_name'] === 'string'
      ? (entity.meta['ai.lody/tool_name'] as string)
      : undefined;

  if (isInitial) {
    return {
      sessionUpdate: 'tool_call',
      toolCallId: entity.toolCallId,
      title: entity.title ?? toolName ?? 'Tool call',
      ...(entity.toolKind ? { kind: entity.toolKind } : {}),
      ...(entity.status ? { status: entity.status } : {}),
      ...(contentWithTerminal !== undefined ? { content: contentWithTerminal } : {}),
      ...(entity.locations !== undefined ? { locations: entity.locations } : {}),
      ...(entity.rawInput !== undefined ? { rawInput: entity.rawInput } : {}),
      ...(rawOutput !== undefined ? { rawOutput } : {}),
      ...(metaObj ? { _meta: metaObj } : {}),
    };
  }

  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: entity.toolCallId,
    ...(entity.title !== undefined ? { title: entity.title } : {}),
    ...(entity.toolKind !== undefined ? { kind: entity.toolKind } : {}),
    ...(entity.status !== undefined ? { status: entity.status } : {}),
    ...(contentWithTerminal !== undefined ? { content: contentWithTerminal } : {}),
    ...(entity.locations !== undefined ? { locations: entity.locations } : {}),
    ...(entity.rawInput !== undefined ? { rawInput: entity.rawInput } : {}),
    ...(rawOutput !== undefined ? { rawOutput } : {}),
    ...(metaObj ? { _meta: metaObj } : {}),
  };
};

/**
 * Project canonical `AcpEntityStore` transitions into zero or more legacy
 * `AcpSessionNotification` items for unmigrated `onUpdateMessage` / `history.ts`
 * consumers, preserving 100% backwards-compatible Loro history and zero UI changes.
 */
export const projectEntityTransitionsToLegacyNotifications = (
  transitions: readonly EntityStoreTransition[],
  rootSessionId: string
): readonly AcpSessionNotification[] => {
  const out: AcpSessionNotification[] = [];

  for (const transition of transitions) {
    switch (transition.kind) {
      case 'none':
      case 'activity':
      case 'replay_completed':
        break;

      case 'message_delta': {
        if (transition.role === 'session_message') break;
        const legacyContent = domainContentBlockToLegacy(transition.block);
        if (!legacyContent) break;
        const chunkTag =
          transition.role === 'user'
            ? ('user_message_chunk' as const)
            : transition.role === 'thought'
              ? ('agent_thought_chunk' as const)
              : ('agent_message_chunk' as const);

        if (transition.scope.kind === 'child') {
          if (chunkTag === 'user_message_chunk') break;
          out.push(
            wrapSubagentOutput(
              rootSessionId,
              transition.scope.sessionId,
              {
                sessionUpdate: chunkTag,
                content: legacyContent as never,
                ...(transition.meta ? { _meta: transition.meta } : {}),
              } as never,
              transition.messageId
            )
          );
        } else {
          out.push({
            sessionId: transition.scope.sessionId,
            update: {
              sessionUpdate: chunkTag,
              ...(transition.messageId ? { messageId: transition.messageId } : {}),
              content: legacyContent as never,
              ...(transition.meta ? { _meta: transition.meta } : {}),
            },
          });
        }
        break;
      }

      case 'message_snapshot': {
        const { entity } = transition;
        if (entity.role === 'session_message') break;
        const chunkTag =
          entity.role === 'user'
            ? ('user_message_chunk' as const)
            : entity.role === 'thought'
              ? ('agent_thought_chunk' as const)
              : ('agent_message_chunk' as const);
        for (const block of entity.content) {
          const legacyContent = domainContentBlockToLegacy(block);
          if (!legacyContent) continue;
          if (transition.scope.kind === 'child') {
            if (chunkTag === 'user_message_chunk') continue;
            out.push(
              wrapSubagentOutput(
                rootSessionId,
                transition.scope.sessionId,
                {
                  sessionUpdate: chunkTag,
                  content: legacyContent as never,
                  ...(entity.meta ? { _meta: entity.meta } : {}),
                } as never,
                entity.messageId
              )
            );
          } else {
            out.push({
              sessionId: transition.scope.sessionId,
              update: {
                sessionUpdate: chunkTag,
                messageId: entity.messageId,
                content: legacyContent as never,
                ...(entity.meta ? { _meta: entity.meta } : {}),
              },
            });
          }
        }
        break;
      }

      case 'tool_call': {
        const isChild = transition.scope.kind === 'child';
        const payload = buildLegacyToolCallUpdatePayload(
          transition.entity,
          transition.isInitial,
          transition.linkedTerminal,
          isChild
        );
        if (isChild) {
          out.push(wrapSubagentOutput(rootSessionId, transition.scope.sessionId, payload as never));
        } else {
          out.push({
            sessionId: transition.scope.sessionId,
            update: payload as never,
          });
        }
        break;
      }

      case 'terminal': {
        const { terminal, ownerToolCallId, isInitial } = transition;
        const hasOutputOrExit = terminal.outputTail.length > 0 || terminal.exitStatus !== undefined;
        if (!hasOutputOrExit && ownerToolCallId !== undefined) {
          break;
        }
        const toolCallId = ownerToolCallId ?? `terminal:${terminal.terminalId}`;
        const isStandalone = ownerToolCallId === undefined;
        const isChild = transition.scope.kind === 'child';

        if (isChild) {
          const childPayload: Record<string, unknown> = {
            sessionUpdate: isStandalone && isInitial ? 'tool_call' : 'tool_call_update',
            toolCallId,
            ...(isStandalone && isInitial
              ? { title: terminal.command || 'Terminal', kind: 'execute' }
              : {}),
            ...(isStandalone ? { status: mapTerminalStatusToToolStatus(terminal.status) } : {}),
            ...(hasOutputOrExit
              ? {
                  rawOutput: {
                    output: terminal.outputTail,
                    truncated: terminal.truncated,
                    ...(terminal.exitStatus?.exitCode != null
                      ? { exit_code: terminal.exitStatus.exitCode }
                      : {}),
                  },
                }
              : {}),
          };
          out.push(
            wrapSubagentOutput(rootSessionId, transition.scope.sessionId, childPayload as never)
          );
        } else {
          const rootPayload: Record<string, unknown> = {
            sessionUpdate: isStandalone && isInitial ? 'tool_call' : 'tool_call_update',
            toolCallId,
            ...(isStandalone && isInitial
              ? { title: terminal.command || 'Terminal', kind: 'execute' }
              : {}),
            ...(isStandalone ? { status: mapTerminalStatusToToolStatus(terminal.status) } : {}),
            ...(hasOutputOrExit
              ? {
                  content: [
                    {
                      type: 'terminal_output',
                      output: terminal.outputTail,
                      stream: terminal.stream,
                      truncated: terminal.truncated,
                      ...(terminal.exitStatus ? { exitStatus: terminal.exitStatus } : {}),
                    },
                  ],
                }
              : {}),
          };
          out.push({
            sessionId: transition.scope.sessionId,
            update: rootPayload as never,
          });
        }
        break;
      }

      case 'compaction': {
        if (transition.scope.kind === 'child') break;
        const { entity, isInitial } = transition;
        const summaryContent = entity.summary
          .map(domainContentBlockToLegacy)
          .filter((b): b is Record<string, unknown> => b !== null)
          .map((content) => ({ type: 'content', content }));
        const existingLody = isPlainRecord(entity.meta?.lody) ? entity.meta.lody : {};
        out.push({
          sessionId: transition.scope.sessionId,
          update: {
            sessionUpdate: isInitial ? 'tool_call' : 'tool_call_update',
            toolCallId: `compaction:${entity.compactionId}`,
            ...(isInitial ? { title: 'Context compaction' } : {}),
            status: entity.status === 'cancelled' ? 'failed' : entity.status,
            ...(summaryContent.length > 0 ? { content: summaryContent } : {}),
            _meta: {
              ...(entity.meta ?? {}),
              lody: {
                ...existingLody,
                activity: { kind: 'context_compaction' },
              },
            },
          } as never,
        });
        break;
      }

      case 'subagent':
        out.push(buildSubagentSnapshotEvent(rootSessionId, transition.entity));
        break;

      case 'plan': {
        if (transition.scope.kind === 'child') {
          if (transition.plan.type === 'items') {
            out.push(
              wrapSubagentOutput(rootSessionId, transition.scope.sessionId, {
                sessionUpdate: 'plan',
                entries: transition.plan.entries.map((entry) => ({
                  content: entry.content,
                  priority: entry.priority,
                  status: entry.status,
                })),
              } as never)
            );
          }
          break;
        }
        out.push({
          sessionId: transition.scope.sessionId,
          update: {
            sessionUpdate: 'plan_update',
            plan: transition.plan as never,
          },
        });
        break;
      }

      case 'plan_removed':
        if (transition.scope.kind === 'root') {
          out.push({
            sessionId: transition.scope.sessionId,
            update: {
              sessionUpdate: 'plan_removed',
              planId: transition.planId,
            },
          });
        }
        break;

      case 'commands':
        if (transition.scope.kind === 'root') {
          out.push({
            sessionId: transition.scope.sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: transition.commands.map((cmd) => ({
                name: cmd.name,
                description: cmd.description,
                ...(cmd.inputHint ? { input: { hint: cmd.inputHint } } : {}),
              })),
            },
          });
        }
        break;

      case 'config_options':
        if (transition.scope.kind === 'root') {
          out.push({
            sessionId: transition.scope.sessionId,
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: domainConfigOptionsToLegacy(transition.configOptions) as never,
            },
          });
        }
        break;

      case 'session_info':
        if (transition.scope.kind === 'root') {
          out.push({
            sessionId: transition.scope.sessionId,
            update: {
              sessionUpdate: 'session_info_update',
              ...(transition.title !== undefined ? { title: transition.title } : {}),
              ...(transition.updatedAt !== undefined ? { updatedAt: transition.updatedAt } : {}),
              ...(isPlainRecord(transition.meta) ? { _meta: transition.meta } : {}),
            },
          });
        }
        break;

      case 'usage':
        if (transition.scope.kind === 'root') {
          out.push({
            sessionId: transition.scope.sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: transition.usage.contextUsedTokens ?? 0,
              size: transition.usage.contextWindowSizeTokens ?? 0,
              ...(transition.usage.cost
                ? {
                    cost: {
                      amount: transition.usage.cost.amount,
                      currency: transition.usage.cost.currency,
                    },
                  }
                : {}),
            },
          });
        }
        break;
    }
  }

  return out;
};
