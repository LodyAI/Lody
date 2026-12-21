import {
  fromApplicationJson,
  toApplicationJson,
  applicationJsonText,
  type HistoryProjectedMessage,
} from '@loro-dev/roost/lody-history';
import type { RoostHistorySegment, RoostHistoryPort } from '@lody/shared/session-data';

/**
 * Convert the current Roost 0.1.1 projected row into Lody's storage-neutral
 * port DTO. Shared readers and session orchestration do not inspect the
 * published Roost package's envelope or segment storage.
 */
export function adaptRoostProjectedMessage(row: HistoryProjectedMessage): RoostHistorySegment {
  return {
    businessId: row.businessId,
    segmentId: row.segmentId,
    content: toApplicationJson(row.content),
    nextSeq: row.nextSeq,
    sealed: row.sealed,
  };
}

export function adaptRoostProjectedMessages(
  rows: readonly HistoryProjectedMessage[]
): readonly RoostHistorySegment[] {
  return rows.map(adaptRoostProjectedMessage);
}

/** Validated optional fields use undefined for absence; JSON storage omits them. */
function storageJson(value: unknown): unknown {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value === null || typeof value !== 'object') return value;
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return storageJson((value as { toJSON(): unknown }).toJSON());
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      item === undefined || typeof item === 'function' ? null : storageJson(item)
    );
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([, item]) => item !== undefined && typeof item !== 'function' && typeof item !== 'symbol'
      )
      .map(([key, item]) => [key, storageJson(item)])
  );
}

export function encodeRoostContent(value: unknown) {
  return fromApplicationJson(storageJson(value));
}

/** Native inserted subtrees share the SDK content encoder's JSON absence rules. */
export function encodeRoostContentText(value: unknown): string {
  return applicationJsonText(storageJson(value));
}

type LegacyProjectedHistory = {
  readProjectedMessages(): Promise<readonly HistoryProjectedMessage[]>;
};

type MultiWriterProjectedHistory = {
  readVisiblePrimaries(): Promise<
    readonly {
      readonly primary: HistoryProjectedMessage;
      readonly stateSegments?: readonly HistoryProjectedMessage[];
    }[]
  >;
  listSegments(kind: 'message', businessId: string): Promise<readonly HistoryProjectedMessage[]>;
};

/**
 * Bind the published Roost projection to the Lody history port. The caller owns
 * change subscription and lifecycle; this adapter performs no polling or fallback.
 */
export function createRoostReadPort(
  history: LegacyProjectedHistory | MultiWriterProjectedHistory,
  observe: RoostHistoryPort['observe']
): RoostHistoryPort {
  return {
    readProjectedMessages: async () => {
      if ('readProjectedMessages' in history) {
        return adaptRoostProjectedMessages(await history.readProjectedMessages());
      }
      const primaries = await history.readVisiblePrimaries();
      const rows: HistoryProjectedMessage[] = [];
      const seenBusinessIds = new Set<string>();
      for (const item of primaries) {
        if (seenBusinessIds.has(item.primary.businessId)) continue;
        seenBusinessIds.add(item.primary.businessId);
        const segments = await history.listSegments('message', item.primary.businessId);
        if (segments.length > 0) rows.push(...segments);
        else rows.push(item.primary);
      }
      return adaptRoostProjectedMessages(rows);
    },
    observe,
  };
}
