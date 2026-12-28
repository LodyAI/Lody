import { useCallback, useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { usePlatform, usePlatformSession } from '@lody/platform/react';
import type {
  E2eeMachineSharingChange,
  E2eeMachineSharingView,
  E2eeWorkspaceRuntime,
} from '@lody/platform';
import type { MachineId, WorkspaceId } from '@lody/shared';
import { Alert } from '@lody/ui/alert';
import { Button } from '@lody/ui/button';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import {
  workspaceContentModeAtom,
  type WorkspaceContentMode,
} from '@/atoms/workspace-content-mode';
import { useResolvedWorkspaceScope } from '@/hooks/use-resolved-workspace-scope';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { getLocalProjectVisibilityKey } from '@/lib/visible-local-project-index';
import { useTranslation } from 'react-i18next';
import {
  notifyE2eeMachineSharingChanged,
  subscribeE2eeLedgerChanges,
} from '../../../providers/e2ee-runtime-notifications';
import {
  MachineSharingPanel,
  sharingIssue,
  type SharingIssue,
  type SharingProject,
} from './machine-sharing-panel';

type Intent = {
  generation: string;
  requestId: string;
  change: E2eeMachineSharingChange;
  conflict?: boolean;
};
/** Scoped native workflow: failures and pending originals affect this panel only. */
export function MachineSharingController({
  accountId,
  workspaceId,
  machineId,
  runtime,
  projects,
  onOpenProject,
  onAddFolder,
  onRemoveProject,
}: {
  accountId: string;
  workspaceId: string;
  machineId: string;
  runtime?: E2eeWorkspaceRuntime;
  projects: readonly SharingProject[];
  onOpenProject?: (localProjectId: string) => void;
  onAddFolder?: () => void;
  onRemoveProject?: (project: SharingProject) => void;
}) {
  const [view, setView] = useState<E2eeMachineSharingView>();
  const [issue, setIssue] = useState<SharingIssue>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const intent = useRef<Intent | undefined>(undefined);
  const writing = useRef(false),
    active = useRef(false),
    readId = useRef(0);
  const load = useCallback(
    async (afterWrite = false) => {
      if (writing.current && !afterWrite) return undefined;
      const id = ++readId.current;
      setLoading(true);
      try {
        if (!runtime?.readMachineSharing) throw new Error('e2ee_machine_sharing_unsupported');
        const next = await runtime.readMachineSharing(workspaceId, machineId);
        if (!active.current || id !== readId.current) return undefined;
        setView(next);
        if (intent.current && intent.current.generation !== next.generation) {
          intent.current = undefined;
          setIssue('generation');
        } else {
          if (next.pendingRequest && (!intent.current || intent.current.conflict))
            intent.current = { generation: next.generation, ...next.pendingRequest };
          setIssue(
            next.unavailable
              ? 'unavailable'
              : intent.current?.conflict
                ? 'conflict'
                : next.pendingRequest || intent.current
                  ? 'pending'
                  : undefined
          );
        }
        return next;
      } catch (cause) {
        if (active.current && id === readId.current) {
          const known = sharingIssue(cause);
          setIssue(
            known === 'notOwned' || known === 'notShared' || known === 'unsupported'
              ? known
              : 'unavailable'
          );
          if (known === 'notOwned' || known === 'notShared' || known === 'unsupported')
            setView(undefined);
        }
        return undefined;
      } finally {
        if (active.current && id === readId.current) setLoading(false);
      }
    },
    [machineId, runtime, workspaceId]
  );
  const invalidateRead = useCallback(() => {
    ++readId.current;
  }, []);
  useEffect(() => {
    active.current = true;
    void load();
    const refresh = () => {
      void load();
    };
    const unsubscribe = subscribeE2eeLedgerChanges(accountId, workspaceId, refresh);
    window.addEventListener('focus', refresh);
    return () => {
      active.current = false;
      invalidateRead();
      unsubscribe();
      window.removeEventListener('focus', refresh);
    };
  }, [accountId, workspaceId, load, invalidateRead]);
  const publish = async (selected: Intent) => {
    if (writing.current || !view?.canManage || !runtime?.updateMachineSharing) return;
    writing.current = true;
    ++readId.current;
    intent.current = selected;
    setBusy(true);
    setIssue(undefined);
    setLoading(false);
    try {
      const reply = await runtime.updateMachineSharing(
        workspaceId,
        machineId,
        selected.generation,
        selected.requestId,
        selected.change
      );
      if (!active.current) return;
      if (reply.status === 'saved') {
        intent.current = undefined;
        await load(true);
        notifyE2eeMachineSharingChanged(accountId, workspaceId);
      } else if (reply.status === 'conflict') {
        intent.current = { ...selected, conflict: true };
        setIssue('conflict');
      } else if (reply.status === 'removed') {
        intent.current = undefined;
        setIssue('removed');
      } else setIssue('pending');
    } catch (cause) {
      if (active.current) {
        const nextIssue = sharingIssue(cause);
        if (nextIssue === 'conflict') intent.current = { ...selected, conflict: true };
        setIssue(nextIssue);
      }
    } finally {
      writing.current = false;
      if (active.current) setBusy(false);
    }
  };
  const change = (next: E2eeMachineSharingChange) => {
    if (
      !view ||
      intent.current ||
      (issue && issue !== 'generation') ||
      loading ||
      !view.canManage ||
      view.unavailable
    )
      return;
    void publish({
      generation: view.generation,
      requestId: crypto.randomUUID().replaceAll('-', ''),
      change: next,
    });
  };
  return (
    <MachineSharingPanel
      view={view}
      projects={projects}
      onOpenProject={onOpenProject}
      onAddFolder={onAddFolder}
      onRemoveProject={onRemoveProject}
      busy={busy}
      loading={loading}
      issue={issue}
      retryable={!!intent.current}
      pendingChange={intent.current?.change ?? view?.pendingRequest?.change}
      onChange={change}
      onRefresh={() => {
        void load();
      }}
      onRetry={() => {
        const selected = intent.current;
        if (!selected) return;
        if (!selected.conflict) {
          void publish(selected);
          return;
        }
        void (async () => {
          const next = await load();
          if (
            !active.current ||
            !next?.canManage ||
            next.generation !== selected.generation ||
            next.unavailable ||
            (next.pendingRequest && next.pendingRequest.requestId !== selected.requestId)
          )
            return;
          await publish({
            ...selected,
            conflict: false,
            requestId: crypto.randomUUID().replaceAll('-', ''),
          });
        })();
      }}
      onResign={() => {
        if (!view?.canManage || !view.needsResign || intent.current || issue) return;
        void (async () => {
          const next = await load();
          if (
            !active.current ||
            !next?.canManage ||
            !next.needsResign ||
            next.unavailable ||
            next.pendingRequest ||
            next.generation !== view.generation
          )
            return;
          await publish({
            generation: next.generation,
            requestId: crypto.randomUUID().replaceAll('-', ''),
            change: { kind: 'machine', sharedWithTeam: next.sharedWithTeam },
          });
        })();
      }}
    />
  );
}

type ForkConflictItem = {
  readonly conflictSignerDeviceId: string;
  readonly conflictPosition: number;
  readonly localHead: string;
  readonly claimedHead: string;
  readonly recordedAt: number;
};

export function MachineForkConflictBanner({
  machineId,
  workspaceRuntime,
}: {
  machineId: string;
  workspaceRuntime: Pick<
    WorkspaceRuntime,
    'requestMachineListForkConflicts' | 'resolveMachinePendingForkConflicts'
  > | null;
}) {
  const { t } = useTranslation();
  const [targetMachineDeviceId, setTargetMachineDeviceId] = useState<string>('');
  const [conflicts, setConflicts] = useState<readonly ForkConflictItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadConflicts = useCallback(async () => {
    if (!workspaceRuntime?.requestMachineListForkConflicts) return;
    setLoading(true);
    try {
      const response = await workspaceRuntime.requestMachineListForkConflicts(machineId);
      if (
        response.ok &&
        'type' in response.result &&
        response.result.type === 'machine/list-fork-conflicts'
      ) {
        setTargetMachineDeviceId(response.result.targetMachineDeviceId);
        setConflicts(response.result.conflicts);
        setLoadError(null);
        setError(null);
      } else if (!response.ok) {
        if ('code' in response && response.code === 'e2ee_machine_not_owned') {
          setLoadError(null);
          return;
        }
        setLoadError(
          ('error' in response && typeof response.error === 'string' && response.error) ||
            ('code' in response && typeof response.code === 'string' && response.code) ||
            t('e2ee.machineSharing.forkConflict.loadFailed', 'Failed to load fork conflicts')
        );
      }
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [machineId, workspaceRuntime]);

  useEffect(() => {
    void loadConflicts();
  }, [loadConflicts]);

  if (conflicts.length === 0 && !loadError) return null;

  if (conflicts.length === 0 && loadError) {
    return (
      <Alert.Root tone="warning" data-testid="e2ee-machine-fork-conflict-error">
        <Alert.Title>
          {t(
            'e2ee.machineSharing.forkConflict.checkFailedTitle',
            'Unable to check machine fork conflicts'
          )}
        </Alert.Title>
        <Alert.Description>
          <div>{loadError}</div>
          <Button
            variant="secondary"
            disabled={loading}
            data-testid="e2ee-machine-fork-retry"
            onClick={() => {
              void loadConflicts();
            }}
          >
            {loading
              ? t('e2ee.machineSharing.forkConflict.retrying', 'Retrying...')
              : t('e2ee.machineSharing.forkConflict.retry', 'Retry')}
          </Button>
        </Alert.Description>
      </Alert.Root>
    );
  }

  const handleResolve = async () => {
    if (
      !workspaceRuntime?.resolveMachinePendingForkConflicts ||
      !targetMachineDeviceId ||
      resolving
    )
      return;
    setResolving(true);
    setError(null);
    const confirmedConflicts = [...conflicts];
    const confirmedTargetDeviceId = targetMachineDeviceId;
    try {
      const outcome = await workspaceRuntime.resolveMachinePendingForkConflicts(machineId, {
        targetMachineDeviceIdHex: confirmedTargetDeviceId,
        conflicts: confirmedConflicts,
      });
      if (outcome.resumed || outcome.pendingOwnerConflicts === 0) {
        setConflicts([]);
      } else {
        await loadConflicts();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setResolving(false);
    }
  };

  return (
    <Alert.Root tone="danger" data-testid="e2ee-machine-fork-conflict">
      <Alert.Title>
        {t(
          'e2ee.machineSharing.forkConflict.title',
          'Machine execution halted by ledger fork conflict'
        )}
      </Alert.Title>
      <Alert.Description>
        {conflicts.map((conflict) => (
          <div
            key={`${conflict.conflictSignerDeviceId}:${conflict.conflictPosition}:${conflict.claimedHead}`}
          >
            {t(
              'e2ee.machineSharing.forkConflict.detail',
              'Position {{position}} · local {{local}} · claimed {{claimed}}',
              {
                position: conflict.conflictPosition,
                local: conflict.localHead,
                claimed: conflict.claimedHead,
              }
            )}
          </div>
        ))}
        {error ? <div>{error}</div> : null}
        {workspaceRuntime?.resolveMachinePendingForkConflicts ? (
          <Button
            variant="secondary"
            disabled={resolving}
            data-testid="e2ee-machine-fork-resolve"
            onClick={() => {
              void handleResolve();
            }}
          >
            {resolving
              ? t('e2ee.machineSharing.forkConflict.resolving', 'Resolving...')
              : t(
                  'e2ee.machineSharing.forkConflict.resolve',
                  'Resolve conflict and resume machine'
                )}
          </Button>
        ) : null}
      </Alert.Description>
    </Alert.Root>
  );
}

function ScopedMachineSharing({
  mode,
  machineId,
  projects,
  onOpenProject,
  onAddFolder,
  onRemoveProject,
}: {
  mode: NonNullable<WorkspaceContentMode>;
  machineId: string;
  projects: readonly SharingProject[];
  onOpenProject?: (localProjectId: string) => void;
  onAddFolder?: () => void;
  onRemoveProject?: (project: SharingProject) => void;
}) {
  const platform = usePlatform(),
    session = usePlatformSession();
  const workspaceRuntime = useAtomValue(activeWorkspaceRuntimeAtom);
  const scope = useResolvedWorkspaceScope({ workspaceId: mode.workspaceId as WorkspaceId | null });
  if (
    !scope.enabled ||
    !scope.workspaceId ||
    !mode.accountId ||
    session.status !== 'authenticated' ||
    session.user.id !== mode.accountId
  )
    return null;
  return (
    <>
      <MachineForkConflictBanner machineId={machineId} workspaceRuntime={workspaceRuntime} />
      <MachineSharingController
        key={JSON.stringify([mode.accountId, scope.workspaceId, machineId])}
        accountId={mode.accountId}
        workspaceId={scope.workspaceId}
        machineId={machineId}
        runtime={platform.e2eeWorkspaces?.runtime}
        projects={projects}
        onOpenProject={onOpenProject}
        onAddFolder={onAddFolder}
        onRemoveProject={onRemoveProject}
      />
    </>
  );
}
export function E2eeMachineSharingSettings({
  machineId,
  projects,
  onAddFolder,
  onRemoveProject,
}: {
  machineId: string;
  projects: readonly SharingProject[];
  onAddFolder?: () => void;
  onRemoveProject?: (project: SharingProject) => void;
}) {
  const mode = useAtomValue(workspaceContentModeAtom);
  const { openSettings } = useOpenSettings();
  const openProject = (localProjectId: string) =>
    openSettings('projects', {
      machineId: machineId as MachineId,
      projectKey: getLocalProjectVisibilityKey(machineId as MachineId, localProjectId),
    });
  return mode?.descriptor &&
    'contentMode' in mode.descriptor &&
    mode.descriptor.contentMode === 'e2ee' ? (
    <ScopedMachineSharing
      mode={mode}
      machineId={machineId}
      projects={projects}
      onOpenProject={openProject}
      onAddFolder={onAddFolder}
      onRemoveProject={onRemoveProject}
    />
  ) : null;
}
