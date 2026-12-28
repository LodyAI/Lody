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
  isValidRoostPrimaryContent,
  normalizeRoostSessionEntry,
  parseRoostPermissionResponse,
  projectRoostEntry,
  selectAuthoritativeRoostPrimary,
  stripMutableUserTurnFields,
  type RoostPermissionResponseRecord,
  type SessionDirectoryRow,
  type SessionEntry,
  type SessionHistoryDirectoryPage,
} from '@lody/shared/session-data';
import { jsonValueEqual } from '../json-value-equal';
import { HEX_32, hex, readCurrentBackwardState, unhex, type OpenedLocalReplica } from './storage';

function isAssistantPrimaryContent(content: unknown): boolean {
  return (
    content !== null &&
    typeof content === 'object' &&
    !Array.isArray(content) &&
    (content as Record<string, unknown>).role === 'assistant'
  );
}

function requiresSameOwnerStates(
  item: VisibleMessageEntry,
  primaryContent: unknown,
  encrypted: boolean
): boolean {
  if (!item.primary.sealed) return true;
  if (!encrypted) return false;
  if (isAssistantPrimaryContent(primaryContent)) return true;
  const role =
    primaryContent !== null && typeof primaryContent === 'object' && !Array.isArray(primaryContent)
      ? (primaryContent as Record<string, unknown>).role
      : undefined;
  return role !== 'user' && role !== 'system';
}

function filterTrustedStates(
  item: VisibleMessageEntry,
  primaryContent: unknown,
  encrypted: boolean
) {
  if (!requiresSameOwnerStates(item, primaryContent, encrypted)) {
    return item.states;
  }
  const primaryOwnerHex = hex(item.primary.owner);
  return item.states.filter((state) => hex(state.owner) === primaryOwnerHex);
}

export function selectAuthoritativeVisibleEntry(
  local: OpenedLocalReplica,
  entries: readonly VisibleMessageEntry[]
): VisibleMessageEntry | undefined {
  return selectAuthoritativeRoostPrimary(entries, {
    encrypted: local.encrypted,
    getContent: (item) => toApplicationJson(item.primary.content),
    getBusinessId: (item) => item.primary.businessId,
    isLocalOwner: (item) => hex(item.primary.owner) === local.localOwnerHex,
    preferLocalAssistant: false,
  });
}

export async function selectAuthoritativePrimaryTurnIds(
  local: OpenedLocalReplica,
  batch: ReadonlyMap<string, readonly Uint8Array[]>,
  knownItems?: readonly VisibleMessageEntry[]
): Promise<Map<string, Uint8Array>> {
  const selected = new Map<string, Uint8Array>();
  const groups: Array<{
    readonly businessId: string;
    readonly turnIds: readonly Uint8Array[];
  }> = [];
  const knownByTurnHex = new Map<string, VisibleMessageEntry>();
  if (knownItems) {
    for (const item of knownItems) {
      knownByTurnHex.set(hex(item.primary.turnId), item);
    }
  }
  const missingTurnIds: Uint8Array[] = [];
  const missingSeen = new Set<string>();

  for (const [businessId, turnIds] of batch) {
    if (turnIds.length === 0) continue;
    groups.push({ businessId, turnIds });
    for (const turnId of turnIds) {
      const turnHex = hex(turnId);
      if (!knownByTurnHex.has(turnHex) && !missingSeen.has(turnHex)) {
        missingSeen.add(turnHex);
        missingTurnIds.push(turnId);
      }
    }
  }

  if (groups.length > 0) {
    const loadedByTurnHex = new Map<string, { content: unknown; ownerHex: string }>();
    for (let offset = 0; offset < missingTurnIds.length; offset += 256) {
      const loaded = await local.history.readVisibleMessagesByTurnIds(
        missingTurnIds.slice(offset, offset + 256)
      );
      for (const msg of loaded) {
        loadedByTurnHex.set(hex(msg.turnId), {
          content: toApplicationJson(msg.content),
          ownerHex: hex(msg.owner),
        });
      }
    }
    for (const { businessId, turnIds } of groups) {
      const candidates: Array<{ turnId: Uint8Array; content: unknown; ownerHex: string }> = [];
      for (const turnId of turnIds) {
        const turnHex = hex(turnId);
        const known = knownByTurnHex.get(turnHex);
        if (known) {
          candidates.push({
            turnId,
            content: toApplicationJson(known.primary.content),
            ownerHex: hex(known.primary.owner),
          });
        } else {
          const loaded = loadedByTurnHex.get(turnHex);
          if (loaded) {
            candidates.push({ turnId, content: loaded.content, ownerHex: loaded.ownerHex });
          }
        }
      }
      const winner = selectAuthoritativeRoostPrimary(candidates, {
        encrypted: local.encrypted,
        getContent: (candidate) => candidate.content,
        getBusinessId: () => businessId,
        isLocalOwner: (candidate) => candidate.ownerHex === local.localOwnerHex,
        preferLocalAssistant: false,
      });
      if (winner) {
        selected.set(businessId, winner.turnId);
      }
    }
  }

  return selected;
}

export function projectVisibleEntryWithoutPermissions(
  item: VisibleMessageEntry,
  options?: { readonly encrypted?: boolean }
): SessionEntry {
  const primaryContent = toApplicationJson(item.primary.content);
  const trustedStates = filterTrustedStates(item, primaryContent, options?.encrypted === true);
  const primaryOwnerHex = hex(item.primary.owner);
  const projected = projectRoostEntry(
    primaryContent,
    hex(item.primary.turnId),
    trustedStates.map((state) => toApplicationJson(state.content)),
    undefined,
    {
      businessId: item.primary.businessId,
      strictState: false,
      encrypted: options?.encrypted === true,
      isPrimaryOwnerState: (index) => hex(trustedStates[index]!.owner) === primaryOwnerHex,
    }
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
    if (!isValidRoostPrimaryContent(primaryContent, item.primary.businessId)) continue;
    const trustedStates = filterTrustedStates(item, primaryContent, local.encrypted);
    const primaryOwnerHex = hex(item.primary.owner);
    let projected = projectRoostEntry(
      primaryContent,
      hex(item.primary.turnId),
      trustedStates.map((state) => toApplicationJson(state.content)),
      undefined,
      {
        businessId: item.primary.businessId,
        strictState: false,
        encrypted: local.encrypted,
        isPrimaryOwnerState: (index) => hex(trustedStates[index]!.owner) === primaryOwnerHex,
      }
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

export async function decodeCursor(local: OpenedLocalReplica, cursor: string): Promise<Uint8Array> {
  if (HEX_32.test(cursor)) return unhex(cursor);
  if (cursor.startsWith('id:')) {
    const businessId = cursor.slice(3);
    if (businessId) {
      const found = await local.history.readVisiblePrimaryTurnIdsByBusinessIds([businessId]);
      const selected = await selectAuthoritativePrimaryTurnIds(local, found);
      const turnId = selected.get(businessId);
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
    for (const [businessId, selected] of await selectAuthoritativePrimaryTurnIds(
      local,
      batch,
      items
    )) {
      latestByBusinessId.set(businessId, selected);
    }
  }
  return items.filter((item) => {
    if (
      !isValidRoostPrimaryContent(toApplicationJson(item.primary.content), item.primary.businessId)
    )
      return false;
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
    const latestVisible = selectAuthoritativeVisibleEntry(local, visible);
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
