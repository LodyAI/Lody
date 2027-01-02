import type { WorkspaceAdmissionDescriptor, WorkspaceModeDescriptor } from '@lody/cloud-api';
import type { ObservedLedgerTip, VerifiedLedgerHistory } from './e2ee-ledger-history';
import { Result } from 'effect';
import * as Hex from 'effect/encoding/Hex';
import { Bytes, hasVerifiedTip } from '@lody/e2ee-core/protocol';

/** Unreadable local evidence. Only optional caches may be repaired by deleting them. */
export class E2eeLocalEvidenceCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'E2eeLocalEvidenceCorruptError';
  }
}

/** Valid local evidence that disagrees with another record or the server. This can
 * indicate a rollback, fork or downgrade, so it is never resolved automatically. */
export class E2eeLocalEvidenceConflictError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'E2eeLocalEvidenceConflictError';
  }
}

const corrupt = (message: string) => new E2eeLocalEvidenceCorruptError(message);
const conflict = (message: string) => new E2eeLocalEvidenceConflictError(message);
function parseJson(raw: string, message: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw corrupt(message);
  }
}

/** Durable creation intent and public trust pins, deliberately outside the cache delete list. */
export interface PendingE2eeWorkspace {
  accountId: string;
  requestId: string;
  name: string;
  slug: string;
  /** The user agreed to pay for it. Every retry must ask for the same. */
  paid?: true;
}

const pendingPrefix = (accountId: string) =>
  `lody-e2ee-pending-creation:${encodeURIComponent(accountId)}:`;
const pendingKey = (pending: PendingE2eeWorkspace) =>
  `${pendingPrefix(pending.accountId)}${encodeURIComponent(pending.requestId)}`;
const pinKey = (accountId: string, workspaceId: string) =>
  `lody-e2ee-genesis-pin:${encodeURIComponent(accountId)}:${encodeURIComponent(workspaceId)}`;

function parsePending(raw: string, accountId: string): PendingE2eeWorkspace {
  const value = parseJson(raw, 'Invalid pending encrypted workspace');
  if (
    !value ||
    typeof value !== 'object' ||
    !('accountId' in value) ||
    value.accountId !== accountId ||
    !('requestId' in value) ||
    typeof value.requestId !== 'string' ||
    !('name' in value) ||
    typeof value.name !== 'string' ||
    !('slug' in value) ||
    typeof value.slug !== 'string'
  ) {
    throw corrupt('Invalid pending encrypted workspace');
  }
  return value as PendingE2eeWorkspace;
}

export function listPendingE2eeWorkspaces(
  storage: Storage,
  accountId: string
): PendingE2eeWorkspace[] {
  const prefix = pendingPrefix(accountId);
  const results = new Map<string, PendingE2eeWorkspace>();
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key?.startsWith(prefix)) continue;
    const raw = storage.getItem(key);
    if (raw === null) continue;
    try {
      const pending = parsePending(raw, accountId);
      // A request owns exactly its canonical key. A damaged alias must not
      // resume or shadow another request, nor poison the account's whole list.
      if (key !== pendingKey(pending)) continue;
      results.set(pending.requestId, pending);
    } catch (error) {
      if (!(error instanceof E2eeLocalEvidenceCorruptError)) throw error;
      // Keep the original key and bytes for reconciliation. Only this entry
      // is unavailable; other requests and new request IDs remain usable.
    }
  }
  return [...results.values()].sort((a, b) => a.requestId.localeCompare(b.requestId));
}

export function readPendingE2eeWorkspace(
  storage: Storage,
  accountId: string
): PendingE2eeWorkspace | null {
  return listPendingE2eeWorkspaces(storage, accountId)[0] ?? null;
}

export function savePendingE2eeWorkspace(storage: Storage, pending: PendingE2eeWorkspace): void {
  const key = pendingKey(pending);
  const raw = storage.getItem(key);
  if (raw !== null) {
    const previous = parsePending(raw, pending.accountId);
    if (
      previous.requestId !== pending.requestId ||
      previous.name !== pending.name ||
      previous.slug !== pending.slug
    )
      throw conflict('Creation intent changed');
  }
  // Each request owns its own key. Concurrent windows cannot replace another
  // request, and reconciling one success never clears another unknown result.
  storage.setItem(key, JSON.stringify(pending));
}

export function clearPendingE2eeWorkspace(storage: Storage, pending: PendingE2eeWorkspace): void {
  const key = pendingKey(pending);
  const raw = storage.getItem(key);
  if (raw === null) return;
  const previous = parsePending(raw, pending.accountId);
  if (
    previous.requestId === pending.requestId &&
    previous.name === pending.name &&
    previous.slug === pending.slug
  ) {
    storage.removeItem(key);
    try {
      storage.removeItem(archivedKey(pending));
    } catch {
      // A leftover display marker names a request ID that no longer exists and
      // is never reused; it cannot hide or change any saved request.
    }
  }
}

/** Display-only archive markers, one per request. The request record itself and the
 * host's prepared identity are never rewritten or moved by archiving. */
const archivedPrefix = (accountId: string) =>
  `lody-e2ee-pending-creation-archived:${encodeURIComponent(accountId)}:`;
const archivedKey = (pending: Pick<PendingE2eeWorkspace, 'accountId' | 'requestId'>) =>
  `${archivedPrefix(pending.accountId)}${encodeURIComponent(pending.requestId)}`;

/** True for the storage keys that change an account's creation-request lists. */
export function isPendingE2eeCreationStorageKey(key: string | null): boolean {
  return key === null || key.startsWith('lody-e2ee-pending-creation');
}

/** Saved requests split into the default list and the user's archive. Records saved
 * before archiving existed have no marker and stay active. */
export function listPendingE2eeWorkspacesByArchive(
  storage: Storage,
  accountId: string
): { active: PendingE2eeWorkspace[]; archived: PendingE2eeWorkspace[] } {
  const active: PendingE2eeWorkspace[] = [];
  const archived: PendingE2eeWorkspace[] = [];
  for (const pending of listPendingE2eeWorkspaces(storage, accountId))
    (storage.getItem(archivedKey(pending)) === null ? active : archived).push(pending);
  return { active, archived };
}

/** Move one saved request between the default list and the archive. Only the
 * marker changes; the original request stays exactly as saved, so a restored
 * request resumes the same request ID, name, slug and device identity. Archiving
 * requires the exact saved request; a failed write throws and changes nothing. */
export function setPendingE2eeWorkspaceArchived(
  storage: Storage,
  pending: PendingE2eeWorkspace,
  archived: boolean
): void {
  const key = archivedKey(pending);
  if (archived) {
    const raw = storage.getItem(pendingKey(pending));
    if (raw === null) throw conflict('Creation request is no longer saved');
    const saved = parsePending(raw, pending.accountId);
    if (
      saved.requestId !== pending.requestId ||
      saved.name !== pending.name ||
      saved.slug !== pending.slug
    )
      throw conflict('Creation intent changed');
    storage.setItem(key, '1');
  } else {
    storage.removeItem(key);
  }
  if ((storage.getItem(key) !== null) !== archived)
    throw new Error('Creation request archive state could not be saved');
}

export function readE2eeGenesisPin(
  storage: Storage,
  accountId: string,
  workspaceId: string
): string | null {
  const value = storage.getItem(pinKey(accountId, workspaceId));
  if (value !== null && !/^[0-9a-f]{64}$/.test(value)) throw corrupt('Invalid genesis pin');
  return value;
}

export function saveE2eeGenesisPin(
  storage: Storage,
  accountId: string,
  workspaceId: string,
  hash: string
): void {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid genesis pin');
  const previous = readE2eeGenesisPin(storage, accountId, workspaceId);
  if (previous !== null && previous !== hash) throw conflict('Genesis pin changed');
  storage.setItem(pinKey(accountId, workspaceId), hash);
}

const modeKey = (accountId: string, workspaceId: string) =>
  `lody-workspace-mode-proof:${encodeURIComponent(accountId)}:${encodeURIComponent(workspaceId)}`;
const knownEncryptedKey = (accountId: string, workspaceId: string) =>
  `lody-e2ee-known-mode:${encodeURIComponent(accountId)}:${encodeURIComponent(workspaceId)}`;
const rejectedModeKey = (accountId: string, workspaceId: string) =>
  `lody-e2ee-rejected-mode:${encodeURIComponent(accountId)}:${encodeURIComponent(workspaceId)}`;

/** The server answered this account with something other than a plaintext or
 * legacy admission (a newer, malformed or mismatched mode) while an ordinary
 * runtime was open provisionally. Sticky like a pin: the workspace never opens
 * provisionally again and always waits for authoritative admission. The value
 * is a diagnostic error type only. Returns false when storage refused the write.
 */
export function recordWorkspaceModeRejection(
  storage: Storage,
  accountId: string,
  workspaceId: string,
  reason: string
): boolean {
  try {
    storage.setItem(rejectedModeKey(accountId, workspaceId), reason || 'rejected');
    return true;
  } catch {
    return false;
  }
}

/** Only changes to this workspace's admission evidence can invalidate its runtime. */
export function isWorkspaceModeStorageKey(
  key: string | null,
  accountId: string,
  workspaceId: string
): boolean {
  return (
    key === null ||
    key === modeKey(accountId, workspaceId) ||
    key === pinKey(accountId, workspaceId) ||
    key === knownEncryptedKey(accountId, workspaceId) ||
    key === rejectedModeKey(accountId, workspaceId)
  );
}

function assertEncryptedEvidence(
  storage: Storage,
  accountId: string,
  descriptor: WorkspaceAdmissionDescriptor
): void {
  // The learned-mode marker is independent from the creator's trust pin. It
  // prevents a concurrent plaintext write from erasing knowledge of encryption.
  for (const hash of [
    readE2eeGenesisPin(storage, accountId, descriptor.workspaceId),
    storage.getItem(knownEncryptedKey(accountId, descriptor.workspaceId)),
  ]) {
    if (hash !== null && !/^[0-9a-f]{64}$/.test(hash)) throw corrupt('Invalid encrypted evidence');
    if (
      hash !== null &&
      (!('contentMode' in descriptor) ||
        descriptor.contentMode !== 'e2ee' ||
        descriptor.genesisHash !== hash)
    )
      throw conflict('Workspace mode conflicts with encrypted evidence');
  }
}

function validateDescriptor(descriptor: WorkspaceAdmissionDescriptor): void {
  if (!descriptor || typeof descriptor.workspaceId !== 'string' || !descriptor.workspaceId)
    throw corrupt('Invalid workspace admission proof');
  if ('admission' in descriptor) {
    if (
      descriptor.admission !== 'legacy-unclassified' ||
      'contentMode' in descriptor ||
      'genesisHash' in descriptor ||
      'cryptoOrgId' in descriptor ||
      'contentModeVersion' in descriptor
    )
      throw corrupt('Invalid legacy workspace admission');
    return;
  }
  if (
    descriptor.contentModeVersion !== 1 ||
    (descriptor.contentMode !== 'plaintext' && descriptor.contentMode !== 'e2ee')
  )
    throw corrupt('Invalid workspace mode proof');
  if (
    descriptor.contentMode === 'e2ee' &&
    (!/^[0-9a-f]{64}$/.test(descriptor.genesisHash) ||
      descriptor.cryptoOrgId !== descriptor.genesisHash ||
      descriptor.activation !== 'control-only')
  )
    throw corrupt('Invalid encrypted workspace mode proof');
}

/** What this device retains about one workspace's content mode. */
export interface WorkspaceModeEvidence {
  /** Retained authenticated admission for this account and workspace ID, whatever
   * slug it was saved under: mode is bound to the immutable workspace ID. */
  descriptor: WorkspaceAdmissionDescriptor | null;
  /** A genesis pin, learned encrypted mode or encrypted admission exists. Such a
   * workspace never opens a runtime before authoritative admission. */
  encrypted: boolean;
  /** The server once gave a non-plaintext answer that is not a valid encrypted
   * mode. Also requires authoritative admission, but does not prove encryption. */
  rejected: boolean;
}

/** Read every local mode record for one workspace. Unreadable or contradictory
 * records throw: they can neither prove plaintext nor be ignored. */
export function readWorkspaceModeEvidence(
  storage: Storage,
  accountId: string,
  workspaceId: string
): WorkspaceModeEvidence {
  const pin = readE2eeGenesisPin(storage, accountId, workspaceId);
  const known = storage.getItem(knownEncryptedKey(accountId, workspaceId));
  if (known !== null && !/^[0-9a-f]{64}$/.test(known)) throw corrupt('Invalid encrypted evidence');
  const raw = storage.getItem(modeKey(accountId, workspaceId));
  let descriptor: WorkspaceAdmissionDescriptor | null = null;
  if (raw !== null) {
    const saved = parseJson(raw, 'Invalid workspace mode proof') as {
      workspaceSlug?: unknown;
    } | null;
    if (typeof saved?.workspaceSlug !== 'string') throw corrupt('Invalid workspace mode proof');
    descriptor = readWorkspaceModeProof(storage, accountId, workspaceId, saved.workspaceSlug);
  }
  return {
    descriptor,
    rejected: storage.getItem(rejectedModeKey(accountId, workspaceId)) !== null,
    encrypted:
      pin !== null ||
      known !== null ||
      (descriptor !== null && 'contentMode' in descriptor && descriptor.contentMode === 'e2ee'),
  };
}

/** Before the signed-in account is known: does any account on this device hold
 * evidence that this workspace needs authoritative admission? Only sticky
 * records count; every encrypted admission also writes the learned-mode marker. */
export function hasEncryptedEvidenceForAnyAccount(storage: Storage, workspaceId: string): boolean {
  const suffix = `:${encodeURIComponent(workspaceId)}`;
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (
      key?.endsWith(suffix) &&
      (key.startsWith('lody-e2ee-genesis-pin:') ||
        key.startsWith('lody-e2ee-known-mode:') ||
        key.startsWith('lody-e2ee-rejected-mode:'))
    )
      return true;
  }
  return false;
}

/** An unresolved encrypted creation intent may already own this slug on the server.
 * Unreadable intents cannot name a slug, so they are not evidence here; the
 * creation page owns their repair. */
export function hasPendingE2eeCreationForSlug(
  storage: Storage,
  accountId: string,
  slug: string
): boolean {
  try {
    return listPendingE2eeWorkspaces(storage, accountId).some((pending) => pending.slug === slug);
  } catch {
    return false;
  }
}

/** The saved creation of this slug that may continue by itself. An archived one waits for
 * the user, and an unreadable one is left to the creation page. */
export function findSavedE2eeCreation(
  storage: Storage,
  accountId: string,
  slug: string
): PendingE2eeWorkspace | null {
  try {
    return (
      listPendingE2eeWorkspacesByArchive(storage, accountId).active.find(
        (pending) => pending.slug === slug
      ) ?? null
    );
  } catch {
    return null;
  }
}

/** A previous authenticated response may reopen an immutable mode offline.
 * Unlike workspace-info caches, this evidence is scoped to account, ID and slug.
 */
export function readWorkspaceModeProof(
  storage: Storage,
  accountId: string,
  workspaceId: string,
  workspaceSlug: string
): WorkspaceAdmissionDescriptor | null {
  const raw = storage.getItem(modeKey(accountId, workspaceId));
  if (raw === null) return null;
  const saved = parseJson(raw, 'Invalid workspace mode proof') as {
    accountId?: unknown;
    workspaceSlug?: unknown;
    descriptor?: WorkspaceAdmissionDescriptor;
  } | null;
  const descriptor = saved?.descriptor;
  if (
    saved?.accountId !== accountId ||
    !descriptor ||
    descriptor.workspaceId !== workspaceId ||
    typeof saved.workspaceSlug !== 'string'
  )
    throw corrupt('Invalid workspace mode proof');
  validateDescriptor(descriptor);
  assertEncryptedEvidence(storage, accountId, descriptor);
  return saved.workspaceSlug === workspaceSlug ? descriptor : null;
}

/** Never accept a plaintext downgrade or a different genesis after learning E2EE.
 * Returns false only when a verified ordinary admission could not be cached.
 * Encrypted evidence must be durable; its writes and all validation failures throw.
 */
export function retainWorkspaceModeProof(
  storage: Storage,
  accountId: string,
  workspaceSlug: string,
  descriptor: WorkspaceAdmissionDescriptor
): boolean {
  validateDescriptor(descriptor);
  assertEncryptedEvidence(storage, accountId, descriptor);
  const raw = storage.getItem(modeKey(accountId, descriptor.workspaceId));
  if (raw !== null) {
    const saved = parseJson(raw, 'Invalid workspace mode proof') as { workspaceSlug: string };
    const previous = readWorkspaceModeProof(
      storage,
      accountId,
      descriptor.workspaceId,
      saved.workspaceSlug
    );
    if (
      previous &&
      'contentMode' in previous &&
      (!('contentMode' in descriptor) ||
        previous.contentMode !== descriptor.contentMode ||
        (previous.contentMode === 'e2ee' &&
          descriptor.contentMode === 'e2ee' &&
          previous.genesisHash !== descriptor.genesisHash))
    )
      throw conflict('Immutable workspace mode changed');
    if (
      previous &&
      'admission' in previous &&
      'contentMode' in descriptor &&
      descriptor.contentMode === 'e2ee'
    )
      throw conflict('Legacy workspace cannot become encrypted');
  }
  const encrypted = 'contentMode' in descriptor && descriptor.contentMode === 'e2ee';
  if (encrypted)
    storage.setItem(knownEncryptedKey(accountId, descriptor.workspaceId), descriptor.genesisHash);
  try {
    storage.setItem(
      modeKey(accountId, descriptor.workspaceId),
      JSON.stringify({ accountId, workspaceSlug, descriptor })
    );
  } catch (error) {
    if (encrypted) throw error;
    // Recheck sticky evidence even when the optional offline cache is full.
    assertEncryptedEvidence(storage, accountId, descriptor);
    return false;
  }
  readWorkspaceModeProof(storage, accountId, descriptor.workspaceId, workspaceSlug);
  return true;
}

/** The device host retains a verified encrypted identity for this workspace while
 * this renderer has no record of it. Its genesis becomes the sticky learned-mode
 * marker, so a later restart waits for encrypted admission instead of opening
 * provisionally. Readable conflicting evidence is never replaced.
 */
export function retainHostEncryptedEvidence(
  storage: Storage,
  accountId: string,
  workspaceId: string,
  genesisHash: string
): void {
  if (!/^[0-9a-f]{64}$/.test(genesisHash)) throw corrupt('Invalid encrypted evidence');
  const known = storage.getItem(knownEncryptedKey(accountId, workspaceId));
  if (known === genesisHash) return;
  if (known !== null) throw conflict('Workspace mode conflicts with encrypted evidence');
  storage.setItem(knownEncryptedKey(accountId, workspaceId), genesisHash);
}

/** History-only entry learns that a workspace is encrypted without assigning a slug. */
export function retainEncryptedWorkspaceMode(
  storage: Storage,
  accountId: string,
  descriptor: Extract<WorkspaceModeDescriptor, { contentMode: 'e2ee' }>
): void {
  const raw = storage.getItem(modeKey(accountId, descriptor.workspaceId));
  const slug =
    raw === null
      ? ''
      : (parseJson(raw, 'Invalid workspace mode proof') as { workspaceSlug: string }).workspaceSlug;
  retainWorkspaceModeProof(storage, accountId, slug, descriptor);
}

const observedPrefix = (accountId: string, workspaceId: string) =>
  `lody-e2ee-observed-ledger:${encodeURIComponent(accountId)}:${encodeURIComponent(workspaceId)}:`;

function observedCheckpoints(
  storage: Storage,
  accountId: string,
  workspaceId: string
): ObservedLedgerTip[] {
  const points = new Map<number, ObservedLedgerTip>();
  const prefix = observedPrefix(accountId, workspaceId);
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key?.startsWith(prefix)) continue;
    const raw = storage.getItem(key);
    if (raw === null) continue;
    const value = parseJson(raw, 'Invalid observed ledger checkpoint') as ObservedLedgerTip;
    if (
      !value ||
      !/^[0-9a-f]{64}$/.test(value.genesisHash) ||
      !/^[0-9a-f]{64}$/.test(value.headHash) ||
      !Number.isSafeInteger(value.length) ||
      value.length < 1
    )
      throw corrupt('Invalid observed ledger checkpoint');
    const previous = points.get(value.length);
    if (
      previous &&
      (previous.genesisHash !== value.genesisHash || previous.headHash !== value.headHash)
    )
      throw conflict('Conflicting observed ledger checkpoints');
    points.set(value.length, value);
  }
  const result = [...points.values()].sort((a, b) => a.length - b.length);
  if (result.some((point) => point.genesisHash !== result[0]!.genesisHash))
    throw conflict('Conflicting observed genesis');
  return result;
}

export function readObservedLedgerTip(
  storage: Storage,
  accountId: string,
  workspaceId: string
): ObservedLedgerTip | null {
  return observedCheckpoints(storage, accountId, workspaceId).at(-1) ?? null;
}

/** A signed snapshot only retains the head hash it attests. A locally retained
 * original at the observed position proves that earlier checkpoint without
 * weakening the snapshot's own endpoint check. */
function hasVerifiedRecordCheckpoint(
  history: VerifiedLedgerHistory,
  previous: ObservedLedgerTip
): boolean {
  return history.records.some(
    (record) => record.index === previous.length - 1 && record.hash === previous.headHash
  );
}

/** Retain only the locally verified prefix, never an unread server endpoint.
 * Returns false while a paged refresh has not reached the last observed record.
 */
export function retainObservedLedgerTip(
  storage: Storage,
  accountId: string,
  workspaceId: string,
  history: VerifiedLedgerHistory
): boolean {
  let pending = false;
  for (const previous of observedCheckpoints(storage, accountId, workspaceId)) {
    if (
      previous.genesisHash !== history.page.genesisHash ||
      history.page.checkpoint.length < previous.length
    )
      throw conflict('Ledger history rolled back');
    if (history.view.length < previous.length) {
      pending = true;
      continue;
    }
    const viewHasCheckpoint = Result.getOrThrow(
      hasVerifiedTip(history.view, {
        length: previous.length,
        head: Result.getOrThrow(Bytes.recordHash(Result.getOrThrow(Hex.decode(previous.headHash)))),
      })
    );
    if (!viewHasCheckpoint && !hasVerifiedRecordCheckpoint(history, previous))
      throw conflict('Ledger history changed');
  }
  if (pending) return false;
  const head = Hex.encode(history.view.head.toBytes());
  if (!head || history.page.workspaceId !== workspaceId)
    throw new Error('Invalid verified history');
  // Immutable per-checkpoint keys keep another window's newer observation even
  // if both windows read the previous maximum before either writes.
  storage.setItem(
    `${observedPrefix(accountId, workspaceId)}${history.view.length}:${head}`,
    JSON.stringify({
      genesisHash: history.page.genesisHash,
      headHash: head,
      length: history.view.length,
    } satisfies ObservedLedgerTip)
  );
  return true;
}

const keysWithPrefix = (storage: Storage, prefix: string): string[] => {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
};

/** Delete only unreadable optional caches for this account: mode proofs and observed
 * checkpoints. Pins, known-encrypted markers and creation intents are never touched;
 * a valid record that conflicts is evidence and stays. Returns the number removed. */
export function repairUnreadableE2eeCaches(storage: Storage, accountId: string): number {
  let removed = 0;
  const account = encodeURIComponent(accountId);
  for (const key of keysWithPrefix(storage, `lody-workspace-mode-proof:${account}:`)) {
    let workspaceId: string;
    try {
      workspaceId = decodeURIComponent(key.slice(key.lastIndexOf(':') + 1));
    } catch {
      continue; // Not a key this module wrote; leave it untouched.
    }
    const raw = storage.getItem(key);
    if (raw === null) continue;
    let slug: unknown;
    try {
      slug = (JSON.parse(raw) as { workspaceSlug?: unknown } | null)?.workspaceSlug;
    } catch {
      slug = undefined;
    }
    try {
      if (typeof slug !== 'string') throw corrupt('Invalid workspace mode proof');
      readWorkspaceModeProof(storage, accountId, workspaceId, slug);
    } catch (error) {
      if (!(error instanceof E2eeLocalEvidenceCorruptError)) continue;
      // Corrupt sticky evidence is not this cache; keep the proof as a downgrade guard.
      try {
        readE2eeGenesisPin(storage, accountId, workspaceId);
        const known = storage.getItem(knownEncryptedKey(accountId, workspaceId));
        if (known !== null && !/^[0-9a-f]{64}$/.test(known)) continue;
      } catch {
        continue;
      }
      storage.removeItem(key);
      removed += 1;
    }
  }
  for (const key of keysWithPrefix(storage, `lody-e2ee-observed-ledger:${account}:`)) {
    const raw = storage.getItem(key);
    if (raw === null) continue;
    let value: Partial<ObservedLedgerTip> | null = null;
    try {
      value = JSON.parse(raw) as Partial<ObservedLedgerTip> | null;
    } catch {
      value = null;
    }
    if (
      !value ||
      typeof value.genesisHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(value.genesisHash) ||
      typeof value.headHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(value.headHash) ||
      !Number.isSafeInteger(value.length) ||
      (value.length ?? 0) < 1
    ) {
      storage.removeItem(key);
      removed += 1;
    }
  }
  return removed;
}

/** User-confirmed recovery after support verifies the server ledger: forget the
 * history position this device last observed for one workspace. This also hides a
 * genuine rollback, so it is never automatic. Pins and mode markers stay. */
export function resetObservedLedgerProgress(
  storage: Storage,
  accountId: string,
  workspaceId: string
): number {
  const keys = keysWithPrefix(storage, observedPrefix(accountId, workspaceId));
  for (const key of keys) storage.removeItem(key);
  return keys.length;
}

/** Rebuild unreadable renderer identity markers only from the host's independently
 * retained, verified ledger. Readable conflicting evidence is never replaced.
 * Readable evidence needs no native access. The host's narrow read owns temporary
 * lifetime and never grants status/content access or creates a new identity.
 */
export async function recoverE2eeWorkspaceIdentity(input: {
  storage: Storage;
  accountId: string;
  workspaceId: string;
  runtime?: Pick<import('@lody/platform').E2eeWorkspaceRuntime, 'account' | 'readIdentity'>;
  isCurrent: () => boolean;
}): Promise<void> {
  const { storage, accountId, workspaceId, runtime, isCurrent } = input;
  if (!isCurrent()) throw conflict('Workspace identity must be checked again');
  repairUnreadableE2eeCaches(storage, accountId);
  try {
    readWorkspaceModeEvidence(storage, accountId, workspaceId);
    return;
  } catch (error) {
    // Only unreadable sticky markers need the native identity. Readable conflicts
    // and storage/optional-cache errors remain failures, never pin replacement.
    if (
      !(error instanceof E2eeLocalEvidenceCorruptError) ||
      !['Invalid genesis pin', 'Invalid encrypted evidence'].includes(error.message)
    )
      throw error;
  }
  if (!runtime?.readIdentity) throw conflict('Workspace identity must be checked again');
  let status: { workspaceId: string; genesisHash: string };
  try {
    if ((await runtime.account())?.userId !== accountId)
      throw conflict('Workspace identity must be checked again');
    status = await runtime.readIdentity({ accountId, workspaceId });
    if ((await runtime.account())?.userId !== accountId)
      throw conflict('Workspace identity must be checked again');
  } catch (cause) {
    // Without a verified host identity, neither a server response nor cache
    // repair may supply the pin. Keep the native failure for diagnostics.
    throw new E2eeLocalEvidenceConflictError('Workspace identity must be checked again', { cause });
  }
  if (
    !isCurrent() ||
    status.workspaceId !== workspaceId ||
    !/^[0-9a-f]{64}$/.test(status.genesisHash)
  )
    throw conflict('Workspace identity must be checked again');
  const hash = status.genesisHash;
  const damaged: { key: string; raw: string }[] = [];
  for (const key of [pinKey(accountId, workspaceId), knownEncryptedKey(accountId, workspaceId)]) {
    const raw = storage.getItem(key);
    if (raw === null) continue;
    if (/^[0-9a-f]{64}$/.test(raw)) {
      if (raw !== hash) throw conflict('Workspace mode conflicts with encrypted evidence');
    } else damaged.push({ key, raw });
  }
  // Even if a sticky field is unreadable, a readable proof still constrains the
  // identity. Do not delete an ordinary proof or a different encrypted genesis.
  const rawProof = storage.getItem(modeKey(accountId, workspaceId));
  if (rawProof !== null) {
    let saved: { accountId?: unknown; descriptor?: WorkspaceAdmissionDescriptor } | null = null;
    try {
      saved = JSON.parse(rawProof);
      if (saved?.descriptor) validateDescriptor(saved.descriptor);
    } catch {
      saved = null; // Optional unreadable proof is handled by cache repair below.
    }
    if (
      saved?.descriptor &&
      saved.accountId === accountId &&
      saved.descriptor.workspaceId === workspaceId
    ) {
      const descriptor = saved.descriptor;
      if (
        !('contentMode' in descriptor) ||
        descriptor.contentMode !== 'e2ee' ||
        descriptor.genesisHash !== hash
      )
        throw conflict('Workspace mode conflicts with encrypted evidence');
    }
  }
  for (const point of observedCheckpoints(storage, accountId, workspaceId)) {
    if (point.genesisHash !== hash) throw conflict('Conflicting observed genesis');
  }
  // Save every original before replacing any marker. Quota/permission failures
  // leave the originals in place. Archives are outside ordinary cache cleanup.
  for (const original of damaged) {
    const key = `lody-e2ee-evidence-archive:${crypto.randomUUID()}`;
    const raw = JSON.stringify(original);
    storage.setItem(key, raw);
    if (storage.getItem(key) !== raw) throw corrupt('Identity archive could not be saved');
  }
  for (const original of damaged) storage.setItem(original.key, hash);
  repairUnreadableE2eeCaches(storage, accountId);
}
