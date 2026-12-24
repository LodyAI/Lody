import { randomUUID } from 'node:crypto';
import {
  SESSION_IMAGE_ALLOWED_MIME_TYPES,
  SESSION_IMAGE_MAX_COUNT,
  SessionStatusFactory,
  createSessionBotMarker,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  type BotId,
  type BotProactiveCardSpec,
  type BotWorkItemDoc,
  type MachineId,
  type SessionFilePayload,
  type SessionId,
  type SessionImagePayload,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { SessionImagePayloadSchema } from '@lody/shared/message-schemas';
import {
  isBotRuntimeAgentAllowed,
  resolveSessionBotIdFromRepo,
  upsertBotWorkItemInRepo,
} from '@/bot/bot-catalog';
import { listAliveSessionMetas } from '@/lib/command-runtime';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import type { OrchestrationConnection } from '@/orchestration/platform/database';
import { createSessionBackend } from '@/session/session-backend';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import type {
  BotOutboundImageRef,
  ConnectorAuthKind,
  ConnectorCredentialProvider,
  ConnectorHostContext,
  ConnectorWorkspaceHints,
  ResolvedConnectorCredential,
} from './types';

const OUTBOUND_IMAGE_FILE_MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_MIME_SET = new Set<string>(SESSION_IMAGE_ALLOWED_MIME_TYPES);

export function isDeliverableImageFile(file: SessionFilePayload): boolean {
  return (
    ALLOWED_IMAGE_MIME_SET.has(file.mimeType.trim().toLowerCase()) &&
    file.sizeBytes > 0 &&
    file.sizeBytes <= OUTBOUND_IMAGE_FILE_MAX_BYTES
  );
}

export function collectBotMessageOutboundImages(args: {
  readonly images?: readonly SessionImagePayload[];
  readonly files?: readonly SessionFilePayload[];
}): BotOutboundImageRef[] {
  const result: BotOutboundImageRef[] = [];
  const seen = new Set<string>();
  for (const image of args.images ?? []) {
    if (result.length >= SESSION_IMAGE_MAX_COUNT) break;
    const key = `image:${image.imageId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ kind: 'image', payload: image });
  }
  for (const file of args.files ?? []) {
    if (result.length >= SESSION_IMAGE_MAX_COUNT) break;
    if (!isDeliverableImageFile(file)) continue;
    const key = `file:${file.fileId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ kind: 'file', payload: file });
  }
  return result;
}

function parseSessionImageRecord(raw: unknown): SessionImagePayload | null {
  const parsed = SessionImagePayloadSchema.safeParse(raw);
  return parsed.success ? (parsed.data as SessionImagePayload) : null;
}

function parseSessionFileImageRecord(raw: unknown): SessionFilePayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    rec.type !== 'file' ||
    typeof rec.fileId !== 'string' ||
    !rec.fileId.trim() ||
    typeof rec.fileName !== 'string' ||
    !rec.fileName.trim() ||
    typeof rec.mimeType !== 'string' ||
    typeof rec.sizeBytes !== 'number'
  ) {
    return null;
  }
  const candidate = rec as unknown as SessionFilePayload;
  return isDeliverableImageFile(candidate) ? candidate : null;
}

export type LifecycleState = 'idle' | 'running' | 'disposing' | 'disposed';

export class LifecycleController {
  private current: LifecycleState = 'idle';
  private readonly inflight = new Set<Promise<unknown>>();
  private disposePromise: Promise<void> | null = null;

  get isRunning(): boolean {
    return this.current === 'running';
  }

  get isDisposingOrDisposed(): boolean {
    return this.current === 'disposing' || this.current === 'disposed';
  }

  tryStart(): boolean {
    if (this.current !== 'idle') return false;
    this.current = 'running';
    return true;
  }

  track<T>(promise: Promise<T>): Promise<T> {
    const tracked = promise.then(
      () => undefined,
      () => undefined
    );
    this.inflight.add(tracked);
    void tracked.finally(() => {
      this.inflight.delete(tracked);
    });
    return promise;
  }

  async drainInflight(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  dispose(cleanup: () => Promise<void>): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.current = 'disposing';
    this.disposePromise = (async () => {
      try {
        await cleanup();
      } finally {
        this.current = 'disposed';
      }
    })();
    return this.disposePromise;
  }
}

export function withKeyedLock<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  task: () => Promise<T>
): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  locks.set(key, tail);
  void tail.finally(() => {
    if (locks.get(key) === tail) {
      locks.delete(key);
    }
  });
  return next;
}

export interface BotTurnOutcomeInput {
  readonly sessionId: SessionId;
  readonly turnId: string;
  readonly assistantTurnId?: string;
  readonly originTurnIds?: readonly string[];
  readonly outcomeKind: 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  readonly errorMessage?: string;
}

export interface ExtractedBotMessage {
  readonly id: string;
  readonly body: string;
  readonly card?: BotProactiveCardSpec;
  readonly images?: readonly BotOutboundImageRef[];
}

export interface ExtractedAssistantReply {
  readonly body: string;
  readonly card?: BotProactiveCardSpec;
  /** Outbound images attached to `bot_message` bubbles or standalone assistant image items. */
  readonly images: readonly BotOutboundImageRef[];
  /** Individual `bot_message` bubbles emitted in this turn (used to skip bubbles already sent live mid-turn). */
  readonly botMessages: readonly ExtractedBotMessage[];
  /** True when the turn invoked `lody_session_create` or `lody_session_chat`. */
  readonly dispatchedWork: boolean;
}

export type ActivePrimaryBotSessionResult =
  | {
      readonly ok: true;
      readonly meta: SessionMeta;
      readonly cliType: NonNullable<SessionMeta['cliType']>;
      readonly agentType: NonNullable<SessionMeta['agentType']>;
    }
  | { readonly ok: false; readonly reason: 'archived' | 'stopped' | 'missing_runtime' };

export function parseJsonSafely<T>(
  raw: string | null | undefined,
  onError?: (error: unknown) => void
): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    onError?.(error);
    return null;
  }
}

export function summarizeSingleLine(text: string, maxChars: number): string {
  const firstLine =
    text
      .split('\n')
      .map((line) =>
        line
          .replace(/^#+\s*/u, '')
          .replace(/[*_`]/gu, '')
          .trim()
      )
      .find(Boolean) ?? '';
  if (firstLine.length <= maxChars) return firstLine;
  return `${firstLine.slice(0, maxChars - 1).trimEnd()}…`;
}

export function rowBelongsToBot(
  row: { readonly bot_id: string | null; readonly bot_session_id: string },
  botSessionId: string,
  botId: BotId | null
): boolean {
  if (botId && row.bot_id) return row.bot_id === botId;
  return row.bot_session_id === botSessionId;
}

/** Deletes oldest rows beyond `limit` once the matching count exceeds `threshold` (defaults to `limit`). */
export function pruneRowsByLimit(
  db: OrchestrationConnection['raw'],
  table: string,
  idCol: string,
  orderCol: string,
  whereClause: string | undefined,
  params: readonly unknown[],
  limit: number,
  threshold: number = limit
): void {
  const where = whereClause ? `WHERE ${whereClause}` : '';
  const countRow = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} ${where}`).get(...params) as {
    cnt: number;
  };
  if (countRow.cnt <= threshold) return;
  const outerPrefix = whereClause ? `${whereClause} AND ` : '';
  db.prepare(
    `DELETE FROM ${table}
     WHERE ${outerPrefix}${idCol} NOT IN (
       SELECT ${idCol} FROM ${table}
       ${where}
       ORDER BY ${orderCol}
       LIMIT ?
     )`
  ).run(...params, ...params, limit);
}

export async function readAliveSessionMeta(
  manager: LoroDocumentManager,
  sessionId: SessionId
): Promise<SessionMeta | undefined> {
  const record = await manager.repo.getDocMeta(getSessionRoomId(sessionId)).catch(() => undefined);
  const meta = record?.meta as SessionMeta | undefined;
  if (!record || !meta || isLoroRepoDocDeleted(record) || meta.isArchived) return undefined;
  return meta;
}

export async function resolveBotIdForSession(
  manager: LoroDocumentManager,
  workspaceId: WorkspaceId,
  sessionId: SessionId
): Promise<BotId | null> {
  const record = await manager.repo.getDocMeta(getSessionRoomId(sessionId)).catch(() => undefined);
  const meta =
    record?.meta && !isLoroRepoDocDeleted(record) ? (record.meta as SessionMeta) : undefined;
  return await resolveSessionBotIdFromRepo(manager.repo, workspaceId, meta ?? { id: sessionId });
}

export async function resolveActivePrimaryBotSession(
  manager: LoroDocumentManager,
  primarySessionId: SessionId
): Promise<ActivePrimaryBotSessionResult> {
  const meta = await readAliveSessionMeta(manager, primarySessionId);
  if (!meta) return { ok: false, reason: 'archived' };
  if (meta.collaborationStopped) return { ok: false, reason: 'stopped' };
  if (!meta.cliType || !meta.agentType || !isBotRuntimeAgentAllowed(meta)) {
    return { ok: false, reason: 'missing_runtime' };
  }
  return { ok: true, meta, cliType: meta.cliType, agentType: meta.agentType };
}

export async function createHiddenBotContextSession(args: {
  readonly manager: LoroDocumentManager;
  readonly machineId: MachineId;
  readonly ownerUserId: string;
  readonly primaryMeta: SessionMeta;
  readonly botId: BotId | null;
  readonly contextKind: 'trigger' | 'channel';
  readonly contextKey: string;
  readonly title: string;
  readonly now: number;
}): Promise<{ sessionId: SessionId; meta: SessionMeta }> {
  const { manager, machineId, ownerUserId, primaryMeta, botId, contextKind, contextKey, now } =
    args;
  const sessionId = randomUUID() as SessionId;
  const meta: SessionMeta = {
    id: sessionId,
    machineId,
    createdAt: new Date(now).toISOString(),
    userId: ownerUserId || primaryMeta.userId,
    status: SessionStatusFactory.idle(),
    isArchived: false,
    title: args.title.slice(0, 140),
    titleSource: 'user',
    cliType: primaryMeta.cliType,
    agentType: primaryMeta.agentType,
    ...(primaryMeta.agentConfigId ? { agentConfigId: primaryMeta.agentConfigId } : {}),
    ...(primaryMeta.historyBackend ? { historyBackend: primaryMeta.historyBackend } : {}),
    ...(primaryMeta.project ? { project: primaryMeta.project } : {}),
    ...(primaryMeta.repoFullName ? { repoFullName: primaryMeta.repoFullName } : {}),
    ...(primaryMeta.baseBranch ? { baseBranch: primaryMeta.baseBranch } : {}),
    unreadMessageAt: null,
    bot: createSessionBotMarker({
      ...(botId ? { botId } : {}),
      contextKind,
      contextKey,
    }),
  };

  await manager.repo.upsertDocMeta(getSessionRoomId(sessionId), meta);
  await manager.getOrCreateSessionDoc(sessionId);
  return { sessionId, meta };
}

export async function archiveSessionBestEffort(
  manager: LoroDocumentManager,
  sessionId: SessionId | null | undefined,
  logger?: Logger,
  tag?: string
): Promise<void> {
  if (!sessionId) return;
  try {
    const meta = await readAliveSessionMeta(manager, sessionId);
    if (!meta) return;
    await manager.repo.upsertDocMeta(getSessionRoomId(sessionId), { isArchived: true });
  } catch (error) {
    logger?.debug(
      `[${tag ?? 'bot-connectors'}] Failed to archive session ${sessionId}: ${formatErrorMessage(error)}`
    );
  }
}

export async function upsertBotWorkItemBestEffort(args: {
  readonly manager: LoroDocumentManager;
  readonly workspaceId: WorkspaceId;
  readonly botId: BotId;
  readonly workItemId: string;
  readonly updater: (existing: BotWorkItemDoc | undefined) => BotWorkItemDoc;
  readonly logger: Logger;
  readonly tag: string;
}): Promise<void> {
  try {
    await upsertBotWorkItemInRepo(
      args.manager.repo,
      args.workspaceId,
      args.botId,
      args.workItemId,
      args.updater
    );
  } catch (error) {
    args.logger.debug(
      `[${args.tag}] Failed to upsert WorkItem ${args.workItemId}: ${formatErrorMessage(error)}`
    );
  }
}

export async function collectWorkspaceHints(
  manager: LoroDocumentManager,
  anchorSessionId?: SessionId
): Promise<ConnectorWorkspaceHints> {
  const alive = await listAliveSessionMetas(manager).catch(() => []);
  const repos = new Set<string>();
  const addRepoFromMeta = (meta: SessionMeta | undefined) => {
    if (!meta) return;
    if (meta.project?.kind === 'github' && meta.project.repoFullName) {
      repos.add(meta.project.repoFullName);
    }
    if (typeof meta.repoFullName === 'string' && meta.repoFullName.includes('/')) {
      repos.add(meta.repoFullName);
    }
  };
  if (anchorSessionId) {
    const anchorRecord = await manager.repo
      .getDocMeta(getSessionRoomId(anchorSessionId))
      .catch(() => undefined);
    addRepoFromMeta(anchorRecord?.meta as SessionMeta | undefined);
  }
  for (const row of alive) {
    addRepoFromMeta(row.meta);
  }
  return { suggestedRepos: [...repos] };
}

export function createConnectorHostContext(args: {
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly userId: string;
  readonly manager: LoroDocumentManager;
  readonly credentialProviders?: ReadonlyMap<ConnectorAuthKind, ConnectorCredentialProvider>;
  readonly fetchImpl?: typeof fetch;
  readonly anchorSessionId?: SessionId;
}): ConnectorHostContext {
  return {
    workspaceId: args.workspaceId,
    machineId: args.machineId,
    userId: args.userId,
    resolveCredential: async (authKind, scope): Promise<ResolvedConnectorCredential | null> => {
      const provider = args.credentialProviders?.get(authKind);
      if (!provider) return null;
      return await provider.resolve(scope ?? '');
    },
    invalidateCredential: (authKind, scope, credential) => {
      args.credentialProviders?.get(authKind)?.invalidate?.(scope, credential);
    },
    listWorkspaceHints: () => collectWorkspaceHints(args.manager, args.anchorSessionId),
    ...(args.fetchImpl ? { fetchImpl: args.fetchImpl } : {}),
  };
}

const EMPTY_ASSISTANT_REPLY: ExtractedAssistantReply = {
  body: '',
  images: [],
  botMessages: [],
  dispatchedWork: false,
};

export async function extractAssistantTurnOutcome(
  manager: LoroDocumentManager,
  contextSessionId: SessionId,
  assistantTurnId: string
): Promise<ExtractedAssistantReply> {
  try {
    const record = await manager.repo.getDocMeta(getSessionRoomId(contextSessionId));
    const meta = record?.meta as SessionMeta | undefined;
    const doc = await manager.getOrCreateSessionDoc(contextSessionId);
    const backend = await createSessionBackend(doc, meta);
    const read = await backend.readTurn(assistantTurnId);
    if (read.state !== 'ready') return EMPTY_ASSISTANT_REPLY;

    const botBodies: string[] = [];
    const botImages: BotOutboundImageRef[] = [];
    const botImageKeys = new Set<string>();
    const botMessages: ExtractedBotMessage[] = [];
    const fallbackTexts: string[] = [];
    const fallbackImages: BotOutboundImageRef[] = [];
    const fallbackImageKeys = new Set<string>();
    let card: BotProactiveCardSpec | undefined;
    let dispatchedWork = false;

    const pushUniqueImage = (
      target: BotOutboundImageRef[],
      seen: Set<string>,
      ref: BotOutboundImageRef
    ) => {
      if (target.length >= SESSION_IMAGE_MAX_COUNT) return;
      const key =
        ref.kind === 'image' ? `image:${ref.payload.imageId}` : `file:${ref.payload.fileId}`;
      if (seen.has(key)) return;
      seen.add(key);
      target.push(ref);
    };

    for (const item of read.turn.items ?? []) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (rec.type === 'bot_message') {
        const itemId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : '';
        const itemBody = typeof rec.body === 'string' ? rec.body.trim() : '';
        if (itemBody) botBodies.push(itemBody);
        let itemCard: BotProactiveCardSpec | undefined;
        if (rec.card && typeof rec.card === 'object') {
          const candidateCard = rec.card as BotProactiveCardSpec;
          itemCard = candidateCard;
          if (Array.isArray(candidateCard.actions) && candidateCard.actions.length > 0) {
            card = candidateCard;
          }
        }
        const itemImages: BotOutboundImageRef[] = [];
        const itemImageKeys = new Set<string>();
        if (Array.isArray(rec.images)) {
          for (const candidate of rec.images) {
            const parsed = parseSessionImageRecord(candidate);
            if (!parsed) continue;
            const ref: BotOutboundImageRef = { kind: 'image', payload: parsed };
            pushUniqueImage(itemImages, itemImageKeys, ref);
            pushUniqueImage(botImages, botImageKeys, ref);
          }
        }
        if (Array.isArray(rec.files)) {
          for (const candidate of rec.files) {
            const parsed = parseSessionFileImageRecord(candidate);
            if (!parsed) continue;
            const ref: BotOutboundImageRef = { kind: 'file', payload: parsed };
            pushUniqueImage(itemImages, itemImageKeys, ref);
            pushUniqueImage(botImages, botImageKeys, ref);
          }
        }
        if (itemId && (itemBody || itemCard || itemImages.length > 0)) {
          botMessages.push({
            id: itemId,
            body: itemBody,
            ...(itemCard ? { card: itemCard } : {}),
            ...(itemImages.length > 0 ? { images: itemImages } : {}),
          });
        }
      } else if (rec.type === 'image') {
        const { type: _, ...imageCandidate } = rec;
        const parsed = parseSessionImageRecord(imageCandidate);
        if (parsed) {
          pushUniqueImage(fallbackImages, fallbackImageKeys, { kind: 'image', payload: parsed });
        }
      } else if (rec.type === 'image_group' && Array.isArray(rec.images)) {
        for (const candidate of rec.images) {
          const parsed = parseSessionImageRecord(candidate);
          if (parsed) {
            pushUniqueImage(fallbackImages, fallbackImageKeys, { kind: 'image', payload: parsed });
          }
        }
      } else if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
        fallbackTexts.push(rec.text.trim());
      } else if (rec.type === 'tool_call' && rec.status !== 'failed') {
        const toolName = typeof rec.toolName === 'string' ? rec.toolName : '';
        const title = typeof rec.title === 'string' ? rec.title : '';
        if (
          toolName.includes('lody_session_create') ||
          toolName.includes('lody_session_chat') ||
          title.includes('lody_session_create') ||
          title.includes('lody_session_chat')
        ) {
          dispatchedWork = true;
        }
      }
    }

    return {
      body: botBodies.length > 0 ? botBodies.join('\n\n') : fallbackTexts.join('\n\n'),
      ...(card ? { card } : {}),
      images: botImages.length > 0 ? botImages : fallbackImages,
      botMessages,
      dispatchedWork,
    };
  } catch {
    return EMPTY_ASSISTANT_REPLY;
  }
}
