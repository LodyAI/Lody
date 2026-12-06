import {
  RepoRpcError,
  type DocSchema,
  type RepoClient,
  type RoomKey,
} from '@loro-dev/loro-repo-client';
import type { ExternalDocFeed, ExternalDocsAdapter } from 'loro-repo';
import {
  RemoteWriteConflictError,
  RemoteWriteIndeterminateError,
  type RemoteSessionDocPort,
} from '../session-data/remote-document';
import { engineDocSchemaFromMirror } from '../session-data/engine-doc-schema';
import { sessionDocSchema } from '../session-doc-schemas';
import { scheduleDocSchema } from '../schedule-schema';
import {
  isNativePreviewCommentDocId,
  isNativeScheduleDocId,
  isNativeShortcutDocId,
  isNativeTodayDocId,
} from '../native-workspace-meta-ipc';
import { previewVisualCommentDocSchema } from '../preview-comment-schema';
import {
  isNativeNamespaceReceiveHalted,
  MIGRATIONS_ROOM,
  nativeLocalImportOptions,
  nativeRoomEncryption,
  nativeWriteOptions,
  observeLoroDoc,
  observeLoroPaths,
  syncNativeColdRooms,
  withNativeWriter,
} from './native-repo';

/** Type-only loro-repo use keeps its WASM out of the Electron main bundle. */
const CAPABILITY = 'loro-external-docs-v1' as const;

const docRoom = (docId: string): RoomKey => ({ kind: 'loro_doc', id: docId });

/**
 * Creates (or re-declares) an owned document room. Declaring every root lets
 * the engine read below it by type: an undeclared root is found through the
 * document's shallow value, which a freshly loaded 100k-turn room answers in
 * about 240 ms. The schema makes remote patches create Mirror-shaped containers.
 */
export function createDocRoom(client: RepoClient, namespace: string, docId: string) {
  let declared = declaredRooms.get(client);
  if (!declared) declaredRooms.set(client, (declared = new Map()));
  const key = `${namespace}\0${docId}`;
  let pending = declared.get(key);
  if (!pending) {
    pending = client
      .createRoom(namespace, docRoom(docId), nativeRoomEncryption(client, namespace), {
        rootContainers: engineDocSchemaFor(docId).roots,
        docSchema: engineDocSchemaFor(docId),
      })
      .then(() => {});
    pending.catch(() => declared.delete(key));
    declared.set(key, pending);
  }
  return pending;
}
const declaredRooms = new WeakMap<RepoClient, Map<string, Promise<void>>>();
const publishedLegacyMarkers = new WeakMap<RepoClient, Set<string>>();
const legacyMarkerKey = (namespace: string, docId: string, source: string) =>
  `${namespace}\0${docId}\0${source}`;
/** After `dropNamespace`, rooms of `namespace` must be declared again. */
export function forgetDeclaredDocRooms(client: RepoClient, namespace: string) {
  const declared = declaredRooms.get(client);
  if (declared) {
    for (const key of [...declared.keys()])
      if (key.startsWith(`${namespace}\0`)) declared.delete(key);
  }
  const published = publishedLegacyMarkers.get(client);
  if (published) {
    for (const key of [...published])
      if (key.startsWith(`${namespace}\0`)) published.delete(key);
  }
}

/** Remote writes create the containers the Mirror and HistoryWriter would. */
export const SESSION_ENGINE_DOC_SCHEMA = engineDocSchemaFromMirror(sessionDocSchema);
const SCHEDULE_ENGINE_DOC_SCHEMA = engineDocSchemaFromMirror(scheduleDocSchema);
const PREVIEW_COMMENT_ENGINE_DOC_SCHEMA = engineDocSchemaFromMirror(previewVisualCommentDocSchema);
/** A Prompt Shortcut body (`PromptShortcutDocument`): two maps of plain values. */
const SHORTCUT_ENGINE_DOC_SCHEMA: DocSchema = {
  roots: { revisions: 'map', contents: 'map' },
  rules: [],
  defaultObject: 'map',
  defaultArray: 'list',
  defaultString: 'value',
  cidPatterns: [],
};
/**
 * A Today page: its outline is a `LoroTree`, which engine patches cannot write.
 * Only raw updates from the renderer's replica reach it, so no root is declared.
 */
const TODAY_ENGINE_DOC_SCHEMA: DocSchema = { ...SHORTCUT_ENGINE_DOC_SCHEMA, roots: {} };
/** Each owned document type declares the roots and containers of its Mirror. */
const engineDocSchemaFor = (docId: string) =>
  isNativeScheduleDocId(docId)
    ? SCHEDULE_ENGINE_DOC_SCHEMA
    : isNativePreviewCommentDocId(docId)
      ? PREVIEW_COMMENT_ENGINE_DOC_SCHEMA
      : isNativeShortcutDocId(docId)
        ? SHORTCUT_ENGINE_DOC_SCHEMA
        : isNativeTodayDocId(docId)
          ? TODAY_ENGINE_DOC_SCHEMA
          : SESSION_ENGINE_DOC_SCHEMA;

const todayRoutes = new WeakMap<RepoClient, Promise<boolean>>();
/**
 * Whether this engine routes Today pages to their streams (`route_tail`). A
 * workspace without a remote (local) needs no routing.
 */
export function nativeRoutesTodayPages(client: RepoClient): Promise<boolean> {
  let routes = todayRoutes.get(client);
  if (!routes) {
    routes = client.engineInfo().then((info) => info.capabilities.includes('route_tail'));
    todayRoutes.set(client, routes);
    routes.catch(() => todayRoutes.delete(client));
  }
  return routes;
}
/** Migration and native-write markers share one prefix per document. */
const marker = (docId: string, source: string) => ['loro_doc', docId, source];
export const NATIVE_WRITE_SOURCE = 'native';

/** A legacy replica's complete document: snapshot bytes and its oplog version. */
export interface LegacyDoc {
  readonly snapshot: Uint8Array;
  readonly version: Readonly<Record<string, number>>;
  /**
   * Operations beyond what the replica's remote confirmed, as a Loro update.
   * They are queued for upload under this process's writer, as the legacy
   * client would have sent them next; the snapshot imports as synced.
   */
  readonly unsynced?: Uint8Array;
}

/** Whether a source's replica of a document was already migrated. */
export async function isLegacyDocPublished(
  client: RepoClient,
  namespace: string,
  docId: string,
  source: string
) {
  const key = legacyMarkerKey(namespace, docId, source);
  let published = publishedLegacyMarkers.get(client);
  if (published?.has(key)) return true;
  await client.createRoom(namespace, MIGRATIONS_ROOM, 'plaintext');
  const found = (await client.flockGet(namespace, MIGRATIONS_ROOM, marker(docId, source))).found;
  if (found) {
    if (!published) publishedLegacyMarkers.set(client, (published = new Set()));
    published.add(key);
  }
  return found;
}

/**
 * Lazily migrates one legacy replica of one document: import the complete
 * snapshot (a lossless Loro merge), verify that the room's version covers the
 * legacy version, then publish. A published source is skipped on later opens.
 */
export async function importLegacyDoc(
  client: RepoClient,
  namespace: string,
  docId: string,
  source: string,
  load: () => Promise<LegacyDoc | undefined>
): Promise<'imported' | 'already-published'> {
  if (await isLegacyDocPublished(client, namespace, docId, source)) return 'already-published';
  const key = marker(docId, source);
  const legacy = await load();
  if (legacy) {
    await createDocRoom(client, namespace, docId);
    const unsynced = legacy.unsynced;
    if (unsynced?.byteLength)
      await withNativeWriter(client, namespace, () =>
        client.importRoomState(namespace, docRoom(docId), {
          updates: [unsynced],
          ...nativeLocalImportOptions(client, namespace),
        })
      );
    await client.importRoomState(namespace, docRoom(docId), { snapshot: legacy.snapshot });
    const { version } = await client.inspectDocCausal(namespace, docRoom(docId));
    const missing = Object.entries(legacy.version).filter(
      ([peer, counter]) => (version[peer] ?? 0) < counter
    );
    if (missing.length > 0)
      throw new Error(`native_doc_migration_incomplete: ${missing.length} peers`);
  }
  await client.flockBatch(namespace, MIGRATIONS_ROOM, [
    { op: 'put', key, value: { publishedAt: Date.now() } },
  ]);
  let published = publishedLegacyMarkers.get(client);
  if (!published) publishedLegacyMarkers.set(client, (published = new Set()));
  published.add(legacyMarkerKey(namespace, docId, source));
  return 'imported';
}

/** Documents with native state: migrated from any source or written natively. */
export async function listNativeDocIds(client: RepoClient, namespace: string) {
  await client.createRoom(namespace, MIGRATIONS_ROOM, 'plaintext');
  const ids = new Set<string>();
  let start: (string | number)[] | undefined;
  for (;;) {
    const page = await client.flockScanPage(
      namespace,
      MIGRATIONS_ROOM,
      { prefix: ['loro_doc'], ...(start ? { start: { bound: 'exclusive', key: start } } : {}) },
      { maxRows: 4096, maxBytes: 1024 * 1024 }
    );
    for (const entry of page.entries)
      if (!entry.deleted && typeof entry.key[1] === 'string') ids.add(entry.key[1]);
    if (page.eof) return [...ids];
    const last = page.entries.at(-1);
    if (!last) throw new Error('native_repo_page_without_progress');
    start = last.key as (string | number)[];
  }
}

/** Returns a source of one document to legacy ownership (re-imported if enabled again). */
export async function unpublishLegacyDoc(
  client: RepoClient,
  namespace: string,
  docId: string,
  source: string
) {
  publishedLegacyMarkers.get(client)?.delete(legacyMarkerKey(namespace, docId, source));
  await client.flockBatch(namespace, MIGRATIONS_ROOM, [
    { op: 'delete', key: marker(docId, source) },
  ]);
}

/** Commits replica update bytes to the document room. */
export async function commitDocUpdates(
  client: RepoClient,
  namespace: string,
  docId: string,
  updates: readonly Uint8Array[]
) {
  await createDocRoom(client, namespace, docId);
  const local = nativeLocalImportOptions(client, namespace);
  for (const update of updates)
    await withNativeWriter(client, namespace, () =>
      client.importRoomState(namespace, docRoom(docId), { updates: [update], ...local })
    );
}

/** Register view of one Loro document room (creates the room if needed). */
export async function observeNativeDoc(
  client: RepoClient,
  namespace: string,
  docId: string,
  listener: Parameters<typeof observeLoroDoc>[3],
  since?: Readonly<Record<string, number>>,
  options?: { coldSync?: 'blocking' | 'background' }
) {
  await createDocRoom(client, namespace, docId);
  if (options?.coldSync === 'background') {
    const observation = observeLoroDoc(client, namespace, docRoom(docId), listener, since);
    void syncNativeColdRooms(client, namespace, [docRoom(docId)], { once: true }).catch(() => {});
    return observation;
  }
  await syncNativeColdRooms(client, namespace, [docRoom(docId)], { once: true });
  return observeLoroDoc(client, namespace, docRoom(docId), listener, since);
}

/**
 * Owner of selected Loro documents for a LoroRepo in this process. Each open
 * replica has one update observation on the shared connection; a reload after
 * reconnect delivers the snapshot again, which imports as an update. A repo
 * reopening a document it retained passes its version and receives only the
 * newer ops.
 * `legacy` migrates this process's own replica of a document on first open.
 */
export function createNativeDocs(
  client: RepoClient,
  namespace: string,
  owns: (docId: string) => boolean,
  legacy?: { source: string; load(docId: string): Promise<LegacyDoc | undefined> }
): ExternalDocsAdapter {
  const marked = new Set<string>();
  return {
    capability: CAPABILITY,
    owns,
    async open(docId, onUpdate, known): Promise<ExternalDocFeed> {
      if (legacy)
        await importLegacyDoc(client, namespace, docId, legacy.source, () => legacy.load(docId));
      let first: Uint8Array | undefined;
      let opened = false;
      const observation = await observeNativeDoc(
        client,
        namespace,
        docId,
        (event) => {
          if (event.kind === 'snapshot') {
            if (!opened && first === undefined) first = event.file;
            else onUpdate(event.file);
          } else if (event.kind === 'changes') {
            for (const update of event.updates) onUpdate(update);
          }
        },
        known?.version
      );
      try {
        await observation.ready;
      } catch (error) {
        await observation.release().catch(() => {});
        throw error;
      }
      opened = true;
      const close = () => observation.release();
      if (!first?.byteLength) return { close };
      return known ? { update: first, close } : { snapshot: first, close };
    },
    async commit(docId, updates) {
      if (!marked.has(docId)) {
        await client.createRoom(namespace, MIGRATIONS_ROOM, 'plaintext');
        await client.flockBatch(namespace, MIGRATIONS_ROOM, [
          { op: 'put', key: marker(docId, NATIVE_WRITE_SOURCE), value: true },
        ]);
        marked.add(docId);
      }
      await commitDocUpdates(client, namespace, docId, updates);
    },
  };
}

/**
 * Bounded reads, changed-path observation and schema-checked patch writes of
 * one native Session document, on the process's shared connection. Each port
 * pulls the room from the namespace's remote before its first read, since no
 * replica of it may be live in this process.
 */
export function createNativeRemoteHistoryPort(
  client: RepoClient,
  namespace: string,
  docId: string
): RemoteSessionDocPort {
  const room = docRoom(docId);
  const created = createDocRoom(client, namespace, docId).then(() =>
    syncNativeColdRooms(client, namespace, [room])
  );
  const assertNotHalted = () => {
    if (isNativeNamespaceReceiveHalted(client, namespace)) {
      throw new Error('e2ee_upgrade_required');
    }
  };
  const readPathAt = async (path: readonly (string | number)[]) => {
    assertNotHalted();
    await created;
    assertNotHalted();
    try {
      const read = await client.readDoc(namespace, room, [...path]);
      assertNotHalted();
      return { value: read.value as unknown, roomTxId: read.roomTxId };
    } catch (error) {
      if (!/path not found/.test(String(error))) throw error;
      assertNotHalted();
      const { roomTxId } = await client.readDocListFields(namespace, room, ['history'], {
        start: 0,
        end: 0,
        fields: [],
      });
      assertNotHalted();
      return { value: undefined, roomTxId };
    }
  };
  return {
    async readListFields(start, end, fields) {
      assertNotHalted();
      await created;
      assertNotHalted();
      const page = await client.readDocListFields(namespace, room, ['history'], {
        start,
        ...(end !== undefined ? { end } : {}),
        fields: fields.map((field) => ({
          path: [...field.path],
          ...(field.shape ? { shape: true } : {}),
          ...(field.where
            ? {
                where: {
                  key: field.where.key,
                  ...(field.where.in ? { in: [...field.where.in] } : {}),
                  ...(field.where.notIn ? { notIn: [...field.where.notIn] } : {}),
                },
              }
            : {}),
          ...(field.omit?.length ? { omit: field.omit.map((path) => [...path]) } : {}),
        })),
      });
      assertNotHalted();
      return { len: page.len, start: page.start, rows: page.rows, roomTxId: page.roomTxId };
    },
    readPathAt,
    readPath: async (path) => (await readPathAt(path)).value,
    async applyPatch(ops, precondition) {
      await created;
      try {
        await withNativeWriter(client, namespace, () =>
          client.applyDocPatch(namespace, room, ops as never, {
            precondition,
            ...nativeWriteOptions(client, namespace),
          })
        );
      } catch (error) {
        if (error instanceof RepoRpcError) {
          if (error.code === 'precondition_failed') throw new RemoteWriteConflictError();
          throw error;
        }
        throw new RemoteWriteIndeterminateError(error);
      }
      return { frontiers: (await client.inspectDocCausal(namespace, room)).frontiers };
    },
    observePaths(listener) {
      let stopped = false;
      const observation = (async () => {
        await created;
        if (stopped) {
          return { ready: Promise.resolve(), release: async () => undefined };
        }
        return observeLoroPaths(client, namespace, room, (event) => {
          if (stopped) return;
          if (event.kind === 'reset') listener({ kind: 'reset' });
          else if (event.kind === 'changes') listener({ kind: 'changes', changes: event.changes });
        });
      })();
      return {
        ready: observation.then((handle) => handle.ready),
        close: () => {
          stopped = true;
          void observation.then((handle) => handle.release()).catch(() => {});
        },
      };
    },
  };
}
