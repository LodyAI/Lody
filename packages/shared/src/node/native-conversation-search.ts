import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  RepoRpcError,
  type RepoClient,
  type TextIndexDefinition,
  type TextIndexGroup,
  type TextIndexHit,
  type TextIndexOrder,
  type TextIndexStatus,
} from '@loro-dev/loro-repo-client';
import type { SessionId } from '../ids';
import { getSessionRoomId, SESSION_DOC_PREFIX } from '../loro-streams-routing';
import {
  isNativeSessionDocId,
  type ConversationSearchGroup,
  type ConversationSearchHit,
  type ConversationSearchResult,
  type ConversationSearchSource,
  type ConversationSearchStatus,
} from '../native-workspace-meta-ipc';

/** Local full-text index name for conversation content search (specs/conversation-search.md). */
export const CONVERSATION_SEARCH_INDEX_NAME = 'conversation-search';

/**
 * Extracts user messages, assistant reply text, and plans from `session-*` LoroDoc rooms.
 * Reasoning (`thought`) and tool calls (`tool_call`, `subagent_task`) are excluded (C1).
 * Weights prioritize user messages above plans and plans above assistant replies.
 */
export const CONVERSATION_SEARCH_INDEX_DEFINITION: TextIndexDefinition = {
  index: CONVERSATION_SEARCH_INDEX_NAME,
  version: 1,
  tokenizer: 'lody_v1',
  rooms: {
    kind: 'loro_doc',
    idPrefix: SESSION_DOC_PREFIX,
  },
  entries: [
    {
      list: ['history'],
      key: ['id'],
      time: { path: ['timestamp'], format: 'iso8601' },
      fields: [
        {
          path: ['items', '*', 'text'],
          where: [
            { path: ['role'], in: ['user'] },
            { path: ['items', '*', 'type'], in: ['text'] },
          ],
          tag: 'user',
        },
        {
          path: ['items', '*', 'text'],
          where: [
            { path: ['role'], in: ['assistant'] },
            { path: ['items', '*', 'type'], in: ['text'] },
          ],
          tag: 'assistant',
        },
        {
          path: ['items', '*', 'markdown'],
          where: [{ path: ['items', '*', 'type'], in: ['proposed_plan'] }],
          tag: 'plan',
        },
        {
          path: ['items', '*', 'entries', '*', 'content'],
          where: [{ path: ['items', '*', 'type'], in: ['plan'] }],
          tag: 'plan',
        },
        {
          path: ['plan', '*', 'content'],
          tag: 'plan',
        },
      ],
      tagWeights: {
        user: 2.0,
        plan: 1.4,
        assistant: 1.0,
      },
    },
  ],
};

const SETTING_FILE = 'conversation-search-setting.json';
const PENDING_DROPS_DIR = 'pending-text-index-drops';
const INDEXED_WORKSPACES_DIR = 'text-index-workspaces';

const encodeWorkspaceHex = (workspaceId: string) => Buffer.from(workspaceId).toString('hex');
const decodeWorkspaceHex = (hex: string) => Buffer.from(hex, 'hex').toString();

const settingPath = (dataDir: string) => join(dataDir, SETTING_FILE);
const pendingDropPath = (dataDir: string, workspaceId: string) =>
  join(dataDir, PENDING_DROPS_DIR, `${encodeWorkspaceHex(workspaceId)}.json`);
const indexedWorkspacePath = (dataDir: string, workspaceId: string) =>
  join(dataDir, INDEXED_WORKSPACES_DIR, `${encodeWorkspaceHex(workspaceId)}.json`);

/**
 * Device-local preference for conversation content search.
 * Enabled by default when the native engine is active; turning it off deletes the local index.
 */
export function readConversationSearchEnabled(dataDir: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(settingPath(dataDir), 'utf8')) as {
      enabled?: unknown;
    };
    return typeof parsed?.enabled === 'boolean' ? parsed.enabled : true;
  } catch {
    return true;
  }
}

export function writeConversationSearchEnabled(dataDir: string, enabled: boolean): boolean {
  const file = settingPath(dataDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ enabled }), { mode: 0o600 });
  renameSync(temp, file);
  return enabled;
}

async function atomicWriteJson(file: string, payload: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.pending`;
  const handle = await open(temp, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify(payload));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
}

async function unlinkIfPresent(file: string): Promise<void> {
  await unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

export interface PendingConversationSearchDrop {
  read(): Promise<boolean>;
  write(): Promise<void>;
  clear(): Promise<void>;
}

/**
 * Durable pending-drop marker for one workspace's local text index.
 * Written before contacting the engine so crashes or offline hosts resume deletion on next start.
 */
export function conversationSearchPendingDropMarker(
  dataDir: string,
  workspaceId: string
): PendingConversationSearchDrop {
  const file = pendingDropPath(dataDir, workspaceId);
  return {
    read: () =>
      readFile(file).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        }
      ),
    write: () => atomicWriteJson(file, { workspaceId, index: CONVERSATION_SEARCH_INDEX_NAME }),
    clear: () => unlinkIfPresent(file),
  };
}

export async function recordConversationSearchWorkspace(
  dataDir: string,
  workspaceId: string
): Promise<void> {
  await atomicWriteJson(indexedWorkspacePath(dataDir, workspaceId), { workspaceId });
}

export async function listConversationSearchWorkspaces(dataDir: string): Promise<string[]> {
  const names = await readdir(join(dataDir, INDEXED_WORKSPACES_DIR)).catch(() => [] as string[]);
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => decodeWorkspaceHex(name.slice(0, -'.json'.length)))
    .filter(Boolean);
}

const definedNamespaces = new WeakMap<RepoClient, Set<string>>();

function markDefined(client: RepoClient, workspaceId: string) {
  let set = definedNamespaces.get(client);
  if (!set) definedNamespaces.set(client, (set = new Set()));
  set.add(workspaceId);
}

function unmarkDefined(client: RepoClient, workspaceId: string) {
  definedNamespaces.get(client)?.delete(workspaceId);
}

export function clearConversationSearchDefinedCache(client: RepoClient, workspaceId?: string) {
  if (workspaceId === undefined) definedNamespaces.delete(client);
  else definedNamespaces.get(client)?.delete(workspaceId);
}

/**
 * Ensures the conversation search index is defined on `client` for `workspaceId`.
 * Returns `false` if conversation search is disabled on this device.
 */
export async function ensureConversationSearchIndex(
  client: RepoClient,
  dataDir: string,
  workspaceId: string
): Promise<boolean> {
  if (!readConversationSearchEnabled(dataDir)) return false;
  const pending = conversationSearchPendingDropMarker(dataDir, workspaceId);
  if (await pending.read()) {
    await executeConversationSearchDrop(client, dataDir, workspaceId);
  }
  if (definedNamespaces.get(client)?.has(workspaceId)) return true;
  await recordConversationSearchWorkspace(dataDir, workspaceId);
  await client.textIndexDefine(workspaceId, CONVERSATION_SEARCH_INDEX_DEFINITION);
  markDefined(client, workspaceId);
  return true;
}

async function executeConversationSearchDrop(
  client: RepoClient,
  dataDir: string,
  workspaceId: string
): Promise<void> {
  unmarkDefined(client, workspaceId);
  try {
    await client.textIndexDrop(workspaceId, CONVERSATION_SEARCH_INDEX_NAME);
  } catch (error) {
    if (!(error instanceof RepoRpcError && error.code === 'not_found')) throw error;
  }
  await unlinkIfPresent(indexedWorkspacePath(dataDir, workspaceId));
  await conversationSearchPendingDropMarker(dataDir, workspaceId).clear();
}

/**
 * Persists a pending-drop marker first, then drops the workspace's local text index.
 * If the host is temporarily unreachable, retries on reconnect and on the next startup sweep.
 */
export async function dropConversationSearchIndex(
  client: RepoClient,
  dataDir: string,
  workspaceId: string
): Promise<void> {
  const marker = conversationSearchPendingDropMarker(dataDir, workspaceId);
  await marker.write();
  try {
    await executeConversationSearchDrop(client, dataDir, workspaceId);
  } catch (error) {
    let finishing = false;
    const off = client.onConnectionStateChange((state) => {
      if (state !== 'connected' || finishing) return;
      finishing = true;
      executeConversationSearchDrop(client, dataDir, workspaceId).then(off, () => {
        finishing = false;
      });
    });
    throw error;
  }
}

/**
 * Persists a durable pending-drop marker for `workspaceId` immediately and attempts
 * to drop it if an engine connection can be established. Safe when the host is down.
 */
export async function scheduleConversationSearchDrop(
  dataDir: string,
  workspaceId: string,
  connect?: () => Promise<{ client: RepoClient }>
): Promise<void> {
  await conversationSearchPendingDropMarker(dataDir, workspaceId).write();
  if (!connect || !existsSync(dataDir)) return;
  try {
    const { client } = await connect();
    await executeConversationSearchDrop(client, dataDir, workspaceId);
  } catch {
    // Marker remains on disk for finishPendingConversationSearchDrops on next connection.
  }
}

/**
 * Persists pending-drop markers for every indexed workspace in `dataDir` (plus any
 * explicitly provided `workspaceIds`), then drops them. Used on sign-out and when
 * the user disables conversation search.
 */
export async function dropAllConversationSearchIndices(
  dataDir: string,
  options?: {
    workspaceIds?: readonly string[];
    connect?: () => Promise<{ client: RepoClient }>;
  }
): Promise<void> {
  const tracked = await listConversationSearchWorkspaces(dataDir);
  const allIds = [...new Set([...tracked, ...(options?.workspaceIds ?? [])])];
  for (const workspaceId of allIds) {
    await conversationSearchPendingDropMarker(dataDir, workspaceId).write();
  }
  if (!options?.connect || allIds.length === 0 || !existsSync(dataDir)) return;
  try {
    const { client } = await options.connect();
    await finishPendingConversationSearchDrops(client, dataDir);
  } catch {
    // Markers remain on disk for finishPendingConversationSearchDrops on next connection.
  }
}

/**
 * Sweeps every durable pending-drop marker in `dataDir`. Called once per connection
 * so deletions interrupted by a crash or offline host finish before any query runs.
 */
export async function finishPendingConversationSearchDrops(
  client: RepoClient,
  dataDir: string
): Promise<void> {
  const names = await readdir(join(dataDir, PENDING_DROPS_DIR)).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const workspaceId = decodeWorkspaceHex(name.slice(0, -'.json'.length));
    if (!workspaceId) continue;
    await executeConversationSearchDrop(client, dataDir, workspaceId).catch(() => {});
  }
}

function toConversationSearchSource(tag: string | undefined): ConversationSearchSource {
  if (tag === 'user' || tag === 'plan' || tag === 'assistant') return tag;
  return 'assistant';
}

function projectHit(hit: TextIndexHit): ConversationSearchHit {
  return {
    messageId: hit.entryKey,
    source: toConversationSearchSource(hit.tag),
    time: hit.time,
    score: hit.score,
    ...(hit.snippet
      ? {
          snippet: {
            text: hit.snippet.text,
            highlights: hit.snippet.highlights,
          },
        }
      : {}),
  };
}

/**
 * Projects engine groups to renderer-safe groups carrying only `sessionId` and `messageId`,
 * never engine room ids, and re-verifies every hit against `allowedSessionIds`.
 */
export function projectConversationSearchGroups(
  groups: readonly TextIndexGroup[],
  allowedSessionIds: ReadonlySet<string>
): ConversationSearchGroup[] {
  const projected: ConversationSearchGroup[] = [];
  for (const group of groups) {
    if (group.room.kind !== 'loro_doc' || !isNativeSessionDocId(group.room.id)) continue;
    const sessionId = group.room.id.slice(SESSION_DOC_PREFIX.length);
    if (!allowedSessionIds.has(sessionId)) continue;
    projected.push({
      sessionId,
      latestHitTime: group.latestHitTime,
      hitCount: group.hitCount,
      hitCountCapped: group.hitCountCapped,
      hits: group.hits.map(projectHit),
    });
  }
  return projected;
}

export function projectConversationSearchStatus(
  raw: TextIndexStatus | null,
  options: { enabled: boolean; totalReadableSessions: number }
): ConversationSearchStatus {
  const totalReadable = Math.max(0, options.totalReadableSessions);
  if (!options.enabled || !raw) {
    return {
      enabled: options.enabled,
      indexedSessions: 0,
      totalLocalSessions: 0,
      totalReadableSessions: totalReadable,
      unsyncedSessions: totalReadable,
      pendingSessions: 0,
      coveredSince: null,
      building: false,
    };
  }
  const totalLocalSessions = Math.min(raw.totalRooms, totalReadable);
  const indexedSessions = Math.min(raw.indexedRooms, totalLocalSessions);
  const unsyncedSessions = Math.max(0, totalReadable - totalLocalSessions);
  return {
    enabled: true,
    indexedSessions,
    totalLocalSessions,
    totalReadableSessions: totalReadable,
    unsyncedSessions,
    pendingSessions: raw.pendingRooms,
    coveredSince: raw.coveredSince,
    building: raw.building,
  };
}

export interface ConversationSearchQueryInput {
  readonly query: string;
  readonly queryId?: string;
  readonly order?: TextIndexOrder;
  readonly typing?: boolean;
  readonly limit?: number;
  readonly cursor?: string;
  readonly snippetsPerSession?: number;
}

export async function readConversationSearchStatus(
  client: RepoClient,
  dataDir: string,
  workspaceId: string,
  totalReadableSessions: number
): Promise<ConversationSearchStatus> {
  if (!readConversationSearchEnabled(dataDir)) {
    return projectConversationSearchStatus(null, { enabled: false, totalReadableSessions });
  }
  await ensureConversationSearchIndex(client, dataDir, workspaceId);
  const raw = await client.textIndexStatus(workspaceId, CONVERSATION_SEARCH_INDEX_NAME);
  return projectConversationSearchStatus(raw, { enabled: true, totalReadableSessions });
}

export async function queryConversationSearch(
  client: RepoClient,
  dataDir: string,
  workspaceId: string,
  allowedSessionIds: ReadonlySet<string>,
  input: ConversationSearchQueryInput
): Promise<ConversationSearchResult> {
  const totalReadableSessions = allowedSessionIds.size;
  if (!readConversationSearchEnabled(dataDir)) {
    return {
      groups: [],
      status: projectConversationSearchStatus(null, { enabled: false, totalReadableSessions }),
    };
  }
  await ensureConversationSearchIndex(client, dataDir, workspaceId);
  const trimmed = input.query.trim();
  if (!trimmed || allowedSessionIds.size === 0) {
    const raw = await client.textIndexStatus(workspaceId, CONVERSATION_SEARCH_INDEX_NAME);
    return {
      groups: [],
      status: projectConversationSearchStatus(raw, { enabled: true, totalReadableSessions }),
    };
  }
  const rooms = [...allowedSessionIds].map((id) => getSessionRoomId(id as SessionId));
  try {
    const result = await client.textIndexQuery(workspaceId, {
      index: CONVERSATION_SEARCH_INDEX_NAME,
      query: trimmed,
      ...(input.queryId ? { queryId: input.queryId } : {}),
      ...(input.typing !== undefined ? { typing: input.typing } : {}),
      rooms,
      order: input.order ?? 'recent',
      groupBy: 'room',
      limit: input.limit ?? 30,
      ...(input.cursor ? { cursor: input.cursor } : {}),
      snippet: {
        maxChars: 160,
        perGroup: input.snippetsPerSession ?? 2,
      },
    });
    return {
      groups: projectConversationSearchGroups(result.groups, allowedSessionIds),
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      status: projectConversationSearchStatus(result.status, {
        enabled: true,
        totalReadableSessions,
      }),
    };
  } catch (error) {
    if (error instanceof RepoRpcError && error.code === 'cancelled') {
      const raw = await client
        .textIndexStatus(workspaceId, CONVERSATION_SEARCH_INDEX_NAME)
        .catch(() => null);
      return {
        groups: [],
        cancelled: true,
        status: projectConversationSearchStatus(raw, { enabled: true, totalReadableSessions }),
      };
    }
    throw error;
  }
}

export async function cancelConversationSearchQuery(
  client: RepoClient,
  workspaceId: string,
  queryId: string
): Promise<void> {
  await client.textIndexCancel(queryId, workspaceId).catch(() => {});
}
