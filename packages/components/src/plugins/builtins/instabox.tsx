import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import i18next from 'i18next';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { PlatformContext } from '@lody/platform/react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  MoreHorizontal,
  RefreshCw,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  PluginConfigForm,
  defineClientPlugin,
  lodyQueries,
  useLodyQuery,
  useMutation,
  useQuery,
  type ClientPluginRegistry,
  type MachineRef,
  type MachineSettingsProps,
  type SidebarItemProps,
} from '@lody/plugin-sdk/client';
import { defineMutation, defineQuery } from '@lody/plugin-sdk';
import { Alert, Badge, Button } from '@lody/ui';
import { Input } from '@lody/ui/input';
import { Menu } from '@lody/ui/menu';
import { Select } from '@lody/ui/select';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  InstaboxAdoptInputSchema,
  InstaboxAwakeResultSchema,
  InstaboxEmptyInputSchema,
  InstaboxInstallDaemonInputSchema,
  InstaboxInstallResultSchema,
  InstaboxProvisionInputSchema,
  InstaboxStatusResultSchema,
  InstaboxTemplatesResultSchema,
  INSTABOX_DESCRIPTOR_IDS,
  type InstaboxSandboxState,
  type InstaboxStatusResult,
  type InstaboxTemplate,
} from '@lody/shared/plugins/instabox';
import { activeWorkspaceRuntimeAtom, authTokenAtom } from '@/atoms/runtime';
import { createMachinePairing } from '@/lib/cli-api-key';
import { AlertDialog } from '@/ui/dialog';
import { CompactRow, CompactSection } from '../../components/settings/compact-layout';

/**
 * Client half of the `instabox` extension: the Settings page (API key, template,
 * sandbox lifecycle) and a status bar chip. All InstaBox calls go through the
 * machine half on the daemon that holds the API key, so the renderer never needs
 * the key or a CORS exception.
 */

const WIDE = '@media (min-width: 640px)';

const statusDescriptor = defineQuery('machine', INSTABOX_DESCRIPTOR_IDS.status, {
  input: InstaboxEmptyInputSchema,
  output: InstaboxStatusResultSchema,
});
const templatesDescriptor = defineQuery('machine', INSTABOX_DESCRIPTOR_IDS.templates, {
  input: InstaboxEmptyInputSchema,
  output: InstaboxTemplatesResultSchema,
});
const provisionDescriptor = defineMutation('machine', INSTABOX_DESCRIPTOR_IDS.provision, {
  input: InstaboxProvisionInputSchema,
  output: InstaboxStatusResultSchema,
});
const ensureAwakeDescriptor = defineMutation('machine', INSTABOX_DESCRIPTOR_IDS.ensureAwake, {
  input: InstaboxEmptyInputSchema,
  output: InstaboxAwakeResultSchema,
});
const adoptDescriptor = defineMutation('machine', INSTABOX_DESCRIPTOR_IDS.adopt, {
  input: InstaboxAdoptInputSchema,
  output: InstaboxStatusResultSchema,
});
const installDaemonDescriptor = defineMutation('machine', INSTABOX_DESCRIPTOR_IDS.installDaemon, {
  input: InstaboxInstallDaemonInputSchema,
  output: InstaboxInstallResultSchema,
});
const sleepDescriptor = defineMutation('machine', INSTABOX_DESCRIPTOR_IDS.sleep, {
  input: InstaboxEmptyInputSchema,
  output: InstaboxStatusResultSchema,
});
const destroyDescriptor = defineMutation('machine', INSTABOX_DESCRIPTOR_IDS.destroy, {
  input: InstaboxEmptyInputSchema,
  output: InstaboxStatusResultSchema,
});

const styles = stylex.create({
  inlineControl: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    width: { default: '100%', [WIDE]: 'auto' },
    maxWidth: '100%',
  },
  adoptControl: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    width: { default: '100%', [WIDE]: '240px' },
    maxWidth: '100%',
  },
  adoptInput: { flexGrow: 1, flexShrink: 1, minWidth: 0 },
  statusLine: {
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    fontVariantNumeric: 'tabular-nums',
  },
  statusDot: {
    width: '6px',
    height: '6px',
    borderRadius: radius.full,
    flexShrink: 0,
    backgroundColor: colors.tertiaryLabel,
  },
  statusDotRunning: { backgroundColor: colors.success },
  statusDotWarning: { backgroundColor: colors.warning },
  statusDotDanger: { backgroundColor: colors.destructive },
  helperTabular: {
    fontVariantNumeric: 'tabular-nums',
    overflowWrap: 'break-word',
  },
  alertRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  alertMessage: {
    minWidth: 0,
    flexGrow: 1,
    overflowWrap: 'break-word',
  },
  advancedToggle: {
    alignSelf: 'flex-start',
    margin: 0,
    paddingBlock: space[1],
    paddingInline: space[1],
    marginInlineStart: `calc(-1 * ${space[1]})`,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': {
        ':hover': `color-mix(in oklab, transparent, ${colors.label} 4%)`,
      },
    },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    transitionProperty: 'background-color, color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  outputLine: {
    paddingInline: space[4],
    paddingBlock: space[2],
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
  },
  outputHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  output: {
    margin: 0,
    padding: space[3],
    maxHeight: '160px',
    overflow: 'auto',
    overscrollBehavior: 'contain',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    boxShadow: {
      default: shadow.inset,
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}, ${shadow.inset}`,
    },
    outline: 'none',
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: text.captionSize,
    lineHeight: 1.5,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
});

const STATE_TONE: Readonly<
  Record<InstaboxSandboxState, 'neutral' | 'running' | 'warning' | 'danger'>
> = {
  creating: 'warning',
  starting: 'warning',
  running: 'running',
  stopping: 'warning',
  stopped: 'neutral',
  suspending: 'warning',
  suspended: 'neutral',
  resuming: 'warning',
  deleting: 'danger',
  deleted: 'danger',
  error: 'danger',
};

const STATE_FALLBACK_LABEL: Readonly<Record<InstaboxSandboxState, string>> = {
  creating: 'Creating',
  starting: 'Starting',
  running: 'Running',
  stopping: 'Stopping',
  stopped: 'Stopped',
  suspending: 'Suspending',
  suspended: 'Suspended',
  resuming: 'Resuming',
  deleting: 'Deleting',
  deleted: 'Deleted',
  error: 'Error',
};

const TRANSITIONAL_STATES: ReadonlySet<InstaboxSandboxState> = new Set([
  'creating',
  'starting',
  'resuming',
  'stopping',
  'suspending',
  'deleting',
]);

const TRANSITIONAL_POLL_MS = 3_000;

/**
 * Defense-in-depth deduplication in case an older daemon forwards raw per-version
 * rows from `GET /v1/templates`. Keeps one creatable row per unique template `id`.
 */
function deduplicateTemplates(rows: readonly InstaboxTemplate[]): InstaboxTemplate[] {
  const byId = new Map<string, InstaboxTemplate>();
  for (const row of rows) {
    if (row.hidden === true || row.creatable === false) continue;
    const prior = byId.get(row.id);
    if (!prior || row.default === true || !prior.default) {
      byId.set(row.id, row);
    }
  }
  return [...byId.values()];
}

function isSandboxIdInput(value: string): boolean {
  return /^(?:m_|sbx_)/u.test(value);
}

function formatTemplateHelper(template: InstaboxTemplate | undefined): string | null {
  if (!template) return null;
  const parts: string[] = [];
  if (template.vcpus) parts.push(`${template.vcpus} vCPU`);
  if (template.memMib) {
    const gib = template.memMib / 1024;
    parts.push(Number.isInteger(gib) ? `${gib} GiB` : `${template.memMib} MiB`);
  }
  const spec = parts.join(' · ');
  if (spec && template.description) return `${spec} · ${template.description}`;
  return template.description ?? (spec || null);
}

/**
 * What the status chip last read for the sandbox this extension owns. Event
 * handlers are not render contexts, so the wake path reads this snapshot instead
 * of calling a hook.
 */
let managerSnapshot: { machine: MachineRef; state: InstaboxSandboxState } | null = null;

/**
 * The Lody machine that is this sandbox. InstaBox sets the guest hostname to
 * `instabox-<name>` (or `<name>`), and the Lody daemon registers under its
 * hostname, so matching either maps the sandbox to its Lody machine.
 */
let sandboxMachineId: string | null = null;
let sandboxMachinePresence: 'online' | 'offline' | 'unknown' | null = null;
let wakeInFlight: Promise<void> | null = null;

/** Resolves the sandbox's Lody machine from the machines the workspace lists. */
function sandboxMachineFor<T extends { name: string }>(
  sandboxName: string | undefined,
  machines: readonly T[]
): T | null {
  if (!sandboxName) return null;
  const lower = sandboxName.toLowerCase();
  const prefixed = 'instabox-' + lower;
  return (
    machines.find((item) => {
      const name = item.name.toLowerCase();
      return name === lower || name === prefixed;
    }) ?? null
  );
}

/**
 * A draft has to stay non-empty this long before a wake is worth it: opening a
 * Session, or typing a word and deleting it, must not start a sandbox.
 */
const DRAFT_SETTLE_MS = 2_500;
let draftSettleTimer: ReturnType<typeof setTimeout> | null = null;

const BOOTING_STATES: ReadonlySet<InstaboxSandboxState> = new Set([
  'starting',
  'resuming',
  'creating',
]);

function cancelDraftSettle(): void {
  if (draftSettleTimer !== null) clearTimeout(draftSettleTimer);
  draftSettleTimer = null;
}

function wakeIfAsleep(lody: ClientPluginRegistry, targetMachineId?: string): void {
  const snapshot = managerSnapshot;
  if (!snapshot) return;
  if (targetMachineId === snapshot.machine.machineId) return;
  if (sandboxMachineId && targetMachineId && targetMachineId !== sandboxMachineId) return;
  // Skip only while a boot is already in progress, or when both InstaBox state and live
  // Lody presence confirm the sandbox is awake. InstaBox auto-suspends silently on idle, so
  // a stale cached `running` state with an offline Lody machine must still trigger a wake.
  if (BOOTING_STATES.has(snapshot.state)) return;
  if (snapshot.state === 'running' && sandboxMachinePresence === 'online') return;
  if (wakeInFlight) return;
  const targetHost = snapshot.machine;
  const pending = lody
    .mutate(targetHost, ensureAwakeDescriptor, {})
    .then((result) => {
      if (managerSnapshot?.machine.machineId === targetHost.machineId) {
        managerSnapshot = { machine: targetHost, state: result.sandbox.state };
      }
    })
    .catch((error: unknown) => {
      console.warn('[instabox] sandbox wake failed', error);
    })
    .finally(() => {
      if (wakeInFlight === pending) wakeInFlight = null;
    });
  wakeInFlight = pending;
}

function instaboxMachineInstallations(
  items: ReadonlyArray<{
    pluginId: string;
    enabled: boolean;
    clientDigest?: string;
    machine?: MachineRef;
  }>
): { installed: Set<string>; enabled: Map<string, MachineRef> } {
  const installed = new Set<string>();
  const enabled = new Map<string, MachineRef>();
  for (const item of items) {
    if (
      item.pluginId !== 'instabox' ||
      !item.machine ||
      item.clientDigest?.startsWith('builtin:')
    ) {
      continue;
    }
    installed.add(item.machine.machineId);
    if (item.enabled) enabled.set(item.machine.machineId, item.machine);
  }
  return { installed, enabled };
}

function InstaboxSettingsPage({ workspace }: Omit<MachineSettingsProps, 'machine'>) {
  const { t } = useTranslation();
  const machineLabelId = useId();
  const machines = useLodyQuery(workspace, lodyQueries.machines);
  const installed = useLodyQuery(workspace, lodyQueries.plugins);
  const rows = machines.status === 'ready' ? machines.data.items : [];
  const { installed: installedMachines, enabled: enabledMachines } = useMemo(
    () =>
      installed.status === 'ready'
        ? instaboxMachineInstallations(installed.data.items)
        : { installed: new Set<string>(), enabled: new Map<string, MachineRef>() },
    [installed]
  );
  const [chosenMachine, setChosenMachine] = useState<string | null>(null);
  const targetRow = useMemo(
    () =>
      rows.find((row) => row.machine.machineId === chosenMachine) ??
      rows.find((row) => row.presence === 'online' && enabledMachines.has(row.machine.machineId)) ??
      rows.find(
        (row) => row.presence === 'online' && installedMachines.has(row.machine.machineId)
      ) ??
      rows.find((row) => row.presence === 'online') ??
      rows[0] ??
      null,
    [chosenMachine, enabledMachines, installedMachines, rows]
  );
  if (machines.status === 'loading') return null;
  if (!targetRow) {
    return (
      <Alert.Root tone="warning">
        <Alert.Description>
          {t('extensions.instabox.noMachine', 'Connect a machine before configuring InstaBox.')}
        </Alert.Description>
      </Alert.Root>
    );
  }
  const machineItems = rows.map((row) => ({
    value: row.machine.machineId,
    label:
      row.presence === 'online'
        ? row.name
        : t('extensions.instabox.machineOfflineLabel', '{{name}} (offline)', { name: row.name }),
  }));
  return (
    <>
      {rows.length > 1 ? (
        <CompactSection boxed>
          <CompactRow
            label={t('extensions.instabox.machine', 'Machine')}
            labelId={machineLabelId}
            helper={t(
              'extensions.instabox.machineHint',
              'The API key, template and sandbox settings are stored on {{name}}.',
              { name: targetRow.name }
            )}
          >
            <Select.Root
              items={machineItems}
              value={targetRow.machine.machineId}
              onValueChange={(next) => {
                if (next) setChosenMachine(next);
              }}
            >
              <Select.Trigger
                aria-label={t('extensions.instabox.machine', 'Machine')}
                aria-labelledby={machineLabelId}
              >
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {machineItems.map((item) => (
                  <Select.Item key={item.value} value={item.value}>
                    {item.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </CompactRow>
        </CompactSection>
      ) : null}

      {targetRow.presence !== 'online' ? (
        <Alert.Root tone="warning">
          <Alert.Description>
            {t(
              'extensions.instabox.machineOffline',
              '{{name}} is offline. Connect it to configure or manage InstaBox sandboxes.',
              { name: targetRow.name }
            )}
          </Alert.Description>
        </Alert.Root>
      ) : (
        <InstaboxMachinePanel
          key={targetRow.machine.machineId}
          workspace={workspace}
          machine={targetRow.machine}
          machineName={targetRow.name}
          machineInstalled={installedMachines.has(targetRow.machine.machineId)}
          machineEnabled={enabledMachines.has(targetRow.machine.machineId)}
          workspaceMachines={rows}
        />
      )}
    </>
  );
}

/**
 * Uses Lody's native CompactSection/CompactRow + record Menu grammar:
 * - Sandbox section: 1 row when active (name + live VM & Lody connection state,
 *   power/connect controls + `…` menu), or 2 rows when empty (Create with
 *   template picker, Attach existing).
 * - Configuration: API key in one clean card; pairing tokens are minted
 *   automatically per boot, with manual overrides collapsed under Advanced options.
 */
function InstaboxMachinePanel({
  workspace,
  machine,
  machineName,
  machineInstalled,
  machineEnabled,
  workspaceMachines,
}: {
  workspace: Omit<MachineSettingsProps, 'machine'>['workspace'];
  machine: MachineRef;
  machineName: string;
  machineInstalled: boolean;
  machineEnabled: boolean;
  workspaceMachines: ReadonlyArray<{
    name: string;
    presence: 'online' | 'offline' | 'unknown';
    machine: MachineRef;
  }>;
}) {
  const { t } = useTranslation();
  const adoptLabelId = useId();
  const adoptHelperId = useId();
  const platform = useContext(PlatformContext);
  const authToken = useAtomValue(authTokenAtom);
  const activeRuntime = useAtomValue(activeWorkspaceRuntimeAtom);
  const isE2eeWorkspace = activeRuntime?.contentMode === 'e2ee';
  const canAutoPair = Boolean(
    !isE2eeWorkspace && platform?.capabilities.has('remoteMachines') && authToken
  );
  const status = useQuery(machine, statusDescriptor, {});
  const templates = useQuery(machine, templatesDescriptor, {});
  const provision = useMutation(machine, provisionDescriptor);
  const ensureAwake = useMutation(machine, ensureAwakeDescriptor);
  const adopt = useMutation(machine, adoptDescriptor);
  const installDaemon = useMutation(machine, installDaemonDescriptor);
  const sleep = useMutation(machine, sleepDescriptor);
  const destroy = useMutation(machine, destroyDescriptor);
  const [failure, setFailure] = useState<string | null>(null);
  const [chosenTemplate, setChosenTemplate] = useState<string | null>(null);
  const [adoptTarget, setAdoptTarget] = useState('');
  const [installOutput, setInstallOutput] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pairingPending, setPairingPending] = useState(false);
  const [followingBootstrap, setFollowingBootstrap] = useState(false);
  const [lastReadyStatus, setLastReadyStatus] = useState<InstaboxStatusResult | null>(null);
  const pendingFollowAfterCreateRef = useRef(false);

  useEffect(() => {
    if (status.status === 'ready') setLastReadyStatus(status.data);
  }, [status]);

  const statusRefreshRef = useRef<(() => void) | null>(null);
  statusRefreshRef.current = 'refresh' in status ? status.refresh : null;
  const templatesRefreshRef = useRef<(() => void) | null>(null);
  templatesRefreshRef.current = 'refresh' in templates ? templates.refresh : null;
  const installDaemonMutateRef = useRef(installDaemon.mutate);
  installDaemonMutateRef.current = installDaemon.mutate;

  const statusData = status.status === 'ready' ? status.data : lastReadyStatus;
  const sandbox = statusData?.sandbox ?? null;
  const configured = statusData?.configured ?? false;

  const sandboxMachine = useMemo(
    () => sandboxMachineFor(sandbox?.name, workspaceMachines),
    [sandbox?.name, workspaceMachines]
  );
  const daemonOnline = sandboxMachine?.presence === 'online';

  const isTransitioning = Boolean(
    sandbox &&
    (TRANSITIONAL_STATES.has(sandbox.state) ||
      (sandbox.state === 'running' && sandbox.ready === false))
  );

  useEffect(() => {
    if (!isTransitioning) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      statusRefreshRef.current?.();
    }, TRANSITIONAL_POLL_MS);
    return () => clearInterval(timer);
  }, [isTransitioning]);

  useEffect(() => {
    if (
      pendingFollowAfterCreateRef.current &&
      sandbox &&
      sandbox.state === 'running' &&
      sandbox.ready !== false
    ) {
      pendingFollowAfterCreateRef.current = false;
      setFollowingBootstrap(true);
    }
  }, [sandbox]);

  useEffect(() => {
    if (!followingBootstrap) return;
    if (!sandbox || sandbox.state !== 'running' || sandbox.ready === false || daemonOnline) {
      if (daemonOnline) setFollowingBootstrap(false);
      return;
    }
    let cancelled = false;
    void (async () => {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (cancelled) return;
        try {
          const result = await installDaemonMutateRef.current({ attachOnly: true });
          if (cancelled) return;
          if (result.output) setInstallOutput(result.output);
          if (result.exitCode !== null) {
            setFollowingBootstrap(false);
            return;
          }
        } catch {
          if (!cancelled) setFollowingBootstrap(false);
          return;
        }
      }
      if (!cancelled) setFollowingBootstrap(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [daemonOnline, followingBootstrap, sandbox]);

  const issueAutoPairingToken = useCallback(async (): Promise<string | undefined> => {
    if (!canAutoPair || !authToken) return undefined;
    setPairingPending(true);
    try {
      const pairing = await createMachinePairing({
        sessionToken: authToken,
        workspaceId: workspace.workspaceId,
      });
      if (!pairing.ok) {
        throw new Error(pairing.error);
      }
      return pairing.value.token;
    } finally {
      setPairingPending(false);
    }
  }, [authToken, canAutoPair, workspace.workspaceId]);

  const templateRows = useMemo(
    () => (templates.status === 'ready' ? deduplicateTemplates(templates.data.templates) : []),
    [templates]
  );
  const configuredTemplateId =
    templates.status === 'ready' ? templates.data.configuredTemplateId : undefined;

  const selectedTemplate = useMemo(() => {
    if (chosenTemplate && templateRows.some((row) => row.id === chosenTemplate)) {
      return chosenTemplate;
    }
    if (configuredTemplateId && templateRows.some((row) => row.id === configuredTemplateId)) {
      return configuredTemplateId;
    }
    const preferred = templateRows.find((row) => row.default && row.creatable !== false);
    return (
      preferred?.id ??
      templateRows.find((row) => row.creatable !== false)?.id ??
      configuredTemplateId ??
      null
    );
  }, [chosenTemplate, configuredTemplateId, templateRows]);

  const selectedTemplateEntry = useMemo(
    () => templateRows.find((row) => row.id === selectedTemplate),
    [selectedTemplate, templateRows]
  );

  const busy =
    pairingPending ||
    provision.pending ||
    ensureAwake.pending ||
    adopt.pending ||
    installDaemon.pending ||
    sleep.pending ||
    destroy.pending;

  const run = (action: () => Promise<unknown>, { refreshStatus = true } = {}) => {
    setFailure(null);
    void action()
      .catch((error: unknown) => {
        setFailure(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (refreshStatus) statusRefreshRef.current?.();
      });
  };

  const templateItems = useMemo(
    () => templateRows.map((row) => ({ value: row.id, label: row.id })),
    [templateRows]
  );

  const stateLabel = (state: InstaboxSandboxState) =>
    t(`extensions.instabox.state.${state}`, STATE_FALLBACK_LABEL[state]);

  const idleLabel = (seconds: number | null | undefined): string | null => {
    if (!seconds) return null;
    if (seconds % 60 === 0) {
      return t('extensions.instabox.idleMinutes', 'Suspends after {{minutes}} min idle', {
        minutes: seconds / 60,
      });
    }
    return t('extensions.instabox.idle', 'suspends after {{seconds}}s idle', { seconds });
  };

  const canInstallDaemon = Boolean(
    sandbox && sandbox.state === 'running' && sandbox.ready !== false
  );
  const daemonConnecting = Boolean(
    canInstallDaemon &&
    !daemonOnline &&
    (followingBootstrap || installDaemon.pending || pairingPending)
  );
  const daemonDisconnected = Boolean(canInstallDaemon && !daemonOnline && !daemonConnecting);
  const canWake = Boolean(
    sandbox &&
    (sandbox.state === 'suspended' || sandbox.state === 'stopped' || sandbox.state === 'error')
  );
  const canSuspend = Boolean(sandbox && sandbox.state === 'running');
  const canDelete = Boolean(sandbox && sandbox.state !== 'deleting' && sandbox.state !== 'deleted');
  const sandboxDisplayName = sandbox ? (sandbox.name ?? sandbox.sandboxId) : '';
  const selectedTemplateHelper = formatTemplateHelper(selectedTemplateEntry);
  const unavailableFallback = t(
    'extensions.instabox.unavailable',
    'Could not load sandbox status. Check that the machine is online and try again.'
  );

  const statusDotStyle = (() => {
    if (!sandbox) return null;
    if (sandbox.state === 'running' && !daemonOnline) return styles.statusDotWarning;
    const tone = STATE_TONE[sandbox.state];
    if (tone === 'running') return styles.statusDotRunning;
    if (tone === 'warning') return styles.statusDotWarning;
    if (tone === 'danger') return styles.statusDotDanger;
    return null;
  })();

  const runInstallDaemon = () =>
    run(
      async () => {
        const registrationToken = await issueAutoPairingToken();
        const result = await installDaemon.mutate(registrationToken ? { registrationToken } : {});
        setInstallOutput(
          result.output || (result.exitCode === null ? '' : 'exit ' + String(result.exitCode))
        );
        if (result.exitCode === null) {
          setFollowingBootstrap(true);
        }
      },
      { refreshStatus: false }
    );

  const handleCopyId = () => {
    if (!sandbox?.sandboxId || typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(sandbox.sandboxId).catch(() => {});
  };

  if (!machineEnabled) {
    return (
      <>
        {machineInstalled ? (
          <Alert.Root tone="warning">
            <Alert.Description>
              {t(
                'extensions.instabox.machineDisabled',
                'Enable InstaBox sandboxes on {{name}} under Machine Workflows to manage sandboxes.',
                { name: machineName }
              )}
            </Alert.Description>
          </Alert.Root>
        ) : null}
        <PluginConfigForm scope="machine" target={machine} />
      </>
    );
  }

  return (
    <>
      {status.status === 'error' ? (
        <Alert.Root role="alert" tone="danger">
          <Alert.Description>
            <span {...stylex.props(styles.alertRow)}>
              <span {...stylex.props(styles.alertMessage)}>
                {status.message ?? unavailableFallback}
              </span>
              <Button size="small" variant="secondary" onClick={() => statusRefreshRef.current?.()}>
                {t('extensions.instabox.retry', 'Retry')}
              </Button>
            </span>
          </Alert.Description>
        </Alert.Root>
      ) : null}

      {configured && templates.status === 'error' ? (
        <Alert.Root role="alert" tone="danger">
          <Alert.Description>
            <span {...stylex.props(styles.alertRow)}>
              <span {...stylex.props(styles.alertMessage)}>
                {templates.message ?? unavailableFallback}
              </span>
              <Button
                size="small"
                variant="secondary"
                onClick={() => templatesRefreshRef.current?.()}
              >
                {t('extensions.instabox.retry', 'Retry')}
              </Button>
            </span>
          </Alert.Description>
        </Alert.Root>
      ) : null}

      {failure ? (
        <Alert.Root role="alert" tone="danger">
          <Alert.Description>
            <span {...stylex.props(styles.alertMessage)}>{failure}</span>
          </Alert.Description>
        </Alert.Root>
      ) : null}

      {statusData && configured ? (
        <CompactSection boxed title={t('extensions.instabox.sandbox', 'Sandbox')}>
          {sandbox ? (
            <CompactRow
              label={sandboxDisplayName}
              helper={
                <span role="status" {...stylex.props(styles.statusLine)}>
                  <span aria-hidden="true" {...stylex.props(styles.statusDot, statusDotStyle)} />
                  <span>{stateLabel(sandbox.state)}</span>
                  {sandbox.state === 'running' && sandbox.ready !== false ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        {daemonOnline
                          ? t('extensions.instabox.lodyConnected', 'Lody connected')
                          : daemonConnecting
                            ? t('extensions.instabox.lodyConnecting', 'Connecting to Lody…')
                            : t('extensions.instabox.lodyDisconnected', 'Not connected to Lody')}
                      </span>
                    </>
                  ) : null}
                  {idleLabel(sandbox.autoSuspendSeconds) ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{idleLabel(sandbox.autoSuspendSeconds)}</span>
                    </>
                  ) : null}
                </span>
              }
            >
              <div {...stylex.props(styles.inlineControl)}>
                {daemonDisconnected ? (
                  <Button size="small" variant="primary" disabled={busy} onClick={runInstallDaemon}>
                    {t('extensions.instabox.connectDaemon', 'Connect Lody')}
                  </Button>
                ) : null}
                {canWake ? (
                  <Button
                    size="small"
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        const next = await ensureAwake.mutate({});
                        setLastReadyStatus({ configured: true, sandbox: next.sandbox });
                      })
                    }
                  >
                    {t('extensions.instabox.wake', 'Wake')}
                  </Button>
                ) : (
                  <Button
                    size="small"
                    variant="secondary"
                    disabled={busy || !canSuspend}
                    onClick={() =>
                      run(async () => {
                        setFollowingBootstrap(false);
                        const next = await sleep.mutate({});
                        setLastReadyStatus(next);
                      })
                    }
                  >
                    {t('extensions.instabox.suspend', 'Suspend')}
                  </Button>
                )}

                <Menu.Root>
                  <Menu.Trigger
                    render={
                      <Button
                        size="small"
                        variant="ghost"
                        icon
                        disabled={busy}
                        aria-label={sandboxDisplayName}
                      >
                        <MoreHorizontal size={15} strokeWidth={1.75} absoluteStrokeWidth />
                      </Button>
                    }
                  />
                  <Menu.Content align="end" width="compact">
                    <Menu.Item
                      icon={RefreshCw}
                      disabled={status.status === 'loading'}
                      onClick={() => statusRefreshRef.current?.()}
                    >
                      {t('extensions.instabox.refresh', 'Refresh sandbox status')}
                    </Menu.Item>
                    <Menu.Item
                      icon={Terminal}
                      disabled={!canInstallDaemon}
                      onClick={runInstallDaemon}
                    >
                      {t('extensions.instabox.reinstallDaemon', 'Reinstall daemon')}
                    </Menu.Item>
                    <Menu.Item icon={Copy} onClick={handleCopyId}>
                      {t('extensions.instabox.copyId', 'Copy sandbox ID')}
                    </Menu.Item>
                    <Menu.Separator />
                    <Menu.Item
                      icon={Trash2}
                      tone="destructive"
                      disabled={!canDelete}
                      onClick={() => setConfirmDeleteOpen(true)}
                    >
                      {t('extensions.instabox.delete', 'Delete')}
                    </Menu.Item>
                  </Menu.Content>
                </Menu.Root>
              </div>
            </CompactRow>
          ) : (
            <>
              <CompactRow
                label={t('extensions.instabox.create', 'Create sandbox')}
                helper={
                  selectedTemplateHelper ? (
                    <span {...stylex.props(styles.helperTabular)}>{selectedTemplateHelper}</span>
                  ) : undefined
                }
              >
                <div {...stylex.props(styles.inlineControl)}>
                  {templateRows.length > 0 ? (
                    <Select.Root
                      items={templateItems}
                      value={selectedTemplate ?? ''}
                      onValueChange={(next) => setChosenTemplate(next)}
                    >
                      <Select.Trigger
                        size="small"
                        aria-label={t('extensions.instabox.template', 'Template')}
                      >
                        <Select.Value />
                      </Select.Trigger>
                      <Select.Content>
                        {templateRows.map((row) => (
                          <Select.Item
                            key={row.id}
                            value={row.id}
                            disabled={row.creatable === false}
                          >
                            {row.id}
                          </Select.Item>
                        ))}
                      </Select.Content>
                    </Select.Root>
                  ) : null}
                  <Button
                    variant="primary"
                    size="small"
                    disabled={busy || !selectedTemplate}
                    onClick={() =>
                      run(async () => {
                        const registrationToken = await issueAutoPairingToken();
                        const next = await provision.mutate({
                          ...(selectedTemplate ? { templateId: selectedTemplate } : {}),
                          ...(registrationToken ? { registrationToken } : {}),
                        });
                        setInstallOutput(null);
                        setLastReadyStatus(next);
                        if (next.sandbox?.state === 'running' && next.sandbox.ready !== false) {
                          setFollowingBootstrap(true);
                        } else if (next.sandbox) {
                          pendingFollowAfterCreateRef.current = true;
                        }
                      })
                    }
                  >
                    {t('common.create', 'Create')}
                  </Button>
                </div>
              </CompactRow>

              <CompactRow
                label={t('extensions.instabox.adopt', 'Take over an existing sandbox')}
                labelId={adoptLabelId}
                helper={t(
                  'extensions.instabox.adoptHint',
                  'Attach an existing sandbox by ID (m_…) or name.'
                )}
                helperId={adoptHelperId}
              >
                <div {...stylex.props(styles.adoptControl)}>
                  <div {...stylex.props(styles.adoptInput)}>
                    <Input
                      aria-label={t('extensions.instabox.adoptPlaceholder', 'sandbox id or name')}
                      aria-labelledby={adoptLabelId}
                      aria-describedby={adoptHelperId}
                      placeholder="lody-a1b2c3"
                      value={adoptTarget}
                      onChange={(event) => setAdoptTarget(event.currentTarget.value)}
                    />
                  </div>
                  <Button
                    size="small"
                    variant="secondary"
                    disabled={busy || adoptTarget.trim().length === 0}
                    onClick={() => {
                      const target = adoptTarget.trim();
                      run(async () => {
                        const next = await adopt.mutate(
                          isSandboxIdInput(target) ? { sandboxId: target } : { name: target }
                        );
                        setInstallOutput(null);
                        setAdoptTarget('');
                        setLastReadyStatus(next);
                      });
                    }}
                  >
                    {t('extensions.instabox.adoptAction', 'Attach')}
                  </Button>
                </div>
              </CompactRow>
            </>
          )}

          {installOutput ? (
            <div {...stylex.props(styles.outputLine)}>
              <div {...stylex.props(styles.outputHeader)}>
                <span>
                  {t('extensions.instabox.installOutputLabel', 'Daemon installation output')}
                </span>
                <Button
                  size="mini"
                  variant="ghost"
                  icon
                  aria-label={t('extensions.instabox.dismissOutput', 'Hide output')}
                  onClick={() => setInstallOutput(null)}
                >
                  <X size={12} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" />
                </Button>
              </div>
              <pre
                tabIndex={0}
                role="region"
                aria-label={t(
                  'extensions.instabox.installOutputLabel',
                  'Daemon installation output'
                )}
                data-text-selectable=""
                {...stylex.props(styles.output)}
              >
                {installOutput}
              </pre>
            </div>
          ) : null}
        </CompactSection>
      ) : null}

      {isE2eeWorkspace && configured ? (
        <Alert.Root tone="warning">
          <Alert.Description>
            {t(
              'extensions.instabox.e2eePairingHint',
              'Encrypted workspaces require manual approval via Add machine. Set a custom bootstrap command with --e2ee-offer under Advanced options to pair this sandbox.'
            )}
          </Alert.Description>
        </Alert.Root>
      ) : null}

      <PluginConfigForm scope="machine" target={machine} fields={['apiKey']} />

      {statusData && !configured ? (
        <Alert.Root tone="warning">
          <Alert.Description>
            {t(
              'extensions.instabox.needsKey',
              'Save an InstaBox API key above to list templates and create a sandbox.'
            )}
          </Alert.Description>
        </Alert.Root>
      ) : null}

      <button
        type="button"
        aria-expanded={advancedOpen}
        onClick={() => setAdvancedOpen((open) => !open)}
        {...stylex.props(styles.advancedToggle)}
      >
        {advancedOpen ? (
          <ChevronDown size={14} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" />
        ) : (
          <ChevronRight size={14} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" />
        )}
        <span>{t('extensions.instabox.advancedToggle', 'Advanced options')}</span>
      </button>

      {advancedOpen ? (
        <PluginConfigForm
          scope="machine"
          target={machine}
          fields={[
            'templateId',
            'autoSuspendSeconds',
            'deleteAfterHours',
            'registrationToken',
            'bootstrapCommand',
            'daemonStartCommand',
          ]}
        />
      ) : null}

      {sandbox ? (
        <AlertDialog.Root
          open={confirmDeleteOpen}
          onOpenChange={(open) => {
            if (!open && !destroy.pending) setConfirmDeleteOpen(false);
          }}
        >
          <AlertDialog.Content>
            <AlertDialog.Title>
              {t('extensions.instabox.deleteConfirmTitle', 'Delete sandbox {{name}}?', {
                name: sandboxDisplayName,
              })}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t(
                'extensions.instabox.deleteConfirmBody',
                'This permanently deletes the sandbox, its running programs, and all files stored on it. This cannot be undone.'
              )}
            </AlertDialog.Description>
            <AlertDialog.Footer>
              <AlertDialog.Cancel disabled={destroy.pending}>
                {t('common.cancel', 'Cancel')}
              </AlertDialog.Cancel>
              <Button
                variant="destructive"
                disabled={destroy.pending}
                onClick={() => {
                  setConfirmDeleteOpen(false);
                  run(async () => {
                    pendingFollowAfterCreateRef.current = false;
                    setFollowingBootstrap(false);
                    const next = await destroy.mutate({});
                    setInstallOutput(null);
                    setLastReadyStatus(next);
                  });
                }}
              >
                {t('extensions.instabox.deleteConfirmAction', 'Delete sandbox')}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        </AlertDialog.Root>
      ) : null}
    </>
  );
}

/** One chip that states the sandbox the daemon on this machine owns. */
function InstaboxStatusChip({
  machine,
  workspace,
}: {
  machine: MachineRef;
  workspace: SidebarItemProps['workspace'];
}) {
  const { t } = useTranslation();
  const status = useQuery(machine, statusDescriptor, {});
  const machines = useLodyQuery(workspace, lodyQueries.machines);
  const statusRefreshRef = useRef<(() => void) | null>(null);
  statusRefreshRef.current = 'refresh' in status ? status.refresh : null;
  const refreshedOfflineForSandboxRef = useRef<string | null>(null);
  const sandbox = status.status === 'ready' ? status.data.sandbox : null;
  const state = sandbox?.state;
  useEffect(() => {
    if (!sandbox || !state) return;
    managerSnapshot = { machine, state };
    return () => {
      if (managerSnapshot?.machine.machineId === machine.machineId) managerSnapshot = null;
    };
  }, [machine, sandbox, state]);
  const sandboxMachine = useMemo(
    () =>
      sandbox && machines.status === 'ready'
        ? sandboxMachineFor(sandbox.name, machines.data.items)
        : null,
    [machines, sandbox]
  );
  useEffect(() => {
    if (!sandbox) {
      sandboxMachineId = null;
      sandboxMachinePresence = null;
      return;
    }
    sandboxMachineId = sandboxMachine?.machine.machineId ?? null;
    sandboxMachinePresence = sandboxMachine?.presence ?? null;
    return () => {
      if (sandboxMachineId === (sandboxMachine?.machine.machineId ?? null)) {
        sandboxMachineId = null;
        sandboxMachinePresence = null;
      }
    };
  }, [sandbox, sandboxMachine]);

  // Refresh once (read-only GET) when a previously online sandbox daemon drops offline while
  // cached status still says `running`, so idle auto-suspend is reflected without polling.
  useEffect(() => {
    if (!sandbox || !sandboxMachine) return;
    if (sandboxMachine.presence === 'online') {
      refreshedOfflineForSandboxRef.current = null;
      return;
    }
    if (
      sandbox.state === 'running' &&
      sandboxMachine.presence === 'offline' &&
      refreshedOfflineForSandboxRef.current !== sandbox.sandboxId
    ) {
      refreshedOfflineForSandboxRef.current = sandbox.sandboxId;
      statusRefreshRef.current?.();
    }
  }, [sandbox, sandboxMachine]);
  if (!sandbox) return null;
  const localizedState = t(
    `extensions.instabox.state.${sandbox.state}`,
    STATE_FALLBACK_LABEL[sandbox.state]
  );
  return (
    <Badge role="status" tone={STATE_TONE[sandbox.state]}>
      {t('extensions.instabox.statusChip', 'Sandbox: {{state}}', { state: localizedState })}
    </Badge>
  );
}

/**
 * Every machine that enabled the extension is a candidate: the sandbox belongs to one
 * daemon, and a chip for a machine that owns none renders nothing.
 */
function InstaboxStatusBarItem({ workspace }: SidebarItemProps) {
  const installed = useLodyQuery(workspace, lodyQueries.plugins);
  if (installed.status !== 'ready') return null;
  const targets = instaboxMachineInstallations(installed.data.items).enabled;
  return (
    <>
      {[...targets.values()].map((machine) => (
        <InstaboxStatusChip key={machine.machineId} machine={machine} workspace={workspace} />
      ))}
    </>
  );
}

export default defineClientPlugin((lody) => {
  lody.events.on('ui.message.submitted', ({ session }) => {
    cancelDraftSettle();
    wakeIfAsleep(lody, session.machineId);
  });
  lody.events.on('ui.composer.draft', ({ session, hasText }) => {
    if (!hasText) {
      cancelDraftSettle();
      return;
    }
    if (draftSettleTimer !== null) return;
    draftSettleTimer = setTimeout(() => {
      draftSettleTimer = null;
      wakeIfAsleep(lody, session.machineId);
    }, DRAFT_SETTLE_MS);
  });
  lody.settings.pages.add({
    id: 'instabox',
    title: i18next.t('extensions.instabox.settingsTitle', 'InstaBox sandbox'),
    binding: 'workspace',
    Component: InstaboxSettingsPage,
  });
  lody.statusBar.items.add({ id: 'instabox-status', Component: InstaboxStatusBarItem });
  return () => {
    cancelDraftSettle();
    managerSnapshot = null;
    sandboxMachineId = null;
    sandboxMachinePresence = null;
    wakeInFlight = null;
  };
});
