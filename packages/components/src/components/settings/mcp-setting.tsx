import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { SettingsPageActions, SettingsPageLead, useSettingsPane } from './settings-page-header';
import { SettingsEmptyState, settingsRecordsCard } from './compact-layout';
import { useAtom, useAtomValue } from 'jotai';
import { usePostHog } from '@/lib/posthog-context';
import { ArrowUpRight, Plus, Trash2 } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { useTranslation } from 'react-i18next';
import {
  OFFICIAL_MCP_TEMPLATES,
  createMcpServerFromOfficialTemplate,
  describeMcpConnection,
  describeMcpServer,
  findOfficialMcpTemplate,
  getMachineFlockMcpReadiness,
  getOfficialMcpTemplate,
  getServerNow,
  groupWorkspaceMcpServersByOfficialTemplate,
  officialMcpDescription,
  type MachineId,
  type OfficialMcpTemplate,
  type McpServerId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { settingsActionIntentAtom, userAtom } from '@/atoms';
import { useDialogExitSnapshot } from '@/hooks/use-dialog-exit-snapshot';
import {
  useWorkspaceMcpCatalog,
  useWorkspaceMcpCatalogActions,
} from '@/hooks/use-workspace-mcp-catalog';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { openExternalUrl } from '@/lib/native-browser';
import { MCP_TRANSPORT_LABELS, McpTransportIcon } from '@/components/shared/mcp-transport';
import { AlertDialog } from '@/ui/dialog';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Dialog } from '@/ui/dialog';
import { Switch } from '@lody/ui/switch';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { McpConnectionForm, type McpConnectionFormValue } from './mcp-connection-form';
import { McpAuthenticationPanel } from './mcp-authentication-panel';
import { LocalAction, MachineStack, OfficialMcpGallery } from './mcp-official-catalog';
import {
  deriveMcpLocalState,
  liveMachineState,
  type McpLocalState,
  type McpMachineState,
} from './mcp-row-state';
import { useLocalMcpProbes } from './use-local-mcp-probes';
import { OfficialMcpIcon } from './mcp-official-icons';
import { Tabs } from '@lody/ui/tabs';
import { Tooltip } from '@lody/ui/tooltip';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { useMachineFlockRowsByMachineIds } from '@/hooks/use-machine-flock-rows';
import {
  settingsEditorDialogStyles,
  SETTINGS_EDITOR_DIALOG_WIDTH,
  settingsCatalog as catalog,
  settingsSurface as surface,
} from './surface';

const styles = stylex.create({
  actions: { gap: space[2] },
  gallery: { overflowY: 'auto', minHeight: 0, paddingBottom: space[1] },
  default: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
    cursor: 'pointer',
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
type EditorState =
  | { mode: 'pick'; tab: AddTab }
  | { mode: 'add'; template: OfficialMcpTemplate; draft: WorkspaceMcpServerMeta }
  | { mode: 'edit'; entry: WorkspaceMcpServerMeta };

export function McpSetting() {
  const { t, i18n } = useTranslation();
  const postHog = usePostHog();
  const user = useAtomValue(userAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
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
  const [pendingRemoval, setPendingRemoval] = useState<WorkspaceMcpServerMeta | null>(null);
  const [removing, setRemoving] = useState(false);
  const draftId = useRef<McpServerId | undefined>(undefined);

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
  const ownMachines = useMemo(
    () =>
      [...machines.values()]
        .filter((machine) => user?.id && machine.ownerUserId === user.id)
        .sort((left, right) => left.name.localeCompare(right.name)),
    [machines, user?.id]
  );
  const ownMachineIds = useMemo(() => ownMachines.map((machine) => machine.id), [ownMachines]);
  const readinessRows = useMachineFlockRowsByMachineIds(ownMachineIds, {
    families: ['mcpReadiness'],
  });

  const scope = useRef(0);
  useEffect(() => {
    setEditor(null);
    setSubmitting(false);
    setError(undefined);
    return () => {
      scope.current += 1;
    };
  }, [runtime, localMachineId, user?.id]);

  const openEditor = (next: EditorState) => {
    draftId.current = next.mode === 'pick' ? (crypto.randomUUID() as McpServerId) : undefined;
    setError(undefined);
    setEditor(next);
  };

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
      openEditor({ mode: 'pick', tab: 'integrations' });
      return;
    }
    if (act.serverId) {
      const entry = servers.find((item) => item.id === act.serverId);
      if (!entry && !synced) return;
      setActionIntent(null);
      if (entry) openEditor({ mode: 'edit', entry });
    }
  });

  const save = async (value: McpConnectionFormValue) => {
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

    setSubmitting(true);
    setError(undefined);
    const now = getServerNow();
    const existing = editor?.mode === 'edit' ? editor.entry : undefined;
    const entry: WorkspaceMcpServerMeta = {
      id:
        existing?.id ??
        (editor?.mode === 'add' ? editor.draft.id : draftId.current) ??
        (crypto.randomUUID() as McpServerId),
      name: value.name,
      transport: value.transport,
      ...(value.description ? { description: value.description } : {}),
      ...(value.connection ? { connection: value.connection } : {}),
      enabledByDefault: value.enabledByDefault,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(existing?.createdBy || user?.id ? { createdBy: existing?.createdBy ?? user?.id } : {}),
    };
    try {
      // Resolves on durability: the row exists, so the editor is done. The
      // upload runs on its own and is deliberately not reported.
      await upsert(entry);
      if (requestScope !== scope.current) return;
      if (value.localAuthentication) {
        setEditor({ mode: 'edit', entry });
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
      if (editor && editor.mode !== 'edit') {
        capturePostHogEvent(postHog, 'workspace/mcp_created', {
          source: editor.mode === 'add' ? 'settings_official' : 'settings',
          transport: entry.transport,
          enabled_by_default: entry.enabledByDefault,
          has_description: Boolean(entry.description),
        });
        if (
          editor.mode === 'add' &&
          editor.template.authentication === 'oauth' &&
          entry.connection?.authentication === 'local'
        ) {
          setEditor({ mode: 'edit', entry });
          return;
        }
      }
      setEditor(null);
      if (entry.connection) void probes.check(entry);
    } catch (cause) {
      if (requestScope === scope.current)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (requestScope === scope.current) setSubmitting(false);
    }
  };

  const toggleDefault = async (entry: WorkspaceMcpServerMeta, enabledByDefault: boolean) => {
    try {
      await upsert({ ...entry, enabledByDefault, updatedAt: getServerNow() });
    } catch (cause) {
      console.error('Failed to update MCP server default', cause);
    }
  };

  const confirmRemoval = async () => {
    if (!pendingRemoval) return;
    setRemoving(true);
    try {
      await remove(pendingRemoval.id);
    } catch (cause) {
      console.error('Failed to remove MCP server', cause);
    } finally {
      setRemoving(false);
      setPendingRemoval(null);
    }
  };

  const rowState = (entry: WorkspaceMcpServerMeta) => {
    const { tools, authentication } = probes.probe(entry);
    const observedOn = (machineId: string) =>
      getMachineFlockMcpReadiness(readinessRows.get(machineId as MachineId) ?? {}, entry);
    const local: McpLocalState =
      !probes.reachable || !localMachineId || !entry.connection
        ? { kind: 'unavailable' }
        : deriveMcpLocalState({
            ...(tools ? { probe: tools } : {}),
            ...(authentication ? { authentication } : {}),
            observed: observedOn(localMachineId),
          });
    const machineStates = ownMachines.map((machine): McpMachineState => {
      const isLocal = machine.id === localMachineId;
      const live = isLocal ? liveMachineState(local, authentication) : undefined;
      const observed = observedOn(machine.id);
      const toolCount = live ? live.toolCount : observed?.toolCount;
      return {
        id: machine.id,
        name: machine.name,
        state: live?.state ?? observed?.state ?? 'unknown',
        ...(toolCount !== undefined ? { toolCount } : {}),
        ...(isLocal ? { local: true } : {}),
      };
    });
    return { local, machines: machineStates };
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

  const addLabel = t('settings.mcp.add');
  const addButton = (
    <Button
      size="small"
      variant="secondary"
      onClick={() => openEditor({ mode: 'pick', tab: 'integrations' })}
    >
      <Plus {...stylex.props(catalog.icon)} />
      {addLabel}
    </Button>
  );

  return (
    <div {...stylex.props(surface.container)}>
      <SettingsPageLead>{t('settings.mcp.description')}</SettingsPageLead>

      <SettingsPageActions>
        {!synced ? (
          <span {...stylex.props(catalog.syncing)}>
            <Spinner size="small" aria-hidden="true" />
            {t('settings.mcp.syncing')}
          </span>
        ) : null}
        {addButton}
      </SettingsPageActions>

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
              return (
                <div
                  key={server.id}
                  {...stylex.props(surface.line, index > 0 && surface.lineRuled)}
                >
                  <McpServerRow
                    server={server}
                    {...(template ? { template } : {})}
                    {...rowState(server)}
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
            </Dialog.Description>
          </Dialog.Header>
          {picker === 'integrations' ? (
            <div {...stylex.props(styles.gallery)}>
              <OfficialMcpGallery
                templates={OFFICIAL_MCP_TEMPLATES}
                added={cardEntries}
                onAdd={addFromTemplate}
                onOpen={(entry) => openEditor({ mode: 'edit', entry })}
              />
            </div>
          ) : shownEditor ? (
            <McpConnectionForm
              key={
                shownEditor.mode === 'edit'
                  ? shownEditor.entry.id
                  : `new:${shownEditor.mode === 'add' ? shownEditor.template.id : ''}`
              }
              {...(shownEditor.mode === 'edit'
                ? { initialEntry: shownEditor.entry }
                : shownEditor.mode === 'add'
                  ? { initialEntry: shownEditor.draft }
                  : {})}
              {...(shownOfficial ? { official: shownOfficial } : {})}
              submitting={submitting}
              error={error}
              onSubmit={save}
              authentication={(dirty, transport) =>
                shownEditor.mode === 'edit' ? (
                  <McpAuthenticationPanel
                    server={shownEditor.entry}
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
          if (!open && !removing) setPendingRemoval(null);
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
            <AlertDialog.Cancel disabled={removing}>{t('common.cancel')}</AlertDialog.Cancel>
            <Button
              disabled={removing}
              variant="destructive"
              onClick={() => {
                void confirmRemoval();
              }}
            >
              {removing ? <Spinner size="small" /> : null}
              {t('common.remove')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </div>
  );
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
  machines,
  onEdit,
  onCheck,
  onToggleDefault,
  onRemove,
}: {
  server: WorkspaceMcpServerMeta;
  template?: OfficialMcpTemplate;
  local: McpLocalState;
  machines: McpMachineState[];
  onEdit: () => void;
  onCheck: () => void;
  onToggleDefault: (enabled: boolean) => void;
  onRemove: () => void;
}) {
  const { t, i18n } = useTranslation();
  const defaultLabel = t('settings.mcp.defaultToggle', { name: server.name });
  const description = describeMcpServer(server, i18n.language);
  const signIn =
    template?.authentication ??
    (server.connection?.authentication === 'local' ? 'oauth' : undefined);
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
        </span>
      </button>
      <div {...stylex.props(catalog.actions, styles.actions)}>
        <MachineStack
          machines={machines}
          command={
            signIn === 'oauth' || signIn === 'token'
              ? `lody mcp auth ${signIn === 'token' ? 'token' : 'login'} ${server.id}`
              : undefined
          }
        />
        <LocalAction
          local={local}
          {...(signIn ? { signIn } : {})}
          onAuthorize={onEdit}
          onCheck={onCheck}
        />
        {/* The switch carries its own state attributes, so the label sits
            beside it rather than wrapping it in a tooltip trigger. */}
        <label {...stylex.props(styles.default)} title={t('settings.mcp.form.defaultEnabledHint')}>
          <span {...stylex.props(styles.defaultText)}>{t('settings.mcp.default')}</span>
          <Switch
            checked={server.enabledByDefault === true}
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
