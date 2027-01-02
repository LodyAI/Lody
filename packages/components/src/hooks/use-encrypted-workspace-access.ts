import { useAtomValue } from 'jotai';
import { useEffect, useMemo } from 'react';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { usePlatform, usePlatformWorkspaces } from '@lody/platform/react';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useE2eeAccountId } from '@/lib/e2ee-account';
import { accountPairingHints } from '@/lib/e2ee-account-pairing-ipc';
import { classifyE2eeControlFailure } from '@/lib/e2ee-control-failure';
import { e2eeAccessLoss } from '@/lib/e2ee-member-removal';
import {
  e2eeWorkspaceAccess,
  e2eeWorkspaceAccessKey,
  setE2eeWorkspaceAccess,
  type E2eeWorkspaceAccess,
} from '@/lib/e2ee-workspace-access';
import { useExternalSnapshot } from '@/lib/external-snapshot';

/** The menus and Home ask at the same time; the host answers once. */
const reading = new Set<string>();

/** Only a definite answer counts: a busy, locked or unreachable host says nothing about the
 * workspace. */
async function readAccess(runtime: E2eeWorkspaceRuntime, accountId: string, workspaceId: string) {
  const key = e2eeWorkspaceAccessKey(accountId, workspaceId);
  const known = e2eeWorkspaceAccess.getSnapshot().get(key);
  if (known === 'open' || known === 'refused' || reading.has(key)) return;
  reading.add(key);
  let access: E2eeWorkspaceAccess = known ?? 'unknown';
  try {
    await runtime.readIdentity!({ accountId, workspaceId });
    access = 'open';
  } catch (error) {
    if (
      classifyE2eeControlFailure(error).kind === 'approval-required' ||
      e2eeAccessLoss(error) === 'e2ee_device_revoked'
    )
      access = 'missing';
  } finally {
    reading.delete(key);
  }
  // Whatever happened to the workspace meanwhile is newer than this answer.
  if (e2eeWorkspaceAccess.getSnapshot().get(key) === known)
    setE2eeWorkspaceAccess(accountId, workspaceId, access);
}

/** Which of the account's encrypted workspaces open here, which this device cannot open yet,
 * and whether the host still has to answer about one for the first time. One that nobody could
 * check is left out of all three. */
export function useEncryptedWorkspaceAccess() {
  const directory = usePlatformWorkspaces();
  const encrypted = useMemo(() => accountPairingHints(directory), [directory]);
  const accountId = useE2eeAccountId(encrypted.length > 0);
  const runtime = usePlatform().e2eeWorkspaces?.runtime;
  const active = useAtomValue(activeWorkspaceRuntimeAtom);
  const openId = active?.contentMode === 'e2ee' ? active.workspaceId : undefined;
  const access = useExternalSnapshot(e2eeWorkspaceAccess);
  useEffect(() => {
    if (!accountId || !openId) return;
    if (e2eeWorkspaceAccess.getSnapshot().get(e2eeWorkspaceAccessKey(accountId, openId)) === 'open')
      return;
    setE2eeWorkspaceAccess(accountId, openId, 'open');
  }, [accountId, openId]);
  useEffect(() => {
    if (!accountId || !runtime?.readIdentity) return undefined;
    const read = () => {
      for (const { workspaceId } of encrypted) void readAccess(runtime, accountId, workspaceId);
    };
    read();
    // Another window may have let this device in.
    window.addEventListener('focus', read);
    return () => window.removeEventListener('focus', read);
    // The device that let this one into the workspace just opened may have ticked others, too.
  }, [accountId, encrypted, openId, runtime]);
  return useMemo(() => {
    const others = accountId
      ? encrypted.flatMap((workspace) => {
          if (workspace.workspaceId === openId) return [];
          const known = access.get(e2eeWorkspaceAccessKey(accountId, workspace.workspaceId));
          return [{ workspace, known }];
        })
      : [];
    return {
      accountId,
      opened: encrypted.filter(
        ({ workspaceId }) =>
          workspaceId === openId ||
          others.some(
            ({ workspace, known }) => workspace.workspaceId === workspaceId && known === 'open'
          )
      ),
      unopened: others.flatMap(({ workspace, known }) =>
        known === 'missing' || known === 'refused' ? [workspace] : []
      ),
      reading: Boolean(runtime?.readIdentity) && others.some(({ known }) => known === undefined),
    };
  }, [access, accountId, encrypted, openId, runtime]);
}
