import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { useEffect, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Trans, useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import {
  resolveAgentAccountKind,
  machineSupportsProviderSetupProtocol,
  type MachineAcpBinaryProgressMessage,
  type MachineViewMeta,
  type ProviderSetupTask,
} from '@lody/shared';
import { Check, Copy, RotateCcw, Trash2 } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';

import { AgentReadinessMark, type AgentReadiness } from '@/components/shared/agent-readiness-mark';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { withClassName } from '@/lib/stylex';
import { openExternalUrl } from '@/lib/native-browser';
import { writeTextToClipboard } from '@/lib/clipboard';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useMachineAcpBinaryProgress } from '@/hooks/use-machine-acp-binary-progress';
import { useMachineOnlineStatus } from '@/hooks/use-machine-online-status';
import { MachineSettingsLink } from './machine-settings-link';
import { AcpAuthenticationPanel } from './acp-authentication-panel';
import { labelForAgent } from './provider-row';
import { ProviderProgressButton } from './provider-progress-button';
import { BUB_ACP_INSTALL_DOCS_URL, BubInstallGuide } from './bub-install-guide';
import { settingsCatalog as catalog } from './surface';

/** Where the agent's text column starts: the mark, its gap, and the row's inset. */
const TEXT_INSET = '68px';
const DIMCODE_INSTALL_COMMAND = 'npm install -g dimcode';
const MINIMAX_INSTALL_COMMAND = 'npm install -g @minimax-ai/code';

const styles = stylex.create({
  root: { minWidth: 0 },
  head: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    minWidth: 0,
    paddingBlock: space[3],
    paddingInlineStart: space[4],
  },
  text: { flexGrow: 1, minWidth: 0 },
  name: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.label,
  },
  agent: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  /** The provider row's status column, reserved so the actions line up with it. */
  statusSlot: { flexShrink: 0, minWidth: '80px' },
  actions: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1],
    paddingInlineEnd: space[3],
  },
  editSlot: { flexShrink: 0, width: '48px' },
  primarySlot: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'flex-end',
    width: '80px',
  },
  /** Layout only, for the button in the slot: it fills the slot. */
  fill: { width: '100%' },
  /** Aligned to the name above it, not to the edge: it is about this agent. */
  detail: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingInlineStart: TEXT_INSET,
    paddingInlineEnd: space[3],
    paddingBottom: space[3],
  },
  installCommand: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  command: {
    whiteSpace: 'nowrap',
    fontFamily: 'var(--font-mono, ui-monospace, monospace)',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.label,
    userSelect: 'all',
  },
  status: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  /** A failure says so in its sentence; the row takes no border for it. */
  statusFailed: { color: colors.destructive },
});

export type ProviderSetupRowProps = {
  setup: ProviderSetupTask;
  /** Undefined only while the target machine's meta has not loaded yet. */
  machine: MachineViewMeta | undefined;
  onRetry: (setup: ProviderSetupTask) => Promise<void>;
  onDelete: (setup: ProviderSetupTask) => Promise<void>;
  /** Layout only. The row draws no surface: a list's card draws it. */
  className?: string;
  showAuthentication?: boolean;
};

export function ProviderSetupRow({
  setup,
  machine,
  onRetry,
  onDelete,
  className,
  showAuthentication = true,
}: ProviderSetupRowProps) {
  const { t } = useTranslation();
  const [actionPending, setActionPending] = useState<'retry' | 'delete' | null>(null);
  const config = setup.config;
  const accountKind = resolveAgentAccountKind(config);
  const isBubSetup = config.cliType === 'builtin' && config.agentType === 'bub';
  const isDimcodeSetup = config.cliType === 'builtin' && config.agentType === 'dimcode';
  const isMinimaxSetup = config.cliType === 'builtin' && config.agentType === 'minimax';
  const ompMissing =
    config.cliType === 'builtin' &&
    config.agentType === 'omp' &&
    setup.status === 'failed' &&
    setup.failureCode === 'runtime-unavailable';
  const installDocsUrl = isBubSetup
    ? BUB_ACP_INSTALL_DOCS_URL
    : ompMissing
      ? 'https://github.com/can1357/oh-my-pi#install'
      : undefined;
  const showDimcodeInstallCommand =
    isDimcodeSetup && setup.status === 'failed' && setup.failureCode === 'runtime-unavailable';
  const showMinimaxInstallCommand =
    isMinimaxSetup && setup.status === 'failed' && setup.failureCode === 'runtime-unavailable';
  const showBubInstallCommand =
    isBubSetup && setup.status === 'failed' && setup.failureCode === 'runtime-unavailable';
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const runtimeProgress = useMachineAcpBinaryProgress(runtime, setup.machineId, config.agentType);
  const machineOnline = useMachineOnlineStatus(setup.machineId) === 'online';
  const supportsSetupProtocol = machineSupportsProviderSetupProtocol(machine);
  const machineSettingsActionVisible =
    setup.status === 'queued' &&
    (!machineOnline || (machine !== undefined && !supportsSetupProtocol));
  const active =
    setup.status === 'queued' ||
    setup.status === 'preparing-runtime' ||
    setup.status === 'verifying';
  const downloadPercent =
    setup.status === 'preparing-runtime' &&
    runtimeProgress?.status === 'downloading' &&
    typeof runtimeProgress.percent === 'number'
      ? Math.min(100, Math.max(0, Math.round(runtimeProgress.percent)))
      : null;

  const statusText = (() => {
    const status = setup.status;
    switch (status) {
      case 'queued':
        if (machine && !supportsSetupProtocol) {
          return t(
            'settings.agent.setup.unsupportedTarget',
            'Update Lody on the target machine to finish this provider setup.'
          );
        }
        if (!machineOnline) {
          return t(
            'settings.agent.setup.machineOffline',
            'Waiting for the target machine to come online…'
          );
        }
        return t('settings.agent.setup.queued', 'Waiting for the target machine…');
      case 'preparing-runtime':
        return runtimeProgress
          ? formatRuntimeProgress(t, runtimeProgress)
          : t('settings.agent.setup.preparingRuntime', 'Downloading the agent runtime…');
      case 'verifying':
        if (
          runtimeProgress &&
          (runtimeProgress.configId === undefined || runtimeProgress.configId === config.id) &&
          (runtimeProgress.status === 'downloading' ||
            runtimeProgress.status === 'verifying' ||
            runtimeProgress.status === 'extracting' ||
            runtimeProgress.status === 'publishing')
        ) {
          return formatRuntimeProgress(t, runtimeProgress);
        }
        return t('settings.agent.setup.verifying', 'Checking credentials and provider access…');
      case 'awaiting-auth':
        return t('settings.agent.setup.awaitingAuth', 'Sign in to finish this provider setup.');
      case 'failed':
        if (setup.failureCode === 'runtime-unavailable') {
          if (ompMissing) {
            return t(
              'settings.agent.setup.ompInstallRequired',
              'Install Oh My Pi on the target machine, make sure omp is on PATH, then retry.'
            );
          }
          if (isBubSetup) {
            return t(
              'settings.agent.setup.bubInstallRequired',
              'Bub or its ACP server is not installed on the target machine.'
            );
          }
          return t(
            'settings.agent.setup.runtimeUnavailable',
            'This runtime is not available on the target machine{{name}}. Retrying alone will not help until that machine is fixed.',
            { name: machine?.name ? ` (${machine.name})` : '' }
          );
        }
        if (setup.failureCode === 'runtime-install-failed') {
          return t(
            'settings.agent.setup.runtimeInstallFailed',
            'The agent runtime could not be downloaded.'
          );
        }
        return t(
          'settings.agent.setup.verificationFailed',
          "Provider verification failed: the agent didn't start, timed out, or returned no models on the target machine. Check that machine, then try again."
        );
      default:
        return status satisfies never;
    }
  })();

  const runAction = async (
    action: 'retry' | 'delete',
    callback: (setup: ProviderSetupTask) => Promise<void>
  ) => {
    if (actionPending) return;
    setActionPending(action);
    try {
      await callback(setup);
    } catch {
      // The owning screen reports the actionable error.
    } finally {
      setActionPending(null);
    }
  };

  // Auth stays dormant until the UI resumes it. Re-opening an already
  // awaiting-auth row re-probes once so a sign-in completed outside Lody
  // (terminal `mcode login` or API key setup) finishes without deleting the
  // provider, while a freshly transitioning row never double-probes.
  const recheckedAuthRef = useRef(setup.status !== 'awaiting-auth');
  useEffect(() => {
    if (setup.status !== 'awaiting-auth' || recheckedAuthRef.current) return;
    recheckedAuthRef.current = true;
    void runAction('retry', onRetry);
  }, [onRetry, setup]);

  // A setup row sits in the same list as a published AgentConfig row, so it
  // borrows that row's geometry exactly: the same mark, the same two-line text
  // column, the same fixed action slots. Anything narrower here re-ragged every
  // column the moment a pending setup appeared above the published agents.
  const markReadiness: AgentReadiness =
    setup.status === 'failed' ||
    (setup.status === 'queued' &&
      (!machineOnline || (machine !== undefined && !supportsSetupProtocol)))
      ? 'cold'
      : active
        ? 'arriving'
        : 'ready';

  return (
    <div {...withClassName(stylex.props(styles.root), className)}>
      <div {...stylex.props(styles.head)}>
        <AgentReadinessMark
          cliType={config.cliType}
          agentType={config.agentType}
          brandId={config.brandId}
          env={config.env}
          readiness={markReadiness}
          percent={downloadPercent}
          size="md"
        />
        <div {...stylex.props(styles.text)}>
          <div {...stylex.props(styles.name)}>{config.name}</div>
          <div {...stylex.props(styles.agent)}>
            {config.cliType === 'builtin' && config.agentType === 'sorbet'
              ? t(
                  'settings.agent.dialog.option.sorbet.description',
                  'An agent harness for work that outlives one conversation. Built for Lody.'
                )
              : labelForAgent(config.cliType, config.agentType)}
            {setup.status === 'preparing-runtime' && runtimeProgress?.version
              ? ` ${runtimeProgress.version}`
              : null}
          </div>
        </div>
        {/* Reserve the provider row's status and edit columns so setup actions
            stay aligned with published providers. Failures are explained below. */}
        <div {...stylex.props(styles.statusSlot)} aria-hidden="true" />
        <div {...stylex.props(styles.actions)}>
          <div {...stylex.props(styles.editSlot)} />
          <div {...stylex.props(styles.primarySlot)}>
            {active ? (
              <ProviderProgressButton
                className={stylex.props(styles.fill).className}
                percent={downloadPercent}
                label={
                  downloadPercent !== null
                    ? `${downloadPercent}%`
                    : setup.status === 'queued'
                      ? t('onboarding.providers.waitingAction', 'Waiting')
                      : t('onboarding.providers.workingAction', 'Working')
                }
                ariaLabel={statusText}
              />
            ) : setup.status === 'failed' ? (
              <Button
                type="button"
                variant="secondary"
                size="small"
                className={stylex.props(styles.fill).className}
                disabled={actionPending !== null}
                onClick={() => void runAction('retry', onRetry)}
              >
                {actionPending === 'retry' ? (
                  <Spinner size="small" />
                ) : (
                  <RotateCcw {...stylex.props(catalog.icon)} />
                )}
                {t('common.retry', 'Retry')}
              </Button>
            ) : null}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="small"
            icon
            tone="destructive"
            disabled={actionPending !== null}
            aria-label={t('common.delete', 'Delete')}
            onClick={() => void runAction('delete', onDelete)}
          >
            {actionPending === 'delete' ? (
              <Spinner size="small" />
            ) : (
              <Trash2 {...stylex.props(catalog.icon)} />
            )}
          </Button>
        </div>
      </div>
      {/* Aligned to the name above it, not to the edge: the sentence is about
          this agent, so it starts where the agent's text column starts. */}
      <div {...stylex.props(styles.detail)}>
        {showDimcodeInstallCommand ? (
          <p {...stylex.props(styles.installCommand)}>
            <Trans
              t={t}
              i18nKey="settings.agent.setup.dimcodeInstallHint"
              defaults="dimcode not detected. Install it with <command>{{command}}</command><copy/>."
              values={{ command: DIMCODE_INSTALL_COMMAND }}
              components={{
                command: <code {...stylex.props(styles.command)} />,
                copy: <DimcodeInstallCopyButton />,
              }}
            />
          </p>
        ) : showMinimaxInstallCommand ? (
          <p {...stylex.props(styles.installCommand)}>
            <Trans
              t={t}
              i18nKey="settings.agent.setup.minimaxInstallHint"
              defaults="MiniMax Code CLI (mcode) not detected. Install it with <command>{{command}}</command><copy/>."
              values={{ command: MINIMAX_INSTALL_COMMAND }}
              components={{
                command: <code {...stylex.props(styles.command)} />,
                copy: <MinimaxInstallCopyButton />,
              }}
            />
          </p>
        ) : (
          <p {...stylex.props(styles.status, setup.status === 'failed' && styles.statusFailed)}>
            {statusText}
            {setup.status === 'failed' && setup.failureDetail && !ompMissing ? (
              <span
                style={{
                  display: 'block',
                  marginTop: 4,
                  opacity: 0.85,
                  fontFamily: 'var(--font-mono, ui-monospace, "SF Mono", Menlo, monospace)',
                  overflowWrap: 'anywhere',
                }}
              >
                {setup.failureDetail}
              </span>
            ) : null}
          </p>
        )}
        {machineSettingsActionVisible ? (
          <div>
            <MachineSettingsLink machineId={setup.machineId} size="small" />
          </div>
        ) : null}
        {showBubInstallCommand ? (
          <BubInstallGuide />
        ) : setup.status === 'failed' && installDocsUrl ? (
          <div>
            <Button
              type="button"
              variant="link"
              size="small"
              onClick={() => {
                void openExternalUrl(installDocsUrl);
              }}
            >
              {t('settings.agent.dialog.bubInstallDocs', 'Open install guide')}
            </Button>
          </div>
        ) : null}
        {showAuthentication && setup.status === 'awaiting-auth' ? (
          <AcpAuthenticationPanel
            codexAuthMode={accountKind === 'custom-api' ? 'api-key' : undefined}
            disableAutoOpenBrowser={accountKind !== undefined && accountKind !== 'gateway'}
            machineId={setup.machineId}
            configId={config.id}
            cliType={config.cliType}
            agentType={config.agentType}
            customAcp={config.customAcp}
            runtimeOverrides={config.runtimeOverrides}
            env={config.env}
            compact
          />
        ) : null}
      </div>
    </div>
  );
}

// Keep the Trans slot childless: a self-closing slot with JSX children gets a
// new wrapper type on every Trans render, remounting the button during a press.
function DimcodeInstallCopyButton() {
  return <InstallCommandCopyButton command={DIMCODE_INSTALL_COMMAND} />;
}

function MinimaxInstallCopyButton() {
  return <InstallCommandCopyButton command={MINIMAX_INSTALL_COMMAND} />;
}

function InstallCommandCopyButton({ command }: { command: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="ghost"
      size="mini"
      icon
      aria-label={copied ? t('common.copied', 'Copied') : t('common.copy', 'Copy')}
      onClick={() => {
        void writeTextToClipboard(command).then(setCopied);
      }}
    >
      {copied ? (
        <Check {...stylex.props(catalog.icon)} />
      ) : (
        <Copy {...stylex.props(catalog.icon)} />
      )}
    </Button>
  );
}

export function formatRuntimeProgress(
  t: ReturnType<typeof useTranslation>['t'],
  progress: MachineAcpBinaryProgressMessage
): string {
  if (progress.status === 'downloading') {
    return typeof progress.percent === 'number'
      ? t(
          'settings.agent.setup.downloadingPercent',
          'Downloading the agent runtime… {{percent}}%',
          {
            percent: Math.round(progress.percent),
          }
        )
      : t('settings.agent.setup.preparingRuntime', 'Downloading the agent runtime…');
  }
  if (progress.status === 'verifying') {
    return t('settings.agent.setup.verifyingRuntime', 'Verifying the agent runtime…');
  }
  if (progress.status === 'extracting') {
    return t('settings.agent.setup.extractingRuntime', 'Extracting the agent runtime…');
  }
  if (progress.status === 'publishing') {
    return t('settings.agent.setup.installingRuntime', 'Installing the agent runtime…');
  }
  if (progress.status === 'installed') {
    return t('settings.agent.setup.runtimeReady', 'Agent runtime ready; checking provider access…');
  }
  if (progress.status === 'error') {
    return (
      progress.error ??
      t('settings.agent.setup.runtimeInstallFailed', 'The agent runtime could not be downloaded.')
    );
  }
  return t('settings.agent.setup.preparingRuntime', 'Downloading the agent runtime…');
}
