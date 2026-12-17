import { createStreamsAttribution } from '@lody/shared/streams-attribution';
import { cliStreamsHost } from '@/utils/streams-attribution';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { LockIoError } from '@lody/shared/node/file-lock';
import { fileLocksLegacy } from '@/utils/file-lock';
import { DOCUMENT_SYNC_LIMIT_MS, DocumentReadDeadline } from '@/utils/document-read';
import { isEmptyReplica, ProcessDocumentRemoteCursorStore } from './sqlite-repo-store';
import { createWorkspaceStreamsTransportAdapter } from '@lody/shared/workspace-streams-persistence';
import { streamsSnapshotCodec } from '@lody/shared/streams-snapshot-codec';
import {
  WorkspaceStreamsConfigurationError,
  type WorkspaceStreamsContent,
} from '@lody/shared/workspace-streams-content';
import type { IncompleteRecoveryStore, RemoteCursorStore } from '@loro-dev/streams-crdt';
import { createLoroSyncErrorTools } from '@lody/shared/loro-sync-errors';
import { RepoSyncError, RepoTransportError } from 'loro-repo';
import { registerLoroSyncErrorFormatter } from '../../utils/format-error';
import {
  CODE_COLLAB_FILE_INDEX_FLOCK_TTL_MS,
  createLoroStreamUrl,
  getLoroStreamsRemoteCursorUrlAliases,
  createLoroStreamsWebSocketAuth,
  getLoroMetaStreamId,
  getLoroStreamIdForDocId,
  getLoroStreamsShardUrls,
  isCodeCollabFileIndexFlockDocId,
  loroStreamsWebSocketOptions,
  isCodeCollabFileIndexSignalFlockDocId,
  LORO_STREAMS_BUCKET_ID,
  type LoroStreamsWebSocketOptions,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroRepo } from 'loro-repo';
import {
  StreamsTransportAdapter,
  createRepoStreamsPersistence,
  type StreamsRoomPayloadProtectionResolver,
} from 'loro-repo/transport/streams';
import type { Logger } from '@/utils/logger';
import type { LoroStreamsTokenProviderLegacy } from '@lody/platform';
import { prepareCliStreamsGatewayBaseUrl } from './streams-access';

const { getLoroSyncDiagnostic, formatLoroSyncError } = createLoroSyncErrorTools({
  RepoSyncError,
  RepoTransportError,
});
registerLoroSyncErrorFormatter(formatLoroSyncError);

class CliStreamsTransportAdapter extends StreamsTransportAdapter {
  constructor(
    options: ConstructorParameters<typeof StreamsTransportAdapter>[0],
    private readonly documentCursors: RemoteCursorStore,
    private readonly documentStreamId: (docId: string) => string,
    private readonly commandIdentity: string | undefined,
    private readonly streamUrl: (id: string) => string
  ) {
    super(options);
  }

  override syncDoc(...args: Parameters<StreamsTransportAdapter['syncDoc']>) {
    const [docId, doc, options] = args;
    this.bindDocument(docId, doc);
    const cursors = this.documentCursors;
    if (
      !(cursors instanceof ProcessDocumentRemoteCursorStore) ||
      !this.commandIdentity ||
      !cursors.repositoryDirectory ||
      doc.isDetached() ||
      (!isEmptyReplica(doc) && !doc.exportPendingUpdates()?.byteLength)
    ) {
      return super.syncDoc(...args);
    }

    const url = this.streamUrl(this.documentStreamId(docId));
    const canonical = [url, ...getLoroStreamsRemoteCursorUrlAliases(url)].sort()[0];
    const key = createHash('sha256')
      .update(JSON.stringify([this.commandIdentity, docId, canonical]))
      .digest('hex');
    const resume = DocumentReadDeadline.waitingForOwner();
    let admitted = false;
    return fileLocksLegacy
      .withLock(
        key,
        async (signal) => {
          admitted = true;
          resume();
          signal.throwIfAborted();
          cursors.refreshEmptyDocument(docId, url, doc, key);
          if (cursors.isPendingRetryDeferred(key, doc)) {
            return {
              ok: false,
              error: new RepoTransportError(
                'Streams sync failed: apply_incomplete (retry after 30s)',
                {
                  code: 'conflict',
                  phase: 'sync',
                  retryable: true,
                  roomKind: 'doc',
                  roomId: docId,
                  streamsCode: 'apply_incomplete',
                }
              ),
            };
          }
          const result = await super.syncDoc(...args);
          if (!result.ok && result.error?.streamsCode === 'apply_incomplete')
            cursors.deferPendingRetry(key, doc);
          return result;
        },
        {
          locksDir: path.join(cursors.repositoryDirectory, 'command-reads'),
          timeout: DOCUMENT_SYNC_LIMIT_MS,
          retryDelay: 25,
          maxRetryDelay: 250,
          signal: options?.signal,
        }
      )
      .catch((error: unknown) => {
        if (admitted || !(error instanceof LockIoError) || options?.signal?.aborted) throw error;
        resume();
        return super.syncDoc(...args);
      });
  }

  override joinDocRoom(...args: Parameters<StreamsTransportAdapter['joinDocRoom']>) {
    this.bindDocument(args[0], args[1]);
    return super.joinDocRoom(...args);
  }

  private bindDocument(docId: string, doc: Parameters<StreamsTransportAdapter['syncDoc']>[1]) {
    if (this.documentCursors instanceof ProcessDocumentRemoteCursorStore) {
      this.documentCursors.bindDocument(this.documentStreamId(docId), doc);
    }
  }
}

export type CliStreamsTransport = {
  adapter: StreamsTransportAdapter;
  gatewayBaseUrl: string;
  tokenProvider: LoroStreamsTokenProviderLegacy;
};

export async function createCliStreamsTransport(args: {
  content: WorkspaceStreamsContent;
  userId?: string;
  /** Protected content must name its dedicated bucket explicitly. */
  bucketId?: string;
  workspaceId: WorkspaceId;
  /** Live reads and appends share one gateway WebSocket per workspace; HTTP stays the fallback. */
  webSocketEnabled: boolean;
  webSocketAuth?: LoroStreamsWebSocketOptions['auth'];
  tokenProvider: LoroStreamsTokenProviderLegacy;
  repo: LoroRepo;
  /** Owner bound to the manager's replica/account/content lifetime. */
  incompleteRecoveryScope?: object;
  incompleteRecoveryStore?: IncompleteRecoveryStore;
  /**
   * LoroDoc room cursors only. Meta and named Flock cursors are replica-bound:
   * `SqliteRepoStore` restores each one in the same transaction as the data it
   * covers, so a process can never resume past state its own replica lacks.
   */
  documentRemoteCursorStore: RemoteCursorStore;
  logger: Logger;
}): Promise<CliStreamsTransport> {
  const content = args.content;
  if (content?.mode !== 'plaintext' && content?.mode !== 'protected')
    throw new WorkspaceStreamsConfigurationError('Unsupported workspace Streams content mode');
  if (
    content.mode === 'protected' &&
    (!args.bucketId ||
      args.bucketId === LORO_STREAMS_BUCKET_ID ||
      !content.namespace ||
      typeof content.resolve !== 'function' ||
      typeof content.snapshotUpload?.canUpload !== 'function')
  )
    throw new WorkspaceStreamsConfigurationError('Incomplete workspace Streams content protection');
  const tokenProvider = args.tokenProvider;
  const gatewayBaseUrl = await prepareCliStreamsGatewayBaseUrl(tokenProvider);
  const auth = tokenProvider.createAuthCallback();
  const processDocumentCursors =
    args.documentRemoteCursorStore instanceof ProcessDocumentRemoteCursorStore
      ? args.documentRemoteCursorStore
      : null;
  const shardUrls = getLoroStreamsShardUrls(gatewayBaseUrl, tokenProvider.getShardHostSuffix());
  const attribution = createStreamsAttribution(cliStreamsHost, {
    target: gatewayBaseUrl,
    shardUrls,
    fetch: DocumentReadDeadline.fetch,
  });
  const basePersistence = createRepoStreamsPersistence(args.repo, {
    documentRemoteCursorStore: processDocumentCursors
      ? {
          load: (url) =>
            processDocumentCursors.load(url, (reason) => attribution.cursor(url, reason)),
          save: (cursor) => processDocumentCursors.save(cursor),
          delete: (url) => processDocumentCursors.delete(url),
        }
      : args.documentRemoteCursorStore,
  });
  const basePersistDoc = basePersistence.persistDoc;
  const persistence =
    processDocumentCursors && basePersistDoc
      ? {
          ...basePersistence,
          persistDoc: async (
            docId: string,
            doc: Parameters<typeof basePersistDoc>[1]
          ): Promise<void> => {
            await basePersistDoc(docId, doc);
            processDocumentCursors.recordPersistedDocument(
              getLoroStreamIdForDocId(args.workspaceId, docId),
              docId,
              doc
            );
          },
        }
      : basePersistence;

  return {
    gatewayBaseUrl,
    tokenProvider,
    adapter: createWorkspaceStreamsTransportAdapter(
      (resolvedPersistence) =>
        new CliStreamsTransportAdapter(
          {
            incompleteRecoveryScope: args.incompleteRecoveryScope,
            incompleteRecoveryStore: args.incompleteRecoveryStore,
            diagnostics: (event) => {
              const diagnostic = getLoroSyncDiagnostic(event);
              if (diagnostic) {
                args.logger[diagnostic.level]('[loro-streams] transport failure', {
                  workspaceId: args.workspaceId,
                  ...diagnostic,
                });
              }
            },
            bucketId: args.bucketId ?? LORO_STREAMS_BUCKET_ID,
            metaStreamId: getLoroMetaStreamId(args.workspaceId),
            docStreamId: (docId) => getLoroStreamIdForDocId(args.workspaceId, docId),
            flockDocStreamId: (flockDocId) => flockDocId,
            flockDocStreamTtlMs: (flockDocId) =>
              isCodeCollabFileIndexFlockDocId(flockDocId) ||
              isCodeCollabFileIndexSignalFlockDocId(flockDocId)
                ? CODE_COLLAB_FILE_INDEX_FLOCK_TTL_MS
                : undefined,
            auth,
            snapshotCodec:
              content.mode === 'protected'
                ? (content.snapshotCodec ?? streamsSnapshotCodec)
                : streamsSnapshotCodec,
            ...loroStreamsWebSocketOptions(
              args.webSocketEnabled,
              gatewayBaseUrl,
              args.workspaceId,
              args.webSocketAuth ?? createLoroStreamsWebSocketAuth(auth)
            ),
            baseUrl: gatewayBaseUrl,
            shardUrls,
            fetch: attribution.fetch,
            snapshotUpload:
              content.mode === 'protected'
                ? content.snapshotUpload
                : {
                    canUpload: async () => true,
                    debounceMs: 5_000,
                  },
            ...(content.mode === 'protected'
              ? {
                  payloadProtectionNamespace: content.namespace,
                  payloadProtection: ((room) => {
                    const selected = content.resolve(room);
                    if (selected?.mode !== 'protected')
                      throw new WorkspaceStreamsConfigurationError(
                        'Workspace Streams room requires content protection'
                      );
                    return selected;
                  }) satisfies StreamsRoomPayloadProtectionResolver,
                }
              : { payloadProtection: undefined }),
            persistence: resolvedPersistence,
          },
          args.documentRemoteCursorStore,
          (docId) => getLoroStreamIdForDocId(args.workspaceId, docId),
          args.userId
            ? JSON.stringify([
                args.workspaceId,
                args.userId,
                content.mode,
                content.mode === 'protected' ? content.namespace : null,
              ])
            : undefined,
          (streamId) =>
            createLoroStreamUrl({
              baseUrl: gatewayBaseUrl,
              bucketId: args.bucketId ?? LORO_STREAMS_BUCKET_ID,
              streamId,
            })
        ),
      {
        auth,
        attribution,
        owner: args.incompleteRecoveryScope ?? args.repo,
        persistence,
        recoverFlockCheckpointsOnTimeout: true,
      }
    ),
  };
}
