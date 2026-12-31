import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import type {
  MachineId,
  MachineLifecycleCapability,
  ManagedDaemonUpdateStatus,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { Dialog } from '@/ui/dialog';
import { buildDaemonInstallCommands } from '@/lib/daemon-installation';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { settingsRecordsCard } from './compact-layout';
import { settingsSurface as surface } from './surface';
import {
  deriveBatchRowStatus,
  planMachineBatchUpdate,
  type BatchMachineInput,
  type DaemonChannel,
  type BatchPlanRow,
  type BatchRowStatus,
} from '@/lib/machine-batch-update';

export type BatchUpdateMachine = Omit<BatchMachineInput, 'lifecycle' | 'intelMac'>;
export type BatchUpdateProbe = {
  lifecycle: MachineLifecycleCapability | null;
  update?: ManagedDaemonUpdateStatus | null;
  intelMac?: boolean;
};
type SwitchPolicy = 'when-idle' | 'immediate';
type ProbeResult = {
  lifecycle: MachineLifecycleCapability | null;
  intelMac?: boolean;
  /** Set when the `machine/status` read itself failed, with its error. */
  failure?: string;
  /** Another attempt is scheduled or in flight. */
  retrying: boolean;
};
type RequestState = {
  request: 'requesting' | 'accepted' | 'failed';
  error?: string;
  updatePhase?: ManagedDaemonUpdateStatus['phase'];
  offlineSinceMs?: number;
};

const styles = stylex.create({
  loading: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[4],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  listFrame: { marginBlock: space[3] },
  listScroll: { maxHeight: 'min(48vh, 380px)', overflowY: 'auto' },
  row: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    paddingInline: space[4],
    paddingBlock: space[3],
  },
  rowLine: { display: 'flex', justifyContent: 'space-between', gap: space[3] },
  name: {
    fontSize: uiText.subheadlineSize,
    lineHeight: uiText.subheadlineLeading,
    fontWeight: 500,
  },
  detail: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  danger: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.destructive,
  },
  command: {
    fontFamily: 'var(--font-mono, ui-monospace, monospace)',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    overflowWrap: 'anywhere',
    userSelect: 'all',
  },
  policy: { display: 'flex', gap: space[2], flexWrap: 'wrap' },
  warning: {
    fontSize: uiText.subheadlineSize,
    lineHeight: uiText.subheadlineLeading,
    color: colors.destructive,
    marginBlockStart: space[2],
  },
});

/**
 * A failed status read (a Streams 503 during a cloud restart, a 30s timeout) is
 * retried while the dialog is in review; the delays span about a minute of outage.
 * The read is a pure query, so a repeat has no effect on the machine.
 */
export const BATCH_PROBE_RETRY_DELAYS_MS = [5_000, 15_000, 30_000] as const;

const TERMINAL: ReadonlySet<BatchRowStatus['kind']> = new Set([
  'updated',
  'rolled-back',
  'blocked',
  'failed',
  'timed-out',
  'request-failed',
]);

/**
 * One-click update for every machine the user owns in this workspace. Each
 * machine is updated through its own owner-only `machine/upgrade`; a failure on
 * one never stops the others.
 */
export function MachineBatchUpdateDialog({
  open,
  onOpenChange,
  machines,
  latestByChannel,
  probe,
  requestUpgrade,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  machines: readonly BatchUpdateMachine[];
  /** Latest release per channel; each machine targets only its own channel. */
  latestByChannel: Partial<Record<DaemonChannel, string>> | null;
  probe: (machineId: string) => Promise<BatchUpdateProbe>;
  requestUpgrade: (
    machineId: string,
    target: string,
    policy: SwitchPolicy,
    channel: DaemonChannel
  ) => Promise<void>;
}) {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  const [probeById, setProbeById] = useState<Map<string, ProbeResult>>(new Map());
  const [probeTargetIds, setProbeTargetIds] = useState<readonly string[]>([]);
  const [policy, setPolicy] = useState<SwitchPolicy>('when-idle');
  const [step, setStep] = useState<'review' | 'confirm-immediate' | 'running'>('review');
  const [requests, setRequests] = useState<Map<string, RequestState>>(new Map());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const machinesRef = useRef(machines);
  machinesRef.current = machines;
  // Parents rebuild the probe as presence and sessions change; only `open` may
  // reset the run, so effects read the latest probe through a ref.
  const probeRef = useRef(probe);
  probeRef.current = probe;
  const probesInFlight = useRef(new Set<string>());
  // A run with unfinished machines survives closing and reopening the dialog.
  const runActiveRef = useRef(false);
  // Bumped when the dialog closes or a run starts: older probe chains stop.
  const probeGenerationRef = useRef(0);
  const probeTimersRef = useRef(new Set<ReturnType<typeof setTimeout>>());

  const stopProbeRetries = useCallback(() => {
    probeGenerationRef.current += 1;
    for (const timer of probeTimersRef.current) clearTimeout(timer);
    probeTimersRef.current.clear();
  }, []);

  /** Read one machine's capability, retrying a failed read after each delay. */
  const probeMachine = useCallback((machineId: string, delays: readonly number[]) => {
    const generation = probeGenerationRef.current;
    const attempt = async (remaining: readonly number[]): Promise<void> => {
      const outcome = await probeRef.current(machineId).then(
        (result): Omit<ProbeResult, 'retrying'> => ({
          lifecycle: result.lifecycle,
          intelMac: result.intelMac,
        }),
        (error: unknown): Omit<ProbeResult, 'retrying'> => ({
          lifecycle: null,
          failure: error instanceof Error ? error.message : String(error),
        })
      );
      if (generation !== probeGenerationRef.current) return;
      const [delay, ...rest] = remaining;
      const retrying = outcome.failure !== undefined && delay !== undefined;
      setProbeById((current) => new Map(current).set(machineId, { ...outcome, retrying }));
      if (!retrying) return;
      const timer = setTimeout(() => {
        probeTimersRef.current.delete(timer);
        void attempt(rest);
      }, delay);
      probeTimersRef.current.add(timer);
    };
    void attempt(delays);
  }, []);

  // Probe each owned online machine's lifecycle capability when the dialog opens.
  useEffect(() => {
    if (!open || runActiveRef.current) return undefined;
    setStep('review');
    setRequests(new Map());
    setPolicy('when-idle');
    setProbeById(new Map());
    const targets = machinesRef.current.filter((machine) => machine.isOwn && machine.isOnline);
    setProbeTargetIds(targets.map((machine) => machine.id));
    for (const machine of targets) probeMachine(machine.id, BATCH_PROBE_RETRY_DELAYS_MS);
    return stopProbeRetries;
  }, [open, probeMachine, stopProbeRetries]);

  const retryProbe = (machineId: string) => {
    setProbeById((current) => new Map(current).set(machineId, { lifecycle: null, retrying: true }));
    probeMachine(machineId, []);
  };

  const probing = probeTargetIds.some((machineId) => !probeById.has(machineId));
  const plan = useMemo(
    () =>
      planMachineBatchUpdate(
        machines.map((machine) => {
          const probe = probeById.get(machine.id);
          return {
            ...machine,
            lifecycle: probe?.lifecycle ?? null,
            intelMac: probe?.intelMac,
            probeFailed: probe?.failure !== undefined || probe?.retrying === true,
          };
        }),
        latestByChannel ?? {}
      ),
    [machines, probeById, latestByChannel]
  );
  const updatable = plan.filter((row) => row.kind === 'update');
  const runningTotal = updatable.reduce((sum, row) => sum + row.runningSessionCount, 0);

  // Track when an accepted machine goes offline: the switch timeout starts there.
  useEffect(() => {
    if (step !== 'running') return;
    setRequests((current) => {
      let changed = false;
      const next = new Map(current);
      for (const [machineId, state] of current) {
        const machine = machines.find((entry) => entry.id === machineId);
        if (state.request !== 'accepted' || !machine) continue;
        if (!machine.isOnline && state.offlineSinceMs === undefined) {
          next.set(machineId, { ...state, offlineSinceMs: Date.now() });
          changed = true;
        } else if (machine.isOnline && state.offlineSinceMs !== undefined) {
          next.set(machineId, { ...state, offlineSinceMs: undefined });
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [machines, step]);

  const statusOf = useCallback(
    (row: BatchPlanRow): BatchRowStatus | null => {
      const state = requests.get(row.machineId);
      if (!state) return null;
      const machine = machines.find((entry) => entry.id === row.machineId);
      return deriveBatchRowStatus({
        request: state.request,
        error: state.error,
        target: row.targetVersion ?? '',
        isOnline: machine?.isOnline ?? false,
        cliVersion: machine?.cliVersion,
        updatePhase: state.updatePhase,
        offlineSinceMs: state.offlineSinceMs,
        nowMs,
      });
    },
    [machines, nowMs, requests]
  );

  // While any accepted row is unfinished, refresh its update record and the clock.
  const pending = [...requests.keys()].filter((machineId) => {
    const row = plan.find((entry) => entry.machineId === machineId);
    const status = row ? statusOf(row) : null;
    return status !== null && !TERMINAL.has(status.kind);
  });
  const pendingKey = pending.join(',');
  runActiveRef.current = step === 'running' && pending.length > 0;
  useEffect(() => {
    if (!open || step !== 'running' || pendingKey === '') return undefined;
    const timer = setInterval(() => {
      setNowMs(Date.now());
      for (const machineId of pendingKey.split(',')) {
        const machine = machinesRef.current.find((entry) => entry.id === machineId);
        if (!machine?.isOnline || probesInFlight.current.has(machineId)) continue;
        probesInFlight.current.add(machineId);
        void probeRef
          .current(machineId)
          .finally(() => probesInFlight.current.delete(machineId))
          .then((result) => {
            const phase = result.update?.phase;
            if (!phase || phase === 'unconfirmed') return;
            setRequests((current) => {
              const state = current.get(machineId);
              if (!state || state.updatePhase === phase) return current;
              return new Map(current).set(machineId, { ...state, updatePhase: phase });
            });
          })
          .catch(() => {});
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [open, pendingKey, step]);

  const start = useCallback(() => {
    // Rows still unreachable stay out of this run; a late answer must not add them.
    stopProbeRetries();
    setProbeById(
      (current) => new Map([...current].map(([id, probe]) => [id, { ...probe, retrying: false }]))
    );
    setStep('running');
    setRequests(
      new Map(updatable.map((row) => [row.machineId, { request: 'requesting' } as RequestState]))
    );
    for (const row of updatable) {
      void requestUpgrade(row.machineId, row.targetVersion ?? '', policy, row.channel).then(
        () => {
          // A machine already offline at acceptance has started its switch.
          const offline = !machinesRef.current.find((entry) => entry.id === row.machineId)
            ?.isOnline;
          setRequests((current) =>
            new Map(current).set(row.machineId, {
              request: 'accepted',
              ...(offline ? { offlineSinceMs: Date.now() } : {}),
            })
          );
        },
        (error: unknown) =>
          setRequests((current) =>
            new Map(current).set(row.machineId, {
              request: 'failed',
              error: error instanceof Error ? error.message : String(error),
            })
          )
      );
    }
  }, [policy, requestUpgrade, stopProbeRetries, updatable]);

  const confirm = () => {
    if (policy === 'immediate' && runningTotal > 0 && step === 'review') {
      setStep('confirm-immediate');
      return;
    }
    start();
  };

  const installCommand = useMemo(() => buildDaemonInstallCommands().command, []);
  const statusLabel = (status: BatchRowStatus): string =>
    ({
      requesting: t('settings.machines.batchUpdate.status.requesting', 'Sending request…'),
      'request-failed': t('settings.machines.batchUpdate.status.requestFailed', 'Request failed'),
      'waiting-idle': t(
        'settings.machines.batchUpdate.status.waitingIdle',
        'Waiting until no conversation is running'
      ),
      switching: t(
        'settings.machines.batchUpdate.status.switching',
        'Restarting on the new version…'
      ),
      updated: t('settings.machines.batchUpdate.status.updated', 'Updated'),
      'rolled-back': t(
        'settings.machines.batchUpdate.status.rolledBack',
        'New version failed its health check; rolled back'
      ),
      blocked: t(
        'settings.machines.batchUpdate.status.blocked',
        'Recovery blocked; check the daemon log on this machine'
      ),
      failed: t(
        'settings.machines.batchUpdate.status.failed',
        'Update failed or expired; not updated'
      ),
      'timed-out': t(
        'settings.machines.batchUpdate.status.timedOut',
        'Not back online after 5 minutes'
      ),
    })[status.kind];
  const reasonLabel = (row: BatchPlanRow): string => {
    switch (row.kind) {
      case 'offline':
        return t('settings.machines.batchUpdate.offline', 'Offline; skipped');
      case 'up-to-date':
        return t('settings.machines.batchUpdate.upToDate', 'Already up to date');
      case 'update':
        return t('settings.machines.batchUpdate.willUpdate', 'v{{current}} → v{{target}}', {
          current: row.currentVersion ?? '?',
          target: row.targetVersion ?? '?',
        });
      default:
        return {
          desktop: t(
            'settings.machines.batchUpdate.unsupported.desktop',
            'Desktop app; update it on that machine'
          ),
          foreground: t(
            'settings.machines.batchUpdate.unsupported.foreground',
            'Started with lody start in a terminal; remote update needs the background daemon'
          ),
          install: t(
            'settings.machines.batchUpdate.unsupported.install',
            'This installation cannot update remotely (Windows, an encrypted workspace, or an older npm install). Run on that machine:'
          ),
          'intel-mac': t(
            'settings.machines.batchUpdate.unsupported.intelMac',
            'Intel Mac; new versions require Apple silicon'
          ),
          unknown: t(
            'settings.machines.batchUpdate.unsupported.unknown',
            'Could not read whether this machine can update remotely'
          ),
          unreachable: probeById.get(row.machineId)?.retrying
            ? t(
                'settings.machines.batchUpdate.unsupported.unreachableRetrying',
                "Couldn't reach this machine through Lody's cloud; retrying…"
              )
            : t(
                'settings.machines.batchUpdate.unsupported.unreachable',
                "Couldn't reach this machine through Lody's cloud. Try again in a moment."
              ),
        }[row.reason ?? 'unknown'];
    }
  };

  const finished = step === 'running' && pending.length === 0 && requests.size > 0;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content data-testid="machine-batch-update-dialog">
        <Dialog.Header>
          <Dialog.Title>
            {t('settings.machines.batchUpdate.title', 'Update all my machines')}
          </Dialog.Title>
          <Dialog.Description>
            {t(
              'settings.machines.batchUpdate.description',
              'Each machine updates to the latest release of its own channel and rolls back automatically if the new version does not start.'
            )}
          </Dialog.Description>
        </Dialog.Header>
        {probing || !latestByChannel ? (
          <div role="status" {...stylex.props(styles.loading)}>
            <Spinner size="small" label={null} />
            <span>{t('common.loading', 'Loading…')}</span>
          </div>
        ) : (
          <div {...stylex.props(settingsRecordsCard, styles.listFrame)}>
            <div {...stylex.props(styles.listScroll)}>
              {plan.map((row, index) => {
                const status = statusOf(row);
                const needsMachineAttention = status
                  ? TERMINAL.has(status.kind) && status.kind !== 'updated'
                  : row.kind === 'offline' || row.kind === 'unsupported';
                return (
                  <div
                    key={row.machineId}
                    data-machine-id={row.machineId}
                    {...stylex.props(surface.line, index > 0 && surface.lineRuled, styles.row)}
                  >
                    <div {...stylex.props(styles.rowLine)}>
                      <span {...stylex.props(styles.name)}>{row.name}</span>
                      <span
                        {...stylex.props(
                          status && TERMINAL.has(status.kind) && status.kind !== 'updated'
                            ? styles.danger
                            : styles.detail
                        )}
                      >
                        {status ? statusLabel(status) : reasonLabel(row)}
                      </span>
                    </div>
                    {status?.kind === 'request-failed' && status.error ? (
                      <span {...stylex.props(styles.danger)}>{status.error}</span>
                    ) : null}
                    {!status && row.kind === 'update' && row.runningSessionCount > 0 ? (
                      <span {...stylex.props(styles.detail)}>
                        {t(
                          'settings.machines.batchUpdate.running',
                          '{{count}} conversations running',
                          { count: row.runningSessionCount }
                        )}
                      </span>
                    ) : null}
                    {!status && row.kind === 'unsupported' && row.reason === 'install' ? (
                      <code {...stylex.props(styles.command)}>{installCommand}</code>
                    ) : null}
                    {!status &&
                    row.reason === 'unreachable' &&
                    !probeById.get(row.machineId)?.retrying ? (
                      <div {...stylex.props(styles.rowLine)}>
                        <span {...stylex.props(styles.detail)}>
                          {probeById.get(row.machineId)?.failure}
                        </span>
                        {step === 'review' ? (
                          <Button
                            size="small"
                            variant="secondary"
                            onClick={() => retryProbe(row.machineId)}
                          >
                            {t('common.retry', 'Retry')}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                    {needsMachineAttention ? (
                      <div>
                        <Button
                          size="small"
                          variant="secondary"
                          onClick={() => {
                            onOpenChange(false);
                            openSettings('machines', { machineId: row.machineId as MachineId });
                          }}
                        >
                          {t('settings.machines.batchUpdate.openMachine', 'Open machine')}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {step === 'review' && updatable.length > 0 ? (
          <div {...stylex.props(styles.policy)} role="radiogroup">
            <Button
              size="small"
              variant={policy === 'when-idle' ? 'secondary' : 'ghost'}
              role="radio"
              aria-checked={policy === 'when-idle'}
              onClick={() => setPolicy('when-idle')}
            >
              {t('settings.machines.batchUpdate.whenIdle', 'Update when idle')}
            </Button>
            <Button
              size="small"
              variant={policy === 'immediate' ? 'secondary' : 'ghost'}
              role="radio"
              aria-checked={policy === 'immediate'}
              onClick={() => setPolicy('immediate')}
            >
              {t('settings.machines.batchUpdate.immediate', 'Update now (interrupt conversations)')}
            </Button>
          </div>
        ) : null}
        {step === 'confirm-immediate' ? (
          <p role="alert" {...stylex.props(styles.warning)}>
            {t(
              'settings.machines.batchUpdate.confirmImmediate',
              '{{count}} running conversations will be interrupted. You can continue each one after the update.',
              { count: runningTotal }
            )}
          </p>
        ) : null}
        <Dialog.Footer>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {finished || step === 'running'
              ? t('common.close', 'Close')
              : t('common.cancel', 'Cancel')}
          </Button>
          {step !== 'running' ? (
            <Button
              variant={step === 'confirm-immediate' ? 'destructive' : 'primary'}
              disabled={probing || !latestByChannel || updatable.length === 0}
              onClick={confirm}
            >
              {step === 'confirm-immediate'
                ? t('settings.machines.batchUpdate.confirmInterrupt', 'Interrupt and update')
                : t('settings.machines.batchUpdate.start', 'Update {{count}} machines', {
                    count: updatable.length,
                  })}
            </Button>
          ) : null}
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}
