import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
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
import { Select } from '@lody/ui/select';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import {
  InstaboxAdoptInputSchema,
  InstaboxAwakeResultSchema,
  InstaboxEmptyInputSchema,
  InstaboxInstallResultSchema,
  InstaboxProvisionInputSchema,
  InstaboxStatusResultSchema,
  InstaboxTemplatesResultSchema,
  INSTABOX_DESCRIPTOR_IDS,
  type InstaboxSandboxState,
} from '@lody/shared/plugins/instabox';
import { CompactRow, CompactSection } from '../../components/settings/compact-layout';

/**
 * Client half of the `instabox` extension: the Settings page (API key, template,
 * sandbox lifecycle) and a status bar chip. All InstaBox calls go through the
 * machine half on the daemon that holds the API key, so the renderer never needs
 * the key or a CORS exception.
 */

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
  input: InstaboxEmptyInputSchema,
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
  /** A field's well inside a row: the row's control column hugs its content. */
  field: { width: '240px', maxWidth: '100%' },
  /** The daemon's install output is a line of the sandbox group, read at the rows' inset. */
  outputLine: { paddingInline: space[4], paddingBlock: space[2] },
  output: {
    margin: 0,
    maxHeight: '160px',
    overflow: 'auto',
    fontSize: text.footnoteSize,
    lineHeight: 1.5,
    color: colors.secondaryLabel,
    whiteSpace: 'pre-wrap',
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

/**
 * What the status chip last read for the sandbox this extension owns. Event
 * handlers are not render contexts, so the wake path reads this snapshot instead
 * of calling a hook.
 */
let managerSnapshot: { machine: MachineRef; state: InstaboxSandboxState } | null = null;

/**
 * The Lody machine that is this sandbox. The InstaBox sandbox name is the
 * sandbox's hostname, and the Lody daemon registers under its hostname, so the
 * machines list carries the same string: matching it is a fact, not a guess, and
 * it keeps matching after the sandbox is recreated.
 */
let sandboxMachineId: string | null = null;

/** Resolves the sandbox's Lody machine from the machines the workspace lists. */
function sandboxMachineFor(
  sandboxName: string | undefined,
  machines: ReadonlyArray<{ name: string; machine: MachineRef }>
): MachineRef | null {
  if (!sandboxName) return null;
  return machines.find((item) => item.name === sandboxName)?.machine ?? null;
}
/**
 * A draft has to stay non-empty this long before a wake is worth it: opening a
 * Session, or typing a word and deleting it, must not start a sandbox.
 */
const DRAFT_SETTLE_MS = 2_500;
let draftSettleTimer: ReturnType<typeof setTimeout> | null = null;

const SETTLED_AWAKE: ReadonlySet<InstaboxSandboxState> = new Set([
  'running',
  'starting',
  'resuming',
]);

function cancelDraftSettle(): void {
  if (draftSettleTimer !== null) clearTimeout(draftSettleTimer);
  draftSettleTimer = null;
}

function wakeIfAsleep(lody: ClientPluginRegistry, targetMachineId?: string): void {
  const snapshot = managerSnapshot;
  if (!snapshot || SETTLED_AWAKE.has(snapshot.state)) return;
  if (targetMachineId === snapshot.machine.machineId) return;
  if (sandboxMachineId && targetMachineId && targetMachineId !== sandboxMachineId) return;
  void lody.mutate(snapshot.machine, ensureAwakeDescriptor, {}).catch((error: unknown) => {
    console.warn('[instabox] sandbox wake failed', error);
  });
}

function describeResultError(result: { status: string; message?: string }): string | null {
  return result.status === 'error' ? (result.message ?? 'Unavailable') : null;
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
      <CompactSection boxed>
        <CompactRow
          label={t('extensions.instabox.machine', 'Machine')}
          helper={t(
            'extensions.instabox.machineHint',
            'The API key, template and sandbox settings are stored on {{name}}.',
            { name: targetRow.name }
          )}
        >
          {rows.length > 1 ? (
            <Select.Root
              items={machineItems}
              value={targetRow.machine.machineId}
              onValueChange={(next) => {
                if (next) setChosenMachine(next);
              }}
            >
              <Select.Trigger aria-label={t('extensions.instabox.machine', 'Machine')}>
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
          ) : null}
        </CompactRow>
      </CompactSection>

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
          machine={targetRow.machine}
          machineName={targetRow.name}
          machineInstalled={installedMachines.has(targetRow.machine.machineId)}
          machineEnabled={enabledMachines.has(targetRow.machine.machineId)}
        />
      )}
    </>
  );
}

/**
 * The InstaBox settings page is workspace-bound, so it picks the machine that holds the
 * API key itself: the key, the template and the sandbox all belong to one daemon, and
 * every call below runs on that machine.
 */
function InstaboxMachinePanel({
  machine,
  machineName,
  machineInstalled,
  machineEnabled,
}: {
  machine: MachineRef;
  machineName: string;
  machineInstalled: boolean;
  machineEnabled: boolean;
}) {
  const { t } = useTranslation();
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

  const templateRows = templates.status === 'ready' ? templates.data.templates : [];
  const selectedTemplate = useMemo(() => {
    if (chosenTemplate) return chosenTemplate;
    const preferred = templateRows.find((row) => row.default && row.creatable !== false);
    return preferred?.id ?? templateRows.find((row) => row.creatable !== false)?.id ?? null;
  }, [chosenTemplate, templateRows]);

  const sandbox = status.status === 'ready' ? status.data.sandbox : null;
  const configured = status.status === 'ready' ? status.data.configured : false;
  const busy =
    provision.pending ||
    ensureAwake.pending ||
    adopt.pending ||
    installDaemon.pending ||
    sleep.pending ||
    destroy.pending;

  const run = (action: () => Promise<unknown>) => {
    setFailure(null);
    void action().catch((error: unknown) => {
      setFailure(error instanceof Error ? error.message : String(error));
    });
  };

  const templateItems = templateRows.map((row) => ({ value: row.id, label: row.id }));

  return (
    <>
      <PluginConfigForm scope="machine" target={machine} />

      {machineInstalled && !machineEnabled ? (
        <Alert.Root tone="warning">
          <Alert.Description>
            {t(
              'extensions.instabox.machineDisabled',
              'Enable InstaBox sandboxes on {{name}} under Machine Workflows to manage sandboxes.',
              { name: machineName }
            )}
          </Alert.Description>
        </Alert.Root>
      ) : machineEnabled && status.status === 'error' ? (
        <Alert.Root tone="danger">
          <Alert.Description>{describeResultError(status)}</Alert.Description>
        </Alert.Root>
      ) : null}
      {status.status === 'ready' && !configured && (
        <Alert.Root tone="warning">
          <Alert.Description>
            {t(
              'extensions.instabox.needsKey',
              'Save an InstaBox API key above to list templates and create a sandbox.'
            )}
          </Alert.Description>
        </Alert.Root>
      )}
      {failure && (
        <Alert.Root tone="danger">
          <Alert.Description>{failure}</Alert.Description>
        </Alert.Root>
      )}

      {status.status === 'ready' ? (
        <CompactSection boxed title={t('extensions.instabox.sandbox', 'Sandbox')}>
        {sandbox ? (
          <CompactRow
            label={sandbox.name ?? sandbox.sandboxId}
            helper={
              sandbox.autoSuspendSeconds
                ? t('extensions.instabox.idle', 'suspends after {{seconds}}s idle', {
                    seconds: sandbox.autoSuspendSeconds,
                  })
                : undefined
            }
          >
            <Badge tone={STATE_TONE[sandbox.state]}>{sandbox.state}</Badge>
          </CompactRow>
        ) : (
          <CompactRow
            label={t('extensions.instabox.sandbox', 'Sandbox')}
            helper={t(
              'extensions.instabox.none',
              'No sandbox has been created from this machine yet.'
            )}
          />
        )}

        {!sandbox && templateRows.length > 0 ? (
          <CompactRow label={t('extensions.instabox.template', 'Template')}>
            <Select.Root
              items={templateItems}
              value={selectedTemplate ?? ''}
              onValueChange={(next) => setChosenTemplate(next)}
            >
              <Select.Trigger aria-label={t('extensions.instabox.template', 'Template')}>
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {templateRows.map((row) => (
                  <Select.Item key={row.id} value={row.id} disabled={row.creatable === false}>
                    {row.id}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </CompactRow>
        ) : null}

        {!sandbox ? (
          <CompactRow label={t('extensions.instabox.create', 'Create sandbox')}>
            <Button
              variant="primary"
              size="small"
              disabled={busy || !configured || !selectedTemplate}
              onClick={() =>
                run(() =>
                  provision.mutate(selectedTemplate ? { templateId: selectedTemplate } : {})
                )
              }
            >
              {t('common.create', 'Create')}
            </Button>
          </CompactRow>
        ) : null}

        {!sandbox ? (
          <CompactRow
            label={t('extensions.instabox.adopt', 'Take over an existing sandbox')}
            helper={t('extensions.instabox.adoptPlaceholder', 'sandbox id or name')}
          >
            <div {...stylex.props(styles.field)}>
              <Input
                aria-label={t('extensions.instabox.adoptPlaceholder', 'sandbox id or name')}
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
                run(() =>
                  adopt.mutate(target.startsWith('sbx_') ? { sandboxId: target } : { name: target })
                );
              }}
            >
              {t('common.confirm', 'Confirm')}
            </Button>
          </CompactRow>
        ) : null}

        {sandbox ? (
          <CompactRow label={t('extensions.instabox.install', 'Install or repair the Lody daemon')}>
            <Button
              size="small"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const result = await installDaemon.mutate({});
                  setInstallOutput(result.output || 'exit ' + String(result.exitCode));
                })
              }
            >
              {t('extensions.instabox.install', 'Install or repair the Lody daemon')}
            </Button>
          </CompactRow>
        ) : null}

        {installOutput ? (
          <div {...stylex.props(styles.outputLine)}>
            <pre data-text-selectable="" {...stylex.props(styles.output)}>
              {installOutput}
            </pre>
          </div>
        ) : null}

        {sandbox ? (
          <CompactRow label={t('extensions.instabox.wake', 'Wake')}>
            <Button
              size="small"
              variant="secondary"
              disabled={busy}
              onClick={() => run(() => ensureAwake.mutate({}))}
            >
              {t('extensions.instabox.wake', 'Wake')}
            </Button>
          </CompactRow>
        ) : null}
        {sandbox ? (
          <CompactRow label={t('extensions.instabox.suspend', 'Suspend')}>
            <Button
              size="small"
              variant="secondary"
              disabled={busy}
              onClick={() => run(() => sleep.mutate({}))}
            >
              {t('extensions.instabox.suspend', 'Suspend')}
            </Button>
          </CompactRow>
        ) : null}
        {sandbox ? (
          <CompactRow label={t('extensions.instabox.delete', 'Delete')}>
            <Button
              tone="destructive"
              size="small"
              disabled={busy}
              onClick={() => run(() => destroy.mutate({}))}
            >
              {t('extensions.instabox.delete', 'Delete')}
            </Button>
          </CompactRow>
        ) : null}
        </CompactSection>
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
  const status = useQuery(machine, statusDescriptor, {});
  const machines = useLodyQuery(workspace, lodyQueries.machines);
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
        ? sandboxMachineFor(
            sandbox.name,
            machines.data.items.map((item) => ({ name: item.name, machine: item.machine }))
          )
        : null,
    [machines, sandbox]
  );
  useEffect(() => {
    if (!sandbox) return;
    sandboxMachineId = sandboxMachine?.machineId ?? null;
  }, [sandbox, sandboxMachine]);
  if (!sandbox) return null;
  return <Badge tone={STATE_TONE[sandbox.state]}>{'sandbox: ' + sandbox.state}</Badge>;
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
    title: 'InstaBox sandbox',
    binding: 'workspace',
    Component: InstaboxSettingsPage,
  });
  lody.statusBar.items.add({ id: 'instabox-status', Component: InstaboxStatusBarItem });
});
