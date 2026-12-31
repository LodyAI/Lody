import { useEffect, useRef, useState } from 'react';
import { notifyWorkspaceRecoveryChanged } from '@/components/settings/e2ee/recovery-changes';
import { writeRecoveryFileChecked } from '@/components/settings/e2ee/recovery-file-checked';
import {
  useRecoveryPort,
  type RecoveryPlan,
  type RecoveryUnlockMethod,
  type RecoveryUnlockOptions,
} from '@/components/settings/e2ee/recovery-port';
import { backUpWorkspace } from '@/components/settings/e2ee/back-up-workspace';
import { createRecoveryVault } from '@/components/settings/e2ee/create-recovery-vault';
import { planWithVault } from '@/components/settings/e2ee/plan-with-vault';
import { recoveryUnlockMethods } from '@/components/settings/e2ee/recovery-unlock-methods';
import { replaceLostVault } from '@/components/settings/e2ee/replace-lost-vault';
import type { WorkspaceBackup } from '@/components/settings/e2ee/workspace-backup';
import { usePoll } from './use-poll';

const POLL_MS = 2_000;

/** What one press asks the host for. */
type Attempt = {
  method: RecoveryUnlockMethod;
  options?: RecoveryUnlockOptions;
  /** The person asked to keep the passkey on a phone nearby. */
  nearby?: true;
};

/** Why recovery is not set up yet. `stopped`: the person closed the system prompt.
 * `waiting`: sent, but not tested yet. `leftOut`: a new recovery took the place of the old
 * one, but does not open this workspace. Without an attempt, the state could not be read. */
type UnfinishedRecovery = {
  why: 'stopped' | 'waiting' | 'leftOut' | 'failed';
  code: string;
  attempt?: Attempt;
};

/**
 * First-time recovery for one workspace over the host's port: creates the account's vault,
 * or uses the one it has, and backs the workspace up from it. Only a press starts an
 * attempt, and one that stopped waits for the next press. Work already started finishes
 * after the step has gone; it then only tells the other screens.
 */
export function useRecoverySetup({
  workspaceId,
  accountId,
  justCreated,
  onDone,
  onSkip,
}: {
  workspaceId: string;
  accountId?: string | null;
  justCreated: boolean;
  onDone: () => void;
  onSkip: () => void;
}) {
  const port = useRecoveryPort();
  const [known, setKnown] = useState<{ plan: RecoveryPlan; passkey: boolean }>();
  const [picked, setPicked] = useState<RecoveryUnlockMethod>();
  const [created, setCreated] = useState<RecoveryUnlockMethod>();
  /** The person cannot open the account's vault any more: a new one takes its place. */
  const [lost, setLost] = useState(false);
  const [unfinished, setUnfinished] = useState<UnfinishedRecovery>();
  const [busy, setBusy] = useState(false);

  // There is one way out, and none once the step has gone: a late answer must not move
  // the person.
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const leave = (out: () => void) => {
    if (!open.current) return;
    open.current = false;
    out();
  };

  const waysToCreate = (passkey: boolean): readonly RecoveryUnlockMethod[] => [
    ...(passkey && port?.createWithPasskey ? (['passkey'] as const) : []),
    ...(port?.createWithPassword ? (['password'] as const) : []),
    ...(port?.create ? (['file'] as const) : []),
  ];

  const statusIn = (plan: RecoveryPlan) =>
    plan.covered.find((workspace) => workspace.id === workspaceId)?.status.kind;

  const read = async () => {
    if (!port) return leave(onSkip);
    try {
      const [plan, passkey] = await Promise.all([
        port.plan(),
        port.passkeyAvailable().catch(() => false),
      ]);
      const status = statusIn(plan);
      // Only Settings goes on from here, and they need the workspace open: Home asks again.
      const needsSettings =
        plan.replacing ||
        status === 'revoked' ||
        (plan.hasVault && recoveryUnlockMethods(plan.methods, passkey).length === 0);
      if (plan.hasVault && status === 'verified') {
        notifyWorkspaceRecoveryChanged(accountId);
        leave(onDone);
      } else if (
        (justCreated && needsSettings) ||
        (!plan.hasVault && waysToCreate(passkey).length === 0)
      ) {
        leave(onSkip);
      } else if (status) {
        setKnown({ plan, passkey });
      }
      // The host cannot back up a new workspace before it lists it: the next read may.
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code.includes('e2ee_recovery_disabled')) leave(onSkip);
      else setUnfinished({ why: 'failed', code });
    }
  };
  usePoll(!known && !unfinished, POLL_MS, read, undefined, true);

  const hasVault = known?.plan.hasVault === true && !lost;
  const methods: readonly RecoveryUnlockMethod[] = !known
    ? []
    : hasVault
      ? recoveryUnlockMethods(known.plan.methods, known.passkey)
      : waysToCreate(known.passkey);

  const run = async (attempt: Attempt) => {
    if (busy || !port || !known || !open.current) return;
    const { method, options, nearby } = attempt;
    setBusy(true);
    let vaultCreated = false;
    let backup: WorkspaceBackup | 'leftOut' | undefined;
    let next: UnfinishedRecovery | undefined;
    try {
      if (lost) {
        backup = await replaceLostVault(port.replacement!, workspaceId, method, options);
        // Either way the account has the new one now.
        if (backup === 'done' || backup === 'leftOut')
          writeRecoveryFileChecked(accountId, method === 'file' ? Date.now() : null);
      } else if (hasVault) {
        backup = await backUpWorkspace(port, workspaceId, method, options);
        if (backup === 'done' && method === 'file') writeRecoveryFileChecked(accountId, Date.now());
      } else {
        const vault = await createRecoveryVault({
          // Only the methods this host can create are offered. It names a passkey itself.
          create: () =>
            method === 'passkey'
              ? port.createWithPasskey!(
                  undefined,
                  workspaceId,
                  nearby && { allowOtherDevice: true }
                )
              : method === 'password'
                ? port.createWithPassword!(options!.password!)
                : port.create!(),
          onCreated: () => {
            vaultCreated = true;
            // From here on another press must use this vault, never create a second one.
            setCreated(method);
            setKnown((now) => now && { ...now, plan: planWithVault(now.plan, method) });
          },
          port,
          method,
          options,
          // Testing a new file means choosing it again, which the step asks for first.
          workspaceId: method === 'file' ? undefined : workspaceId,
        });
        backup = vault ? vault.backup : 'cancelled';
      }
      if (backup && backup !== 'done')
        next = { why: backup === 'cancelled' ? 'stopped' : backup, code: '', attempt };
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code.includes('e2ee_recovery_cancelled')) next = { why: 'stopped', code: '', attempt };
      // Another device created the vault meanwhile: read it, then offer to use it.
      else if (code.includes('e2ee_recovery_exists')) setKnown(undefined);
      else next = { why: 'failed', code, attempt };
    }
    if (vaultCreated || backup === 'done' || backup === 'leftOut' || backup === 'waiting')
      notifyWorkspaceRecoveryChanged(accountId);
    if (lost && next) {
      // Nothing changed when the person closed the prompt. Otherwise the new vault may have
      // been reserved already, and then only Settings can finish the replacement.
      if (next.why === 'stopped') next = undefined;
      else {
        const plan = await port.plan().catch(() => known.plan);
        setKnown((now) => now && { ...now, plan });
      }
    }
    setUnfinished(next);
    if (backup === 'done') leave(onDone);
    // Still busy on the way out, so the next screen cannot be raced by another press.
    if (open.current) setBusy(false);
  };

  return {
    /** False where this host has no recovery: there is nothing to show. */
    available: port !== undefined,
    /** Undefined until the host can back this workspace up. */
    plan: known?.plan,
    /** The backup lost this workspace for good; only replacing it covers it again. */
    revoked: known !== undefined && statusIn(known.plan) === 'revoked',
    /** The method that created the vault just now, in this step. */
    created,
    lost,
    methods,
    method: picked && methods.includes(picked) ? picked : methods[0],
    busy,
    unfinished,
    pick: (method: RecoveryUnlockMethod) => {
      setPicked(method);
      setUnfinished(undefined);
    },
    /** Absent where nothing can be lost yet, or this host cannot put another in its place. */
    replaceLost:
      hasVault && !created && port?.replacement && waysToCreate(known.passkey).length > 0
        ? () => {
            setLost(true);
            setPicked(undefined);
            setUnfinished(undefined);
          }
        : undefined,
    run: (attempt: Attempt) => void run(attempt),
    retry: () => {
      if (unfinished?.attempt) void run(unfinished.attempt);
      else setUnfinished(undefined);
    },
    // Every press counts: nothing else can move a person whose way out failed.
    skip: () => {
      open.current = false;
      onSkip();
    },
  };
}
