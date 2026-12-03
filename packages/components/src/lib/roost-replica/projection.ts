import type { UpdateRef } from '@loro-dev/roost';
import {
  isPrimarySegmentId,
  stateTargetTurnId,
  toApplicationJson,
  type VisibleMessageEntry,
  type VisiblePrimaryPage,
} from '@loro-dev/roost/lody-history';
import {
  applyRoostPermissionResponses,
  collectPendingPermissionRequestIds,
  createRoostDirectoryRow,
  normalizeRoostSessionEntry,
  parseRoostPermissionResponse,
  projectRoostEntry,
  stripMutableUserTurnFields,
  type RoostPermissionResponseRecord,
  type SessionDirectoryRow,
  type SessionEntry,
  type SessionHistoryDirectoryPage,
} from '@lody/shared/session-data';
import { jsonValueEqual } from '../json-value-equal';
import {
  HEX_32,
  hex,
  readCurrentBackwardState,
  unhex,
  type OpenedLocalReplica,
} from './storage';

export function projectVisibleEntryWithoutPermissions(item: VisibleMessageEntry): SessionEntry {
  const primaryContent = toApplicationJson(item.primary.content);
  const stateContents = item.states.map((state) => toApplicationJson(state.content));
  const projected = projectRoostEntry(
    primaryContent,
    hex(item.primary.turnId),
    stateContents,
    undefined,
    { businessId: item.primary.businessId, strictState: false }
  );
  return normalizeRoostSessionEntry(item.primary.businessId, projected);
}

export async function projectVisibleEntries(
  local: OpenedLocalReplica,
  visible: readonly VisibleMessageEntry[]
): Promise<SessionEntry[]> {
  const permissionCache = new Map<string, Promise<RoostPermissionResponseRecord[]>>();
  const loadResponses = (requestId: string): Promise<RoostPermissionResponseRecord[]> => {
    let pending = permissionCache.get(requestId);
    if (!pending) {
      pending = local.history.listPermissionResponses(requestId).then((messages) => {
        const parsed: RoostPermissionResponseRecord[] = [];
        for (const msg of messages) {
          if (local.encrypted && hex(msg.owner) !== local.localOwnerHex) continue;
          const recordItem = parseRoostPermissionResponse(
            requestId,
            toApplicationJson(msg.content),
            msg.sealed
          );
          if (recordItem) parsed.push(recordItem);
        }
        return parsed;
      });
      permissionCache.set(requestId, pending);
    }
    return pending;
  };

  const entries: SessionEntry[] = [];
  for (const item of visible) {
    const primaryContent = toApplicationJson(item.primary.content);
    const stateContents = item.states.map((state) => toApplicationJson(state.content));
    let projected = projectRoostEntry(
      primaryContent,
      hex(item.primary.turnId),
      stateContents,
      undefined,
      { businessId: item.primary.businessId, strictState: false }
    );
    const pendingRequestIds = collectPendingPermissionRequestIds(projected);
    if (pendingRequestIds.length) {
      const responses = (
        await Promise.all(pendingRequestIds.map((id) => loadResponses(id)))
      ).flat();
      if (responses.length) {
        projected = applyRoostPermissionResponses(
          projected,
          responses,
          local.encrypted ? { requireE2eeIntent: true } : undefined
        );
      }
    }
    entries.push(normalizeRoostSessionEntry(item.primary.businessId, projected));
  }
  return entries;
}

export async function classifyAppliedRemoteUpdates(
  local: OpenedLocalReplica,
  applied: readonly UpdateRef[]
): Promise<{ kind: 'changed'; ids: string[] } | { kind: 'structure' } | undefined> {
  if (applied.length === 0) return undefined;
  try {
    const byTurnId = new Map<string, { turnId: Uint8Array; hasCreate: boolean }>();
    for (const update of applied) {
      const key = hex(update.turnId);
      const existing = byTurnId.get(key);
      if (existing) {
        if (update.seq === 0n) existing.hasCreate = true;
      } else {
        byTurnId.set(key, { turnId: update.turnId, hasCreate: update.seq === 0n });
      }
    }
    const changedIds = new Set<string>();
    for (const { turnId, hasCreate } of byTurnId.values()) {
      const snap = await local.stream.readTurn(turnId);
      if (snap.kind !== 'found') return { kind: 'structure' };
      const envelope = toApplicationJson(snap.turn.content);
      if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
        return { kind: 'structure' };
      }
      const env = envelope as Record<string, unknown>;
      const meta = env.lodyHistory;
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
        return { kind: 'structure' };
      }
      const metaObj = meta as Record<string, unknown>;
      const kind = metaObj.kind;
      const businessId = metaObj.businessId;
      const segmentId = metaObj.segmentId;
      if (
        metaObj.version !== '1' ||
        typeof kind !== 'string' ||
        typeof businessId !== 'string' ||
        typeof segmentId !== 'string'
      ) {
        return { kind: 'structure' };
      }
      if (kind === 'supersession') return { kind: 'structure' };
      if (kind === 'message') {
        if (isPrimarySegmentId(segmentId)) {
          if (hasCreate) return { kind: 'structure' };
          changedIds.add(businessId);
          continue;
        }
        if (stateTargetTurnId(segmentId)) {
          changedIds.add(businessId);
          continue;
        }
        return { kind: 'structure' };
      }
      if (kind === 'permission_response') {
        const payload = env.content;
        if (
          payload &&
          typeof payload === 'object' &&
          !Array.isArray(payload) &&
          typeof (payload as Record<string, unknown>).assistantBusinessId === 'string' &&
          (payload as Record<string, unknown>).assistantBusinessId
        ) {
          changedIds.add((payload as Record<string, unknown>).assistantBusinessId as string);
          continue;
        }
        return { kind: 'structure' };
      }
      return { kind: 'structure' };
    }
    if (changedIds.size > 0) return { kind: 'changed', ids: [...changedIds] };
    return undefined;
  } catch {
    return { kind: 'structure' };
  }
}

export async function decodeCursor(
  local: OpenedLocalReplica,
  cursor: string
): Promise<Uint8Array> {
  if (HEX_32.test(cursor)) return unhex(cursor);
  if (cursor.startsWith('id:')) {
    const businessId = cursor.slice(3);
    if (businessId) {
      const found = await local.history.readVisiblePrimaryTurnIdsByBusinessIds([businessId]);
      const turnId = found.get(businessId)?.at(-1);
      if (turnId) return turnId;
    }
  }
  throw new Error('Roost history page cursor is stale or unknown');
}

export async function filterLatestVisibleEntries(
  local: OpenedLocalReplica,
  items: readonly VisibleMessageEntry[]
): Promise<VisibleMessageEntry[]> {
  const businessIds = [...new Set(items.map((item) => item.primary.businessId))];
  if (businessIds.length === 0) return [];
  const latestByBusinessId = new Map<string, Uint8Array>();
  for (let offset = 0; offset < businessIds.length; offset += 256) {
    const batch = await local.history.readVisiblePrimaryTurnIdsByBusinessIds(
      businessIds.slice(offset, offset + 256)
    );
    for (const [businessId, turnIds] of batch) {
      const latest = turnIds.at(-1);
      if (latest) latestByBusinessId.set(businessId, latest);
    }
  }
  return items.filter((item) => {
    const latest = latestByBusinessId.get(item.primary.businessId);
    return latest !== undefined && hex(latest) === hex(item.primary.turnId);
  });
}

export async function toDirectoryPage(
  local: OpenedLocalReplica,
  page: VisiblePrimaryPage,
  currentStreamUrl: string | undefined,
  forward?: { readonly hasPreviousCursor: boolean }
): Promise<SessionHistoryDirectoryPage> {
  const latestEntries = await filterLatestVisibleEntries(local, page.entries);
  const projected = await projectVisibleEntries(local, latestEntries);
  const rows: SessionDirectoryRow[] = projected.map((entry, idx) =>
    createRoostDirectoryRow(
      undefined,
      entry,
      latestEntries[idx] ? hex(latestEntries[idx]!.primary.turnId) : undefined
    )
  );
  if (forward) {
    const olderCursor =
      forward.hasPreviousCursor && page.oldestTurnId ? hex(page.oldestTurnId) : null;
    const forwardCursor = page.hasMore && page.newestTurnId ? hex(page.newestTurnId) : null;
    return {
      rows,
      hasMoreOlder: olderCursor !== null,
      cursor: olderCursor,
      hasMoreNewer: forwardCursor !== null,
      forwardCursor,
    };
  }
  const back = await readCurrentBackwardState(local, currentStreamUrl);
  const moreBehind = page.hasMore || !(back?.reachedStart ?? false);
  const cursor = page.oldestTurnId && moreBehind ? hex(page.oldestTurnId) : null;
  return {
    rows,
    hasMoreOlder: cursor !== null,
    cursor,
  };
}

export async function findMatchingPrimarySegment(
  local: OpenedLocalReplica,
  businessId: string,
  normalizedEntry: unknown
): Promise<{ matched: { turnId: Uint8Array }; active: boolean } | 'conflict' | undefined> {
  const primaries = (await local.history.listSegments('message', businessId)).filter((seg) =>
    isPrimarySegmentId(seg.segmentId)
  );
  if (primaries.length === 0) return undefined;
  let fallbackMatch: { turnId: Uint8Array } | undefined;
  for (let i = primaries.length - 1; i >= 0; i -= 1) {
    const candidate = primaries[i]!;
    if (!jsonValueEqual(toApplicationJson(candidate.content), normalizedEntry)) continue;
    const superseded = await local.history.isSuperseded(candidate.turnId);
    if (!superseded) return { matched: candidate, active: true };
    fallbackMatch ??= candidate;
  }
  if (fallbackMatch) {
    const visible = await local.history.readVisibleByBusinessId(businessId);
    const latestVisible = visible.at(-1);
    const sameInput =
      latestVisible !== undefined &&
      jsonValueEqual(
        stripMutableUserTurnFields(toApplicationJson(latestVisible.primary.content)),
        stripMutableUserTurnFields(normalizedEntry)
      );
    return { matched: fallbackMatch, active: sameInput };
  }
  return 'conflict';
}
