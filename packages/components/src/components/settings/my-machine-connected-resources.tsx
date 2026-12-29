import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { currentWorkspaceIdAtom } from '@/atoms';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { useLegacyWorkspaceQueriesEnabled } from '@/hooks/use-workspace-feature';
import { E2eeMachineSharingSettings } from './e2ee/machine-sharing-settings';
import { useTranslation } from 'react-i18next';
import { Bot, ChevronRight, Folder, Plus, Trash2 } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import type { AgentConfigMeta, LocalProjectId, MachineId } from '@lody/shared';
import { useLocalProjectsAdmin } from '@/hooks/use-local-projects-admin';
import { useRemoveLocalProject } from '@/hooks/use-remove-local-project';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { AddLocalProjectDialogContainer } from '@/components/local-projects/add-local-project-dialog-container';
import { Button } from '@lody/ui/button';
import { Switch } from '@lody/ui/switch';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { settingsSurface as surface } from './surface';
import { settingsMaterial } from './material.stylex';
import { settingsRecordsCard } from './compact-layout';
import { isLocalProjectSharingEnabled, type ProjectSettingsRow } from './project-settings';
import { AgentIcon } from '@/components/icons/agent-icon';

export type MachineConnectedProject = {
  key: string;
  localProjectId?: string;
  name: string;
  rootPath: string;
  sharedWithTeam: boolean;
};

type PresentedProject = MachineConnectedProject & {
  adminRow?: ProjectSettingsRow;
};

type MachineConnectedResourcesProps = {
  machineId: MachineId;
  configs: AgentConfigMeta[];
  preloadedProjects: MachineConnectedProject[];
  projectsLoading: boolean;
  readOnly?: boolean;
  /** Render only folders (Access tab), only agents (Overview tab), or both. */
  section?: 'all' | 'folders' | 'agents';
  /** Nested desktop detail already owns horizontal alignment — drop extra inset. */
  flush?: boolean;
  onManageAgents: () => void;
};

/**
 * Keeps the already-loaded machine metadata visible while the heavier project
 * administration model catches up. Teammates get the same directory and Agent
 * inventory without mounting owner-only sharing controls.
 */
export function MachineConnectedResources(props: MachineConnectedResourcesProps) {
  const mode = useAtomValue(workspaceContentModeAtom);
  const section = props.section ?? 'all';
  if (
    mode?.descriptor &&
    'contentMode' in mode.descriptor &&
    mode.descriptor.contentMode === 'e2ee'
  ) {
    if (props.readOnly) {
      return (
        <>
          {section !== 'agents' ? (
            <E2eeMachineSharingSettings
              machineId={props.machineId}
              projects={props.preloadedProjects.flatMap((project) =>
                project.localProjectId
                  ? [{ id: project.localProjectId, name: project.name, rootPath: project.rootPath }]
                  : []
              )}
            />
          ) : null}
          {section !== 'folders' ? (
            <MachineConnectedResourcesContent
              machineId={props.machineId}
              configs={props.configs}
              projects={[]}
              projectsLoading={props.projectsLoading}
              readOnly
              hideFolders
              hideAgents={false}
              flush={props.flush}
              onManageAgents={props.onManageAgents}
            />
          ) : null}
        </>
      );
    }
    return <E2eeManageableMachineConnectedResources {...props} />;
  }
  if (props.readOnly) {
    return (
      <MachineConnectedResourcesContent
        machineId={props.machineId}
        configs={props.configs}
        projects={props.preloadedProjects}
        projectsLoading={props.projectsLoading}
        readOnly
        hideFolders={section === 'agents'}
        hideAgents={section === 'folders'}
        flush={props.flush}
        onManageAgents={props.onManageAgents}
      />
    );
  }

  return <ManageableMachineConnectedResources {...props} />;
}

function E2eeManageableMachineConnectedResources({
  machineId,
  configs,
  preloadedProjects,
  projectsLoading,
  section = 'all',
  flush = false,
  onManageAgents,
}: MachineConnectedResourcesProps) {
  const { removeLocalProject } = useRemoveLocalProject();
  const [addFolderOpen, setAddFolderOpen] = useState(false);
  const sharingProjects = useMemo(
    () =>
      preloadedProjects.flatMap((project) =>
        project.localProjectId
          ? [{ id: project.localProjectId, name: project.name, rootPath: project.rootPath }]
          : []
      ),
    [preloadedProjects]
  );

  return (
    <>
      {section !== 'agents' ? (
        <>
          <E2eeMachineSharingSettings
            machineId={machineId}
            projects={sharingProjects}
            onAddFolder={() => setAddFolderOpen(true)}
            onRemoveProject={(project) => {
              void removeLocalProject({
                machineId,
                localProjectId: project.id as LocalProjectId,
                projectName: project.name,
                originalRootPath: project.rootPath,
              });
            }}
          />
          <AddLocalProjectDialogContainer
            open={addFolderOpen}
            onOpenChange={setAddFolderOpen}
            initialMachineId={machineId}
          />
        </>
      ) : null}
      {section !== 'folders' ? (
        <MachineConnectedResourcesContent
          machineId={machineId}
          configs={configs}
          projects={[]}
          projectsLoading={projectsLoading}
          readOnly={false}
          hideFolders
          hideAgents={false}
          flush={flush}
          onManageAgents={onManageAgents}
        />
      ) : null}
    </>
  );
}

function ManageableMachineConnectedResources({
  machineId,
  configs,
  preloadedProjects,
  projectsLoading,
  section = 'all',
  flush = false,
  onManageAgents,
}: MachineConnectedResourcesProps) {
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const legacyQueriesEnabled = useLegacyWorkspaceQueriesEnabled(workspaceId);
  const { sections, isLoading, onSharedWithTeamChange } = useLocalProjectsAdmin();
  const { removeLocalProject } = useRemoveLocalProject();
  const [addFolderOpen, setAddFolderOpen] = useState(false);
  const adminProjects = useMemo(
    () => sections.find((section) => section.machineId === machineId)?.rows ?? [],
    [machineId, sections]
  );
  const projects: PresentedProject[] =
    adminProjects.length > 0
      ? adminProjects.map((row) => ({
          key: row.key,
          name: row.project.name,
          rootPath: row.project.rootPath,
          sharedWithTeam: isLocalProjectSharingEnabled(row.sharing),
          adminRow: row,
        }))
      : preloadedProjects;

  return (
    <>
      <MachineConnectedResourcesContent
        machineId={machineId}
        configs={configs}
        projects={projects}
        projectsLoading={(isLoading || projectsLoading) && projects.length === 0}
        readOnly={false}
        hideFolders={section === 'agents'}
        hideAgents={section === 'folders'}
        flush={flush}
        onManageAgents={onManageAgents}
        onSharedWithTeamChange={legacyQueriesEnabled ? onSharedWithTeamChange : undefined}
        onAddFolder={() => setAddFolderOpen(true)}
        onRemoveFolder={(row) => {
          void removeLocalProject({
            machineId: row.machineId,
            localProjectId: row.project.id,
            projectName: row.project.name,
            originalRootPath: row.project.rootPath,
          });
        }}
      />
      {section !== 'agents' ? (
        <AddLocalProjectDialogContainer
          open={addFolderOpen}
          onOpenChange={setAddFolderOpen}
          initialMachineId={machineId}
        />
      ) : null}
    </>
  );
}

function MachineConnectedResourcesContent({
  machineId,
  configs,
  projects,
  projectsLoading,
  readOnly,
  onManageAgents,
  onSharedWithTeamChange,
  onAddFolder,
  onRemoveFolder,
  hideFolders,
  hideAgents,
  flush,
}: {
  machineId: MachineId;
  configs: AgentConfigMeta[];
  projects: PresentedProject[];
  projectsLoading: boolean;
  readOnly: boolean;
  hideFolders?: boolean;
  hideAgents?: boolean;
  flush?: boolean;
  onManageAgents: () => void;
  onSharedWithTeamChange?: (row: ProjectSettingsRow, sharedWithTeam: boolean) => Promise<void>;
  onAddFolder?: () => void;
  onRemoveFolder?: (row: ProjectSettingsRow) => void;
}) {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  const mode = useAtomValue(workspaceContentModeAtom);
  const ordinarySharing = !(
    mode?.descriptor &&
    'contentMode' in mode.descriptor &&
    mode.descriptor.contentMode === 'e2ee'
  );

  const foldersAction =
    !readOnly && onAddFolder ? (
      <Button type="button" variant="secondary" size="small" onClick={onAddFolder}>
        <Plus aria-hidden {...stylex.props(styles.actionIcon)} />
        {t('settings.machines.addFolder', 'Add folder')}
      </Button>
    ) : null;

  const agentsAction = (
    <Button
      data-testid="settings-machine-manage-agents"
      data-machine-id={machineId}
      variant="secondary"
      size="small"
      onClick={onManageAgents}
    >
      {readOnly
        ? t('settings.machines.viewAgents', 'View in AI Providers')
        : t('settings.machines.manageAgents', 'Manage in AI Providers')}
    </Button>
  );

  const folderRows = projects.map((project, index) => {
    const adminRow = project.adminRow;
    return (
      <div
        key={project.key}
        {...stylex.props(
          styles.row,
          surface.pressableLine,
          (flush || index > 0) && surface.lineRuled
        )}
      >
        <button
          type="button"
          onClick={() => openSettings('projects', { machineId, projectKey: project.key })}
          {...stylex.props(styles.projectButton)}
        >
          <span {...stylex.props(styles.rowText)}>
            <span {...stylex.props(styles.truncate, styles.name)}>{project.name}</span>
            <span {...stylex.props(styles.truncate, styles.path)}>{project.rootPath}</span>
          </span>
          <ChevronRight aria-hidden {...stylex.props(styles.rowChevron)} />
        </button>
        {!readOnly &&
        adminRow &&
        adminRow.sharing.kind !== 'workspace_cloud_shared' &&
        ordinarySharing &&
        onSharedWithTeamChange ? (
          <>
            <span {...stylex.props(styles.access)}>
              {t('workspace.projects.shareToggle', 'Share project with team')}
            </span>
            <Switch
              checked={adminRow.sharing.sharedWithTeam}
              disabled={adminRow.sharing.kind !== 'toggleable' || adminRow.sharing.isUpdating}
              aria-label={t('workspace.projects.shareToggle', 'Share project with team')}
              onCheckedChange={(checked) => {
                void onSharedWithTeamChange(adminRow, checked);
              }}
            />
            {onRemoveFolder ? (
              <Button
                type="button"
                variant="ghost"
                size="small"
                icon
                aria-label={t('settings.machines.unlinkFolder', 'Remove folder')}
                onClick={() => onRemoveFolder(adminRow)}
              >
                <Trash2 aria-hidden {...stylex.props(styles.actionIcon)} />
              </Button>
            ) : null}
          </>
        ) : (
          <>
            {ordinarySharing ? (
              <span {...stylex.props(styles.access)}>
                {project.sharedWithTeam
                  ? t('workspace.machines.shared', 'Shared')
                  : t('workspace.machines.private', 'Private')}
              </span>
            ) : null}
            {!readOnly && adminRow && onRemoveFolder ? (
              <Button
                type="button"
                variant="ghost"
                size="small"
                icon
                aria-label={t('settings.machines.unlinkFolder', 'Remove folder')}
                onClick={() => onRemoveFolder(adminRow)}
              >
                <Trash2 aria-hidden {...stylex.props(styles.actionIcon)} />
              </Button>
            ) : null}
          </>
        )}
      </div>
    );
  });

  if (flush) {
    // One records card for everything this machine connects: each kind is a
    // titled band of the card, its action on the band's own line, so the two
    // read as one group instead of two one-line boxes.
    return (
      <section
        aria-label={t('settings.machines.connectedResources', 'Connected resources')}
        {...stylex.props(settingsRecordsCard)}
      >
        {!hideFolders && (
          <>
            <div {...stylex.props(styles.band)}>
              <Folder aria-hidden {...stylex.props(styles.headingIcon)} />
              <h3 {...stylex.props(styles.bandTitle)}>
                {t('settings.machines.connectedFolders', 'Connected folders')}
              </h3>
              {foldersAction}
            </div>
            {projectsLoading ? (
              <p {...stylex.props(styles.bandNote)}>{t('common.loading', 'Loading...')}</p>
            ) : projects.length === 0 ? (
              <p {...stylex.props(styles.bandNote)}>
                {t('settings.machines.noConnectedFoldersShort', 'No folders connected yet.')}
              </p>
            ) : (
              folderRows
            )}
          </>
        )}

        {!hideAgents && (
          <>
            <div {...stylex.props(styles.band, !hideFolders && styles.bandAfter)}>
              <Bot aria-hidden {...stylex.props(styles.headingIcon)} />
              <h3 {...stylex.props(styles.bandTitle)}>
                {t('settings.machines.connectedAgents', 'Connected agents')}
              </h3>
              {agentsAction}
            </div>
            {configs.length === 0 ? (
              <p {...stylex.props(styles.bandNote)}>
                {t('settings.machines.noConnectedAgents', 'No agents configured for this machine.')}
              </p>
            ) : (
              <div {...stylex.props(styles.cardChips, styles.bandBody)}>
                {configs.map((config) => (
                  <AgentConfigChip key={config.id} machineId={machineId} config={config} />
                ))}
              </div>
            )}
          </>
        )}
      </section>
    );
  }

  return (
    <div {...stylex.props(styles.root)}>
      {!hideFolders && (
        <section {...stylex.props(styles.group)}>
          <div {...stylex.props(styles.headingRow)}>
            <div {...stylex.props(styles.heading)}>
              <Folder aria-hidden {...stylex.props(styles.headingIcon)} />
              <h3 {...stylex.props(styles.title)}>
                {t('settings.machines.connectedFolders', 'Connected folders')}
              </h3>
            </div>
            {foldersAction}
          </div>
          {projectsLoading ? (
            <p {...stylex.props(styles.note)}>{t('common.loading', 'Loading...')}</p>
          ) : projects.length === 0 ? (
            <p {...stylex.props(styles.note)}>
              {t('settings.machines.noConnectedFoldersShort', 'No folders connected yet.')}
            </p>
          ) : (
            <div {...stylex.props(surface.formBlock, styles.list)}>{folderRows}</div>
          )}
        </section>
      )}

      {!hideAgents && (
        <section {...stylex.props(styles.group)}>
          <div {...stylex.props(styles.headingRow)}>
            <div {...stylex.props(styles.heading)}>
              <Bot aria-hidden {...stylex.props(styles.headingIcon)} />
              <h3 {...stylex.props(styles.title)}>
                {t('settings.machines.connectedAgents', 'Connected agents')}
              </h3>
            </div>
            {agentsAction}
          </div>
          {configs.length === 0 ? (
            <p {...stylex.props(styles.note)}>
              {t('settings.machines.noConnectedAgents', 'No agents configured for this machine.')}
            </p>
          ) : (
            <div {...stylex.props(styles.chips)}>
              {configs.map((config) => (
                <AgentConfigChip key={config.id} machineId={machineId} config={config} />
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

function AgentConfigChip({ machineId, config }: { machineId: MachineId; config: AgentConfigMeta }) {
  const { openSettings } = useOpenSettings();
  return (
    <Button
      type="button"
      variant="secondary"
      size="small"
      onClick={() =>
        openSettings('agents', {
          action: {
            kind: 'settings',
            tab: 'agents',
            machineId,
            configId: config.id,
          },
        })
      }
    >
      <span aria-hidden {...stylex.props(styles.chipGlyph)}>
        <AgentIcon
          cliType={config.cliType}
          agentType={config.agentType}
          brandId={config.brandId}
          env={config.env}
          className={stylex.props(styles.agentIcon).className}
        />
      </span>
      {config.name}
    </Button>
  );
}

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[6],
    paddingInline: space[4],
    paddingTop: '20px',
    paddingBottom: space[4],
  },
  rootFlush: {
    paddingInline: 0,
    paddingTop: space[1],
    paddingBottom: 0,
  },
  group: { display: 'flex', flexDirection: 'column', gap: space[2], minWidth: 0 },
  headingRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
  },
  heading: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  headingIcon: { flexShrink: 0, width: '14px', height: '14px', color: colors.tertiaryLabel },
  actionIcon: { flexShrink: 0, width: '14px', height: '14px' },
  title: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    fontWeight: 400,
    color: colors.secondaryLabel,
  },
  hint: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: 1.375,
    color: colors.secondaryLabel,
  },
  note: { margin: 0, fontSize: uiText.footnoteSize, color: colors.secondaryLabel },
  /** A titled band of the connected-resources card: its name, then its action. */
  band: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minHeight: '44px',
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  /** A later band starts a new part of the card, ruled from the one above. */
  bandAfter: { boxShadow: settingsMaterial.rowRule },
  bandTitle: {
    flexGrow: 1,
    minWidth: 0,
    margin: 0,
    fontSize: uiText.subheadlineSize,
    fontWeight: 500,
    color: colors.label,
  },
  bandNote: {
    margin: 0,
    paddingInline: space[4],
    paddingTop: 0,
    paddingBottom: space[3],
    fontSize: uiText.footnoteSize,
    color: colors.tertiaryLabel,
  },
  bandBody: { paddingTop: 0 },
  cardChips: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1.5],
    paddingInline: space[4],
    paddingBlock: space[3],
  },
  /** The region fill holds rows that run edge to edge, so it drops its padding. */
  list: { paddingInline: 0, paddingBlock: 0, overflow: 'hidden' },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    paddingInline: space[4],
    paddingBlock: '10px',
  },
  projectButton: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    margin: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
  },
  rowChevron: { flexShrink: 0, width: '14px', height: '14px', color: colors.tertiaryLabel },
  rowText: { display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 },
  truncate: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  name: { fontSize: uiText.footnoteSize, color: colors.label },
  path: {
    fontFamily: 'var(--font-mono, ui-monospace, monospace)',
    fontSize: uiText.captionSize,
    color: colors.secondaryLabel,
  },
  access: { flexShrink: 0, fontSize: uiText.captionSize, color: colors.secondaryLabel },
  chips: { display: 'flex', flexWrap: 'wrap', gap: space[1.5] },
  chipGlyph: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '14px',
    height: '14px',
  },
  agentIcon: { width: '100%', height: '100%' },
});
