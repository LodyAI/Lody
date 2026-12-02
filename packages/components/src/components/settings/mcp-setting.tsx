import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { SettingsPageActions, SettingsPageLead, useSettingsPane } from './settings-page-header';
import { SettingsEmptyState, settingsRecordsCard } from './compact-layout';
import { useAtom, useAtomValue } from 'jotai';
import { usePostHog } from '@/lib/posthog-context';
import { ArrowUpRight, Plus, RefreshCw, Trash2, Settings } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { useTranslation } from 'react-i18next';
import {
  OFFICIAL_MCP_TEMPLATES,
  createMcpServerFromOfficialTemplate,
  currentMcpMachineReadiness,
  describeMcpConnection,
  describeMcpServer,
  findOfficialMcpTemplate,
  getMachineFlockMcpReadiness,
  mcpConnectionFingerprint,
  getServerNow,
  groupWorkspaceMcpServersByOfficialTemplate,
  type MachineId,
  type OfficialMcpLocale,
  type OfficialMcpTemplate,
  type McpServerId,
  type McpToolListResult,
  type WorkspaceMcpServerMeta,
  type McpAuthenticationResult,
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
import { space } from '@lody/ui/tokens/scales.stylex';
import { McpConnectionForm, type McpConnectionFormValue } from './mcp-connection-form';
import { McpAuthenticationPanel } from './mcp-authentication-panel';
import {
  LocalAction,
  MachineStack,
  OfficialMcpGallery,
  type OfficialMcpLocalState,
  type OfficialMcpMachineState,
} from './mcp-official-catalog';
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
  tools: {
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    paddingInline: space[3],
    paddingBlock: space[2],
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
  toolList: { display: 'flex', minWidth: 0, flexWrap: 'wrap', gap: space[1.5] },
  toolName: { overflowWrap: 'anywhere', whiteSpace: 'normal' },
  error: { color: colors.destructive },
  default: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
    cursor: 'pointer',
  },
  /** The word beside the switch is dropped on a narrow panel; the switch keeps its label. */
  defaultText: { display: { default: 'none', '@media (min-width: 640px)': 'inline' } },
});

/**
 * `access` is decided when the editor opens and kept until it closes: moving the
 * sign-in section while an authorization is running would remount and cancel it.
 */
type EditorAccess = 'oauth' | 'token' | undefined;
type AddTab = 'integrations' | 'custom';
/** Wide enough for three official services per row. */
const MCP_ADD_DIALOG_WIDTH = '860px';
type EditorState =
  | {
      mode: 'add';
      template?: OfficialMcpTemplate;
      draft?: WorkspaceMcpServerMeta;
      access?: EditorAccess;
      /** Adding without a template starts on the picker: official services or a custom server. */
      tab?: AddTab;
    }
  | { mode: 'edit'; entry: WorkspaceMcpServerMeta; access?: EditorAccess };

export function McpSetting() {
  const { t, i18n } = useTranslation();
  const postHog = usePostHog();
  const user = useAtomValue(userAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const { servers, synced } = useWorkspaceMcpCatalog();
  const { upsert, remove } = useWorkspaceMcpCatalogActions();
  const [editor, setEditor] = useState<EditorState | null>(null);
  const { shown: shownEditor, onOpenChangeComplete } = useDialogExitSnapshot(editor);
  const picker: AddTab | undefined =
    shownEditor?.mode === 'add' && !shownEditor.template
      ? (shownEditor.tab ?? 'integrations')
      : undefined;
  const shownOfficial = !shownEditor
    ? undefined
    : shownEditor.mode === 'add'
      ? shownEditor.template
      : findOfficialMcpTemplate(shownEditor.entry.connection);
  const settingsPane = useSettingsPane();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [pendingRemoval, setPendingRemoval] = useState<WorkspaceMcpServerMeta | null>(null);
  const [removing, setRemoving] = useState(false);
  const draftId = useRef<McpServerId | undefined>(undefined);
  const [authentication, setAuthentication] = useState<Record<string, McpAuthenticationResult>>({});

  const { cardEntries, officialEntryIds } = useMemo(() => {
    const groups = groupWorkspaceMcpServersByOfficialTemplate(servers);
    const cardEntries = new Map<string, WorkspaceMcpServerMeta>();
    for (const [templateId, entries] of groups)
      if (entries[0]) cardEntries.set(templateId, entries[0]);
    const onCards = new Set([...cardEntries.values()].map((entry) => entry.id));
    return { cardEntries, officialEntryIds: onCards };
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

  const [toolLists, setToolLists] = useState<
    Record<string, { connection: WorkspaceMcpServerMeta['connection']; state: McpToolListState }>
  >({});
  const scope = useRef(0);
  useEffect(() => {
    setToolLists({});
    setAuthentication({});
    setEditor(null);
    setSubmitting(false);
    setError(undefined);
    return () => {
      scope.current += 1;
    };
  }, [runtime, localMachineId, user?.id]);

  /**
   * Sign-in lives in this machine's vault: ask the daemon once per entry rather
   * than trusting an older published observation.
   */
  const statusAsked = useRef(new Set<string>());
  useEffect(() => {
    statusAsked.current = new Set();
  }, [runtime, localMachineId, user?.id]);
  useEffect(() => {
    if (!runtime || !localMachineId || !user?.id) return;
    const requestScope = scope.current;
    for (const server of servers) {
      if (server.connection?.authentication !== 'local') continue;
      const key = `${server.id}:${mcpConnectionFingerprint(server.connection)}`;
      if (statusAsked.current.has(key)) continue;
      statusAsked.current.add(key);
      void runtime
        .requestLocalMcpAuthentication(localMachineId, {
          requesterUserId: user.id,
          action: 'status',
          server,
        })
        .then((status) => {
          if (requestScope === scope.current)
            setAuthentication((current) =>
              current[server.id] ? current : { ...current, [server.id]: status }
            );
        })
        .catch(() => undefined);
    }
  }, [runtime, localMachineId, user?.id, servers]);

  const discoverTools = async (entry: WorkspaceMcpServerMeta) => {
    if (!runtime || !localMachineId || !entry.connection) return;
    const requestScope = scope.current;
    const pending = { connection: entry.connection, state: { status: 'loading' } as const };
    setToolLists((current) => ({ ...current, [entry.id]: pending }));
    try {
      const { tools } = await runtime.requestLocalMcpTools(localMachineId, entry, user?.id);
      if (requestScope === scope.current)
        setToolLists((current) =>
          current[entry.id] === pending
            ? { ...current, [entry.id]: { ...pending, state: { status: 'success', tools } } }
            : current
        );
    } catch {
      try {
        const status = await runtime.requestLocalMcpAuthentication(localMachineId, {
          requesterUserId: user?.id ?? '',
          action: 'status',
          server: entry,
        });
        if (requestScope === scope.current)
          setAuthentication((current) => ({ ...current, [entry.id]: status }));
      } catch {
        /* Old daemons still report the connection failure. */
      }
      if (requestScope === scope.current)
        setToolLists((current) =>
          current[entry.id] === pending
            ? { ...current, [entry.id]: { ...pending, state: { status: 'error' } } }
            : current
        );
    }
  };

  const openEditor = (next: EditorState) => {
    draftId.current = next.mode === 'add' ? (crypto.randomUUID() as McpServerId) : next.entry.id;
    setError(undefined);
    setEditor({ ...next, access: next.access ?? editorAccess(next) });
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
      openEditor({ mode: 'add' });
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
      id: existing?.id ?? draftId.current ?? (crypto.randomUUID() as McpServerId),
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
        setEditor((current) => ({ mode: 'edit', entry, access: current?.access }));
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
        setAuthentication((current) => ({ ...current, [entry.id]: result }));
      }
      if (editor?.mode === 'add') {
        capturePostHogEvent(postHog, 'workspace/mcp_created', {
          source: editor.template ? 'settings_official' : 'settings',
          transport: entry.transport,
          enabled_by_default: entry.enabledByDefault,
          has_description: Boolean(entry.description),
        });
        if (
          editor.template?.authentication === 'oauth' &&
          entry.connection?.authentication === 'local'
        ) {
          setEditor((current) => ({ mode: 'edit', entry, access: current?.access }));
          return;
        }
      }
      setEditor(null);
      if (entry.connection) void discoverTools(entry);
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

  const localState = (entry: WorkspaceMcpServerMeta): OfficialMcpLocalState => {
    if (!runtime || !localMachineId) return { kind: 'unavailable' };
    const auth = authentication[entry.id];
    if (auth?.status === 'waiting') return { kind: 'waiting' };
    const listed =
      JSON.stringify(toolLists[entry.id]?.connection) === JSON.stringify(entry.connection)
        ? toolLists[entry.id]?.state
        : undefined;
    const needsSignIn =
      auth?.reason === 'oauth_required' ||
      auth?.reason === 'expired' ||
      auth?.reason === 'client_required' ||
      (auth?.status === 'required' && !auth.hasCredentials);
    if (listed?.status === 'loading') return { kind: 'checking' };
    if (listed?.status === 'success') return { kind: 'ready', toolCount: listed.tools.length };
    if (listed?.status === 'error')
      return needsSignIn ? { kind: 'authorization_required' } : { kind: 'failed' };
    if (needsSignIn) return { kind: 'authorization_required' };
    const signedIn = auth?.status === 'authorized';
    const observed = currentMcpMachineReadiness(
      entry,
      getMachineFlockMcpReadiness(readinessRows.get(localMachineId as MachineId) ?? {}).get(
        entry.id
      )
    );
    if (observed?.state === 'ready') return { kind: 'ready', toolCount: observed.toolCount ?? 0 };
    if (observed?.state === 'authorization_required' && !signedIn)
      return { kind: 'authorization_required' };
    return { kind: 'unchecked' };
  };
  /** This machine's face follows what this window just saw, ahead of its Flock row. */
  const machineStates = (
    entry: WorkspaceMcpServerMeta,
    local: OfficialMcpLocalState
  ): OfficialMcpMachineState[] =>
    ownMachines.map((machine) => {
      const observed = currentMcpMachineReadiness(
        entry,
        getMachineFlockMcpReadiness(readinessRows.get(machine.id) ?? {}).get(entry.id)
      );
      const isLocal = machine.id === localMachineId;
      const live: Pick<OfficialMcpMachineState, 'state' | 'toolCount'> | undefined = !isLocal
        ? undefined
        : local.kind === 'ready'
          ? { state: 'ready', toolCount: local.toolCount }
          : local.kind === 'authorization_required'
            ? { state: 'authorization_required' }
            : local.kind === 'failed'
              ? { state: 'unavailable' }
              : authentication[entry.id]?.status === 'authorized'
                ? { state: 'authorized' }
                : undefined;
      const state = live?.state ?? observed?.state ?? 'unknown';
      const toolCount = live ? live.toolCount : observed?.toolCount;
      return {
        id: machine.id,
        name: machine.name,
        state,
        ...(toolCount !== undefined ? { toolCount } : {}),
        ...(isLocal ? { local: true } : {}),
      };
    });
  const addFromTemplate = (template: OfficialMcpTemplate) => {
    const id = crypto.randomUUID() as McpServerId;
    const taken = new Set(servers.map((server) => server.name.toLocaleLowerCase()));
    let name = template.name;
    for (let index = 2; taken.has(name.toLocaleLowerCase()); index += 1)
      name = `${template.name} ${index}`;
    draftId.current = id;
    setError(undefined);
    setEditor({
      mode: 'add',
      template,
      access: template.authentication === 'none' ? undefined : template.authentication,
      draft: createMcpServerFromOfficialTemplate(template, {
        id,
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
      onClick={() => openEditor({ mode: 'add', tab: 'integrations' })}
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
              const template = officialEntryIds.has(server.id)
                ? findOfficialMcpTemplate(server.connection)
                : undefined;
              const local = template ? localState(server) : undefined;
              return (
                <div
                  key={server.id}
                  {...stylex.props(surface.line, index > 0 && surface.lineRuled)}
                >
                  <McpServerRow
                    toolList={
                      JSON.stringify(toolLists[server.id]?.connection) ===
                      JSON.stringify(server.connection)
                        ? toolLists[server.id]?.state
                        : undefined
                    }
                    server={server}
                    authentication={authentication[server.id]}
                    onDiscoverTools={() => void discoverTools(server)}
                    canDiscoverTools={Boolean(runtime && localMachineId && server.connection)}
                    onEdit={() => openEditor({ mode: 'edit', entry: server })}
                    onToggleDefault={(enabled) => void toggleDefault(server, enabled)}
                    onRemove={() => setPendingRemoval(server)}
                    {...(template && local
                      ? {
                          official: {
                            template,
                            local,
                            machines: machineStates(server, local),
                          },
                        }
                      : {})}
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
          centerOn={settingsPane}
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
                    current?.mode === 'add' ? { ...current, tab: tab as AddTab } : current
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
                  {shownOfficial.description[i18n.language as OfficialMcpLocale] ??
                    shownOfficial.description.en}{' '}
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
                  : `new:${shownEditor.template?.id ?? ''}`
              }
              initialEntry={shownEditor.mode === 'edit' ? shownEditor.entry : shownEditor.draft}
              access={shownEditor.access}
              hideDescription={Boolean(shownOfficial)}
              advancedCredentials={Boolean(shownOfficial)}
              tokenHint={
                shownOfficial?.credential?.kind === 'bearer'
                  ? t('settings.mcp.official.hint.bearer', {
                      reference: `\${${shownOfficial.credential.environmentVariable}}`,
                      interpolation: { escapeValue: false },
                    })
                  : undefined
              }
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
                      setEditor((current) => ({
                        mode: 'edit',
                        entry: next,
                        access: current?.access,
                      }));
                      return next;
                    }}
                    onConnected={(entry) => void discoverTools(entry)}
                    onStatus={(status) =>
                      setAuthentication((current) => ({
                        ...current,
                        [shownEditor.entry.id]: status,
                      }))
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

/** What the edited service needs before it works, so the editor can put it first. */
function editorAccess(editor: EditorState): EditorAccess {
  const entry = editor.mode === 'edit' ? editor.entry : editor.draft;
  const kind =
    editor.mode === 'add'
      ? editor.template?.authentication
      : findOfficialMcpTemplate(editor.entry.connection)?.authentication;
  if (kind === 'oauth' || kind === 'token') return kind;
  return entry?.connection?.authentication === 'local' ? 'oauth' : undefined;
}

/** One catalog entry, as a line of the catalog's card. The row body opens the
 *  editor (same affordance as an agent provider row); the trailing cluster keeps
 *  the two quick actions. */
export function McpServerRow({
  server,
  onEdit,
  onToggleDefault,
  onRemove,
  onDiscoverTools,
  canDiscoverTools,
  toolList,
  authentication,
  official,
}: {
  /** An entry made from an official template: its logo, local state and machines. */
  official?: {
    template: OfficialMcpTemplate;
    local: OfficialMcpLocalState;
    machines: OfficialMcpMachineState[];
  };
  toolList?: McpToolListState;
  authentication?: McpAuthenticationResult;
  onDiscoverTools: () => void;
  canDiscoverTools: boolean;
  server: WorkspaceMcpServerMeta;
  onEdit: () => void;
  onToggleDefault: (enabled: boolean) => void;
  onRemove: () => void;
}) {
  const { t, i18n } = useTranslation();
  const defaultLabel = t('settings.mcp.defaultToggle', { name: server.name });
  const description = describeMcpServer(server, i18n.language);
  const signIn = official?.template.authentication;
  return (
    <div>
      <div {...stylex.props(catalog.row, surface.pressableLine)}>
        <button
          type="button"
          onClick={onEdit}
          aria-label={t('common.edit')}
          {...stylex.props(catalog.rowMain)}
        >
          {official ? (
            <OfficialMcpIcon template={official.template} size={24} />
          ) : (
            <span {...stylex.props(catalog.glyph)}>
              <McpTransportIcon transport={server.transport} />
            </span>
          )}
          <span {...stylex.props(catalog.body)}>
            <span {...stylex.props(catalog.titleLine)}>
              <span {...stylex.props(catalog.name)}>{server.name}</span>
              {official ? null : <Badge>{MCP_TRANSPORT_LABELS[server.transport]}</Badge>}
            </span>
            {official ? null : (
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
          {official ? (
            <>
              <MachineStack
                machines={official.machines}
                command={
                  signIn === 'none' || !signIn
                    ? undefined
                    : `lody mcp auth ${signIn === 'token' ? 'token' : 'login'} ${server.id}`
                }
              />
              <LocalAction
                local={official.local}
                tokenTemplate={signIn === 'token'}
                onAuthorize={onEdit}
                onCheck={onDiscoverTools}
              />
            </>
          ) : null}
          <Button type="button" size="small" variant="ghost" onClick={onEdit}>
            <Settings {...stylex.props(catalog.icon)} />
            {t('settings.mcp.authentication.settings')}
          </Button>
          {server.connection && !official ? (
            <Button
              type="button"
              size="small"
              variant="ghost"
              disabled={!canDiscoverTools || toolList?.status === 'loading'}
              onClick={onDiscoverTools}
            >
              {toolList?.status === 'loading' ? (
                <Spinner size="small" />
              ) : (
                <RefreshCw {...stylex.props(catalog.icon)} />
              )}
              {t('settings.mcp.tools.discover')}
            </Button>
          ) : null}
          {/* The switch carries its own state attributes, so the label sits
            beside it rather than wrapping it in a tooltip trigger. */}
          <label
            {...stylex.props(styles.default)}
            title={t('settings.mcp.form.defaultEnabledHint')}
          >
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
      {server.connection && toolList ? (
        <div {...stylex.props(styles.tools)} aria-live="polite">
          {toolList.status === 'loading' ? (
            <Spinner size="small" aria-label={t('common.loading')} />
          ) : null}
          {toolList.status === 'error' ? (
            authentication?.reason === 'oauth_required' ? (
              <div {...stylex.props(catalog.actions)}>
                <span>{t('settings.mcp.authentication.required')}</span>
                <Button type="button" size="small" variant="secondary" onClick={onEdit}>
                  {t('settings.mcp.authentication.authorize')}
                </Button>
              </div>
            ) : (
              <span {...stylex.props(styles.error)}>{t('settings.mcp.tools.failed')}</span>
            )
          ) : null}
          {toolList?.status === 'success' && toolList.tools.length > 0 ? (
            <div {...stylex.props(styles.toolList)} aria-label={t('settings.mcp.tools.label')}>
              {toolList.tools.map((tool) => (
                <Badge key={tool.name} title={tool.description}>
                  <span {...stylex.props(styles.toolName)}>{tool.name}</span>
                </Badge>
              ))}
            </div>
          ) : null}
          {toolList?.status === 'success' && toolList.tools.length === 0 ? (
            <span>{t('settings.mcp.tools.empty')}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type McpToolListState =
  | { status: 'loading' | 'error' }
  | { status: 'success'; tools: McpToolListResult['tools'] };
