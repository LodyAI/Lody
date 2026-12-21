import type { MessageContent } from '../ai';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import {
  deriveLocationsFromToolCallContent,
  stripToolCallContentForHistory,
} from '../acp/tool-call-history';

/**
 * Explicit targeting for a `permission-request` history action.
 *
 * - `active`: attach only to an unfinished assistant entry (preferring the
 *   specified `assistantEntryId` when synthesizing a missing tool call).
 * - `finalized-continuation`: additionally allow attaching to the exact
 *   already-finalized assistant entry named by `assistantEntryId` (for
 *   out-of-turn background continuations routed via `lateACPUpdateTarget`).
 *   The discriminated union makes an unaddressed "allow any finalized entry"
 *   state unrepresentable by construction.
 */
export type PermissionRequestTarget =
  | { readonly mode: 'active'; readonly assistantEntryId: string }
  | { readonly mode: 'finalized-continuation'; readonly assistantEntryId: string };

export type PermissionTargetCandidate = {
  readonly id?: unknown;
  readonly role?: unknown;
  readonly finished?: unknown;
  readonly endedAt?: unknown;
};

export const isActivePermissionEntry = (entry: PermissionTargetCandidate): boolean =>
  entry.finished !== true && typeof entry.endedAt !== 'number';

export const canAttachPermissionToEntry = (
  entry: PermissionTargetCandidate,
  target?: PermissionRequestTarget
): boolean =>
  isActivePermissionEntry(entry) ||
  (target?.mode === 'finalized-continuation' &&
    entry.role === 'assistant' &&
    entry.id === target.assistantEntryId);

/**
 * Fallback assistant row index when no existing `tool_call` owner was found.
 * With an explicit target, selects only that assistant entry if attachable.
 * Without a target, walks back past trailing non-assistant entries (e.g. queued
 * user turns) to the latest assistant entry and accepts it only if still active.
 */
export const findFallbackPermissionTargetIndex = <T extends PermissionTargetCandidate>(
  entries: readonly T[],
  target?: PermissionRequestTarget
): number => {
  if (target) {
    return entries.findIndex(
      (entry) =>
        entry.role === 'assistant' &&
        entry.id === target.assistantEntryId &&
        canAttachPermissionToEntry(entry, target)
    );
  }
  for (let index = entries.length - 1; index >= 0; index--) {
    const candidate = entries[index];
    if (candidate?.role !== 'assistant') continue;
    return isActivePermissionEntry(candidate) ? index : -1;
  }
  return -1;
};

type ToolCallMessageContent = Extract<MessageContent, { type: 'tool_call' }>;
const sanitizeToolCallContentForHistory = (
  content: ToolCallMessageContent['content'] | undefined,
  kind: ToolCallMessageContent['kind'] | undefined
): ToolCallMessageContent['content'] | undefined => {
  if (!content) return undefined;
  const filtered = stripToolCallContentForHistory(kind ?? null, content);
  return filtered.length ? filtered : undefined;
};

export const mergeToolCallWithPermission = (
  toolCall: ToolCallMessageContent,
  requestId: string,
  request: RequestPermissionRequest
): ToolCallMessageContent => {
  const tool = request.toolCall;
  const kind = (toolCall.kind ?? tool.kind ?? undefined) as
    | ToolCallMessageContent['kind']
    | undefined;
  // Plan approval can arrive after streamed arguments but before tool start.
  // Its content is the review document, replacing the arguments preview.
  // Other tools retain their stored content without projecting it again.
  const reviewContent =
    kind === 'switch_mode' && !toolCall.permissionRequest?.outcome
      ? sanitizeToolCallContentForHistory(tool.content ?? undefined, kind)
      : undefined;
  const content =
    reviewContent ??
    toolCall.content ??
    sanitizeToolCallContentForHistory(tool.content ?? undefined, kind);
  const locations =
    toolCall.locations ??
    (Array.isArray(tool.locations) && tool.locations.length > 0 ? tool.locations : undefined) ??
    deriveLocationsFromToolCallContent(tool.content);
  const requestMeta = (request as { _meta?: unknown })._meta;
  const permissionMeta =
    typeof requestMeta === 'object' && requestMeta !== null && !Array.isArray(requestMeta)
      ? (requestMeta as Record<string, unknown>)
      : undefined;
  return {
    ...toolCall,
    title: toolCall.title ?? tool.title ?? null,
    kind,
    status: toolCall.status ?? tool.status ?? 'pending',
    content,
    locations,
    permissionRequest: {
      requestId,
      options: request.options,
      ...(permissionMeta ? { _meta: permissionMeta } : {}),
      outcome: toolCall.permissionRequest?.outcome,
    },
  };
};

export const buildToolCallFromPermissionRequest = (
  requestId: string,
  request: RequestPermissionRequest
): ToolCallMessageContent => {
  const kind = request.toolCall.kind ?? undefined;
  const content = sanitizeToolCallContentForHistory(request.toolCall.content ?? undefined, kind);
  const explicitLocations =
    Array.isArray(request.toolCall.locations) && request.toolCall.locations.length > 0
      ? request.toolCall.locations
      : undefined;
  const locations =
    explicitLocations ?? deriveLocationsFromToolCallContent(request.toolCall.content);
  const base: ToolCallMessageContent = {
    type: 'tool_call',
    toolCallId: request.toolCall.toolCallId,
    title: request.toolCall.title ?? null,
    status: request.toolCall.status ?? 'pending',
    kind,
    content,
    locations,
  };
  return mergeToolCallWithPermission(base, requestId, request);
};
