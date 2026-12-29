import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  TODAY_DOC_PREFIX,
  addTodayOutlineNodes,
  buildTodayLink,
  editTodayOutlineNode,
  encodeTodayUserId,
  formatTodayMentionMarkdown,
  getServerNow,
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
  statusViewTier,
  statusViewUnread,
  summarizeTodayOutlineNodes,
  updateTodayOutlineTodos,
  createTodayAssetId,
  setTodayOutlineImage,
  todayNodeMarkdownLines,
  followTodayRedirects,
  parseTodayTable,
  setTodayOutlineTableCell,
  type TodayTable,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type TodayCliTodoFilter,
  type TodayCliTodoMode,
  type TodayDate,
  type TodayDocId,
  type TodayMention,
  type TodayMentionTarget,
  type TodayNodeId,
  type TodayNodeSummary,
  type TodayOutline,
  type TodaySearchHit,
  type TodayTimeZone,
  type TodayTodoState,
  type TodayImageRef,
  type TodayNodeKind,
  type TodayNodeBlock,
} from '@lody/shared';
import {
  buildSessionLink,
  buildTodayWebUrl,
  parseTodayLink,
  parseTodayWebUrl,
} from '@lody/shared/session-link';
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
import {
  checkTodayImageUpload,
  downloadTodayImageUrl,
  fetchTodayAsset,
  putTodayAsset,
  readTodayImageFile,
  type TodayAssetStore,
  type TodayImageFetchOptions,
} from './today-assets';

export type TodaySyncState = 'synced' | 'pending' | 'offline';

export type TodayServiceContext = {
  manager: LoroDocumentManager;
  workspace: Pick<WorkspaceSummary, 'id' | 'slug' | 'name' | 'role' | 'contentMode'>;
  requesterUserId: string;
  offline?: boolean;
  origin?: string;
  /**
   * The Web app origin of a cloud workspace (nodes gain `webUrl`, and https Today
   * URLs on it are accepted as targets). Absent for local-only workspaces.
   */
  webOrigin?: string;
  /** Image storage; absent when this composition cannot store Today images. */
  assets?: TodayAssetStore;
  /** Relative image paths resolve here (the caller's working directory). */
  baseDir?: string;
};

declare const TODAY_WRITE_AUTHORIZED: unique symbol;

/** Branded capability token proving workspace write-role authorization was checked. */
export type WritableTodayContext = TodayServiceContext & {
  readonly [TODAY_WRITE_AUTHORIZED]: true;
};

export type TodayResolvedMention =
  | {
      kind: 'session';
      id: SessionId;
      accessible: true;
      title: string;
      status?: 'archived' | 'done' | 'later' | 'unread';
      link: string;
    }
  | {
      kind: 'session';
      id: SessionId;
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
      kind: 'unsupported';
      mentionKind: string;
      id: string;
      link: string;
    };

export type TodayOutputNode = {
  id: TodayNodeId;
  docId: TodayDocId;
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
  kind: TodayNodeKind;
  lang?: string;
  text: string;
  /** `kind: 'table'` only: the table read from its structure. */
  table?: TodayTable;
  mentions: TodayResolvedMention[];
  image?: TodayOutputImage;
  /** https address of the node; omitted for local-only workspaces. */
  webUrl?: string;
};

/** The agent-facing projection of a node's `image` (contract §6). */
export type TodayOutputImage = {
  assetId: string;
  mime: string;
  width: number;
  height: number;
  displayWidth?: number;
  displayHeight?: number;
  alt?: string;
};

export type TodaySearchOutputHit = TodayOutputNode & {
  ancestors: Array<{ id: TodayNodeId; text: string }>;
};

export type TodayListEntry = {
  userId: string;
  date: TodayDate;
  docId: TodayDocId;
  link: string;
};

export type TodayTargetRef = {
  userId: string;
  date: TodayDate;
  nodeId: TodayNodeId;
};

export type WorkspaceMemberRecord = {
  userId: string;
  name?: string;
  email?: string;
  isCurrentUser: boolean;
  todayPageCount: number;
  latestTodayDate?: TodayDate;
};

const TODAY_SYNC_CONCURRENCY = 4;
const READ_ONLY_WORKSPACE_ROLES = new Set(['guest', 'viewer', 'read_only', 'readonly']);
// v1 fail-closed visibility bound: without a machine/project visibility index in one-shot CLI,
// only sessions authored by `requesterUserId` or bundle-imported sessions resolve their titles.
const EMPTY_MACHINE_IDS: ReadonlySet<MachineId> = new Set();
const EMPTY_PROJECT_KEYS: ReadonlySet<string> = new Set();

export function authorizeTodayWrite(ctx: TodayServiceContext): WritableTodayContext {
  const role = ctx.workspace.role?.trim().toLowerCase();
  if (role && READ_ONLY_WORKSPACE_ROLES.has(role)) {
    throw new Error(
      `Read-only workspace role "${ctx.workspace.role}" cannot edit Today notes in workspace ${ctx.workspace.id}.`
    );
  }
  return ctx as WritableTodayContext;
}

function resolveTodayMemberId(member: string | undefined, fallback: string): string {
  const value = member?.trim() || fallback;
  if (!value || /^\.+$/u.test(value)) {
    throw new Error(`Invalid Today member id: "${value}".`);
  }
  return value;
}

function encodeSafeExportSegment(userId: string): string {
  const encoded = encodeTodayUserId(userId);
  return /^\.+$/u.test(encoded) ? encoded.replace(/\./g, '%2E') : encoded;
}

/** Origins whose https Today URLs this context accepts besides `lody.ai` and its subdomains. */
export function todayTrustedWebOrigins(ctx: Pick<TodayServiceContext, 'webOrigin'>): string[] {
  if (!ctx.webOrigin) return [];
  try {
    return [new URL(ctx.webOrigin).origin];
  } catch {
    return [];
  }
}

export function resolveTodayTargetRef(
  rawRef: string,
  defaults: {
    workspaceId: string;
    userId: string;
    date: TodayDate;
    trustedWebOrigins?: readonly string[];
  }
): TodayTargetRef {
  const trimmed = rawRef.trim();
  if (!trimmed) throw new Error('Node reference cannot be empty.');
  if (trimmed.includes('://')) {
    const isWeb = /^https?:\/\//iu.test(trimmed);
    const parsed = isWeb
      ? parseTodayWebUrl(trimmed, defaults.trustedWebOrigins ?? [])
      : parseTodayLink(trimmed);
    if (!parsed) {
      throw new Error(
        isWeb
          ? `Not a Today URL from lody.ai or this workspace's app origin: ${trimmed}`
          : `Invalid Today node link: ${trimmed}`
      );
    }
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
      date: parsed.date,
      nodeId: parsed.focus,
    };
  }
  const focus = parseTodayFocus(trimmed);
  if (!focus || focus === 'day') {
    throw new Error(
      `Invalid node reference "${rawRef}". Pass a TreeID (e.g. 0@1), a lody://today/...&focus=... link, or a Today https URL with &focus=.`
    );
  }
  return {
    userId: defaults.userId,
    date: defaults.date,
    nodeId: focus,
  };
}

function derivePersistentSessionStatus(
  meta: SessionMeta,
  nowMs: number
): 'archived' | 'done' | 'later' | 'unread' | undefined {
  if (meta.isArchived) return 'archived';
  const tier = statusViewTier(
    {
      isWaitingPermission: false,
      isWorking: false,
      activityAt: meta.lastMessageAt ?? null,
      snoozedUntil: meta.snoozedUntil ?? null,
      settledAt: meta.settledAt ?? null,
      focusRestoredAt: meta.focusRestoredAt ?? null,
    },
    nowMs
  );
  if (tier === 'later') return 'later';
  if (tier === 'settled') return 'done';
  if (
    !meta.openedBySessionId &&
    statusViewUnread(
      {
        lastMessageAt: meta.lastMessageAt ?? null,
        unreadMessageAt: meta.unreadMessageAt,
        lastReadAt: meta.lastReadAt ?? null,
        snoozedUntil: meta.snoozedUntil ?? null,
      },
      nowMs
    )
  ) {
    return 'unread';
  }
  return undefined;
}

type SessionResolver = {
  resolveMention(mention: TodayMentionTarget): TodayResolvedMention;
  formatMention(mention: TodayMentionTarget): string;
  /** Web address parts of a cloud workspace; absent for local-only workspaces. */
  web?: { origin: string; slug: string };
};

async function createSessionResolver(ctx: TodayServiceContext): Promise<SessionResolver> {
  const aliveSessions = await listAliveSessionMetas(ctx.manager);
  const byId = new Map<string, SessionMeta>();
  for (const entry of aliveSessions) {
    byId.set(entry.meta.id, entry.meta);
  }
  const nowMs = getServerNow();

  const resolveMention = (mention: TodayMentionTarget): TodayResolvedMention => {
    if (mention.kind === 'session') {
      const sessionId = mention.id as SessionId;
      const link = buildSessionLink({ sessionId, workspaceId: ctx.workspace.id });
      const meta = byId.get(sessionId);
      if (
        !meta ||
        resolveSessionVisibilityState(meta, EMPTY_MACHINE_IDS, EMPTY_PROJECT_KEYS, {
          currentUserId: ctx.requesterUserId,
          ownedMachineIds: EMPTY_MACHINE_IDS,
          sessionsById: byId,
          workspaceId: ctx.workspace.id,
        }) !== 'visible'
      ) {
        return { kind: 'session', id: sessionId, accessible: false, link };
      }
      const status = derivePersistentSessionStatus(meta, nowMs);
      return {
        kind: 'session',
        id: sessionId,
        accessible: true,
        title: meta.title?.trim() || sessionId,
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
      kind: 'unsupported',
      mentionKind: mention.kind,
      id: mention.id,
      link: `lody://mention/${encodeURIComponent(mention.kind)}/${encodeURIComponent(mention.id)}`,
    };
  };

  const formatMention = (mention: TodayMentionTarget): string => {
    const resolved = resolveMention(mention);
    if (resolved.kind === 'session') {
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
      title: resolved.kind === 'member' ? resolved.name : undefined,
    });
  };

  const slug = ctx.workspace.slug?.trim();
  const web = ctx.webOrigin && slug ? { origin: ctx.webOrigin, slug } : undefined;
  return { resolveMention, formatMention, ...(web ? { web } : {}) };
}

function mapTodoToCli(todo: TodayTodoState | undefined): TodayCliTodoFilter | undefined {
  return todo === 'todo' ? 'open' : todo === 'done' ? 'done' : undefined;
}

function toOutputImage(image: TodayImageRef): TodayOutputImage {
  return {
    assetId: image.assetId,
    mime: image.mime,
    width: image.width,
    height: image.height,
    ...(image.displayWidth !== undefined ? { displayWidth: image.displayWidth } : {}),
    ...(image.displayHeight !== undefined ? { displayHeight: image.displayHeight } : {}),
    ...(image.alt !== undefined ? { alt: image.alt } : {}),
  };
}

function toOutputNode(
  summary: TodayNodeSummary,
  page: { workspaceId: string; userId: string; date: TodayDate; docId: TodayDocId },
  resolver: SessionResolver
): TodayOutputNode {
  const mentions = summary.mentions
    .filter((m): m is TodayMention => Boolean(m.kind))
    .map((m) => resolver.resolveMention(m));
  const table = summary.block?.kind === 'table' ? parseTodayTable(summary.text) : null;
  return {
    id: summary.id,
    docId: page.docId,
    workspaceId: page.workspaceId,
    userId: page.userId,
    date: page.date,
    link: buildTodayLink(page.workspaceId, page.userId, page.date, summary.id),
    parentId: summary.parentId,
    depth: summary.depth,
    ...(summary.todo ? { todo: mapTodoToCli(summary.todo) } : {}),
    collapsed: summary.collapsed,
    childCount: summary.childCount,
    descendantCount: summary.descendantCount,
    kind: summary.block?.kind ?? 'text',
    ...(summary.block?.kind === 'code' ? { lang: summary.block.lang } : {}),
    text: renderTodayRichText(summary, resolver.formatMention),
    ...(table ? { table } : {}),
    mentions,
    ...(summary.image ? { image: toOutputImage(summary.image) } : {}),
    ...(resolver.web
      ? {
          webUrl: buildTodayWebUrl(resolver.web.origin, resolver.web.slug, {
            workspaceId: page.workspaceId,
            userId: page.userId,
            date: page.date,
            focus: summary.id,
          }),
        }
      : {}),
  };
}

function outputNodeBlock(node: TodayOutputNode): TodayNodeBlock | undefined {
  if (node.kind === 'code') return { kind: 'code', lang: node.lang ?? '' };
  if (node.kind === 'table') return { kind: 'table' };
  return undefined;
}

/**
 * Outline Markdown of output nodes in document order (contract §5 export): code
 * fences, GFM tables and `![alt](url)` images indented under their list item.
 * `withIds` appends each node's `[TreeID]` (on its own bullet line for blocks).
 */
export function renderTodayNodesMarkdown(
  nodes: readonly TodayOutputNode[],
  options: { withIds?: boolean; foldedHint?: (node: TodayOutputNode) => string } = {}
): string {
  const out: string[] = [];
  for (const node of nodes) {
    const indent = '  '.repeat(node.depth);
    const nested = `${indent}  `;
    const hint = options.foldedHint?.(node) ?? '';
    const id = options.withIds ? `  [${node.id}]` : '';
    const block = outputNodeBlock(node);
    const body = todayNodeMarkdownLines({ text: node.text, ...(block ? { block } : {}) });
    if (block) {
      if (options.withIds || hint) {
        const label = [options.withIds ? `[${node.id}]` : '', hint.trim()].filter(Boolean);
        out.push(`${indent}- ${label.join(' ')}`);
        out.push(...body.map((line) => `${nested}${line}`));
      } else {
        out.push(...body.map((line) => `${indent}${line}`));
      }
    } else {
      const marker = node.todo ? (node.todo === 'done' ? '[x] ' : '[ ] ') : '';
      const lines = body.length > 0 ? body : [''];
      lines[lines.length - 1] = `${lines[lines.length - 1]}${hint}${id}`;
      const [first = '', ...rest] = lines;
      out.push(`${indent}- ${marker}${first}`, ...rest.map((line) => `${nested}${line}`));
    }
    if (node.image) {
      const alt = (node.image.alt ?? '').replace(/[[\]]/g, '');
      const imageIndent = block && !options.withIds && !hint ? indent : nested;
      out.push(`${imageIndent}![${alt}](${node.webUrl ?? node.link})`);
    }
  }
  return out.join('\n');
}

async function isTodayPageRegistered(
  manager: LoroDocumentManager,
  docId: TodayDocId
): Promise<boolean> {
  const meta = await manager.repo.getDocMeta(docId);
  return meta != null && !isLoroRepoDocDeleted(meta);
}

async function syncMetaIfOnline(ctx: TodayServiceContext, reason: string): Promise<void> {
  if (ctx.offline) return;
  await syncWorkspaceMetaForRead(ctx.manager, reason);
}

/**
 * Open an already-registered Today outline for reading (strictly side-effect free:
 * returns `null` if unregistered without calling `openPersistedDoc` or `upsertDocMeta`).
 */
async function withExistingTodayOutline<T>(
  ctx: TodayServiceContext,
  docId: TodayDocId,
  reason: string,
  fn: (outline: TodayOutline) => Promise<T> | T
): Promise<T | null> {
  if (!(await isTodayPageRegistered(ctx.manager, docId))) return null;
  if (!ctx.offline) {
    await syncDocForRead(ctx.manager, docId, reason, { retainLoadedDocs: false });
  }
  const { doc } = await ctx.manager.repo.openPersistedDoc(docId);
  const outline = openTodayOutline(doc, { origin: ctx.origin ?? 'cli:today' });
  try {
    return await fn(outline);
  } finally {
    outline.dispose();
  }
}

async function commitTodayWrite(
  writeCtx: WritableTodayContext,
  page: { docId: TodayDocId; userId: string; date: TodayDate },
  wasRegistered: boolean,
  isEmpty: boolean,
  reason: string
): Promise<{ sync: TodaySyncState }> {
  if (!wasRegistered && !isEmpty) {
    await writeCtx.manager.repo.upsertDocMeta(page.docId, {
      userId: page.userId,
      date: page.date,
    });
  }
  await writeCtx.manager.repo.flush();
  if (writeCtx.offline) {
    return { sync: 'offline' };
  }
  try {
    await writeCtx.manager.syncDocOrThrow(page.docId, { reason, retainLoadedDocs: false });
    if (!wasRegistered && !isEmpty) {
      await writeCtx.manager.syncMetaOrThrow({ reason: `${reason}:meta` });
    }
    return { sync: 'synced' };
  } catch {
    return { sync: 'pending' };
  }
}

/**
 * Single write-transaction boundary for Today pages:
 * enforces `WritableTodayContext`, pre-syncs existing pages with `:prewrite`,
 * guarantees `outline.dispose()` in `finally`, and commits/flushes only when `mutated`.
 */
async function withWritableTodayPage<T>(
  writeCtx: WritableTodayContext,
  page: { userId: string; date: TodayDate },
  options: { allowCreate: boolean; reason: string },
  fn: (
    outline: TodayOutline,
    docId: TodayDocId
  ) => Promise<{ value: T; mutated: boolean }> | { value: T; mutated: boolean }
): Promise<{ value: T; docId: TodayDocId; sync: TodaySyncState } | null> {
  const docId = getTodayDocId(page.userId, page.date);
  const wasRegistered = await isTodayPageRegistered(writeCtx.manager, docId);
  if (!wasRegistered && !options.allowCreate) return null;
  if (wasRegistered && !writeCtx.offline) {
    await syncDocForRead(writeCtx.manager, docId, `${options.reason}:prewrite`, {
      retainLoadedDocs: false,
    });
  }
  const { doc } = await writeCtx.manager.repo.openPersistedDoc(docId);
  const outline = openTodayOutline(doc, { origin: writeCtx.origin ?? 'cli:today' });
  try {
    const { value, mutated } = await fn(outline, docId);
    if (!mutated) {
      return { value, docId, sync: writeCtx.offline ? 'offline' : 'synced' };
    }
    const { sync } = await commitTodayWrite(
      writeCtx,
      { docId, userId: page.userId, date: page.date },
      wasRegistered,
      outline.getSnapshot().isEmpty,
      options.reason
    );
    return { value, docId, sync };
  } finally {
    outline.dispose();
  }
}

function mergeSyncStates(left: TodaySyncState, right: TodaySyncState): TodaySyncState {
  if (left === 'pending' || right === 'pending') return 'pending';
  if (left === 'offline' || right === 'offline') return 'offline';
  return 'synced';
}

async function groupTodayTargetsByPage(
  ctx: TodayServiceContext,
  refs: readonly string[],
  defaults: Parameters<typeof resolveTodayTargetRef>[1]
): Promise<{
  grouped: Map<TodayDocId, { userId: string; date: TodayDate; nodeIds: TodayNodeId[] }>;
  targets: Array<TodayFollowedTarget & { ref: string }>;
}> {
  const grouped = new Map<
    TodayDocId,
    { userId: string; date: TodayDate; nodeIds: TodayNodeId[] }
  >();
  const targets: Array<TodayFollowedTarget & { ref: string }> = [];
  for (const rawRef of refs) {
    const target = await resolveFollowedRef(ctx, rawRef, defaults);
    targets.push(target);
    const docId = getTodayDocId(target.userId, target.date);
    const existing = grouped.get(docId);
    if (existing) existing.nodeIds.push(target.nodeId);
    else grouped.set(docId, { userId: target.userId, date: target.date, nodeIds: [target.nodeId] });
  }
  return { grouped, targets };
}

export async function collectWorkspaceMembersFromManager(args: {
  manager: Parameters<typeof listAliveSessionMetas>[0];
  currentUserId: string;
  currentUserName?: string;
  currentUserEmail?: string;
}): Promise<WorkspaceMemberRecord[]> {
  const byUser = new Map<string, WorkspaceMemberRecord>();
  const ensure = (userId: string): WorkspaceMemberRecord => {
    let existing = byUser.get(userId);
    if (!existing) {
      const isCurrentUser = userId === args.currentUserId;
      existing = {
        userId,
        ...(isCurrentUser && args.currentUserName ? { name: args.currentUserName } : {}),
        ...(isCurrentUser && args.currentUserEmail ? { email: args.currentUserEmail } : {}),
        isCurrentUser,
        todayPageCount: 0,
      };
      byUser.set(userId, existing);
    }
    return existing;
  };

  ensure(args.currentUserId);

  const roomIds = await listAliveRoomIds(args.manager, (roomId) =>
    roomId.startsWith(TODAY_DOC_PREFIX)
  );
  for (const roomId of roomIds) {
    const parsed = parseTodayDocId(roomId);
    if (!parsed) continue;
    const entry = ensure(parsed.userId);
    entry.todayPageCount += 1;
    if (!entry.latestTodayDate || parsed.date > entry.latestTodayDate) {
      entry.latestTodayDate = parsed.date;
    }
  }

  const sessions = await listAliveSessionMetas(args.manager);
  for (const entry of sessions) {
    const userId = entry.meta.userId?.trim();
    if (userId) ensure(userId);
  }

  return [...byUser.values()].sort((left, right) => {
    if (left.isCurrentUser !== right.isCurrentUser) return left.isCurrentUser ? -1 : 1;
    return left.userId.localeCompare(right.userId);
  });
}

export async function listTodayPages(
  ctx: TodayServiceContext,
  options: {
    date?: string;
    member?: string;
    allMembers?: boolean;
    last?: string;
    from?: string;
    to?: string;
    nonEmpty?: boolean;
    timeZone?: string;
  } = {}
): Promise<{ entries: TodayListEntry[]; timeZone: TodayTimeZone }> {
  if (options.date && (options.last || options.from || options.to)) {
    throw new Error('Pass either a single date or --last/--from/--to, not both.');
  }
  await syncMetaIfOnline(ctx, `today.list:${ctx.workspace.id}`);
  let from: TodayDate | undefined;
  let to: TodayDate | undefined;
  let timeZone: TodayTimeZone;
  if (options.date) {
    const single = resolveTodayDateInput(options.date, { timeZone: options.timeZone });
    from = single.date;
    to = single.date;
    timeZone = single.timeZone;
  } else {
    const range = resolveTodayDateRange({
      last: options.last,
      from: options.from,
      to: options.to,
      timeZone: options.timeZone,
    });
    from = range.from;
    to = range.to;
    timeZone = range.timeZone;
  }

  const targetUser = options.allMembers
    ? undefined
    : resolveTodayMemberId(options.member, ctx.requesterUserId);
  const roomIds = await listAliveRoomIds(ctx.manager, (roomId) =>
    roomId.startsWith(TODAY_DOC_PREFIX)
  );

  const entries: TodayListEntry[] = [];
  for (const roomId of roomIds) {
    const parsed = parseTodayDocId(roomId);
    if (!parsed) continue;
    if (targetUser && parsed.userId !== targetUser) continue;
    if (from && parsed.date < from) continue;
    if (to && parsed.date > to) continue;
    const docId = getTodayDocId(parsed.userId, parsed.date);
    entries.push({
      userId: parsed.userId,
      date: parsed.date,
      docId,
      link: buildTodayLink(ctx.workspace.id, parsed.userId, parsed.date),
    });
  }

  entries.sort((left, right) => {
    if (left.date !== right.date) return right.date.localeCompare(left.date);
    return left.userId.localeCompare(right.userId);
  });

  if (!options.nonEmpty) {
    return { entries, timeZone };
  }

  const checked = await mapWithConcurrency(entries, TODAY_SYNC_CONCURRENCY, async (entry) => {
    const nonEmpty = await withExistingTodayOutline(
      ctx,
      entry.docId,
      `today.list:${entry.docId}`,
      (outline) => !outline.getSnapshot().isEmpty
    );
    return nonEmpty ? entry : null;
  });
  return { entries: checked.filter((entry): entry is TodayListEntry => entry !== null), timeZone };
}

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
  timeZone: TodayTimeZone;
  docId: TodayDocId;
  link: string;
  exists: boolean;
  totalNodes: number;
  returnedNodes: number;
  truncated: boolean;
  nodes: TodayOutputNode[];
  markdown: string;
  moved?: true;
}> {
  await syncMetaIfOnline(ctx, `today.read:${ctx.workspace.id}`);
  const { date: defaultDate, timeZone } = resolveTodayDateInput(options.date, {
    timeZone: options.timeZone,
  });
  let userId = resolveTodayMemberId(options.member, ctx.requesterUserId);
  let date = defaultDate;
  let underNodeId: TodayNodeId | undefined;

  let underMoved = false;
  if (options.under) {
    const target = await followTodayTarget(
      ctx,
      resolveTodayTargetRef(options.under, {
        workspaceId: ctx.workspace.id,
        trustedWebOrigins: todayTrustedWebOrigins(ctx),
        userId,
        date,
      })
    );
    underMoved = target.moved;
    userId = target.userId;
    date = target.date;
    underNodeId = target.nodeId;
  }

  const docId = getTodayDocId(userId, date);
  const link = buildTodayLink(ctx.workspace.id, userId, date, underNodeId);
  const result = await withExistingTodayOutline(
    ctx,
    docId,
    `today.read:${docId}`,
    async (outline) => {
      const resolver = await createSessionResolver(ctx);
      const read = readTodayOutlineNodes(outline, {
        under: underNodeId,
        depth: options.depth,
        limit: options.limit,
        all: options.all,
      });
      const nodes = read.nodes.map((node) =>
        toOutputNode(node, { workspaceId: ctx.workspace.id, userId, date, docId }, resolver)
      );
      const markdown = renderTodayNodesMarkdown(nodes, {
        withIds: true,
        foldedHint: (node) =>
          node.descendantCount > 0 && options.all !== true && node.depth + 1 >= (options.depth ?? 3)
            ? ` (${node.descendantCount} nested)`
            : '',
      });
      return {
        totalNodes: read.totalNodes,
        returnedNodes: read.returnedNodes,
        truncated: read.truncated,
        nodes,
        markdown,
      };
    }
  );

  if (!result) {
    return {
      workspaceId: ctx.workspace.id,
      userId,
      date,
      timeZone,
      docId,
      link,
      exists: false,
      totalNodes: 0,
      returnedNodes: 0,
      truncated: false,
      nodes: [],
      markdown: '',
      ...(underMoved ? { moved: true as const } : {}),
    };
  }

  return {
    workspaceId: ctx.workspace.id,
    userId,
    date,
    timeZone,
    docId,
    link,
    exists: true,
    ...result,
    ...(underMoved ? { moved: true as const } : {}),
  };
}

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
): Promise<{
  hits: TodaySearchOutputHit[];
  scannedPages: number;
  truncated: boolean;
  timeZone: TodayTimeZone;
}> {
  const { entries, timeZone } = await listTodayPages(ctx, {
    date: options.date,
    member: options.member,
    allMembers: options.allMembers,
    last: !options.date && !options.from && !options.to ? (options.last ?? '30d') : options.last,
    from: options.from,
    to: options.to,
    timeZone: options.timeZone,
  });

  const resolver = await createSessionResolver(ctx);
  const limit = options.limit ?? 50;
  const hits: TodaySearchOutputHit[] = [];
  let truncated = false;

  for (const entry of entries) {
    if (hits.length >= limit) {
      truncated = true;
      break;
    }
    const pageHits = await withExistingTodayOutline(
      ctx,
      entry.docId,
      `today.search:${entry.docId}`,
      (outline) =>
        searchTodayOutlineNodes(outline, {
          query: options.query,
          todo: options.todo,
          formatMention: resolver.formatMention,
          limit: limit - hits.length + 1,
        })
    );
    if (!pageHits) continue;
    for (const hit of pageHits) {
      if (hits.length >= limit) {
        truncated = true;
        break;
      }
      hits.push({
        ...toOutputNode(
          hit as TodaySearchHit,
          {
            workspaceId: ctx.workspace.id,
            userId: entry.userId,
            date: entry.date,
            docId: entry.docId,
          },
          resolver
        ),
        ancestors: hit.ancestors,
      });
    }
  }

  return { hits, scannedPages: entries.length, truncated, timeZone };
}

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
    markdown?: boolean;
    kind?: TodayNodeKind;
    lang?: string;
    timeZone?: string;
  }
): Promise<{
  workspaceId: string;
  userId: string;
  date: TodayDate;
  timeZone: TodayTimeZone;
  docId: TodayDocId;
  createdIds: TodayNodeId[];
  createdLinks: string[];
  sync: TodaySyncState;
  movedRefs?: TodayMovedRef[];
}> {
  const writeCtx = authorizeTodayWrite(ctx);
  await syncMetaIfOnline(writeCtx, `today.add:${writeCtx.workspace.id}:prewrite`);
  const { date: defaultDate, timeZone } = resolveTodayDateInput(input.date, {
    timeZone: input.timeZone,
  });
  let userId = resolveTodayMemberId(input.member, writeCtx.requesterUserId);
  let date = defaultDate;
  let pageLockedByAnchor = false;

  const anchors: Array<TodayFollowedTarget & { ref: string }> = [];
  const resolveOptionalRef = async (raw?: string): Promise<TodayNodeId | undefined> => {
    if (!raw) return undefined;
    const target = await resolveFollowedRef(writeCtx, raw, {
      workspaceId: writeCtx.workspace.id,
      trustedWebOrigins: todayTrustedWebOrigins(writeCtx),
      userId,
      date,
    });
    anchors.push(target);
    if (pageLockedByAnchor && (target.userId !== userId || target.date !== date)) {
      throw new Error(
        `Conflicting Today pages across anchor references (${userId}/${date} vs ${target.userId}/${target.date}).`
      );
    }
    userId = target.userId;
    date = target.date;
    pageLockedByAnchor = true;
    return target.nodeId;
  };

  const under = await resolveOptionalRef(input.under);
  const before = await resolveOptionalRef(input.before);
  const after = await resolveOptionalRef(input.after);

  const tx = await withWritableTodayPage(
    writeCtx,
    { userId, date },
    { allowCreate: true, reason: `today.add:${getTodayDocId(userId, date)}` },
    (outline) => {
      const createdIds = addTodayOutlineNodes(outline, {
        text: input.text,
        workspaceId: writeCtx.workspace.id,
        under,
        top: input.top,
        before,
        after,
        todo: input.todo,
        outline: input.outline,
        markdown: input.markdown,
        kind: input.kind,
        lang: input.lang,
      });
      return { value: createdIds, mutated: createdIds.length > 0 };
    }
  );
  if (!tx) throw new Error(`Failed to open Today page for ${userId} on ${date}.`);

  return {
    workspaceId: writeCtx.workspace.id,
    userId,
    date,
    timeZone,
    docId: tx.docId,
    createdIds: tx.value,
    createdLinks: tx.value.map((id) => buildTodayLink(writeCtx.workspace.id, userId, date, id)),
    sync: tx.sync,
    ...movedRefsOf(writeCtx.workspace.id, anchors),
  };
}

export async function editTodayNode(
  ctx: TodayServiceContext,
  input: {
    ref: string;
    text: string;
    date?: string;
    member?: string;
    expectText?: string;
    allowDropMentions?: boolean;
    markdown?: boolean;
    kind?: TodayNodeKind;
    lang?: string;
    timeZone?: string;
  }
): Promise<{
  node: TodayOutputNode;
  sync: TodaySyncState;
  moved?: true;
}> {
  const writeCtx = authorizeTodayWrite(ctx);
  await syncMetaIfOnline(writeCtx, `today.edit:${writeCtx.workspace.id}:prewrite`);
  const { date: defaultDate } = resolveTodayDateInput(input.date, { timeZone: input.timeZone });
  const target = await followTodayTarget(
    writeCtx,
    resolveTodayTargetRef(input.ref, {
      workspaceId: writeCtx.workspace.id,
      trustedWebOrigins: todayTrustedWebOrigins(writeCtx),
      userId: resolveTodayMemberId(input.member, writeCtx.requesterUserId),
      date: defaultDate,
    })
  );

  const resolver = await createSessionResolver(writeCtx);
  const tx = await withWritableTodayPage(
    writeCtx,
    { userId: target.userId, date: target.date },
    { allowCreate: false, reason: `today.edit:${getTodayDocId(target.userId, target.date)}` },
    (outline, docId) => {
      editTodayOutlineNode(outline, {
        id: target.nodeId,
        text: input.text,
        workspaceId: writeCtx.workspace.id,
        expectText: input.expectText,
        formatMentionForExpect: resolver.formatMention,
        allowDropMentions: input.allowDropMentions,
        markdown: input.markdown,
        kind: input.kind,
        lang: input.lang,
      });
      const [summary] = summarizeTodayOutlineNodes(outline, [target.nodeId]);
      return {
        value: toOutputNode(
          summary!,
          { workspaceId: writeCtx.workspace.id, userId: target.userId, date: target.date, docId },
          resolver
        ),
        mutated: true,
      };
    }
  );
  if (!tx) {
    throw new Error(`Today page not found for ${target.userId} on ${target.date}.`);
  }
  return { node: tx.value, sync: tx.sync, ...movedFlag(target) };
}

type TodayNodeWriteInput = {
  ref: string;
  date?: string;
  member?: string;
  timeZone?: string;
};

/** A resolved target; `moved` when it was reached through another page's redirects. */
type TodayFollowedTarget = TodayTargetRef & { moved: boolean };

/**
 * Follow a node that is no longer on its page through the redirects its old
 * pages hold (contract §2). A node that is absent without a redirect resolves to
 * itself, so the caller reports "not found" as before.
 */
async function followTodayTarget(
  ctx: TodayServiceContext,
  target: TodayTargetRef
): Promise<TodayFollowedTarget> {
  const followed = await followTodayRedirects(
    {
      workspaceId: ctx.workspace.id,
      userId: target.userId,
      date: target.date,
      focus: target.nodeId,
    },
    async (link) => {
      const docId = getTodayDocId(link.userId, link.date);
      const found = await withExistingTodayOutline(
        ctx,
        docId,
        `today.redirect:${docId}`,
        (outline) => ({
          exists: Boolean(outline.getNode(link.focus as TodayNodeId)),
          redirect: outline.redirectOf(link.focus as TodayNodeId),
        })
      );
      if (!found) return { exists: false };
      return {
        exists: found.exists,
        ...(found.redirect !== undefined ? { redirect: found.redirect } : {}),
      };
    }
  );
  const focus = followed?.link.focus;
  if (!followed || !followed.moved || !focus || focus === 'day') {
    return { ...target, moved: false };
  }
  return {
    userId: followed.link.userId,
    date: followed.link.date,
    nodeId: focus as TodayNodeId,
    moved: true,
  };
}

export type TodayMovedRef = { ref: string; link: string };

async function resolveFollowedRef(
  ctx: TodayServiceContext,
  raw: string,
  defaults: Parameters<typeof resolveTodayTargetRef>[1]
): Promise<TodayFollowedTarget & { ref: string }> {
  return { ...(await followTodayTarget(ctx, resolveTodayTargetRef(raw, defaults))), ref: raw };
}

function movedRefsOf(
  workspaceId: string,
  targets: ReadonlyArray<TodayFollowedTarget & { ref: string }>
): { movedRefs?: TodayMovedRef[] } {
  const moved = targets
    .filter((target) => target.moved)
    .map((target) => ({
      ref: target.ref,
      link: buildTodayLink(workspaceId, target.userId, target.date, target.nodeId),
    }));
  return moved.length > 0 ? { movedRefs: moved } : {};
}

async function resolveSingleTarget(
  ctx: TodayServiceContext,
  input: TodayNodeWriteInput
): Promise<TodayFollowedTarget> {
  const { date } = resolveTodayDateInput(input.date, { timeZone: input.timeZone });
  const target = resolveTodayTargetRef(input.ref, {
    workspaceId: ctx.workspace.id,
    trustedWebOrigins: todayTrustedWebOrigins(ctx),
    userId: resolveTodayMemberId(input.member, ctx.requesterUserId),
    date,
  });
  return await followTodayTarget(ctx, target);
}

/** One write to one existing node, returning its output form. */
async function writeTodayNode(
  writeCtx: WritableTodayContext,
  target: TodayTargetRef,
  reason: string,
  write: (outline: TodayOutline) => boolean
): Promise<{ node: TodayOutputNode; sync: TodaySyncState; moved?: true }> {
  const resolver = await createSessionResolver(writeCtx);
  const tx = await withWritableTodayPage(
    writeCtx,
    { userId: target.userId, date: target.date },
    { allowCreate: false, reason: `${reason}:${getTodayDocId(target.userId, target.date)}` },
    (outline, docId) => {
      const mutated = write(outline);
      const [summary] = summarizeTodayOutlineNodes(outline, [target.nodeId]);
      return {
        value: toOutputNode(
          summary!,
          { workspaceId: writeCtx.workspace.id, userId: target.userId, date: target.date, docId },
          resolver
        ),
        mutated,
      };
    }
  );
  if (!tx) throw new Error(`Today page not found for ${target.userId} on ${target.date}.`);
  return { node: tx.value, sync: tx.sync, ...movedFlag(target) };
}

function movedFlag(target: TodayTargetRef & { moved?: boolean }): { moved?: true } {
  return target.moved ? { moved: true } : {};
}

/** Rewrite one cell of a table node (row 0 is the header). */
export async function setTodayTableNodeCell(
  ctx: TodayServiceContext,
  input: TodayNodeWriteInput & { row: number; col: number; text: string }
): Promise<{ node: TodayOutputNode; sync: TodaySyncState; moved?: true }> {
  const writeCtx = authorizeTodayWrite(ctx);
  await syncMetaIfOnline(writeCtx, `today.cell:${writeCtx.workspace.id}:prewrite`);
  const target = await resolveSingleTarget(writeCtx, input);
  return await writeTodayNode(
    writeCtx,
    target,
    'today.cell',
    (outline) =>
      setTodayOutlineTableCell(outline, {
        id: target.nodeId,
        row: input.row,
        col: input.col,
        text: input.text,
      }).changed
  );
}

function requireImageStore(ctx: TodayServiceContext): TodayAssetStore {
  if (!ctx.assets) throw new Error('Today image storage is unavailable in this environment.');
  return ctx.assets;
}

/**
 * Upload an image (local file or http(s) URL) under the §3 size rules and set it
 * on the target node. The node is checked before the upload, so a bad target
 * never leaves an orphan upload behind.
 */
export async function uploadTodayImage(
  ctx: TodayServiceContext,
  input: TodayNodeWriteInput & {
    path?: string;
    url?: string;
    alt?: string;
    displayWidth?: number;
    /** URL fetch policy; tests substitute the resolver and address check. */
    fetchOptions?: TodayImageFetchOptions;
  }
): Promise<{ node: TodayOutputNode; sync: TodaySyncState; moved?: true }> {
  const writeCtx = authorizeTodayWrite(ctx);
  const store = requireImageStore(writeCtx);
  if (Boolean(input.path) === Boolean(input.url)) {
    throw new Error('Pass exactly one of path or url.');
  }
  if (
    input.displayWidth !== undefined &&
    !(Number.isFinite(input.displayWidth) && input.displayWidth > 0)
  ) {
    throw new Error('displayWidth must be a positive number of CSS pixels.');
  }
  await syncMetaIfOnline(writeCtx, `today.image:${writeCtx.workspace.id}:prewrite`);
  const target = await resolveSingleTarget(writeCtx, input);
  const docId = getTodayDocId(target.userId, target.date);
  const exists = await withExistingTodayOutline(
    writeCtx,
    docId,
    `today.image:${docId}:check`,
    (outline) => Boolean(outline.getNode(target.nodeId))
  );
  if (exists === null)
    throw new Error(`Today page not found for ${target.userId} on ${target.date}.`);
  if (!exists) throw new Error(`Node not found: ${target.nodeId}`);

  const source = input.path
    ? await readTodayImageFile(input.path, writeCtx.baseDir)
    : await downloadTodayImageUrl(input.url ?? '', input.fetchOptions);
  const info = checkTodayImageUpload(source);
  const assetId = createTodayAssetId();
  const { encryption } = await putTodayAsset(store, {
    workspaceId: writeCtx.workspace.id,
    assetId,
    bytes: source.bytes,
    mime: info.mime,
  });
  const alt = input.alt?.trim() || source.fileName;
  const image: TodayImageRef = {
    assetId,
    transport: store.transport,
    ...(store.transport === 'local' ? { machineId: store.machineId } : {}),
    mime: info.mime,
    bytes: source.bytes.byteLength,
    width: info.width,
    height: info.height,
    ...(input.displayWidth !== undefined ? { displayWidth: input.displayWidth } : {}),
    ...(alt ? { alt } : {}),
    ...(encryption ? { encryption } : {}),
  };
  return await writeTodayNode(writeCtx, target, 'today.image', (outline) => {
    setTodayOutlineImage(outline, target.nodeId, image);
    return true;
  });
}

/**
 * Change an image's alt text and/or display width in place (same asset, no upload).
 * An empty alt removes it; a `null` width goes back to the natural (auto) width.
 * Width only, aspect locked, as the editors resize: a free height goes with it.
 */
export async function editTodayImage(
  ctx: TodayServiceContext,
  input: TodayNodeWriteInput & { alt?: string; displayWidth?: number | null }
): Promise<{ node: TodayOutputNode; sync: TodaySyncState; moved?: true }> {
  const writeCtx = authorizeTodayWrite(ctx);
  if (input.alt === undefined && input.displayWidth === undefined) {
    throw new Error('Pass alt and/or displayWidth.');
  }
  if (
    input.displayWidth !== undefined &&
    input.displayWidth !== null &&
    !(Number.isFinite(input.displayWidth) && input.displayWidth > 0)
  ) {
    throw new Error('displayWidth must be a positive number of CSS pixels, or null for auto.');
  }
  await syncMetaIfOnline(writeCtx, `today.image:${writeCtx.workspace.id}:prewrite`);
  const target = await resolveSingleTarget(writeCtx, input);
  return await writeTodayNode(writeCtx, target, 'today.image', (outline) => {
    const image = outline.getNode(target.nodeId)?.image;
    if (!image) throw new Error(`Node ${target.nodeId} has no image.`);
    const { alt: _alt, displayWidth: _width, displayHeight: _height, ...rest } = image;
    const alt = input.alt === undefined ? image.alt : input.alt.trim() || undefined;
    const size =
      input.displayWidth === undefined
        ? {
            ...(image.displayWidth !== undefined ? { displayWidth: image.displayWidth } : {}),
            ...(image.displayHeight !== undefined ? { displayHeight: image.displayHeight } : {}),
          }
        : input.displayWidth === null
          ? {}
          : { displayWidth: input.displayWidth };
    return setTodayOutlineImage(outline, target.nodeId, {
      ...rest,
      ...size,
      ...(alt ? { alt } : {}),
    }).changed;
  });
}

/** Remove a node's image; the stored asset is kept (undo and history may restore it). */
export async function removeTodayImage(
  ctx: TodayServiceContext,
  input: TodayNodeWriteInput
): Promise<{ node: TodayOutputNode; removed: boolean; sync: TodaySyncState; moved?: true }> {
  const writeCtx = authorizeTodayWrite(ctx);
  await syncMetaIfOnline(writeCtx, `today.image:${writeCtx.workspace.id}:prewrite`);
  const target = await resolveSingleTarget(writeCtx, input);
  let removed = false;
  const result = await writeTodayNode(writeCtx, target, 'today.image', (outline) => {
    removed = setTodayOutlineImage(outline, target.nodeId, undefined).changed;
    return removed;
  });
  return { ...result, removed };
}

/** Download a node's original image to `out` (or a cache file) and return where it is. */
export async function getTodayImage(
  ctx: TodayServiceContext,
  input: TodayNodeWriteInput & { out?: string }
): Promise<{
  link: string;
  path: string;
  image: TodayOutputImage;
  bytes: number;
  data: Uint8Array;
  moved?: true;
}> {
  const store = requireImageStore(ctx);
  await syncMetaIfOnline(ctx, `today.image:${ctx.workspace.id}`);
  const target = await resolveSingleTarget(ctx, input);
  const docId = getTodayDocId(target.userId, target.date);
  const page = await withExistingTodayOutline(ctx, docId, `today.image:${docId}`, (outline) => {
    const node = outline.getNode(target.nodeId);
    if (!node) throw new Error(`Node not found: ${target.nodeId}`);
    return { image: node.image };
  });
  if (page === null)
    throw new Error(`Today page not found for ${target.userId} on ${target.date}.`);
  const found = page.image;
  if (!found) {
    throw new Error(`Node ${target.nodeId} on ${target.userId}/${target.date} has no image.`);
  }
  const out = input.out
    ? ctx.baseDir
      ? path.resolve(ctx.baseDir, input.out)
      : path.resolve(input.out)
    : undefined;
  const fetched = await fetchTodayAsset(store, {
    workspaceId: ctx.workspace.id,
    image: found,
    ...(out ? { out } : {}),
  });
  return {
    link: buildTodayLink(ctx.workspace.id, target.userId, target.date, target.nodeId),
    path: fetched.path,
    image: toOutputImage(found),
    bytes: fetched.bytes.byteLength,
    data: fetched.bytes,
    ...movedFlag(target),
  };
}

export async function updateTodayTodos(
  ctx: TodayServiceContext,
  input: {
    refs: readonly string[];
    mode: TodayCliTodoMode;
    date?: string;
    member?: string;
    timeZone?: string;
  }
): Promise<{
  updated: TodayOutputNode[];
  sync: TodaySyncState;
  movedRefs?: TodayMovedRef[];
}> {
  const writeCtx = authorizeTodayWrite(ctx);
  if (input.refs.length === 0) throw new Error('At least one node reference is required.');
  await syncMetaIfOnline(writeCtx, `today.todo:${writeCtx.workspace.id}:prewrite`);
  const { date: defaultDate } = resolveTodayDateInput(input.date, { timeZone: input.timeZone });
  const { grouped, targets } = await groupTodayTargetsByPage(writeCtx, input.refs, {
    workspaceId: writeCtx.workspace.id,
    trustedWebOrigins: todayTrustedWebOrigins(writeCtx),
    userId: resolveTodayMemberId(input.member, writeCtx.requesterUserId),
    date: defaultDate,
  });

  if (grouped.size > 1) {
    for (const [docId, group] of grouped) {
      const check = await withExistingTodayOutline(
        writeCtx,
        docId,
        `today.todo:${docId}:validate`,
        (outline) => ({
          missingId: group.nodeIds.find((id) => !outline.getNode(id)),
        })
      );
      if (!check) {
        throw new Error(`Today page not found for ${group.userId} on ${group.date}.`);
      }
      if (check.missingId) {
        throw new Error(`Node not found: ${check.missingId}`);
      }
    }
  }

  const resolver = await createSessionResolver(writeCtx);
  const updated: TodayOutputNode[] = [];
  let aggregateSync: TodaySyncState = writeCtx.offline ? 'offline' : 'synced';

  for (const [docId, group] of grouped) {
    const tx = await withWritableTodayPage(
      writeCtx,
      { userId: group.userId, date: group.date },
      { allowCreate: false, reason: `today.todo:${docId}` },
      (outline) => {
        const nodes = updateTodayOutlineTodos(outline, group.nodeIds, input.mode);
        const summaries = summarizeTodayOutlineNodes(
          outline,
          nodes.map((node) => node.id)
        );
        return {
          value: summaries.map((summary) =>
            toOutputNode(
              summary,
              { workspaceId: writeCtx.workspace.id, userId: group.userId, date: group.date, docId },
              resolver
            )
          ),
          mutated: true,
        };
      }
    );
    if (!tx) {
      throw new Error(`Today page not found for ${group.userId} on ${group.date}.`);
    }
    aggregateSync = mergeSyncStates(aggregateSync, tx.sync);
    updated.push(...tx.value);
  }

  return { updated, sync: aggregateSync, ...movedRefsOf(writeCtx.workspace.id, targets) };
}

/**
 * Move one or more nodes within the same Today page (Decision 4A).
 * Rejects cross-day or cross-member moves explicitly in v1.
 */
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
  movedLinks: string[];
  sync: TodaySyncState;
  movedRefs?: TodayMovedRef[];
}> {
  const writeCtx = authorizeTodayWrite(ctx);
  if (input.refs.length === 0) throw new Error('At least one node reference is required.');
  if (!input.under && !input.before && !input.after) {
    throw new Error(
      'Specify a move destination: --under <ref|root>, --before <ref>, or --after <ref>.'
    );
  }
  await syncMetaIfOnline(writeCtx, `today.move:${writeCtx.workspace.id}:prewrite`);
  const { date: defaultDate } = resolveTodayDateInput(input.date, { timeZone: input.timeZone });
  const defaults = {
    workspaceId: writeCtx.workspace.id,
    trustedWebOrigins: todayTrustedWebOrigins(writeCtx),
    userId: resolveTodayMemberId(input.member, writeCtx.requesterUserId),
    date: defaultDate,
  };

  const targets: Array<TodayFollowedTarget & { ref: string }> = [];
  for (const raw of input.refs) targets.push(await resolveFollowedRef(writeCtx, raw, defaults));
  const pageUser = targets[0]!.userId;
  const pageDate = targets[0]!.date;
  for (const target of targets) {
    if (target.userId !== pageUser || target.date !== pageDate) {
      throw new Error(
        'Cross-day or cross-member Today move is not supported in v1. Move nodes within the same Today page.'
      );
    }
  }

  const pageDefaults = {
    workspaceId: writeCtx.workspace.id,
    trustedWebOrigins: todayTrustedWebOrigins(writeCtx),
    userId: pageUser,
    date: pageDate,
  };
  const anchors: Array<TodayFollowedTarget & { ref: string }> = [];
  const resolveSamePageAnchor = async (raw?: string): Promise<TodayNodeId | 'root' | undefined> => {
    if (!raw) return undefined;
    if (raw.trim() === 'root') return 'root';
    const anchor = await resolveFollowedRef(writeCtx, raw, pageDefaults);
    anchors.push(anchor);
    if (anchor.userId !== pageUser || anchor.date !== pageDate) {
      throw new Error(
        'Cross-day or cross-member Today move is not supported in v1. Move nodes within the same Today page.'
      );
    }
    return anchor.nodeId;
  };

  const under = await resolveSamePageAnchor(input.under);
  const before = await resolveSamePageAnchor(input.before);
  const after = await resolveSamePageAnchor(input.after);
  if (before === 'root' || after === 'root') {
    throw new Error('--before and --after require a concrete node reference, not "root".');
  }

  const tx = await withWritableTodayPage(
    writeCtx,
    { userId: pageUser, date: pageDate },
    { allowCreate: false, reason: `today.move:${getTodayDocId(pageUser, pageDate)}` },
    (outline) => {
      const moved = moveTodayOutlineNodesWithinPage(
        outline,
        targets.map((target) => target.nodeId),
        { under, before, after }
      );
      return { value: moved, mutated: moved.length > 0 };
    }
  );
  if (!tx) {
    throw new Error(`Today page not found for ${pageUser} on ${pageDate}.`);
  }

  return {
    movedLinks: tx.value.map((id) => buildTodayLink(writeCtx.workspace.id, pageUser, pageDate, id)),
    sync: tx.sync,
    ...movedRefsOf(writeCtx.workspace.id, [...targets, ...anchors]),
  };
}

export async function removeTodayNodes(
  ctx: TodayServiceContext,
  input: {
    refs: readonly string[];
    recursive?: boolean;
    date?: string;
    member?: string;
    timeZone?: string;
  }
): Promise<{
  removedLinks: string[];
  alreadyMissing: string[];
  sync: TodaySyncState;
  movedRefs?: TodayMovedRef[];
}> {
  const writeCtx = authorizeTodayWrite(ctx);
  if (input.refs.length === 0) throw new Error('At least one node reference is required.');
  await syncMetaIfOnline(writeCtx, `today.rm:${writeCtx.workspace.id}:prewrite`);
  const { date: defaultDate } = resolveTodayDateInput(input.date, { timeZone: input.timeZone });
  const { grouped, targets } = await groupTodayTargetsByPage(writeCtx, input.refs, {
    workspaceId: writeCtx.workspace.id,
    trustedWebOrigins: todayTrustedWebOrigins(writeCtx),
    userId: resolveTodayMemberId(input.member, writeCtx.requesterUserId),
    date: defaultDate,
  });

  const removedLinks: string[] = [];
  const alreadyMissing: string[] = [];
  let aggregateSync: TodaySyncState = writeCtx.offline ? 'offline' : 'synced';

  for (const [docId, group] of grouped) {
    const tx = await withWritableTodayPage(
      writeCtx,
      { userId: group.userId, date: group.date },
      { allowCreate: false, reason: `today.rm:${docId}` },
      (outline) => {
        const result = removeTodayOutlineNodes(outline, group.nodeIds, {
          recursive: input.recursive,
        });
        return { value: result, mutated: result.removed.length > 0 };
      }
    );
    if (!tx) {
      for (const id of group.nodeIds) {
        alreadyMissing.push(buildTodayLink(writeCtx.workspace.id, group.userId, group.date, id));
      }
      continue;
    }
    aggregateSync = mergeSyncStates(aggregateSync, tx.sync);
    for (const id of tx.value.removed) {
      removedLinks.push(buildTodayLink(writeCtx.workspace.id, group.userId, group.date, id));
    }
    for (const id of tx.value.alreadyMissing) {
      alreadyMissing.push(buildTodayLink(writeCtx.workspace.id, group.userId, group.date, id));
    }
  }

  return {
    removedLinks,
    alreadyMissing,
    sync: aggregateSync,
    ...movedRefsOf(writeCtx.workspace.id, targets),
  };
}

export type ExportedTodayPage = {
  workspaceId: string;
  userId: string;
  date: TodayDate;
  docId: TodayDocId;
  link: string;
  markdown: string;
  nodes: TodayOutputNode[];
};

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
): Promise<{ pages: ExportedTodayPage[]; timeZone: TodayTimeZone }> {
  const { entries, timeZone } = await listTodayPages(ctx, {
    date: options.date,
    member: options.member,
    allMembers: options.allMembers,
    last: options.last,
    from: options.from,
    to: options.to,
    timeZone: options.timeZone,
  });

  const resolver = await createSessionResolver(ctx);
  const pages: ExportedTodayPage[] = [];

  for (const entry of entries) {
    const page = await withExistingTodayOutline(
      ctx,
      entry.docId,
      `today.export:${entry.docId}`,
      (outline) => {
        if (outline.getSnapshot().isEmpty) return null;
        const all = readTodayOutlineNodes(outline, { all: true });
        const nodes = all.nodes.map((node) =>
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
        );
        const frontmatter = [
          '---',
          `date: ${entry.date}`,
          `workspace_id: ${ctx.workspace.id}`,
          `user_id: ${entry.userId}`,
          '---',
        ].join('\n');
        return {
          workspaceId: ctx.workspace.id,
          userId: entry.userId,
          date: entry.date,
          docId: entry.docId,
          link: entry.link,
          markdown: `${frontmatter}\n\n${renderTodayNodesMarkdown(nodes)}\n`,
          nodes,
        };
      }
    );
    if (page) pages.push(page);
  }

  return { pages, timeZone };
}

export function serializeTodayExportPage(page: ExportedTodayPage, format: 'md' | 'json'): string {
  if (format === 'json') {
    return `${JSON.stringify(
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
    )}\n`;
  }
  return page.markdown;
}

/** Write a single exported file; E2EE writes publish atomically via an exclusive 0600 temp file. */
export async function writeTodayExportFile(args: {
  filePath: string;
  content: string;
  encrypted?: boolean;
}): Promise<void> {
  const dir = path.dirname(args.filePath);
  const dirMode = args.encrypted ? 0o700 : 0o755;
  await fs.mkdir(dir, { recursive: true, mode: dirMode });
  if (args.encrypted && process.platform !== 'win32') {
    const temporary = path.join(dir, `.${path.basename(args.filePath)}.${randomUUID()}.tmp`);
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(args.content, 'utf8');
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
      throw error;
    }
    await handle.close();
    try {
      await fs.rename(temporary, args.filePath);
    } catch (error) {
      await fs.unlink(temporary).catch(() => {});
      throw error;
    }
    return;
  }
  const fileMode = args.encrypted ? 0o600 : 0o644;
  await fs.writeFile(args.filePath, args.content, { encoding: 'utf8', mode: fileMode });
}

export async function writeTodayExportToDirectory(args: {
  pages: readonly ExportedTodayPage[];
  workspaceId: string;
  outputDir: string;
  format: 'md' | 'json';
  encrypted?: boolean;
}): Promise<{ pageCount: number; files: string[] }> {
  const resolvedOutputDir = path.resolve(args.outputDir);
  const dirMode = args.encrypted ? 0o700 : 0o755;
  await fs.mkdir(resolvedOutputDir, { recursive: true, mode: dirMode });
  if (args.encrypted && process.platform !== 'win32') {
    await fs.chmod(resolvedOutputDir, 0o700);
  }

  const distinctUsers = new Set(args.pages.map((page) => page.userId));
  const multiMember = distinctUsers.size > 1;
  const files: string[] = [];

  for (const page of args.pages) {
    const ext = args.format === 'json' ? 'json' : 'md';
    const relativePath = multiMember
      ? path.join(encodeSafeExportSegment(page.userId), `${page.date}.${ext}`)
      : `${page.date}.${ext}`;
    const fullPath = path.resolve(resolvedOutputDir, relativePath);
    const relativeToRoot = path.relative(resolvedOutputDir, fullPath);
    if (!relativeToRoot || relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
      throw new Error(`Refusing to write Today export outside output directory: ${relativePath}`);
    }
    await writeTodayExportFile({
      filePath: fullPath,
      content: serializeTodayExportPage(page, args.format),
      encrypted: args.encrypted,
    });
    files.push(relativePath);
  }

  await writeTodayExportFile({
    filePath: path.join(resolvedOutputDir, 'manifest.json'),
    content: `${JSON.stringify(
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
    encrypted: args.encrypted,
  });

  return { pageCount: args.pages.length, files };
}
