import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { LoroDoc } from 'loro-crdt';
import {
  addTodayOutlineNodes,
  buildTodayNodeLink,
  editTodayOutlineNode,
  encodeTodayUserId,
  extractAllTodayFragments,
  formatTodayMentionMarkdown,
  getSessionRoomId,
  getTodayDocId,
  isLoroRepoDocDeleted,
  moveTodayOutlineNodesWithinPage,
  openTodayOutline,
  parseTodayDocId,
  parseTodayFocus,
  readTodayOutlineNodes,
  removeTodayOutlineNodes,
  renderTodayRichText,
  resolveTodayDateInput,
  resolveTodayDateRange,
  searchTodayOutlineNodes,
  serializeTodayOutlineMarkdown,
  updateTodayOutlineTodos,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type TodayCliTodoFilter,
  type TodayCliTodoMode,
  type TodayDate,
  type TodayMention,
  type TodayMentionTarget,
  type TodayNodeId,
  type TodayNodeSummary,
  type TodaySearchHit,
  type TodayTodoState,
} from '@lody/shared';
import { buildSessionLink, parseTodayLink } from '@lody/shared/session-link';
import { resolveSessionVisibilityState } from '@lody/shared/session-visibility';
import {
  listAliveRoomIds,
  listAliveSessionMetas,
  syncDocForRead,
  syncWorkspaceMetaForRead,
} from '@/lib/command-runtime';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { mapWithConcurrency } from '@/lib/session-export/concurrency';
import type { WorkspaceSummary } from '@/lib/workspace';

export type TodaySyncState = 'synced' | 'pending' | 'offline';

export type TodayServiceContext = {
  manager: LoroDocumentManager;
  workspace: Pick<WorkspaceSummary, 'id' | 'slug' | 'name' | 'role' | 'contentMode'>;
  requesterUserId: string;
  offline?: boolean;
  origin?: string;
};

export type TodayResolvedMention =
  | {
      kind: 'session';
      id: string;
      accessible: true;
      title: string;
      status?: 'archived' | 'done' | 'later' | 'unread';
      link: string;
    }
  | {
      kind: 'session';
      id: string;
      accessible: false;
      link: string;
    }
  | {
      kind: 'member';
      id: string;
      name?: string;
      link: string;
    }
  | {
      kind: string;
      id: string;
      link: string;
    };

export type TodayOutputNode = {
  id: TodayNodeId;
  docId: string;
  workspaceId: string;
  userId: string;
  date: TodayDate;
  link: string;
  parentId: TodayNodeId | null;
  depth: number;
  todo?: TodayCliTodoFilter;
  collapsed: boolean;
  childCount: number;
  descendantCount: number;
  text: string;
  mentions: TodayResolvedMention[];
};

export type TodaySearchOutputHit = TodayOutputNode & {
  ancestors: Array<{ id: TodayNodeId; text: string }>;
};

export type TodayListEntry = {
  userId: string;
  date: TodayDate;
  docId: string;
  link: string;
};

export type TodayTargetRef = {
  userId: string;
  date: TodayDate;
  nodeId: TodayNodeId;
};

const TODAY_SYNC_CONCURRENCY = 4;
const READ_ONLY_WORKSPACE_ROLES = new Set(['guest', 'viewer', 'read_only', 'readonly']);

export function assertTodayWriteAuthorized(
  workspace: Pick<WorkspaceSummary, 'id' | 'role' | 'contentMode'>
): void {
  const role = workspace.role?.trim().toLowerCase();
  if (role && READ_ONLY_WORKSPACE_ROLES.has(role)) {
    throw new Error(
      `Read-only workspace role "${workspace.role}" cannot edit Today notes in workspace ${workspace.id}.`
    );
  }
}

export function resolveTodayTargetRef(
  rawRef: string,
  defaults: { workspaceId: string; userId: string; date: TodayDate }
): TodayTargetRef {
  const trimmed = rawRef.trim();
  if (!trimmed) throw new Error('Node reference cannot be empty.');
  if (trimmed.includes('://')) {
    const parsed = parseTodayLink(trimmed);
    if (!parsed) throw new Error(`Invalid Today node link: ${trimmed}`);
    if (parsed.workspaceId !== defaults.workspaceId) {
      throw new Error(
        `Today link targets workspace ${parsed.workspaceId}, which conflicts with workspace ${defaults.workspaceId}.`
      );
    }
    if (!parsed.focus || parsed.focus === 'day') {
      throw new Error(`Today link does not point to a specific node (&focus=<treeId>): ${trimmed}`);
    }
    return {
      userId: parsed.userId,
      date: parsed.date as TodayDate,
      nodeId: parsed.focus as TodayNodeId,
    };
  }
  const focus = parseTodayFocus(trimmed);
  if (!focus || focus === 'day') {
    throw new Error(
      `Invalid node reference "${rawRef}". Pass a TreeID (e.g. 0@1) or a full lody://today/...&focus=... link.`
    );
  }
  return {
    userId: defaults.userId,
    date: defaults.date,
    nodeId: focus as TodayNodeId,
  };
}

function derivePersistentSessionStatus(
  meta: SessionMeta
): 'archived' | 'done' | 'later' | 'unread' | undefined {
  if (meta.isArchived) return 'archived';
  if (meta.settledAt) return 'done';
  if (meta.snoozedUntil && meta.snoozedUntil > Date.now()) return 'later';
  if (
    meta.lastMessageAt &&
    (!meta.lastReadAt || meta.lastMessageAt > meta.lastReadAt) &&
    !meta.openedBySessionId
  ) {
    return 'unread';
  }
  return undefined;
}

type SessionResolver = {
  resolveMention(mention: TodayMentionTarget): TodayResolvedMention;
  formatMention(mention: TodayMentionTarget): string;
};

async function createSessionResolver(ctx: TodayServiceContext): Promise<SessionResolver> {
  const aliveSessions = await listAliveSessionMetas(ctx.manager);
  const byId = new Map<string, SessionMeta>();
  const visibleMachineIds = new Set<MachineId>();
  const visibleLocalProjectKeys = new Set<string>();
  const ownedMachineIds = new Set<MachineId>();

  for (const entry of aliveSessions) {
    byId.set(entry.meta.id, entry.meta);
  }

  const resolveMention = (mention: TodayMentionTarget): TodayResolvedMention => {
    if (mention.kind === 'session') {
      const link = buildSessionLink({ sessionId: mention.id, workspaceId: ctx.workspace.id });
      const meta = byId.get(mention.id);
      if (
        !meta ||
        resolveSessionVisibilityState(meta, visibleMachineIds, visibleLocalProjectKeys, {
          currentUserId: ctx.requesterUserId,
          ownedMachineIds,
          sessionsById: byId,
          workspaceId: ctx.workspace.id,
        }) !== 'visible'
      ) {
        return { kind: 'session', id: mention.id, accessible: false, link };
      }
      const status = derivePersistentSessionStatus(meta);
      return {
        kind: 'session',
        id: mention.id,
        accessible: true,
        title: meta.title?.trim() || mention.id,
        ...(status ? { status } : {}),
        link,
      };
    }
    if (mention.kind === 'member') {
      return {
        kind: 'member',
        id: mention.id,
        link: `lody://member/${encodeTodayUserId(mention.id)}`,
      };
    }
    return {
      kind: mention.kind,
      id: mention.id,
      link: `lody://mention/${encodeURIComponent(mention.kind)}/${encodeURIComponent(mention.id)}`,
    };
  };

  const formatMention = (mention: TodayMentionTarget): string => {
    const resolved = resolveMention(mention);
    if (resolved.kind === 'session' && 'accessible' in resolved) {
      if (!resolved.accessible) {
        return formatTodayMentionMarkdown(mention, {
          workspaceId: ctx.workspace.id,
          unavailable: true,
        });
      }
      const base = formatTodayMentionMarkdown(mention, {
        workspaceId: ctx.workspace.id,
        title: resolved.title,
      });
      return resolved.status ? `${base} (${resolved.status})` : base;
    }
    return formatTodayMentionMarkdown(mention, {
      workspaceId: ctx.workspace.id,
      title: resolved.kind === 'member' && 'name' in resolved ? resolved.name : undefined,
    });
  };

  return { resolveMention, formatMention };
}

function mapTodoToCli(todo: TodayTodoState | undefined): TodayCliTodoFilter | undefined {
  return todo === 'todo' ? 'open' : todo === 'done' ? 'done' : undefined;
}

function toOutputNode(
  summary: TodayNodeSummary,
  meta: { workspaceId: string; userId: string; date: TodayDate; docId: string },
  resolver: SessionResolver
): TodayOutputNode {
  const mentions = summary.mentions
    .filter((m): m is TodayMention => Boolean(m.kind))
    .map((m) => resolver.resolveMention(m));
  return {
    id: summary.id,
    docId: meta.docId,
    workspaceId: meta.workspaceId,
    userId: meta.userId,
    date: meta.date,
    link: buildTodayNodeLink(meta.workspaceId, meta.userId, meta.date, summary.id),
    parentId: summary.parentId,
    depth: summary.depth,
    ...(summary.todo ? { todo: mapTodoToCli(summary.todo) } : {}),
    collapsed: summary.collapsed,
    childCount: summary.childCount,
    descendantCount: summary.descendantCount,
    text: renderTodayRichText(summary, resolver.formatMention),
    mentions,
  };
}

async function isTodayPageRegistered(
  manager: LoroDocumentManager,
  docId: string
): Promise<boolean> {
  const record = await manager.repo.getDocMeta(docId);
  return Boolean(record && !isLoroRepoDocDeleted(record));
}

async function syncMetaIfOnline(ctx: TodayServiceContext, reason: string): Promise<void> {
  if (ctx.offline !== true) {
    await syncWorkspaceMetaForRead(ctx.manager, reason);
  }
}

async function openExistingTodayOutline(
  ctx: TodayServiceContext,
  docId: string,
  reason: string
): Promise<{
  outline: ReturnType<typeof openTodayOutline>;
  dispose: () => void;
} | null> {
  if (!(await isTodayPageRegistered(ctx.manager, docId))) {
    return null;
  }
  if (ctx.offline !== true) {
    await syncDocForRead(ctx.manager, docId, reason, { retainLoadedDocs: false });
  }
  const handle = await ctx.manager.repo.openPersistedDoc(docId);
  const outline = openTodayOutline(handle.doc as LoroDoc, { origin: ctx.origin ?? 'cli:today' });
  return { outline, dispose: () => outline.dispose() };
}

async function commitTodayWrite(
  ctx: TodayServiceContext,
  page: { docId: string; userId: string; date: TodayDate },
  wasRegistered: boolean,
  isEmpty: boolean,
  reason: string
): Promise<{ registered: boolean; sync: TodaySyncState }> {
  let registered = wasRegistered;
  if (!wasRegistered && !isEmpty) {
    await ctx.manager.repo.upsertDocMeta(page.docId, {
      userId: page.userId,
      date: page.date,
    } as Parameters<LoroDocumentManager['repo']['upsertDocMeta']>[1]);
    registered = true;
  }
  await ctx.manager.repo.flush();

  if (ctx.offline === true) {
    return { registered, sync: 'offline' };
  }
  try {
    await ctx.manager.syncDocOrThrow(page.docId, {
      reason: `${reason}:doc`,
      retainLoadedDocs: false,
    });
    if (!wasRegistered && registered) {
      await ctx.manager.syncMetaOrThrow({ reason: `${reason}:meta` });
    }
    return { registered, sync: 'synced' };
  } catch {
    return { registered, sync: 'pending' };
  }
}

/** List registered Today pages (meta-flock scan only unless `nonEmpty: true`). */
export async function listTodayPages(
  ctx: TodayServiceContext,
  options: {
    member?: string;
    allMembers?: boolean;
    last?: string;
    from?: string;
    to?: string;
    timeZone?: string;
    nonEmpty?: boolean;
  } = {}
): Promise<{ entries: TodayListEntry[]; timeZone: string }> {
  await syncMetaIfOnline(ctx, `today.list:${ctx.workspace.id}`);
  const range = resolveTodayDateRange({
    last: options.last,
    from: options.from,
    to: options.to,
    timeZone: options.timeZone,
  });
  const targetUser = options.allMembers ? undefined : options.member?.trim() || ctx.requesterUserId;
  const roomIds = await listAliveRoomIds(ctx.manager, (roomId) => roomId.startsWith('today-'));

  const entries: TodayListEntry[] = [];
  for (const roomId of roomIds) {
    const parsed = parseTodayDocId(roomId);
    if (!parsed) continue;
    if (targetUser !== undefined && parsed.userId !== targetUser) continue;
    if (range.from && parsed.date < range.from) continue;
    if (range.to && parsed.date > range.to) continue;
    entries.push({
      userId: parsed.userId,
      date: parsed.date,
      docId: roomId,
      link: buildTodayNodeLink(ctx.workspace.id, parsed.userId, parsed.date),
    });
  }

  entries.sort((left, right) => {
    const dateCmp = right.date.localeCompare(left.date);
    if (dateCmp !== 0) return dateCmp;
    return left.userId.localeCompare(right.userId);
  });

  if (!options.nonEmpty) {
    return { entries, timeZone: range.timeZone };
  }

  const nonEmptyEntries: TodayListEntry[] = [];
  await mapWithConcurrency(entries, TODAY_SYNC_CONCURRENCY, async (entry) => {
    const opened = await openExistingTodayOutline(
      ctx,
      entry.docId,
      `today.list.check:${entry.docId}`
    );
    if (!opened) return;
    try {
      if (!opened.outline.getSnapshot().isEmpty) {
        nonEmptyEntries.push(entry);
      }
    } finally {
      opened.dispose();
    }
  });
  nonEmptyEntries.sort((left, right) => {
    const dateCmp = right.date.localeCompare(left.date);
    return dateCmp !== 0 ? dateCmp : left.userId.localeCompare(right.userId);
  });
  return { entries: nonEmptyEntries, timeZone: range.timeZone };
}

/** Read one Today page with bounded depth/limit over `getAllNodes()`. */
export async function readTodayPage(
  ctx: TodayServiceContext,
  options: {
    date?: string;
    member?: string;
    under?: string;
    depth?: number;
    limit?: number;
    all?: boolean;
    timeZone?: string;
  } = {}
): Promise<{
  workspaceId: string;
  userId: string;
  date: TodayDate;
  timeZone: string;
  docId: string;
  link: string;
  exists: boolean;
  synced: boolean;
  totalNodes: number;
  returnedNodes: number;
  truncated: boolean;
  nodes: TodayOutputNode[];
}> {
  await syncMetaIfOnline(ctx, `today.read:${ctx.workspace.id}`);
  const { date: defaultDate, timeZone } = resolveTodayDateInput(options.date, {
    timeZone: options.timeZone,
  });
  let userId = options.member?.trim() || ctx.requesterUserId;
  let date = defaultDate;
  let underNodeId: TodayNodeId | undefined;

  if (options.under) {
    const resolved = resolveTodayTargetRef(options.under, {
      workspaceId: ctx.workspace.id,
      userId,
      date,
    });
    userId = resolved.userId;
    date = resolved.date;
    underNodeId = resolved.nodeId;
  }

  const docId = getTodayDocId(userId, date);
  const link = buildTodayNodeLink(ctx.workspace.id, userId, date, underNodeId);
  const opened = await openExistingTodayOutline(ctx, docId, `today.read:${docId}`);
  if (!opened) {
    return {
      workspaceId: ctx.workspace.id,
      userId,
      date,
      timeZone,
      docId,
      link,
      exists: false,
      synced: ctx.offline !== true,
      totalNodes: 0,
      returnedNodes: 0,
      truncated: false,
      nodes: [],
    };
  }

  try {
    const resolver = await createSessionResolver(ctx);
    const result = readTodayOutlineNodes(opened.outline, {
      under: underNodeId,
      depth: options.depth,
      limit: options.limit,
      all: options.all,
    });
    return {
      workspaceId: ctx.workspace.id,
      userId,
      date,
      timeZone,
      docId,
      link,
      exists: true,
      synced: ctx.offline !== true,
      totalNodes: result.totalNodes,
      returnedNodes: result.returnedNodes,
      truncated: result.truncated,
      nodes: result.nodes.map((node) =>
        toOutputNode(node, { workspaceId: ctx.workspace.id, userId, date, docId }, resolver)
      ),
    };
  } finally {
    opened.dispose();
  }
}

/** Search across Today pages by optional query and/or todo status (`open` | `done`). */
export async function searchTodayPages(
  ctx: TodayServiceContext,
  options: {
    query?: string;
    todo?: TodayCliTodoFilter;
    date?: string;
    last?: string;
    from?: string;
    to?: string;
    member?: string;
    allMembers?: boolean;
    limit?: number;
    timeZone?: string;
  } = {}
): Promise<{ hits: TodaySearchOutputHit[]; timeZone: string }> {
  const maxHits = options.limit ?? 50;
  let pages: TodayListEntry[];
  let timeZone: string;

  if (options.date) {
    await syncMetaIfOnline(ctx, `today.search:${ctx.workspace.id}`);
    const resolved = resolveTodayDateInput(options.date, { timeZone: options.timeZone });
    timeZone = resolved.timeZone;
    const listed = await listTodayPages(ctx, {
      member: options.member,
      allMembers: options.allMembers,
      from: resolved.date,
      to: resolved.date,
      timeZone,
    });
    pages = listed.entries;
  } else {
    const listed = await listTodayPages(ctx, {
      member: options.member,
      allMembers: options.allMembers,
      last: options.last ?? (!options.from && !options.to ? '30d' : undefined),
      from: options.from,
      to: options.to,
      timeZone: options.timeZone,
    });
    pages = listed.entries;
    timeZone = listed.timeZone;
  }

  const resolver = await createSessionResolver(ctx);
  const hits: TodaySearchOutputHit[] = [];

  for (const page of pages) {
    if (hits.length >= maxHits) break;
    const opened = await openExistingTodayOutline(ctx, page.docId, `today.search:${page.docId}`);
    if (!opened) continue;
    try {
      const pageHits: TodaySearchHit[] = searchTodayOutlineNodes(opened.outline, {
        query: options.query,
        todo: options.todo,
        limit: maxHits - hits.length,
        formatMention: resolver.formatMention,
      });
      for (const hit of pageHits) {
        hits.push({
          ...toOutputNode(
            hit,
            {
              workspaceId: ctx.workspace.id,
              userId: page.userId,
              date: page.date,
              docId: page.docId,
            },
            resolver
          ),
          ancestors: hit.ancestors,
        });
      }
    } finally {
      opened.dispose();
    }
  }

  return { hits, timeZone };
}

/** Add one node or an `--outline` subtree to a Today page. */
export async function addToTodayPage(
  ctx: TodayServiceContext,
  input: {
    text: string;
    date?: string;
    member?: string;
    under?: string;
    top?: boolean;
    before?: string;
    after?: string;
    todo?: boolean;
    outline?: boolean;
    timeZone?: string;
  }
): Promise<{
  workspaceId: string;
  userId: string;
  date: TodayDate;
  timeZone: string;
  docId: string;
  createdIds: TodayNodeId[];
  createdLinks: string[];
  sync: TodaySyncState;
}> {
  assertTodayWriteAuthorized(ctx.workspace);
  await syncMetaIfOnline(ctx, `today.add:${ctx.workspace.id}`);
  const { date: defaultDate, timeZone } = resolveTodayDateInput(input.date, {
    timeZone: input.timeZone,
  });
  let userId = input.member?.trim() || ctx.requesterUserId;
  let date = defaultDate;

  const resolveOptionalRef = (raw?: string): TodayNodeId | undefined => {
    if (!raw) return undefined;
    const resolved = resolveTodayTargetRef(raw, {
      workspaceId: ctx.workspace.id,
      userId,
      date,
    });
    userId = resolved.userId;
    date = resolved.date;
    return resolved.nodeId;
  };

  const underId = resolveOptionalRef(input.under);
  const beforeId = resolveOptionalRef(input.before);
  const afterId = resolveOptionalRef(input.after);

  const docId = getTodayDocId(userId, date);
  const wasRegistered = await isTodayPageRegistered(ctx.manager, docId);
  if (wasRegistered && ctx.offline !== true) {
    await syncDocForRead(ctx.manager, docId, `today.add:${docId}`, { retainLoadedDocs: false });
  }
  const handle = await ctx.manager.repo.openPersistedDoc(docId);
  const outline = openTodayOutline(handle.doc as LoroDoc, { origin: ctx.origin ?? 'cli:today' });
  try {
    const createdIds = addTodayOutlineNodes(outline, {
      text: input.text,
      workspaceId: ctx.workspace.id,
      under: underId,
      top: input.top,
      before: beforeId,
      after: afterId,
      todo: input.todo,
      outline: input.outline,
    });
    const { sync } = await commitTodayWrite(
      ctx,
      { docId, userId, date },
      wasRegistered,
      outline.getSnapshot().isEmpty,
      `today.add:${docId}`
    );
    return {
      workspaceId: ctx.workspace.id,
      userId,
      date,
      timeZone,
      docId,
      createdIds,
      createdLinks: createdIds.map((id) => buildTodayNodeLink(ctx.workspace.id, userId, date, id)),
      sync,
    };
  } finally {
    outline.dispose();
  }
}

/** Edit one existing node's text (preserving newlines and protecting existing mentions). */
export async function editTodayNode(
  ctx: TodayServiceContext,
  input: {
    ref: string;
    text: string;
    date?: string;
    member?: string;
    expectText?: string;
    allowDropMentions?: boolean;
    timeZone?: string;
  }
): Promise<{
  node: TodayOutputNode;
  sync: TodaySyncState;
}> {
  assertTodayWriteAuthorized(ctx.workspace);
  await syncMetaIfOnline(ctx, `today.edit:${ctx.workspace.id}`);
  const { date: defaultDate } = resolveTodayDateInput(input.date, { timeZone: input.timeZone });
  const target = resolveTodayTargetRef(input.ref, {
    workspaceId: ctx.workspace.id,
    userId: input.member?.trim() || ctx.requesterUserId,
    date: defaultDate,
  });
  const docId = getTodayDocId(target.userId, target.date);
  const opened = await openExistingTodayOutline(ctx, docId, `today.edit:${docId}`);
  if (!opened) {
    throw new Error(`Today page not found for ${target.userId} on ${target.date}.`);
  }
  try {
    const resolver = await createSessionResolver(ctx);
    editTodayOutlineNode(opened.outline, {
      id: target.nodeId,
      text: input.text,
      workspaceId: ctx.workspace.id,
      expectText: input.expectText,
      formatMentionForExpect: resolver.formatMention,
      allowDropMentions: input.allowDropMentions,
    });
    const { sync } = await commitTodayWrite(
      ctx,
      { docId, userId: target.userId, date: target.date },
      true,
      opened.outline.getSnapshot().isEmpty,
      `today.edit:${docId}`
    );
    const result = readTodayOutlineNodes(opened.outline, {
      under: target.nodeId,
      depth: 1,
      limit: 1,
    });
    return {
      node: toOutputNode(
        result.nodes[0]!,
        { workspaceId: ctx.workspace.id, userId: target.userId, date: target.date, docId },
        resolver
      ),
      sync,
    };
  } finally {
    opened.dispose();
  }
}

/** Update or toggle todo state for one or more node refs (grouped by page). */
export async function updateTodayTodos(
  ctx: TodayServiceContext,
  input: {
    refs: readonly string[];
    mode: TodayCliTodoMode;
    date?: string;
    member?: string;
    timeZone?: string;
  }
): Promise<{ updated: TodayOutputNode[]; sync: TodaySyncState }> {
  assertTodayWriteAuthorized(ctx.workspace);
  await syncMetaIfOnline(ctx, `today.todo:${ctx.workspace.id}`);
  const { date: defaultDate } = resolveTodayDateInput(input.date, { timeZone: input.timeZone });
  const defaultUser = input.member?.trim() || ctx.requesterUserId;
  const targets = input.refs.map((ref) =>
    resolveTodayTargetRef(ref, {
      workspaceId: ctx.workspace.id,
      userId: defaultUser,
      date: defaultDate,
    })
  );

  const grouped = new Map<string, { userId: string; date: TodayDate; ids: TodayNodeId[] }>();
  for (const target of targets) {
    const docId = getTodayDocId(target.userId, target.date);
    const bucket = grouped.get(docId);
    if (bucket) bucket.ids.push(target.nodeId);
    else grouped.set(docId, { userId: target.userId, date: target.date, ids: [target.nodeId] });
  }

  const resolver = await createSessionResolver(ctx);
  const updated: TodayOutputNode[] = [];
  let aggregateSync: TodaySyncState = ctx.offline === true ? 'offline' : 'synced';

  for (const [docId, group] of grouped) {
    const opened = await openExistingTodayOutline(ctx, docId, `today.todo:${docId}`);
    if (!opened) {
      throw new Error(`Today page not found for ${group.userId} on ${group.date}.`);
    }
    try {
      updateTodayOutlineTodos(opened.outline, group.ids, input.mode);
      const { sync } = await commitTodayWrite(
        ctx,
        { docId, userId: group.userId, date: group.date },
        true,
        opened.outline.getSnapshot().isEmpty,
        `today.todo:${docId}`
      );
      if (sync === 'pending') aggregateSync = 'pending';
      for (const id of new Set(group.ids)) {
        const read = readTodayOutlineNodes(opened.outline, { under: id, depth: 1, limit: 1 });
        updated.push(
          toOutputNode(
            read.nodes[0]!,
            { workspaceId: ctx.workspace.id, userId: group.userId, date: group.date, docId },
            resolver
          )
        );
      }
    } finally {
      opened.dispose();
    }
  }

  return { updated, sync: aggregateSync };
}

/** Move one or more nodes within the same Today page (v1 same-page only). */
export async function moveTodayNodes(
  ctx: TodayServiceContext,
  input: {
    refs: readonly string[];
    under?: string;
    before?: string;
    after?: string;
    date?: string;
    member?: string;
    timeZone?: string;
  }
): Promise<{
  docId: string;
  userId: string;
  date: TodayDate;
  movedIds: TodayNodeId[];
  movedLinks: string[];
  sync: TodaySyncState;
}> {
  assertTodayWriteAuthorized(ctx.workspace);
  await syncMetaIfOnline(ctx, `today.move:${ctx.workspace.id}`);
  const { date: defaultDate } = resolveTodayDateInput(input.date, { timeZone: input.timeZone });
  const defaultUser = input.member?.trim() || ctx.requesterUserId;
  const targets = input.refs.map((ref) =>
    resolveTodayTargetRef(ref, {
      workspaceId: ctx.workspace.id,
      userId: defaultUser,
      date: defaultDate,
    })
  );
  if (targets.length === 0) throw new Error('At least one node reference is required.');

  const pageUser = targets[0]!.userId;
  const pageDate = targets[0]!.date;
  for (const target of targets) {
    if (target.userId !== pageUser || target.date !== pageDate) {
      throw new Error(
        'Cross-day or cross-member move is not supported in v1; all nodes must belong to the same Today page.'
      );
    }
  }

  const resolveSamePageRef = (raw?: string): TodayNodeId | 'root' | undefined => {
    if (raw === undefined) return undefined;
    if (raw.trim() === 'root') return 'root';
    const resolved = resolveTodayTargetRef(raw, {
      workspaceId: ctx.workspace.id,
      userId: pageUser,
      date: pageDate,
    });
    if (resolved.userId !== pageUser || resolved.date !== pageDate) {
      throw new Error(
        `Cross-day or cross-member move is not supported in v1 (target ${resolved.userId}/${resolved.date} differs from ${pageUser}/${pageDate}).`
      );
    }
    return resolved.nodeId;
  };

  const under = resolveSamePageRef(input.under);
  const before = resolveSamePageRef(input.before);
  const after = resolveSamePageRef(input.after);
  if (before === 'root' || after === 'root') {
    throw new Error('--before and --after require a concrete node reference, not "root".');
  }

  const docId = getTodayDocId(pageUser, pageDate);
  const opened = await openExistingTodayOutline(ctx, docId, `today.move:${docId}`);
  if (!opened) {
    throw new Error(`Today page not found for ${pageUser} on ${pageDate}.`);
  }
  try {
    const movedIds = moveTodayOutlineNodesWithinPage(
      opened.outline,
      targets.map((t) => t.nodeId),
      { under, before, after }
    );
    const { sync } = await commitTodayWrite(
      ctx,
      { docId, userId: pageUser, date: pageDate },
      true,
      opened.outline.getSnapshot().isEmpty,
      `today.move:${docId}`
    );
    return {
      docId,
      userId: pageUser,
      date: pageDate,
      movedIds,
      movedLinks: movedIds.map((id) =>
        buildTodayNodeLink(ctx.workspace.id, pageUser, pageDate, id)
      ),
      sync,
    };
  } finally {
    opened.dispose();
  }
}

/** Delete one or more nodes (requires `recursive: true` if any node has children). */
export async function removeTodayNodes(
  ctx: TodayServiceContext,
  input: {
    refs: readonly string[];
    recursive?: boolean;
    date?: string;
    member?: string;
    timeZone?: string;
  }
): Promise<{ removedLinks: string[]; alreadyMissing: string[]; sync: TodaySyncState }> {
  assertTodayWriteAuthorized(ctx.workspace);
  await syncMetaIfOnline(ctx, `today.rm:${ctx.workspace.id}`);
  const { date: defaultDate } = resolveTodayDateInput(input.date, { timeZone: input.timeZone });
  const defaultUser = input.member?.trim() || ctx.requesterUserId;
  const targets = input.refs.map((ref) =>
    resolveTodayTargetRef(ref, {
      workspaceId: ctx.workspace.id,
      userId: defaultUser,
      date: defaultDate,
    })
  );

  const grouped = new Map<string, { userId: string; date: TodayDate; ids: TodayNodeId[] }>();
  for (const target of targets) {
    const docId = getTodayDocId(target.userId, target.date);
    const bucket = grouped.get(docId);
    if (bucket) bucket.ids.push(target.nodeId);
    else grouped.set(docId, { userId: target.userId, date: target.date, ids: [target.nodeId] });
  }

  const removedLinks: string[] = [];
  const alreadyMissing: string[] = [];
  let aggregateSync: TodaySyncState = ctx.offline === true ? 'offline' : 'synced';

  for (const [docId, group] of grouped) {
    const opened = await openExistingTodayOutline(ctx, docId, `today.rm:${docId}`);
    if (!opened) {
      for (const id of group.ids) {
        alreadyMissing.push(buildTodayNodeLink(ctx.workspace.id, group.userId, group.date, id));
      }
      continue;
    }
    try {
      const result = removeTodayOutlineNodes(opened.outline, group.ids, {
        recursive: input.recursive,
      });
      if (result.removed.length > 0) {
        const { sync } = await commitTodayWrite(
          ctx,
          { docId, userId: group.userId, date: group.date },
          true,
          opened.outline.getSnapshot().isEmpty,
          `today.rm:${docId}`
        );
        if (sync === 'pending') aggregateSync = 'pending';
      }
      for (const id of result.removed) {
        removedLinks.push(buildTodayNodeLink(ctx.workspace.id, group.userId, group.date, id));
      }
      for (const id of result.alreadyMissing) {
        alreadyMissing.push(buildTodayNodeLink(ctx.workspace.id, group.userId, group.date, id));
      }
    } finally {
      opened.dispose();
    }
  }

  return { removedLinks, alreadyMissing, sync: aggregateSync };
}

export type ExportedTodayPage = {
  workspaceId: string;
  userId: string;
  date: TodayDate;
  docId: string;
  link: string;
  markdown: string;
  nodes: TodayOutputNode[];
};

/** Full unbounded export of matching Today pages (walks `getAllNodes()`, includes folded subtrees). */
export async function collectTodayExportPages(
  ctx: TodayServiceContext,
  options: {
    date?: string;
    last?: string;
    from?: string;
    to?: string;
    member?: string;
    allMembers?: boolean;
    timeZone?: string;
  } = {}
): Promise<{ pages: ExportedTodayPage[]; timeZone: string }> {
  let entries: TodayListEntry[];
  let timeZone: string;
  if (options.date) {
    const resolved = resolveTodayDateInput(options.date, { timeZone: options.timeZone });
    timeZone = resolved.timeZone;
    const listed = await listTodayPages(ctx, {
      member: options.member,
      allMembers: options.allMembers,
      from: resolved.date,
      to: resolved.date,
      timeZone,
    });
    entries = listed.entries;
  } else {
    const listed = await listTodayPages(ctx, {
      member: options.member,
      allMembers: options.allMembers,
      last: options.last,
      from: options.from,
      to: options.to,
      timeZone: options.timeZone,
    });
    entries = listed.entries;
    timeZone = listed.timeZone;
  }

  const resolver = await createSessionResolver(ctx);
  const pages: ExportedTodayPage[] = [];

  for (const entry of entries) {
    const opened = await openExistingTodayOutline(ctx, entry.docId, `today.export:${entry.docId}`);
    if (!opened) continue;
    try {
      if (opened.outline.getSnapshot().isEmpty) continue;
      const fragments = extractAllTodayFragments(opened.outline);
      const body = serializeTodayOutlineMarkdown(fragments, resolver.formatMention);
      const frontmatter = [
        '---',
        `date: ${entry.date}`,
        `workspace_id: ${ctx.workspace.id}`,
        `user_id: ${entry.userId}`,
        '---',
      ].join('\n');
      const all = readTodayOutlineNodes(opened.outline, { all: true });
      pages.push({
        workspaceId: ctx.workspace.id,
        userId: entry.userId,
        date: entry.date,
        docId: entry.docId,
        link: entry.link,
        markdown: `${frontmatter}\n\n${body}\n`,
        nodes: all.nodes.map((node) =>
          toOutputNode(
            node,
            {
              workspaceId: ctx.workspace.id,
              userId: entry.userId,
              date: entry.date,
              docId: entry.docId,
            },
            resolver
          )
        ),
      });
    } finally {
      opened.dispose();
    }
  }

  return { pages, timeZone };
}

/** Write exported Today pages to a directory with 0600 file permissions for E2EE workspaces. */
export async function writeTodayExportToDirectory(args: {
  pages: readonly ExportedTodayPage[];
  workspaceId: string;
  outputDir: string;
  format: 'md' | 'json';
  encrypted?: boolean;
}): Promise<{ pageCount: number; files: string[] }> {
  const dirMode = args.encrypted ? 0o700 : 0o755;
  const fileMode = args.encrypted ? 0o600 : 0o644;
  await fs.mkdir(args.outputDir, { recursive: true, mode: dirMode });

  const distinctUsers = new Set(args.pages.map((page) => page.userId));
  const multiMember = distinctUsers.size > 1;
  const files: string[] = [];

  for (const page of args.pages) {
    const ext = args.format === 'json' ? 'json' : 'md';
    const relativePath = multiMember
      ? path.join(encodeTodayUserId(page.userId), `${page.date}.${ext}`)
      : `${page.date}.${ext}`;
    const fullPath = path.join(args.outputDir, relativePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true, mode: dirMode });
    const content =
      args.format === 'json'
        ? `${JSON.stringify(
            {
              workspaceId: page.workspaceId,
              userId: page.userId,
              date: page.date,
              docId: page.docId,
              link: page.link,
              nodes: page.nodes,
            },
            null,
            2
          )}\n`
        : page.markdown;
    await fs.writeFile(fullPath, content, { encoding: 'utf8', mode: fileMode });
    files.push(relativePath);
  }

  const manifestPath = path.join(args.outputDir, 'manifest.json');
  await fs.writeFile(
    manifestPath,
    `${JSON.stringify(
      {
        schemaVersion: 'today-export/v1',
        workspaceId: args.workspaceId,
        exportedAt: new Date().toISOString(),
        format: args.format,
        pageCount: args.pages.length,
        pages: args.pages.map((page, index) => ({
          userId: page.userId,
          date: page.date,
          docId: page.docId,
          file: files[index],
        })),
      },
      null,
      2
    )}\n`,
    { encoding: 'utf8', mode: fileMode }
  );

  return { pageCount: args.pages.length, files };
}
