import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import {
  SettingsPageActions,
  SettingsPageLead,
  useInSettingsPane,
  useSettingsPane,
} from './settings-page-header';
import { SettingsEmptyState, settingsRecordsCard } from './compact-layout';
import { MachinePills } from './machine-pills';
import { SettingsLineTabs } from './settings-line-tabs';
import { useScopedMcpDefaults } from '@/hooks/use-scoped-mcp-defaults';
import { useOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useAtom, useAtomValue } from 'jotai';
import { usePostHog } from '@/lib/posthog-context';
import { ArrowUpRight, Plus, Trash2 } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { useTranslation } from 'react-i18next';
import {
  createMcpServerFromOfficialTemplate,
  describeMcpConnection,
  describeMcpServer,
  findOfficialMcpTemplate,
  getEffectiveDefaultMcpIds,
  getMachineFlockMcpDefault,
  getMachineFlockMcpReadiness,
  getOfficialMcpTemplate,
  getOfficialMcpTemplates,
  getServerNow,
  groupWorkspaceMcpServersByOfficialTemplate,
  officialMcpDescription,
  type MachineId,
  type MachineMeta,
  type OfficialMcpTemplate,
  type McpServerId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { betaMcpIntegrationsFeatureEnabledAtom, settingsActionIntentAtom, userAtom } from '@/atoms';
import { useConfirmedForm } from '@/hooks/use-confirmed-form';
import { useDialogExitSnapshot } from '@/hooks/use-dialog-exit-snapshot';
import {
  useWorkspaceMcpCatalog,
  useWorkspaceMcpCatalogActions,
} from '@/hooks/use-workspace-mcp-catalog';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { runConfirmedAction } from '@/lib/run-confirmed-action';
import { openExternalUrl } from '@/lib/native-browser';
import { MCP_TRANSPORT_LABELS, McpTransportIcon } from '@/components/shared/mcp-transport';
import { AlertDialog } from '@/ui/dialog';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Dialog } from '@/ui/dialog';
import { Switch } from '@lody/ui/switch';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import {
  McpConnectionForm,
  type McpConnectionFormDraft,
  type McpConnectionFormValue,
} from './mcp-connection-form';
import { McpAuthenticationPanel } from './mcp-authentication-panel';
import { LocalAction, OfficialMcpGallery } from './mcp-official-catalog';
import { McpAvailabilityDot, McpHereStatus, McpMachineDetail } from './mcp-machine-access';
import {
  deriveMcpAvailability,
  deriveMcpLocalState,
  mcpRemoteSignInCommand,
  type McpLocalState,
  type McpMachineState,
} from './mcp-row-state';
import { lodyPresenceSyncStateAtom } from '@/atoms/presence';
import { useLocalMcpProbes } from './use-local-mcp-probes';
import { OfficialMcpIcon } from './mcp-official-icons';
import { Tabs } from '@lody/ui/tabs';
import { Tooltip } from '@lody/ui/tooltip';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { resolveMachineAccess, workspaceSecurityContextFromRuntime } from '@/lib/machine-access';
import { useMachineFlockRowsByMachineIds } from '@/hooks/use-machine-flock-rows';
import { useRequestedMachineSelection } from './machine-selection-request';
import { MachineSettingsLink } from './machine-settings-link';
import {
  settingsEditorDialogStyles,
  SETTINGS_EDITOR_DIALOG_WIDTH,
  settingsCatalog as catalog,
  settingsSurface as surface,
} from './surface';

const styles = stylex.create({
  actions: { gap: space[2] },
  gallery: { overflowY: 'auto', minHeight: 0, paddingBottom: space[1] },
  machineDot: {
    flexShrink: 0,
    width: '6px',
    height: '6px',
    borderRadius: '999px',
    backgroundColor: colors.tertiaryLabel,
  },
  machineDotOnline: { backgroundColor: colors.success },
  scopeNote: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  scopeNoteWithAction: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[2],
    rowGap: space[1],
  },
  scopeError: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.destructive,
  },
  default: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    cursor: 'pointer',
  },
  defaultDisabled: {
    cursor: 'default',
    opacity: 0.65,
  },
  sharedScope: { display: 'block', marginTop: space[1] },
  /** Which machine the page is reading, said once above the list. */
  context: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: '10px',
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 4%)`,
  },
  contextHead: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[2],
    rowGap: space[1],
    minWidth: 0,
  },
  contextName: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    color: colors.label,
  },
  contextPresence: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  contextNote: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  /** The word beside the switch is dropped on a narrow panel; the switch keeps its label. */
  defaultText: { display: { default: 'none', '@media (min-width: 640px)': 'inline' } },
});

type AddTab = 'integrations' | 'custom';
/** Wide enough for three official services per row. */
const MCP_ADD_DIALOG_WIDTH = '860px';
/**
 * `pick` is the add dialog's tabs, whose Custom tab is a blank editor; `add`
 * configures an official service before it is saved; `edit` an existing entry.
 */
type EditorState = (
  | { mode: 'pick'; tab: AddTab; draftId: McpServerId }
  | { mode: 'add'; template: OfficialMcpTemplate; draft: WorkspaceMcpServerMeta }
  | { mode: 'edit'; entry: WorkspaceMcpServerMeta }
) & {
  /** What the user typed before a save that failed. */
  typed?: McpConnectionFormDraft;
};

const editorServerId = (state: EditorState): McpServerId =>
  state.mode === 'edit' ? state.entry.id : state.mode === 'add' ? state.draft.id : state.draftId;

export function McpSetting() {
  const { t, i18n } = useTranslation();
  const postHog = usePostHog();
  const user = useAtomValue(userAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const onlineIds = useOnlineMachineIds();
  const presenceSynced = useAtomValue(lodyPresenceSyncStateAtom) === 'synced';
  const betaMcpIntegrationsEnabled = useAtomValue(betaMcpIntegrationsFeatureEnabledAtom);
  const officialTemplates = useMemo(
    () => getOfficialMcpTemplates({ includeBeta: betaMcpIntegrationsEnabled }),
    [betaMcpIntegrationsEnabled]
  );
  const inPane = useInSettingsPane();
  const { servers, synced } = useWorkspaceMcpCatalog();
  const { upsert, remove } = useWorkspaceMcpCatalogActions();
  const probes = useLocalMcpProbes(servers);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const { shown: shownEditor, onOpenChangeComplete } = useDialogExitSnapshot(editor);
  const picker = shownEditor?.mode === 'pick' ? shownEditor.tab : undefined;
  const shownOfficial =
    shownEditor?.mode === 'add'
      ? shownEditor.template
      : shownEditor?.mode === 'edit'
        ? findOfficialMcpTemplate(shownEditor.entry.connection)
        : undefined;
  const settingsPane = useSettingsPane();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [defaultError, setDefaultError] = useState<string>();
  const [pendingRemoval, setPendingRemoval] = useState<WorkspaceMcpServerMeta | null>(null);
  const saveForm = useConfirmedForm();
  const editorRef = useRef(editor);
  editorRef.current = editor;

  /** The first entry made from each official template shows as that service. */
  const { cardEntries, officialByServerId } = useMemo(() => {
    const cardEntries = new Map<string, WorkspaceMcpServerMeta>();
    const officialByServerId = new Map<string, OfficialMcpTemplate>();
    for (const [templateId, entries] of groupWorkspaceMcpServersByOfficialTemplate(servers)) {
      const template = getOfficialMcpTemplate(templateId);
      if (!entries[0] || !template) continue;
      cardEntries.set(templateId, entries[0]);
      officialByServerId.set(entries[0].id, template);
    }
    return { cardEntries, officialByServerId };
  }, [servers]);

  const machines = useAtomValue(getMachineMetaMapAtom);
  const security = workspaceSecurityContextFromRuntime(runtime);
  const canManageMachine = useCallback(
    (machine: Pick<MachineMeta, 'id' | 'ownerUserId'>) =>
      resolveMachineAccess({
        machineId: machine.id,
        machineOwnerUserId: machine.ownerUserId,
        currentUserId: user?.id,
        localMachineId,
        security,
        shareEvidence: { kind: 'meta_only' },
      }).canManageResources,
    [localMachineId, security, user?.id]
  );
  const ownMachines = useMemo(
    () =>
      [...machines.values()]
        .filter((machine) => canManageMachine(machine))
        .sort(
          (left, right) =>
            Number(right.id === localMachineId) - Number(left.id === localMachineId) ||
            left.name.localeCompare(right.name)
        ),
    [canManageMachine, localMachineId, machines]
  );
  const sortedMachines = useMemo(
    () =>
      [...machines.values()].sort(
        (left, right) =>
          Number(right.id === localMachineId) - Number(left.id === localMachineId) ||
          Number(canManageMachine(right)) - Number(canManageMachine(left)) ||
          Number(onlineIds.has(right.id)) - Number(onlineIds.has(left.id)) ||
          (left.name || left.id).localeCompare(right.name || right.id)
      ),
    [canManageMachine, localMachineId, machines, onlineIds]
  );
  const [selectedMachineIdState, setSelectedMachineIdState] = useRequestedMachineSelection({
    available: (machineId) => machines.has(machineId),
    fallback:
      localMachineId && machines.has(localMachineId)
        ? localMachineId
        : (sortedMachines[0]?.id ?? null),
  });
  const selectedMachine = selectedMachineIdState
    ? (machines.get(selectedMachineIdState) ?? null)
    : null;
  const ownMachineIds = useMemo(() => ownMachines.map((machine) => machine.id), [ownMachines]);
  const ownMachineFlockRows = useMachineFlockRowsByMachineIds(ownMachineIds, {
    families: ['mcpReadiness', 'mcpDefault'],
  });
  const scopedDefaults = useScopedMcpDefaults(servers, selectedMachine?.id ?? null);
  const defaultIdsByOwnMachine = useMemo(
    () =>
      new Map(
        ownMachines.map((machine) => [
          machine.id,
          new Set(
            getEffectiveDefaultMcpIds(servers, {
              machine: getMachineFlockMcpDefault(ownMachineFlockRows.get(machine.id) ?? {}),
            })
          ),
        ])
      ),
    [ownMachineFlockRows, ownMachines, servers]
  );
  const machinePills = useMemo(
    () =>
      sortedMachines.map((machine) => ({
        id: machine.id,
        label:
          machine.id === localMachineId
            ? t('settings.mcp.machineTabLocal', { machine: machine.name || machine.id })
            : machine.name || machine.id,
        online: onlineIds.has(machine.id),
      })),
    [localMachineId, onlineIds, sortedMachines, t]
  );
  const selectedPresence: 'online' | 'offline' | 'unknown' = !selectedMachine
    ? 'unknown'
    : onlineIds.has(selectedMachine.id)
      ? 'online'
      : presenceSynced
        ? 'offline'
        : 'unknown';
  const viewingRemoteMachine = Boolean(
    selectedMachine && localMachineId && selectedMachine.id !== localMachineId
  );
  const defaultSwitchDisabled =
    !scopedDefaults.canManage || scopedDefaults.saving || scopedDefaults.status !== 'ready';

  const scope = useRef(0);
  useEffect(() => {
    setEditor(null);
    setSubmitting(false);
    setError(undefined);
    setDefaultError(undefined);
    return () => {
      scope.current += 1;
    };
  }, [runtime, localMachineId, user?.id]);

  const openEditor = (next: EditorState) => {
    setError(undefined);
    setEditor(next);
  };
  const openAddDialog = (tab: AddTab = 'integrations') =>
    openEditor({ mode: 'pick', tab, draftId: crypto.randomUUID() as McpServerId });

  const [actionIntent, setActionIntent] = useAtom(settingsActionIntentAtom);
  useEffect(() => {
    if (!actionIntent || actionIntent.action.tab !== 'mcp') return;
    const act = actionIntent.action;
    if (!act.create && !act.serverId) {
      setActionIntent(null);
      return;
    }
    if (act.create) {
      setActionIntent(null);
      openAddDialog('integrations');
      return;
    }
    if (act.serverId) {
      const entry = servers.find((item) => item.id === act.serverId);
      if (!entry && !synced) return;
      setActionIntent(null);
      if (entry) openEditor({ mode: 'edit', entry });
    }
  });

  const save = async (value: McpConnectionFormValue, typed: McpConnectionFormDraft) => {
    const requestScope = scope.current;
    const duplicate = servers.find(
      (server) =>
        server.name.localeCompare(value.name, undefined, { sensitivity: 'accent' }) === 0 &&
        (editor?.mode !== 'edit' || server.id !== editor.entry.id)
    );
    if (duplicate) {
      setError(t('settings.mcp.errors.duplicateName'));
      return;
    }

    const now = getServerNow();
    const createdEditor = editor && editor.mode !== 'edit' ? editor : null;
    const existing = editor?.mode === 'edit' ? editor.entry : undefined;
    const entry: WorkspaceMcpServerMeta = {
      id:
        existing?.id ??
        (editor ? editorServerId(editor) : undefined) ??
        (crypto.randomUUID() as McpServerId),
      name: value.name,
      transport: value.transport,
      ...(value.description ? { description: value.description } : {}),
      ...(value.connection ? { connection: value.connection } : {}),
      // When configuring on a specific machine, keep the workspace-wide fallback
      // unchanged so a newly enabled server never leaks onto other machines.
      enabledByDefault: selectedMachine
        ? (existing?.enabledByDefault ?? false)
        : value.enabledByDefault,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(existing?.createdBy || user?.id ? { createdBy: existing?.createdBy ?? user?.id } : {}),
    };
    // Sign-in continues in this dialog, on the row this write creates.
    const continuesToSignIn =
      createdEditor?.mode === 'add' &&
      createdEditor.template.authentication === 'oauth' &&
      entry.connection?.authentication === 'local';
    const wasDefault = existing ? scopedDefaults.isDefaultEnabled(entry.id) : false;
    // Set once the row exists, so a retry after a later failure updates it.
    let saved = false;
    const write = async () => {
      await upsert(entry);
      saved = true;
      if (requestScope !== scope.current) return;
      await scopedDefaults.syncMachineDefaultForServer(
        entry.id,
        value.enabledByDefault,
        wasDefault
      );
      if (requestScope !== scope.current) return;
      if (value.localAuthentication) {
        if (!runtime || !localMachineId)
          throw new Error(t('settings.mcp.authentication.localRequired'));
        const result = await runtime.requestLocalMcpAuthentication(localMachineId, {
          requesterUserId: user?.id ?? '',
          action: 'configure',
          server: entry,
          authentication: value.localAuthentication,
        });
        if (requestScope !== scope.current) return;
        if (result.status === 'error') throw new Error(t('settings.mcp.authentication.error'));
        probes.setAuthentication(entry, result);
      }
      if (createdEditor) {
        capturePostHogEvent(postHog, 'workspace/mcp_created', {
          source: createdEditor.mode === 'add' ? 'settings_official' : 'settings',
          transport: entry.transport,
          enabled_by_default: value.enabledByDefault,
          has_description: Boolean(entry.description),
        });
      }
      if (entry.connection && !continuesToSignIn) void probes.check(entry);
    };

    setError(undefined);
    if (continuesToSignIn) {
      setSubmitting(true);
      try {
        await write();
        // Closed while the write ran: the user left, so nothing reopens.
        if (requestScope === scope.current && editorRef.current === editor)
          setEditor({ mode: 'edit', entry });
      } catch (cause) {
        if (requestScope !== scope.current || editorRef.current !== editor) return;
        if (saved) setEditor({ mode: 'edit', entry, typed });
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (requestScope === scope.current) setSubmitting(false);
      }
      return;
    }
    setEditor(null);
    await saveForm(
      async () => {
        try {
          await write();
        } catch (cause) {
          if (requestScope === scope.current) throw cause;
        }
      },
      {
        failureTitle: t('common.saveNamedFailed', { name: entry.name }),
        reopen: (message) => {
          if (!editor || editorRef.current || requestScope !== scope.current) return false;
          setError(message);
          setEditor(
            saved
              ? { mode: 'edit', entry, typed }
              : editor.mode === 'pick'
                ? { ...editor, tab: 'custom', typed }
                : { ...editor, typed }
          );
          return true;
        },
      }
    );
  };

  const toggleDefault = async (entry: WorkspaceMcpServerMeta, enabledByDefault: boolean) => {
    setDefaultError(undefined);
    try {
      await scopedDefaults.setServerDefault(entry, enabledByDefault);
    } catch (cause) {
      setDefaultError(t('settings.mcp.defaultSaveFailed'));
      console.error('Failed to update MCP server default', cause);
    }
  };

  const confirmRemoval = () => {
    if (!pendingRemoval) return;
    const server = pendingRemoval;
    setPendingRemoval(null);
    void runConfirmedAction(t, () => remove(server.id), {
      failureTitle: t('common.removeNamedFailed', { name: server.name }),
    });
  };

  const rowState = (entry: WorkspaceMcpServerMeta) => {
    const { tools, authentication } = probes.probe(entry);
    const observedOn = (machineId: string) =>
      getMachineFlockMcpReadiness(ownMachineFlockRows.get(machineId as MachineId) ?? {}, entry);
    const local: McpLocalState =
      !probes.reachable || !localMachineId || !entry.connection
        ? { kind: 'unavailable' }
        : deriveMcpLocalState({
            ...(tools ? { probe: tools } : {}),
            ...(authentication ? { authentication } : {}),
            observed: observedOn(localMachineId),
          });
    const now = getServerNow();
    const signIn = mcpSignIn(entry, officialByServerId.get(entry.id));
    const machineStates = ownMachines.map((machine): McpMachineState => {
      const isLocal = machine.id === localMachineId;
      const observed = observedOn(machine.id);
      const state = deriveMcpAvailability({
        online: onlineIds.has(machine.id) ? 'online' : presenceSynced ? 'offline' : 'unknown',
        viewerOwnsMachine: true,
        machine,
        ...(observed ? { observed } : {}),
        ...(isLocal && local.kind !== 'unavailable' ? { local } : {}),
        ...(isLocal && authentication ? { authentication } : {}),
        now,
      });
      const toolCount = isLocal && local.kind === 'ready' ? local.toolCount : observed?.toolCount;
      const signInCommand = isLocal
        ? undefined
        : mcpRemoteSignInCommand({
            machine,
            serverId: entry.id,
            workspaceId: runtime?.workspaceId,
            transport: entry.connection?.transport,
            signIn,
          });
      return {
        id: machine.id,
        name: machine.name || machine.id,
        state,
        ...(toolCount !== undefined ? { toolCount } : {}),
        ...(observed ? { observedAt: observed.observedAt } : {}),
        ...(isLocal ? { local: true } : {}),
        defaultEnabled: defaultIdsByOwnMachine.get(machine.id)?.has(entry.id) === true,
        ...(machine.cliVersion ? { version: machine.cliVersion } : {}),
        ...(signInCommand ? { signInCommand } : {}),
      };
    });
    // The machine the page is looking at, even one the viewer does not own:
    // its state is then never claimed on the viewer's behalf.
    const here: McpMachineState | undefined = selectedMachine
      ? (machineStates.find((machine) => machine.id === selectedMachine.id) ?? {
          id: selectedMachine.id,
          name: selectedMachine.name || selectedMachine.id,
          state: deriveMcpAvailability({
            online: onlineIds.has(selectedMachine.id)
              ? 'online'
              : presenceSynced
                ? 'offline'
                : 'unknown',
            viewerOwnsMachine: false,
            machine: selectedMachine,
            now,
          }),
          ...(selectedMachine.id === localMachineId ? { local: true } : {}),
          ...(selectedMachine.cliVersion ? { version: selectedMachine.cliVersion } : {}),
        })
      : undefined;
    return { local, machines: machineStates, here };
  };

  const addFromTemplate = (template: OfficialMcpTemplate) => {
    const taken = new Set(servers.map((server) => server.name.toLocaleLowerCase()));
    let name = template.name;
    for (let index = 2; taken.has(name.toLocaleLowerCase()); index += 1)
      name = `${template.name} ${index}`;
    openEditor({
      mode: 'add',
      template,
      draft: createMcpServerFromOfficialTemplate(template, {
        id: crypto.randomUUID() as McpServerId,
        now: getServerNow(),
        name,
        ...(user?.id ? { createdBy: user.id } : {}),
      }),
    });
  };

  const editorState = shownEditor?.mode === 'edit' ? rowState(shownEditor.entry) : undefined;
  const addLabel = t('settings.mcp.add');
  const addButton = (
    <Button size="small" variant="secondary" onClick={() => openAddDialog('integrations')}>
      <Plus {...stylex.props(catalog.icon)} />
      {addLabel}
    </Button>
  );

  return (
    <div {...stylex.props(surface.container)}>
      <SettingsPageLead>{t('settings.mcp.description')}</SettingsPageLead>

      {!synced || servers.length > 0 ? (
        <SettingsPageActions>
          {!synced ? (
            <span {...stylex.props(catalog.syncing)}>
              <Spinner size="small" aria-hidden="true" />
              {t('settings.mcp.syncing')}
            </span>
          ) : null}
          {servers.length > 0 ? addButton : null}
        </SettingsPageActions>
      ) : null}

      {machinePills.length > 1 && selectedMachine ? (
        inPane ? (
          <SettingsLineTabs
            ruled
            tabs={machinePills.map((pill) => ({
              ...pill,
              leading: (
                <span
                  aria-hidden="true"
                  {...stylex.props(styles.machineDot, pill.online && styles.machineDotOnline)}
                />
              ),
            }))}
            current={selectedMachine.id}
            onChange={(id) => {
              setDefaultError(undefined);
              setSelectedMachineIdState(id as MachineId);
            }}
            label={t('settings.mcp.machineSelectorLabel')}
            overflow={{
              label: (count) => t('settings.agent.machineTabs.more', '{{count}} more', { count }),
              searchPlaceholder: t('settings.agent.machineTabs.search', 'Search machines'),
            }}
          />
        ) : (
          <MachinePills
            pills={machinePills}
            selectedId={selectedMachine.id}
            onSelect={(id) => {
              setDefaultError(undefined);
              setSelectedMachineIdState(id as MachineId);
            }}
          />
        )
      ) : null}

      {selectedMachine ? (
        <div {...stylex.props(styles.context)} data-mcp-machine-context={selectedMachine.id}>
          <span {...stylex.props(styles.contextHead)}>
            <span {...stylex.props(styles.contextName)}>
              {selectedMachine.name || selectedMachine.id}
            </span>
            {selectedMachine.id === localMachineId ? (
              <Badge>{t('settings.mcp.access.thisMachine')}</Badge>
            ) : null}
            <span
              {...stylex.props(styles.contextPresence)}
              data-machine-presence={selectedPresence}
            >
              <McpAvailabilityDot
                state={
                  selectedPresence === 'online'
                    ? 'available'
                    : selectedPresence === 'offline'
                      ? 'offline'
                      : 'unchecked'
                }
              />
              {t(`settings.mcp.machine.${selectedPresence}`)}
            </span>
          </span>
          <span {...stylex.props(styles.contextNote)}>
            {t('settings.mcp.machine.note', {
              machine: selectedMachine.name || selectedMachine.id,
            })}
          </span>
        </div>
      ) : null}

      {selectedMachine && !scopedDefaults.canManage ? (
        <div {...stylex.props(styles.scopeNote, styles.scopeNoteWithAction)}>
          <span>
            {scopedDefaults.management.kind === 'read_only' &&
            scopedDefaults.management.reason === 'signed_out'
              ? t('settings.mcp.machineReadOnlySignedOut')
              : t('settings.mcp.machineReadOnlyNotOwner', {
                  machine: selectedMachine.name || selectedMachine.id,
                })}
          </span>
          {scopedDefaults.management.kind === 'read_only' &&
          scopedDefaults.management.reason !== 'signed_out' ? (
            <MachineSettingsLink machineId={selectedMachine.id} />
          ) : null}
        </div>
      ) : null}

      {defaultError ? (
        <p role="alert" {...stylex.props(styles.scopeError)}>
          {defaultError}
        </p>
      ) : null}

      {servers.length === 0 ? (
        <SettingsEmptyState
          title={t('settings.mcp.empty')}
          description={t('settings.mcp.emptyHint')}
          action={addButton}
        />
      ) : (
        <Tooltip.Provider delay={200}>
          <div {...stylex.props(settingsRecordsCard)}>
            {servers.map((server, index) => {
              const template = officialByServerId.get(server.id);
              const defaultMachineName =
                selectedMachine && machinePills.length > 1
                  ? selectedMachine.name || selectedMachine.id
                  : undefined;
              return (
                <div
                  key={server.id}
                  {...stylex.props(surface.line, index > 0 && surface.lineRuled)}
                >
                  <McpServerRow
                    server={server}
                    {...(template ? { template } : {})}
                    {...rowState(server)}
                    {...(localMachineId
                      ? { localName: machines.get(localMachineId as MachineId)?.name }
                      : {})}
                    defaultChecked={scopedDefaults.isDefaultEnabled(server.id)}
                    defaultDisabled={defaultSwitchDisabled}
                    {...(defaultMachineName ? { defaultMachineName } : {})}
                    hideLocalAction={viewingRemoteMachine}
                    onCheck={() => void probes.check(server)}
                    onEdit={() => openEditor({ mode: 'edit', entry: server })}
                    onToggleDefault={(enabled) => void toggleDefault(server, enabled)}
                    onRemove={() => setPendingRemoval(server)}
                  />
                </div>
              );
            })}
          </div>
        </Tooltip.Provider>
      )}

      <Dialog.Root
        open={editor !== null}
        onOpenChange={(open) => {
          if (open) return;
          setError(undefined);
          setEditor(null);
        }}
        onOpenChangeComplete={onOpenChangeComplete}
      >
        <Dialog.Content
          width={picker ? MCP_ADD_DIALOG_WIDTH : SETTINGS_EDITOR_DIALOG_WIDTH}
          centerOn={picker ? undefined : settingsPane}
          xstyle={settingsEditorDialogStyles.panel}
        >
          <Dialog.Header>
            <Dialog.Title>
              {shownOfficial
                ? shownEditor?.mode === 'edit'
                  ? shownEditor.entry.name
                  : shownOfficial.name
                : shownEditor?.mode === 'edit'
                  ? t('settings.mcp.editTitle')
                  : t('settings.mcp.addTitle')}
            </Dialog.Title>
            {picker ? (
              <Tabs.Root
                value={picker}
                onValueChange={(tab) =>
                  setEditor((current) =>
                    current?.mode === 'pick' ? { ...current, tab: tab as AddTab } : current
                  )
                }
              >
                <Tabs.List aria-label={t('settings.mcp.addTitle')}>
                  <Tabs.Tab value="integrations">{t('settings.mcp.addTabs.integrations')}</Tabs.Tab>
                  <Tabs.Tab value="custom">{t('settings.mcp.addTabs.custom')}</Tabs.Tab>
                </Tabs.List>
              </Tabs.Root>
            ) : null}
            <Dialog.Description>
              {picker === 'integrations' ? null : shownOfficial ? (
                <>
                  {officialMcpDescription(shownOfficial, i18n.language)}{' '}
                  <Button
                    type="button"
                    variant="link"
                    size="small"
                    onClick={() => void openExternalUrl(shownOfficial.documentationUrl)}
                  >
                    {t('settings.mcp.official.documentation')}
                    <ArrowUpRight {...stylex.props(catalog.iconSmall)} aria-hidden="true" />
                  </Button>
                </>
              ) : (
                t('settings.mcp.dialogDescription')
              )}
              {/* An existing entry says this inside its folded shared configuration. */}
              {picker === 'integrations' || shownEditor?.mode === 'edit' ? null : (
                <span {...stylex.props(styles.sharedScope)}>{t('settings.mcp.sharedScope')}</span>
              )}
            </Dialog.Description>
          </Dialog.Header>
          {picker === 'integrations' ? (
            <div {...stylex.props(styles.gallery)}>
              <OfficialMcpGallery
                templates={officialTemplates}
                added={cardEntries}
                onAdd={addFromTemplate}
                onOpen={(entry) => openEditor({ mode: 'edit', entry })}
              />
            </div>
          ) : shownEditor ? (
            <McpConnectionForm
              key={`${shownEditor.mode}:${editorServerId(shownEditor)}`}
              {...(shownEditor.mode === 'edit'
                ? {
                    initialEntry: shownEditor.entry,
                    initialDefaultEnabled: scopedDefaults.isDefaultEnabled(shownEditor.entry.id),
                  }
                : shownEditor.mode === 'add'
                  ? { initialEntry: shownEditor.draft, initialDefaultEnabled: false }
                  : { initialDefaultEnabled: false })}
              {...(selectedMachine && machinePills.length > 1
                ? { defaultMachineName: selectedMachine.name || selectedMachine.id }
                : {})}
              {...(shownEditor.typed ? { initialDraft: shownEditor.typed } : {})}
              defaultDisabled={defaultSwitchDisabled}
              machineFirst={shownEditor.mode === 'edit'}
              {...(shownOfficial ? { official: shownOfficial } : {})}
              submitting={submitting}
              error={error}
              onSubmit={save}
              authentication={(dirty, transport) =>
                shownEditor.mode === 'edit' ? (
                  <McpMachineDetail
                    serverName={shownEditor.entry.name}
                    current={editorState?.here}
                    others={(editorState?.machines ?? []).filter(
                      (machine) => machine.id !== editorState?.here?.id
                    )}
                    {...(mcpSignIn(shownEditor.entry, shownOfficial)
                      ? { signIn: mcpSignIn(shownEditor.entry, shownOfficial) }
                      : {})}
                    localPanel={
                      <McpAuthenticationPanel
                        server={shownEditor.entry}
                        {...(localMachineId && machines.get(localMachineId as MachineId)
                          ? { machineName: machines.get(localMachineId as MachineId)?.name }
                          : {})}
                        httpControls={transport === 'http'}
                        disabled={dirty || submitting || editor === null}
                        onEnable={async (entry) => {
                          if (!entry.connection) throw new Error('MCP connection is missing.');
                          const next: WorkspaceMcpServerMeta = {
                            ...entry,
                            connection: { ...entry.connection, authentication: 'local' },
                            updatedAt: getServerNow(),
                          };
                          await upsert(next);
                          setEditor({ mode: 'edit', entry: next });
                          return next;
                        }}
                        onConnected={(entry) => void probes.check(entry)}
                        onStatus={(status) => probes.setAuthentication(shownEditor.entry, status)}
                      />
                    }
                  />
                ) : shownOfficial?.authentication === 'token' ? null : (
                  <p {...stylex.props(catalog.blockHint)}>
                    {shownOfficial?.authentication === 'oauth'
                      ? t('settings.mcp.official.hint.oauth')
                      : t('settings.mcp.authentication.saveFirst')}
                  </p>
                )
              }
              onCancel={() => {
                setError(undefined);
                setEditor(null);
              }}
            />
          ) : null}
        </Dialog.Content>
      </Dialog.Root>

      <AlertDialog.Root
        open={pendingRemoval !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemoval(null);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>{t('settings.mcp.removeTitle')}</AlertDialog.Title>
            <AlertDialog.Description>
              {t('settings.mcp.confirmRemove', { name: pendingRemoval?.name ?? '' })}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel')}</AlertDialog.Cancel>
            <Button variant="destructive" onClick={confirmRemoval}>
              {t('common.remove')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </div>
  );
}

/** How an entry signs in on a machine, if it needs to at all. */
function mcpSignIn(
  server: WorkspaceMcpServerMeta,
  template: OfficialMcpTemplate | undefined
): 'oauth' | 'token' | undefined {
  if (template) return template.authentication === 'none' ? undefined : template.authentication;
  return server.connection?.authentication === 'local' ? 'oauth' : undefined;
}

/**
 * One catalog entry, as a line of the catalog's card. The row body opens the
 * editor; the trailing cluster shows which of the viewer's machines loaded it,
 * this machine's next step, and the quick actions. An official entry shows its
 * logo and description instead of its transport and address.
 */
export function McpServerRow({
  server,
  template,
  local,
  here,
  defaultChecked,
  defaultDisabled = false,
  defaultMachineName,
  hideLocalAction = false,
  onEdit,
  onCheck,
  onToggleDefault,
  onRemove,
}: {
  server: WorkspaceMcpServerMeta;
  template?: OfficialMcpTemplate;
  local: McpLocalState;
  /** Every machine of the viewer's; the row shows only `here`. */
  machines?: McpMachineState[];
  /** This service on the machine the page is looking at. */
  here?: McpMachineState;
  localName?: string;
  /** Effective default state for the currently selected machine (falls back to `server.enabledByDefault`). */
  defaultChecked?: boolean;
  defaultDisabled?: boolean;
  defaultMachineName?: string;
  hideLocalAction?: boolean;
  onEdit: () => void;
  onCheck: () => void;
  onToggleDefault: (enabled: boolean) => void;
  onRemove: () => void;
}) {
  const { t, i18n } = useTranslation();
  const checked = defaultChecked ?? server.enabledByDefault === true;
  const defaultLabel = defaultMachineName
    ? t('settings.mcp.defaultToggleForMachine', {
        name: server.name,
        machine: defaultMachineName,
      })
    : t('settings.mcp.defaultToggle', { name: server.name });
  const defaultTitle = defaultMachineName
    ? t('settings.mcp.form.defaultEnabledForMachineHint', { machine: defaultMachineName })
    : t('settings.mcp.form.defaultEnabledHint');
  const description = describeMcpServer(server, i18n.language);
  const signIn = mcpSignIn(server, template);
  return (
    <div {...stylex.props(catalog.row, surface.pressableLine)}>
      <button
        type="button"
        onClick={onEdit}
        aria-label={t('common.edit')}
        {...stylex.props(catalog.rowMain)}
      >
        {template ? (
          <OfficialMcpIcon template={template} size={24} />
        ) : (
          <span {...stylex.props(catalog.glyph)}>
            <McpTransportIcon transport={server.transport} />
          </span>
        )}
        <span {...stylex.props(catalog.body)}>
          <span {...stylex.props(catalog.titleLine)}>
            <span {...stylex.props(catalog.name)}>{server.name}</span>
            {template ? null : <Badge>{MCP_TRANSPORT_LABELS[server.transport]}</Badge>}
          </span>
          {template ? null : (
            <span {...stylex.props(catalog.meta)}>
              <span {...stylex.props(catalog.truncate, catalog.mono)}>
                {describeMcpConnection(server.connection) ?? '—'}
              </span>
            </span>
          )}
          {description ? (
            <span {...stylex.props(catalog.meta, catalog.metaHint)}>
              <span {...stylex.props(catalog.truncate)}>{description}</span>
            </span>
          ) : null}
          {here ? (
            <McpHereStatus
              machine={here}
              {...(!here.local &&
              signIn &&
              (here.state === 'needs_sign_in' || here.state === 'expired')
                ? { hint: t('settings.mcp.here.signInThere', { machine: here.name }) }
                : {})}
            />
          ) : null}
        </span>
      </button>
      <div {...stylex.props(catalog.actions, styles.actions)}>
        {hideLocalAction ? null : (
          <LocalAction
            local={local}
            {...(signIn ? { signIn } : {})}
            onAuthorize={onEdit}
            onCheck={onCheck}
          />
        )}
        {/* The switch carries its own state attributes, so the label sits
            beside it rather than wrapping it in a tooltip trigger. */}
        <label
          {...stylex.props(styles.default, defaultDisabled && styles.defaultDisabled)}
          title={defaultTitle}
        >
          <span {...stylex.props(styles.defaultText)}>{t('settings.mcp.default')}</span>
          <Switch
            checked={checked}
            disabled={defaultDisabled}
            aria-label={defaultLabel}
            onCheckedChange={onToggleDefault}
          />
        </label>
        <Button
          type="button"
          variant="ghost"
          aria-label={t('common.remove')}
          size="small"
          icon
          tone="destructive"
          onClick={onRemove}
        >
          <Trash2 {...stylex.props(catalog.icon)} />
        </Button>
      </div>
    </div>
  );
}
