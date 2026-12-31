import { sameTodayRich, sliceTodayRich, type TodayRichText } from '@lody/shared';
import {
  CanonicalDocRpcError,
  type CanonicalDocTransport,
} from '../../../providers/canonical-doc-registry';
import { safeRichDiff, type TextDeltaStep } from './text-diff';
import type { TodayTextPort, TodayTextSplice } from './today-text-binding';

function applyRichSplice(doc: TodayRichText, splice: TodayTextSplice): TodayRichText {
  const before = sliceTodayRich(doc, 0, splice.start);
  const after = sliceTodayRich(doc, splice.start + splice.deleteCount, doc.text.length);
  const insertOffset = before.text.length;
  const afterOffset = insertOffset + splice.insert.text.length;
  return {
    text: before.text + splice.insert.text + after.text,
    mentions: [
      ...before.mentions,
      ...splice.insert.mentions.map((mention) => ({
        ...mention,
        start: mention.start + insertOffset,
      })),
      ...after.mentions.map((mention) => ({
        ...mention,
        start: mention.start + afterOffset,
      })),
    ],
  };
}

function spliceToDelta(splice: TodayTextSplice): TextDeltaStep[] {
  const steps: TextDeltaStep[] = [];
  if (splice.start > 0) steps.push({ retain: splice.start });
  if (splice.deleteCount > 0) steps.push({ delete: splice.deleteCount });
  if (splice.insert.text.length > 0) steps.push({ insert: splice.insert.text });
  return steps;
}

export interface CreateCanonicalDocTextPortOptions {
  readonly workspaceId: string;
  readonly handle: string;
  readonly anchor: string;
  readonly initialText: TodayRichText;
  readonly initialVersion: string;
  readonly initialTicket: string | null;
  readonly transport: CanonicalDocTransport;
  readonly onConflict?: (err: unknown) => void;
}

export interface CanonicalDocTextPort extends TodayTextPort {
  applyRemotePage(text: TodayRichText, version: string, ticket: string | null): void;
  flushPendingEdits(): Promise<void>;
  getVersion(): string;
  getTicket(): string | null;
}

/**
 * Storage-agnostic `TodayTextPort` backed strictly by canonical `doc/read` and
 * `doc/edit` RPCs with zero `loro-crdt` imports.
 *
 * Local splices update optimistically at once for responsive typing, while
 * outbound `doc/edit` calls are strictly serialized with single-use
 * `operationId` tickets refreshed via `doc/read`. Rejected or conflicted edits
 * reconcile back to authoritative server text via an inbound delta and invoke
 * `onConflict`.
 */
export function createCanonicalDocTextPort(
  options: CreateCanonicalDocTextPortOptions
): CanonicalDocTextPort {
  const { workspaceId, handle, anchor, transport, onConflict } = options;

  let current: TodayRichText = options.initialText;
  let confirmed: TodayRichText = options.initialText;
  let version = options.initialVersion;
  let ticket = options.initialTicket;
  let deleted = false;
  let generation = 0;

  const listeners = new Set<(deltas: readonly (readonly TextDeltaStep[])[]) => void>();
  const queue: TodayTextSplice[] = [];
  let inFlight: Promise<void> | null = null;

  const emitDiff = (from: TodayRichText, to: TodayRichText) => {
    const diff = safeRichDiff(from, to);
    if (!diff) return;
    const delta = spliceToDelta(diff);
    for (const listener of listeners) {
      listener([delta]);
    }
  };

  const rollback = async (err: unknown, myGen: number) => {
    queue.length = 0;
    ticket = null;

    let authoritative: TodayRichText = confirmed;
    try {
      const page = await transport.read({ workspaceId, handle, anchor });
      if (myGen !== generation) return;
      version = page.version;
      ticket = page.operationId;
      const row = page.items.find((item) => item.anchor === anchor);
      if (row) {
        authoritative = { text: row.text, mentions: [] };
        confirmed = authoritative;
      } else {
        deleted = true;
      }
    } catch {
      if (myGen !== generation) return;
    }

    if (myGen !== generation) return;
    const previous = current;
    current = authoritative;
    emitDiff(previous, authoritative);
    onConflict?.(err);
  };

  const drain = async (): Promise<void> => {
    while (queue.length > 0) {
      const splice = queue.shift();
      if (!splice) break;
      const myGen = generation;

      try {
        let activeVersion = version;
        let activeTicket = ticket;

        if (!activeTicket) {
          const page = await transport.read({ workspaceId, handle, anchor });
          if (myGen !== generation) return;
          activeVersion = page.version;
          activeTicket = page.operationId;
          version = page.version;
          ticket = page.operationId;

          const row = page.items.find((item) => item.anchor === anchor);
          if (!row) {
            deleted = true;
            await rollback(
              new CanonicalDocRpcError('notFound', `Document anchor '${anchor}' not found`, {
                retryable: false,
              }),
              myGen
            );
            return;
          }

          const serverRich: TodayRichText = { text: row.text, mentions: [] };
          if (!sameTodayRich(serverRich, confirmed)) {
            confirmed = serverRich;
            const previous = current;
            current = serverRich;
            queue.length = 0;
            emitDiff(previous, serverRich);
            onConflict?.(
              new CanonicalDocRpcError('stale', 'Document changed before queued edit could run', {
                retryable: false,
              })
            );
            return;
          }

          if (!page.writable || !activeTicket) {
            await rollback(
              new CanonicalDocRpcError('unauthorized', 'Document is read-only', {
                retryable: false,
              }),
              myGen
            );
            return;
          }
        }

        // Single-use ticket is consumed once sent.
        ticket = null;
        const result = await transport.edit({
          workspaceId,
          handle,
          version: activeVersion,
          operationId: activeTicket,
          change: {
            kind: 'replace',
            anchor,
            start: splice.start,
            end: splice.start + splice.deleteCount,
            text: splice.insert.text,
          },
        });

        if (myGen !== generation) return;

        if (result.state !== 'saved') {
          const err =
            result.state === 'conflict'
              ? new CanonicalDocRpcError('stale', 'Document edit conflicted on server', {
                  retryable: false,
                })
              : new CanonicalDocRpcError('unconfirmed', 'Document edit outcome is unknown', {
                  retryable: false,
                });
          await rollback(err, myGen);
          return;
        }

        confirmed = applyRichSplice(confirmed, splice);
      } catch (err) {
        if (myGen !== generation) return;
        await rollback(err, myGen);
        return;
      }
    }
  };

  const ensureDrain = () => {
    if (inFlight) return;
    inFlight = drain().finally(() => {
      inFlight = null;
      if (queue.length > 0) {
        ensureDrain();
      }
    });
  };

  return {
    read: () => current,

    applySplice: (splice) => {
      current = applyRichSplice(current, splice);
      queue.push(splice);
      ensureDrain();
    },

    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    isDeleted: () => deleted,

    applyRemotePage: (text, nextVersion, nextTicket) => {
      const previous = current;
      const changed = !sameTodayRich(previous, text);
      version = nextVersion;
      ticket = nextTicket;
      confirmed = text;
      if (changed) {
        generation += 1;
        queue.length = 0;
        current = text;
        emitDiff(previous, text);
      }
    },

    flushPendingEdits: async () => {
      while (inFlight) {
        await inFlight;
      }
    },

    getVersion: () => version,
    getTicket: () => ticket,
  };
}
