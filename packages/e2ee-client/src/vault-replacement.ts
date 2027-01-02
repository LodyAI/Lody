/** Whole-vault replacement: every workspace proves its new R before any old R is
 * revoked, and the old vault retires last. */
import { Cause, Effect, Exit, Result, type Scope } from 'effect';
import {
  Bytes,
  RecoveryVaults,
  type readWorkspaceRecoveryProgress,
  type EpochStagedGroup,
  type PasswordKdfParams,
  type RecoveryCredentialRegistration,
  type RecoverySubmitResult,
  type RecoveryVault,
  type WorkspaceRecoveryInput,
} from '@lody/e2ee-core';
import {
  readLatestPasswordWraps,
  hashRecordBytes,
  parseRecoveryFile,
} from '@lody/e2ee-core/protocol';
import { RecoveryVaultLocalStore, type RecoveryVaultStore } from '@lody/e2ee-core/services';
import type { E2eePasskeyPort } from '@lody/platform/e2ee-passkey';
import { fromHex, toHex } from './bytes';
import { createVaultWithPasskey, unlockVaultWithPasskey } from './passkey-unlock';

/** Summary of unlock methods known for an account vault without holding V. */
export interface RecoveryVaultMethodsSummary {
  readonly hasFile: boolean;
  readonly hasPassword: boolean;
  readonly hasPasskey: boolean | null;
}

const methodsSummaryKey = (vaultId: string) => `vault-v1/${vaultId}/methods-summary`;

const parseMethodsSummary = (
  raw: Uint8Array | null
): {
  readonly revision: number;
  readonly hasPasskey: boolean;
  readonly hasPassword: boolean;
} | null => {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(raw));
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      !('revision' in value) ||
      !('hasPasskey' in value) ||
      !('hasPassword' in value) ||
      typeof value.revision !== 'number' ||
      typeof value.hasPasskey !== 'boolean' ||
      typeof value.hasPassword !== 'boolean'
    )
      return null;
    return {
      revision: value.revision,
      hasPasskey: value.hasPasskey,
      hasPassword: value.hasPassword,
    };
  } catch {
    return null;
  }
};

/** Persist non-secret unlock-method metadata for an exact index revision in local storage. */
export const syncVaultMethodsSummary = (
  vault: RecoveryVault,
  known?: { readonly revision: number; readonly hasPasskey: boolean; readonly hasPassword: boolean }
) =>
  Effect.gen(function* () {
    const summary = known
      ? known
      : yield* Effect.map(vault.readIndex(), (current) => ({
          revision: current.header?.revision ?? -1,
          hasPasskey: (current.value.passkeys?.length ?? 0) > 0,
          hasPassword: current.value.password !== undefined,
        }));
    const encoded = new TextEncoder().encode(JSON.stringify(summary));
    const key = methodsSummaryKey(vault.vaultId);
    const before = yield* vault.local.read(key);
    yield* Effect.ignore(vault.local.compareAndSwap(key, before, encoded));
  });

/**
 * Read known unlock methods for `vaultId` without holding V.
 * When `isReplacing` is true, an uninitialized shell vault (no file, no password, no index)
 * reports all-false so callers offer Abandon only, and a passkey-created replacement with
 * index rev 0 and no local summary infers `hasPasskey: true`.
 */
export const readVaultMethods = (input: {
  readonly vaultId: string;
  readonly store: RecoveryVaultStore['Service'];
  readonly local: RecoveryVaultLocalStore['Service'];
  readonly isReplacing?: boolean;
}): Effect.Effect<RecoveryVaultMethodsSummary, unknown> =>
  Effect.gen(function* () {
    const [fileEntry, firstWraps, summaryRaw, remoteIndex] = yield* Effect.all(
      [
        input.store.readEntry(input.vaultId, input.vaultId),
        // The first page of password slots does not depend on the index, so read it alongside.
        readLatestPasswordWraps(input.store, input.vaultId, -1, 1),
        input.local.read(methodsSummaryKey(input.vaultId)),
        typeof input.store.readIndex === 'function'
          ? input.store.readIndex(input.vaultId)
          : Effect.succeed(null),
      ],
      { concurrency: 'unbounded' }
    );
    const hasFile = fileEntry !== null;
    const summary = parseMethodsSummary(summaryRaw);
    const remoteRevision = remoteIndex?.revision ?? -1;
    if (summary !== null && summary.revision === remoteRevision) {
      return {
        hasFile,
        hasPassword: summary.hasPassword,
        hasPasskey: summary.hasPasskey,
      };
    }
    const hasPassword =
      firstWraps.length > 0 ||
      (yield* readLatestPasswordWraps(input.store, input.vaultId, remoteRevision, 1, 8)).length > 0;
    if (input.isReplacing) {
      if (!hasFile && remoteIndex === null) {
        return { hasFile: false, hasPassword: false, hasPasskey: false };
      }
      if (!hasFile && !hasPassword && remoteIndex !== null && summary === null) {
        return { hasFile: false, hasPassword: false, hasPasskey: true };
      }
    }
    return {
      hasFile,
      hasPassword,
      hasPasskey: summary?.hasPasskey ?? null,
    };
  });

export type RecoveryWorkspaceStatus =
  /** This device made no backup. `restored`: it was admitted through the current backup,
   * whose recovery device is still active, so the workspace has one all the same. */
  | { readonly kind: 'notSet'; readonly restored?: true }
  | { readonly kind: 'saved' }
  | { readonly kind: 'verified'; readonly update: number }
  /** Its recovery device was revoked. This vault can never cover it again; a new one can. */
  | { readonly kind: 'revoked' }
  | { readonly kind: 'unknown' };

/** One workspace's recovery status from this device's journal, which needs no V, and its
 * stored verified ledger. A key update after the test shows only at the next real test. */
export const recoveryWorkspaceStatus = Effect.fnUntraced(function* (
  progress:
    | Pick<
        Effect.Success<ReturnType<typeof readWorkspaceRecoveryProgress>>[number],
        'stage' | 'testedEpoch' | 'recoveryDevice' | 'restoredBy'
      >
    | undefined,
  /** The workspace's devices in the verified ledger, by transport key and deviceId. */
  ledgerDevices: Effect.Effect<
    readonly { readonly key: string; readonly deviceId?: string; readonly kind: string }[],
    unknown
  >
): Effect.fn.Return<RecoveryWorkspaceStatus> {
  if (!progress) return { kind: 'notSet' };
  if (progress.stage === 'unknown') return { kind: 'unknown' };
  if (progress.stage === 'restored') {
    const active = yield* Effect.orElseSucceed(ledgerDevices, () => []);
    return active.some((row) => row.kind === 'recovery' && row.deviceId === progress.restoredBy)
      ? { kind: 'notSet', restored: true }
      : { kind: 'notSet' };
  }
  if (progress.recoveryDevice === null) return { kind: 'saved' };
  const devices = yield* Effect.exit(ledgerDevices);
  if (Exit.isFailure(devices)) return { kind: 'unknown' };
  if (!devices.value.some((row) => row.kind === 'recovery' && row.key === progress.recoveryDevice))
    return { kind: 'revoked' };
  return progress.stage === 'recoverable' && progress.testedEpoch !== null
    ? { kind: 'verified', update: progress.testedEpoch }
    : { kind: 'saved' };
});

/** The service's replacement bookkeeping. It never decides trust. */
export interface RecoveryVaultReplacement {
  readonly state: () => Effect.Effect<
    { readonly current: string | null; readonly replacing: string | null },
    unknown
  >;
  readonly reserve: (vaultId: string) => Effect.Effect<void, unknown>;
  readonly finish: (oldVaultId: string, newVaultId: string) => Effect.Effect<void, unknown>;
  readonly abandon: (vaultId: string) => Effect.Effect<void, unknown>;
}

/** How a one-step replacement creates its new vault. */
export type VaultReplacementCreate =
  | {
      readonly method: 'password';
      readonly password: string;
      readonly kdf?: PasswordKdfParams;
    }
  | {
      readonly method: 'passkey';
      readonly port: E2eePasskeyPort;
      readonly label: string;
    }
  | {
      readonly method: 'file';
      readonly persist: (file: Uint8Array) => Effect.Effect<Uint8Array, unknown>;
    };

/** How a resumed replacement unlocks `state.replacing`. */
export type VaultReplacementUnlock =
  | { readonly method: 'file'; readonly file: Uint8Array }
  | { readonly method: 'passkey'; readonly port: E2eePasskeyPort }
  | { readonly method: 'password'; readonly password: string };

const ACCESS_LOSS_CODES = new Set([
  'e2ee_device_revoked',
  'e2ee_member_removed',
  'device_revoked',
  'member_removed',
  'revoked',
  'removed',
  'unauthorized',
]);
const ACCESS_LOSS_REASONS = new Set(['unauthorized', 'revoked', 'removed']);

/** True only when an error proves this device lost access to the workspace (revoked,
 * removed or unauthorized), never for transient network/503/storage failures. */
export const isVaultWorkspaceAccessLoss = (error: unknown): boolean => {
  const queue: unknown[] = [error];
  for (let seen = 0; queue.length > 0 && seen < 64; seen++) {
    const current = queue.shift();
    if (!current) continue;
    if (
      current instanceof Error &&
      (current.message === 'e2ee_device_revoked' || current.message === 'e2ee_member_removed')
    )
      return true;
    if (typeof current === 'object') {
      const record = current as {
        _tag?: unknown;
        code?: unknown;
        reason?: unknown;
        cause?: unknown;
      };
      if (record._tag === 'PersonalAccessLoss') return true;
      if (record._tag !== 'BackendError') {
        if (typeof record.code === 'string' && ACCESS_LOSS_CODES.has(record.code)) return true;
        if (typeof record.reason === 'string' && ACCESS_LOSS_REASONS.has(record.reason))
          return true;
      }
      if (Cause.isCause(current)) {
        for (const reason of current.reasons) {
          if (Cause.isFailReason(reason)) queue.push(reason.error);
          else if (Cause.isDieReason(reason)) queue.push(reason.defect);
        }
      } else if ('cause' in record && record.cause !== undefined) {
        queue.push(record.cause);
      }
    }
  }
  return false;
};

/** One workspace's recovery owner, bound to the new vault. */
export interface VaultReplacementWorkspace {
  readonly name: string;
  readonly setup: () => Effect.Effect<
    { readonly outcome: string; readonly status: { readonly recoverable: boolean } },
    unknown
  >;
  readonly revokeOtherRecoveryDevices: (request?: {
    readonly compromised?: boolean;
  }) => Effect.Effect<{ readonly outcome: string }, unknown>;
}

/** A device acts only on workspaces it belongs to. The rest keep their old R, so the
 * warning must name them. */
export const planVaultReplacement = <W extends { readonly id: string }>(
  account: readonly W[],
  device: ReadonlySet<string>
) => ({
  covered: account.filter((workspace) => device.has(workspace.id)),
  uncovered: account.filter((workspace) => !device.has(workspace.id)),
});

export type VaultReplacementResult =
  /** `unconfirmed`: abandoned where this device cannot tell whether a new R remains active. */
  | { readonly outcome: 'Committed'; readonly unconfirmed?: true }
  /** Stopped at this workspace. Rerunning resumes; nothing is signed twice. */
  | { readonly outcome: 'Pending'; readonly step: 'setup' | 'revoke'; readonly workspace: string };

/** Safe to rerun from any point: each step resumes from its own durable journal. */
export const replaceAccountVault = Effect.fnUntraced(function* (input: {
  readonly workspaces: readonly VaultReplacementWorkspace[];
  /** A suspected leak: revoke first, accepting a gap in recovery. Retirement stays last. */
  readonly compromised?: boolean;
  /** Make the new vault current. Runs once every old R is revoked. */
  readonly finish: () => Effect.Effect<void, unknown>;
}) {
  const pending = (step: 'setup' | 'revoke', workspace: string): VaultReplacementResult => ({
    outcome: 'Pending',
    step,
    workspace,
  });
  const skipped = new Set<VaultReplacementWorkspace>();
  if (input.compromised)
    for (const workspace of input.workspaces) {
      const attempt = yield* Effect.result(
        workspace.revokeOtherRecoveryDevices({ compromised: true })
      );
      if (Result.isFailure(attempt)) {
        if (isVaultWorkspaceAccessLoss(attempt.failure)) {
          skipped.add(workspace);
          continue;
        }
        return yield* Effect.fail(attempt.failure);
      }
      if (attempt.success.outcome !== 'Committed') return pending('revoke', workspace.name);
    }
  for (const workspace of input.workspaces) {
    if (skipped.has(workspace)) continue;
    const attempt = yield* Effect.result(workspace.setup());
    if (Result.isFailure(attempt)) {
      if (isVaultWorkspaceAccessLoss(attempt.failure)) {
        skipped.add(workspace);
        continue;
      }
      return yield* Effect.fail(attempt.failure);
    }
    if (attempt.success.outcome !== 'Committed' || !attempt.success.status.recoverable)
      return pending('setup', workspace.name);
  }
  for (const workspace of input.workspaces) {
    if (skipped.has(workspace)) continue;
    const attempt = yield* Effect.result(workspace.revokeOtherRecoveryDevices());
    if (Result.isFailure(attempt)) {
      if (isVaultWorkspaceAccessLoss(attempt.failure)) {
        skipped.add(workspace);
        continue;
      }
      return yield* Effect.fail(attempt.failure);
    }
    if (attempt.success.outcome !== 'Committed') return pending('revoke', workspace.name);
  }
  yield* input.finish();
  return { outcome: 'Committed' } satisfies VaultReplacementResult as VaultReplacementResult;
});

export type OwnRecoveryRevocation = { readonly outcome: string; readonly unconfirmed?: true };

/** Give up an unfinished replacement on the device that started it: only its journal
 * tells a new R from an old one. Another device can still retire the vault, but the result
 * is then `unconfirmed`. The older vault is untouched. */
export const abandonVaultReplacement = Effect.fnUntraced(function* (input: {
  readonly workspaces: readonly {
    readonly name: string;
    readonly revokeOwnRecoveryDevice: () => Effect.Effect<OwnRecoveryRevocation, unknown>;
  }[];
  /** Retire the unfinished vault. Runs once every new R is revoked. */
  readonly abandon: () => Effect.Effect<void, unknown>;
}) {
  let unconfirmed = false;
  for (const workspace of input.workspaces) {
    const attempt = yield* Effect.result(workspace.revokeOwnRecoveryDevice());
    if (Result.isFailure(attempt)) {
      if (isVaultWorkspaceAccessLoss(attempt.failure)) continue;
      return yield* Effect.fail(attempt.failure);
    }
    if (attempt.success.outcome !== 'Committed')
      return {
        outcome: 'Pending',
        step: 'revoke',
        workspace: workspace.name,
      } satisfies VaultReplacementResult as VaultReplacementResult;
    if (attempt.success.unconfirmed) unconfirmed = true;
  }
  yield* input.abandon();
  return {
    outcome: 'Committed',
    ...(unconfirmed ? { unconfirmed } : {}),
  } satisfies VaultReplacementResult as VaultReplacementResult;
});

const normalizePasskeyLabel = (label: string) => {
  const normalized = label.trim().replace(/\s+/gu, ' ');
  if (!normalized || normalized.length > 64) return null;
  return normalized;
};

/**
 * Create a file-wrapped vault, verify byte-for-byte readback from `persist`, reopen it
 * from those readback bytes, and wipe every temporary file buffer on any exit or interrupt.
 */
export const createVaultWithVerifiedFile = Effect.fnUntraced(function* (input: {
  readonly locator: string;
  readonly persist: (file: Uint8Array) => Effect.Effect<Uint8Array, unknown>;
  readonly beforeUpload?: (vaultId: string) => Effect.Effect<void, unknown>;
}) {
  const vaults = yield* RecoveryVaults;
  let saved: Uint8Array = new Uint8Array();
  return yield* Effect.gen(function* () {
    const created = yield* vaults.create({
      locator: input.locator,
      persistFile: (file) =>
        Effect.acquireUseRelease(
          Effect.sync(() => new Uint8Array(file)),
          (copy) =>
            input.persist(copy).pipe(
              Effect.flatMap((read) => {
                saved = new Uint8Array(read);
                if (read !== copy) read.fill(0);
                return saved.length === file.length && saved.every((byte, i) => byte === file[i])
                  ? Effect.void
                  : Effect.fail({ code: 'storage' });
              })
            ),
          (copy) => Effect.sync(() => copy.fill(0))
        ),
      ...(input.beforeUpload ? { beforeUpload: input.beforeUpload } : {}),
    });
    return yield* Effect.gen(function* () {
      const reopened = yield* vaults.open({ recoveryFile: saved, locator: input.locator });
      if (reopened.vaultId !== created.vault.vaultId)
        return yield* Effect.fail({ code: 'authentication' });
      return reopened;
    }).pipe(Effect.ensuring(Effect.sync(() => created.recoveryFile.fill(0))));
  }).pipe(Effect.ensuring(Effect.sync(() => saved.fill(0))));
});

/**
 * One-step whole-vault replacement: reserve and create the new vault (password, passkey
 * or file), prove every covered workspace, revoke old Rs, and promote the new vault in
 * one scoped operation. Scope exit wipes V and all temporary key material.
 */
export const replaceAccountVaultOneStep = Effect.fnUntraced(function* (input: {
  readonly locator: string;
  readonly create: VaultReplacementCreate;
  readonly compromised: boolean;
  readonly replacement: RecoveryVaultReplacement;
  readonly openWorkspaces: (
    vault: RecoveryVault,
    local: RecoveryVaultLocalStore['Service']
  ) => Effect.Effect<readonly VaultReplacementWorkspace[], unknown, Scope.Scope>;
}) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const state = yield* input.replacement.state();
      if (!state.current) return yield* Effect.fail({ code: 'missing' });
      if (state.replacing !== null && typeof state.replacing !== 'string')
        return yield* Effect.fail({ code: 'storage' });
      if (state.replacing) return yield* Effect.fail({ code: 'replacing' });
      const current = state.current;
      const vaults = yield* RecoveryVaults;
      const local = yield* RecoveryVaultLocalStore;
      let vault: RecoveryVault;
      let knownSummary:
        | { readonly revision: number; readonly hasPasskey: boolean; readonly hasPassword: boolean }
        | undefined;
      if (input.create.method === 'password') {
        const created = yield* vaults.createWithPassword({
          locator: input.locator,
          password: input.create.password,
          ...(input.create.kdf ? { kdf: input.create.kdf } : {}),
          beforeUpload: input.replacement.reserve,
        });
        vault = created.vault;
        knownSummary = { revision: 0, hasPasskey: false, hasPassword: true };
      } else if (input.create.method === 'passkey') {
        const label = normalizePasskeyLabel(input.create.label);
        if (!label) return yield* Effect.fail({ code: 'invalid-input' });
        const created = yield* createVaultWithPasskey({
          port: input.create.port,
          label,
          create: ({ vaultId, registration, assertion, label: verifiedLabel }) =>
            vaults.createWithPasskey({
              vaultId,
              locator: input.locator,
              registration,
              assertion,
              label: verifiedLabel,
              beforeUpload: input.replacement.reserve,
            }),
        });
        vault = created.vault;
        knownSummary = { revision: 0, hasPasskey: true, hasPassword: false };
      } else {
        vault = yield* createVaultWithVerifiedFile({
          locator: input.locator,
          persist: input.create.persist,
          beforeUpload: input.replacement.reserve,
        });
      }
      yield* Effect.ignore(syncVaultMethodsSummary(vault, knownSummary));
      const workspaces = yield* input.openWorkspaces(vault, local);
      const outcome = yield* replaceAccountVault({
        workspaces,
        compromised: input.compromised,
        finish: () =>
          Effect.gen(function* () {
            yield* vault.ensureIndex();
            yield* input.replacement.finish(current, vault.vaultId);
          }),
      });
      yield* Effect.ignore(syncVaultMethodsSummary(vault));
      return outcome;
    })
  );
});

/**
 * Resume an unfinished replacement by unlocking `state.replacing` (never `state.current`),
 * verifying its vault ID, and rerunning workspace setup/revocation to finish.
 */
export const continueAccountVaultReplacementWorkflow = Effect.fnUntraced(function* (input: {
  readonly locator: string;
  readonly unlock: VaultReplacementUnlock;
  readonly compromised: boolean;
  readonly replacement: RecoveryVaultReplacement;
  readonly openWorkspaces: (
    vault: RecoveryVault,
    local: RecoveryVaultLocalStore['Service']
  ) => Effect.Effect<readonly VaultReplacementWorkspace[], unknown, Scope.Scope>;
}) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const { current, replacing } = yield* input.replacement.state();
      if (!current || !replacing) return yield* Effect.fail({ code: 'missing' });
      const vaults = yield* RecoveryVaults;
      const local = yield* RecoveryVaultLocalStore;
      let vault: RecoveryVault;
      if (input.unlock.method === 'file') {
        const source = input.unlock.file;
        vault = yield* Effect.acquireUseRelease(
          Effect.sync(() => new Uint8Array(source)),
          (file) =>
            Effect.gen(function* () {
              const vaultId = yield* Effect.try({
                try: () => {
                  const parsed = parseRecoveryFile(file);
                  try {
                    return parsed.vaultId;
                  } finally {
                    parsed.unlock.fill(0);
                  }
                },
                catch: (error) => error,
              });
              if (vaultId !== replacing) return yield* Effect.fail({ code: 'authentication' });
              return yield* vaults.open({ recoveryFile: file, locator: input.locator });
            }),
          (file) => Effect.sync(() => file.fill(0))
        );
      } else if (input.unlock.method === 'passkey') {
        vault = yield* unlockVaultWithPasskey({
          port: input.unlock.port,
          open: ({ vaultId, credential }) =>
            vaultId !== replacing
              ? Effect.fail({ code: 'authentication' })
              : vaults.openWithPasskey({ vaultId, locator: input.locator, credential }),
        });
      } else {
        vault = yield* vaults.openWithPassword({
          vaultId: replacing,
          locator: input.locator,
          password: input.unlock.password,
        });
      }
      if (vault.vaultId !== replacing) return yield* Effect.fail({ code: 'authentication' });
      const workspaces = yield* input.openWorkspaces(vault, local);
      const outcome = yield* replaceAccountVault({
        workspaces,
        compromised: input.compromised,
        finish: () =>
          Effect.gen(function* () {
            yield* vault.ensureIndex();
            yield* input.replacement.finish(current, replacing);
          }),
      });
      yield* Effect.ignore(syncVaultMethodsSummary(vault));
      return outcome;
    })
  );
});

/**
 * Give up an unfinished replacement without unlocking V: revoke any admitted `R_new`
 * recorded in this device's local journal, then retire the reserved vault.
 */
export const abandonAccountVaultReplacementWorkflow = Effect.fnUntraced(function* (input: {
  readonly replacement: Pick<RecoveryVaultReplacement, 'state' | 'abandon'>;
  readonly openAbandonWorkspaces: (
    vaultId: string,
    local: RecoveryVaultLocalStore['Service']
  ) => Effect.Effect<
    readonly {
      readonly name: string;
      readonly revokeOwnRecoveryDevice: () => Effect.Effect<OwnRecoveryRevocation, unknown>;
    }[],
    unknown,
    Scope.Scope
  >;
}) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const { replacing } = yield* input.replacement.state();
      if (!replacing) return { outcome: 'None' as const };
      const local = yield* RecoveryVaultLocalStore;
      const workspaces = yield* input.openAbandonWorkspaces(replacing, local);
      return yield* abandonVaultReplacement({
        workspaces,
        abandon: () => input.replacement.abandon(replacing),
      });
    })
  );
});

/** Submit a recovery record to the service, which registers R's credential hash with
 * R's admission. A record refused for its position reports Conflict; a failure stays
 * unknown, and core resends the same original. */
export const recoverySubmitOriginal =
  (input: {
    readonly append: (request: {
      readonly requestId: string;
      readonly recordHex: string;
      /** The admission's exact possession evidence; absent for other records. */
      readonly evidenceHex?: string;
      readonly credentialHash?: string;
    }) => Effect.Effect<{ readonly status: 'committed' | 'conflict' }, unknown>;
    readonly refresh: () => Effect.Effect<void, unknown>;
  }) =>
  (
    record: Uint8Array,
    registration: RecoveryCredentialRegistration | null,
    evidence: Uint8Array | null
  ) =>
    Effect.gen(function* () {
      const reply = yield* input.append({
        requestId: toHex(hashRecordBytes(record).toBytes()),
        recordHex: toHex(record),
        ...(evidence ? { evidenceHex: toHex(evidence) } : {}),
        ...(registration ? { credentialHash: toHex(registration.recoveryCredentialHash) } : {}),
      });
      yield* input.refresh();
      return {
        outcome: reply.status === 'committed' ? 'Committed' : 'Conflict',
        record: new Uint8Array(record),
      } satisfies RecoverySubmitResult as RecoverySubmitResult;
    });

/** Read R's envelope from its mailbox as R. After a new admission nothing may be there
 * yet, so ask this device to deliver once. A delivery still on its way is Pending, not a
 * failure. */
export const recoveryFetchEnvelope =
  (input: {
    readonly mailbox: (credential: string) => {
      readonly fetch: (
        epoch: number,
        cursor: string | null,
        limit: number
      ) => Effect.Effect<
        {
          readonly items: readonly { readonly sender: string; readonly frame: Uint8Array }[];
        },
        unknown
      >;
    };
    readonly deliver: () => Effect.Effect<void, unknown>;
    /** The committed staged group, when no envelope waits in the mailbox. */
    readonly staged?: (
      credential: string,
      epoch: number
    ) => Effect.Effect<EpochStagedGroup | null, unknown>;
  }): WorkspaceRecoveryInput['fetchCurrentEnvelope'] =>
  (_recipient, epoch, _identity, credential) =>
    Effect.gen(function* () {
      const mailbox = input.mailbox(toHex(credential));
      let page = yield* mailbox.fetch(epoch, null, 100);
      if (page.items.length === 0) {
        yield* input.deliver();
        page = yield* mailbox.fetch(epoch, null, 100);
      }
      const row = page.items[0];
      if (!row) {
        const staged = input.staged ? yield* input.staged(toHex(credential), epoch) : null;
        return staged ? { staged } : ({ pending: true } as const);
      }
      return {
        sender: yield* Effect.fromResult(Bytes.deviceId(fromHex(row.sender))),
        frame: row.frame,
      };
    }).pipe(Effect.ensuring(Effect.sync(() => credential.fill(0))));
