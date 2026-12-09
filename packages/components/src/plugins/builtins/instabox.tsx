import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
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
  // A message for a Session on the manager itself does not need the sandbox.
  if (targetMachineId === snapshot.machine.machineId) return;
  // Once the sandbox machine is known, only its own Sessions are worth waking.
  if (sandboxMachineId && targetMachineId && targetMachineId !== sandboxMachineId) return;
  void lody.mutate(snapshot.machine, ensureAwakeDescriptor, {}).catch((error: unknown) => {
    // A wake that fails must not swallow the user's send: the daemon catches up
    // from the durable turn once it is online.
    console.warn('[instabox] sandbox wake failed', error);
  });
}

function describeResultError(result: { status: string; message?: string }): string | null {
  return result.status === 'error' ? (result.message ?? 'Unavailable') : null;
}

function InstaboxSettingsPage({ machine }: MachineSettingsProps) {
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

  return (
    <div>
      <PluginConfigForm scope="machine" target={machine} />

      {status.status === 'error' && (
        <Alert.Root tone="danger">
          <Alert.Description>{describeResultError(status)}</Alert.Description>
        </Alert.Root>
      )}
      {!configured && (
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

      <section>
        <h3>{t('extensions.instabox.sandbox', 'Sandbox')}</h3>
        {sandbox ? (
          <p>
            <Badge tone={STATE_TONE[sandbox.state]}>{sandbox.state}</Badge>{' '}
            {sandbox.name ?? sandbox.sandboxId}
            {sandbox.autoSuspendSeconds ? (
              <span>
                {' '}
                {t('extensions.instabox.idle', 'suspends after {{seconds}}s idle', {
                  seconds: sandbox.autoSuspendSeconds,
                })}
              </span>
            ) : null}
          </p>
        ) : (
          <p>
            {t('extensions.instabox.none', 'No sandbox has been created from this machine yet.')}
          </p>
        )}

        {templateRows.length > 0 && !sandbox && (
          <label>
            {t('extensions.instabox.template', 'Template')}
            <select
              value={selectedTemplate ?? ''}
              onChange={(event) => setChosenTemplate(event.currentTarget.value)}
            >
              {templateRows.map((row) => (
                <option key={row.id} value={row.id} disabled={row.creatable === false}>
                  {row.id}
                </option>
              ))}
            </select>
          </label>
        )}

        <div>
          {!sandbox && (
            <Button
              variant="primary"
              disabled={busy || !configured || !selectedTemplate}
              onClick={() =>
                run(() =>
                  provision.mutate(selectedTemplate ? { templateId: selectedTemplate } : {})
                )
              }
            >
              {t('extensions.instabox.create', 'Create sandbox')}
            </Button>
          )}
          {!sandbox && (
            <>
              <input
                value={adoptTarget}
                placeholder={t('extensions.instabox.adoptPlaceholder', 'sandbox id or name')}
                onChange={(event) => setAdoptTarget(event.currentTarget.value)}
              />
              <Button
                disabled={busy || adoptTarget.trim().length === 0}
                onClick={() => {
                  const target = adoptTarget.trim();
                  // An id starts with `sbx_`; anything else is the sandbox name.
                  run(() =>
                    adopt.mutate(
                      target.startsWith('sbx_') ? { sandboxId: target } : { name: target }
                    )
                  );
                }}
              >
                {t('extensions.instabox.adopt', 'Take over an existing sandbox')}
              </Button>
            </>
          )}
          {sandbox && (
            <Button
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
          )}
          {installOutput && (
            <pre style={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto' }}>
              {installOutput}
            </pre>
          )}
          {sandbox && (
            <Button disabled={busy} onClick={() => run(() => ensureAwake.mutate({}))}>
              {t('extensions.instabox.wake', 'Wake')}
            </Button>
          )}
          {sandbox && (
            <Button disabled={busy} onClick={() => run(() => sleep.mutate({}))}>
              {t('extensions.instabox.suspend', 'Suspend')}
            </Button>
          )}
          {sandbox && (
            <Button
              tone="destructive"
              disabled={busy}
              onClick={() => run(() => destroy.mutate({}))}
            >
              {t('extensions.instabox.delete', 'Delete')}
            </Button>
          )}
        </div>
      </section>
    </div>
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
    managerSnapshot = sandbox && state ? { machine, state } : null;
  }, [machine, sandbox, state]);
  useEffect(() => {
    if (machines.status !== 'ready') return;
    const match = sandboxMachineFor(
      sandbox?.name,
      machines.data.items.map((item) => ({ name: item.name, machine: item.machine }))
    );
    sandboxMachineId = match?.machineId ?? null;
  }, [machines, sandbox?.name]);
  if (!sandbox) return null;
  return <Badge tone={STATE_TONE[sandbox.state]}>{'sandbox: ' + sandbox.state}</Badge>;
}

function InstaboxStatusBarItem({ workspace }: SidebarItemProps) {
  const installed = useLodyQuery(workspace, lodyQueries.plugins);
  if (installed.status !== 'ready') return null;
  const row = installed.data.items.find(
    (item) => item.pluginId === 'instabox' && item.enabled && item.machine
  );
  if (!row?.machine) return null;
  return <InstaboxStatusChip machine={row.machine} workspace={workspace} />;
}

export default defineClientPlugin((lody) => {
  // Wake before the turn needs the sandbox: a sleeping sandbox is otherwise only
  // noticed after the send lands on the durable turn and nothing picks it up.
  lody.events.on('ui.message.submitted', ({ session }) => {
    cancelDraftSettle();
    wakeIfAsleep(lody, session.machineId);
  });
  // Opening a Session must not start a sandbox. A draft that stays non-empty does
  // mean someone is writing to it, so wait out a short pause before waking.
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
    binding: 'machine',
    Component: InstaboxSettingsPage,
  });
  lody.statusBar.items.add({ id: 'instabox-status', Component: InstaboxStatusBarItem });
});
