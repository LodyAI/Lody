import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  getProjectRepositoryFullName,
  getServerNow,
  type LocalProjectId,
  type MachineId,
  type ProjectId,
  type ProjectMemberSource,
  type WorkspaceProject,
} from '@lody/shared';
import { userAtom } from '@/atoms';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { onlineMachineIdsAtom } from '@/atoms/presence';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useConfirmedForm } from '@/hooks/use-confirmed-form';
import { useDialogExitSnapshot } from '@/hooks/use-dialog-exit-snapshot';
import { useProjectMemberSources } from '@/hooks/use-project-member-sources';
import {
  useProjectSubmoduleDetection,
  type ProjectSubmoduleProbe,
} from '@/hooks/use-project-submodule-detection';
import { useWorkspaceProjectActions, useWorkspaceProjects } from '@/hooks/use-workspace-projects';
import { toast } from '@/lib/toast';
import {
  addProjectGroupDirectory,
  addProjectGroupMember,
  applyDetectedProjectSubmodules,
  buildProjectGroupFormValue,
  buildWorkspaceProjectFromForm,
  EMPTY_PROJECT_GROUP_FORM_VALUE,
  getProjectMemberSourceKey,
  normalizeProjectGroupName,
  validateProjectGroupForm,
  type ProjectGroupFormValue,
  type ProjectGroupMemberDraft,
} from '@/lib/project-group-form';
import { Dialog } from '@/ui/dialog';
import {
  pickProjectGroupFolder,
  prepareAndWriteLocalProject,
  setLocalProjectStandaloneVisibility,
  registerProjectGroupDirectories,
} from '@/lib/local-project-import';
import {
  AddLocalProjectDialog,
  type RemoteDirectoryOps,
} from '../local-projects/add-local-project-dialog';
import { useSystemFolderPicker } from '@/components/local-projects/use-system-folder-picker';
import {
  canAddProjectsToPickerMachine,
  getBrowseParentPath,
} from '../local-projects/use-remote-directory-picker';
import { useAddLocalProjectController } from '../local-projects/add-local-project-dialog-container';
import { ProjectCreateWizard } from './project-create-wizard';
import { ProjectGroupView } from './project-group-form';
import { useProjectMemberSourceNames } from './project-member-source-names';
import { useSettingsPane } from './settings-page-header';
import { settingsEditorDialogStyles, SETTINGS_EDITOR_DIALOG_WIDTH } from './surface';

/** A `create` carries its id from the moment it opens, like the Role editor. */
export type ProjectGroupEditorState =
  | {
      mode: 'add';
      projectId: ProjectId;
      value: ProjectGroupFormValue;
      seed?: { sourceKey: string; label: string };
      /** Who asked for this project. Kept with the draft: saving outlives the dialog. */
      onCreated?: (projectId: ProjectId) => void;
      onFolderReady?: (folder: { machineId: MachineId; localProjectId: LocalProjectId }) => void;
    }
  | { mode: 'edit'; project: WorkspaceProject; value: ProjectGroupFormValue; readOnly: boolean };

export const openProjectGroupEditorForCreate = (): Extract<
  ProjectGroupEditorState,
  { mode: 'add' }
> => ({
  mode: 'add',
  projectId: crypto.randomUUID() as ProjectId,
  value: EMPTY_PROJECT_GROUP_FORM_VALUE,
});

export const openProjectGroupEditorForEdit = (
  project: WorkspaceProject,
  readOnly: boolean
): ProjectGroupEditorState => ({
  mode: 'edit',
  project,
  value: buildProjectGroupFormValue(project),
  readOnly,
});

/**
 * The one Project group editor: name, members, how they nest, and the
 * instructions the agent receives first.
 *
 * Submodule relationships are detected as members are added and applied
 * without moving a member the user placed by hand.
 */
export function ProjectGroupEditorDialog({
  editor: openEditor,
  onChange,
  onClose,
  probeLocal: probeLocalOverride,
}: {
  editor: ProjectGroupEditorState | null;
  onChange: (editor: ProjectGroupEditorState) => void;
  onClose: () => void;
  /** Overrides the machine RPC probe of a local member's `.gitmodules` (tests). */
  probeLocal?: ProjectSubmoduleProbe;
}) {
  const { t } = useTranslation();
  const currentUserId = useAtomValue(userAtom)?.id ?? null;
  const settingsPane = useSettingsPane();
  const { upsert } = useWorkspaceProjectActions();
  const { projects: workspaceProjects } = useWorkspaceProjects();
  const { options, byKey } = useProjectMemberSources();
  const { shown: editor, onOpenChangeComplete } = useDialogExitSnapshot(openEditor);
  const saveForm = useConfirmedForm();
  const [error, setError] = useState<string>();
  const [selectingFolder, setSelectingFolderState] = useState(false);
  const folderSelection = useRef(false);
  const folderSelectionGeneration = useRef(0);
  const setSelectingFolder = (open: boolean) => {
    folderSelection.current = open;
    folderSelectionGeneration.current += 1;
    setSelectingFolderState(open);
  };
  const editorOpen = openEditor !== null;
  useEffect(() => {
    if (!editorOpen) {
      folderSelection.current = false;
      folderSelectionGeneration.current += 1;
      setSelectingFolderState(false);
    }
    return () => {
      folderSelection.current = false;
    };
  }, [editorOpen]);
  const editorRef = useRef(openEditor);
  editorRef.current = openEditor;

  const readOnly = editor?.mode === 'edit' && editor.readOnly;
  const value = editor?.value ?? EMPTY_PROJECT_GROUP_FORM_VALUE;

  const labelOf = useCallback(
    (member: ProjectGroupMemberDraft) =>
      member.directory?.name ??
      byKey.get(getProjectMemberSourceKey(member.source))?.label ??
      (member.source.kind === 'github'
        ? member.source.repoFullName
        : t('settings.projectGroups.source.missingLocal')),
    [byKey, t]
  );
  const currentMachineId = useAtomValue(localMachineIdAtom);
  const { machineName, machinesOf } = useProjectMemberSourceNames(options, currentMachineId);
  const detailOf = useCallback(
    (member: ProjectGroupMemberDraft) => {
      if (member.directory) return member.directory.rootPath;
      const option = byKey.get(getProjectMemberSourceKey(member.source));
      if (member.source.kind === 'local')
        return option?.copies[0]?.rootPath ?? machineName(member.source.machineId);
      // A repository Member runs wherever there is a copy; a plain GitHub
      // Member is always cloned, so its copies are beside the point.
      return member.source.preferLocal ? machinesOf(option ?? { copies: [] }) : option?.description;
    },
    [byKey, machineName, machinesOf]
  );
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  // Machines whose daemon can inspect a folder without registering it; set
  // below once the machine list is known.
  const inspectableMachines = useRef<ReadonlySet<MachineId>>(new Set());
  const selectProject = useCallback<RemoteDirectoryOps['addProject']>(
    async (machineId, args) => {
      if (!runtime || !editorRef.current)
        return { ok: false, message: t('settings.projectGroups.errors.invalid') };
      const selectionGeneration = folderSelectionGeneration.current;
      const selectingEditor = editorRef.current;
      const id =
        selectingEditor.mode === 'add' ? selectingEditor.projectId : selectingEditor.project.id;
      // A late answer for a dismissed browser or another project is dropped.
      const current = () => {
        const latest = editorRef.current;
        return selectionGeneration === folderSelectionGeneration.current &&
          folderSelection.current &&
          latest &&
          (latest.mode === 'add' ? latest.projectId : latest.project.id) === id
          ? latest
          : null;
      };
      const commit = (latest: ProjectGroupEditorState, next: ProjectGroupFormValue) => {
        const checked = validateProjectGroupForm(next);
        if (
          [...checked.memberErrors.values()].some((errors) => errors.includes('machine_mismatch'))
        ) {
          throw new Error(t('settings.projectGroups.memberErrors.machine_mismatch'));
        }
        onChange({ ...latest, value: next });
      };
      try {
        const picked = await pickProjectGroupFolder({
          runtime,
          machineId,
          rootPath: args.rootPath,
          canInspect: inspectableMachines.current.has(machineId),
          timeoutMessage: t('localProjects.add.timeout'),
          updateRequiredMessage: t('settings.projectGroups.folderUpdateRequired'),
        });
        const latest = current();
        if (!latest) return { ok: false, message: t('settings.projectGroups.errors.invalid') };
        commit(
          latest,
          picked.kind === 'draft'
            ? addProjectGroupDirectory(latest.value, picked.directory)
            : addProjectGroupMember(
                latest.value,
                { kind: 'local', machineId, localProjectId: picked.localProjectId },
                picked.result.name
              )
        );
        return { ok: true, value: picked.result };
      } catch (cause) {
        return { ok: false, message: cause instanceof Error ? cause.message : String(cause) };
      }
    },
    [onChange, runtime, t]
  );
  const folderController = useAddLocalProjectController(undefined, undefined, selectProject);
  // Any machine the user owns can be browsed over RPC, as Add folder does.
  const folderMachines = folderController.machines.filter((machine) =>
    canAddProjectsToPickerMachine(machine)
  );
  inspectableMachines.current = new Set(
    folderMachines
      .filter((machine) => machine.supportsProjectFolderSelection)
      .map((machine) => machine.id)
  );
  // The browser opens on the machine the wizard chose, and only that one, so a
  // picked folder cannot bind the project to a different machine.
  const [browseMachineId, setBrowseMachineId] = useState<MachineId | null>(null);
  const browseMachines = folderMachines.filter((machine) => machine.id === browseMachineId);
  const initialPathOn = (machineId: MachineId): string | null => {
    for (const member of value.members) {
      if (member.directory?.machineId === machineId) {
        return getBrowseParentPath(member.directory.rootPath);
      }
      const source = member.source;
      if (source.kind !== 'local' || source.machineId !== machineId) continue;
      for (const option of options) {
        const copy = option.copies.find(
          (candidate) =>
            candidate.machineId === source.machineId &&
            candidate.localProjectId === source.localProjectId
        );
        if (copy?.rootPath) return getBrowseParentPath(copy.rootPath);
      }
    }
    return null;
  };
  // This computer's folders come from the operating system's own dialog.
  const systemPicker = useSystemFolderPicker({
    addProject: async (machineId, args) => {
      folderSelection.current = true;
      folderSelectionGeneration.current += 1;
      try {
        return await folderController.ops.addProject(machineId, args);
      } finally {
        folderSelection.current = false;
      }
    },
    onAdded: () => undefined,
  });
  const wizardMachines = useMemo(
    () =>
      folderController.machines.map((machine) => ({
        id: machine.id,
        name: machine.name,
        online: machine.online,
      })),
    [folderController.machines]
  );
  const onlineMachineIds = useAtomValue(onlineMachineIdsAtom);
  // A repository Member's submodules are read from a copy on an online
  // machine when there is one, this machine first.
  const localCopyOf = useCallback(
    (
      source: Extract<ProjectMemberSource, { kind: 'github' }>
    ): Extract<ProjectMemberSource, { kind: 'local' }> | undefined => {
      if (!source.preferLocal) return undefined;
      const directory = value.members.find(
        (member) => getProjectMemberSourceKey(member.source) === getProjectMemberSourceKey(source)
      )?.directory;
      if (directory)
        return {
          kind: 'local',
          machineId: directory.machineId,
          localProjectId: directory.localProjectId,
        };
      const copies = byKey.get(getProjectMemberSourceKey(source))?.copies ?? [];
      const copy =
        copies.find((candidate) => candidate.machineId === currentMachineId && candidate.online) ??
        copies.find((candidate) => candidate.online);
      return copy
        ? {
            kind: 'local',
            machineId: copy.machineId as MachineId,
            localProjectId: copy.localProjectId,
          }
        : undefined;
    },
    [byKey, currentMachineId, value.members]
  );
  // A local member's `.gitmodules` lives on its machine. An offline machine is
  // not asked at all (and nothing is reported), rather than failing a probe.
  const probeLocal = useMemo<ProjectSubmoduleProbe | undefined>(() => {
    if (probeLocalOverride) return probeLocalOverride;
    if (!runtime || !currentUserId) return undefined;
    return async (source) => {
      if (source.kind !== 'local') return undefined;
      const directory = value.members.find(
        (member) =>
          member.directory?.machineId === source.machineId &&
          member.directory.localProjectId === source.localProjectId
      )?.directory;
      if (directory) return directory.inspection;
      if (!onlineMachineIds.has(source.machineId)) return null;
      const result = await runtime.requestProjectProbeLocalMember(
        source.machineId,
        source.localProjectId,
        currentUserId
      );
      if (!result) return undefined;
      return {
        repoFullName: result.repoFullName,
        isGit: result.isGit,
        submodules: result.submodules.map((submodule) => ({
          path: submodule.path,
          repoFullName:
            submodule.repoFullName ??
            getProjectRepositoryFullName(submodule.url, result.repoFullName),
        })),
      };
    };
  }, [currentUserId, onlineMachineIds, probeLocalOverride, runtime, value.members]);

  const detection = useProjectSubmoduleDetection(value.members, {
    enabled: openEditor !== null && !readOnly,
    probeLocal,
    localCopyOf,
  });
  // GitHub members name their repository; local members are what their
  // machine reported, so a folder and a GitHub entry of one repo match.
  const repositoryOf = useCallback(
    (member: ProjectGroupMemberDraft) =>
      member.source.kind === 'github'
        ? member.source.repoFullName
        : detection.repositories.get(member.id),
    [detection.repositories]
  );

  // Fold detection into the draft as answers arrive. A folder stays its
  // machine's folder even once its GitHub remote is known: the project was
  // built from that machine and runs there. The helper returns the same value
  // when nothing moves, so this settles.
  useEffect(() => {
    if (!openEditor || readOnly) return;
    const next = applyDetectedProjectSubmodules(
      openEditor.value,
      detection.detected,
      repositoryOf,
      labelOf
    );
    if (next !== openEditor.value) onChange({ ...openEditor, value: next });
  }, [detection.detected, labelOf, onChange, openEditor, readOnly, repositoryOf]);

  // One project per name: every other project's, normalized.
  const editingId = editor ? (editor.mode === 'add' ? editor.projectId : editor.project.id) : null;
  const takenNames = useMemo(
    () =>
      new Set(
        workspaceProjects
          .filter((project) => project.id !== editingId)
          .map((project) => normalizeProjectGroupName(project.name))
      ),
    [editingId, workspaceProjects]
  );
  const validation = useMemo(
    () =>
      validateProjectGroupForm(
        value,
        (source) => {
          const member = value.members.find(
            (candidate) =>
              candidate.source.kind === 'local' &&
              candidate.source.machineId === source.machineId &&
              candidate.source.localProjectId === source.localProjectId
          );
          const repoFullName = member ? detection.repositories.get(member.id) : undefined;
          return repoFullName ? { repoFullName } : undefined;
        },
        takenNames
      ),
    [detection.repositories, takenNames, value]
  );

  const close = () => {
    setSelectingFolder(false);
    setError(undefined);
    onClose();
  };

  const reopen = (draft: ProjectGroupEditorState) => (message: string) => {
    if (editorRef.current) return false;
    setError(message);
    onChange(draft);
    return true;
  };

  const save = () => {
    if (!openEditor || !editor || readOnly || !validation.valid || !currentUserId || !runtime)
      return;
    const project = buildWorkspaceProjectFromForm(editor.value, {
      id: editor.mode === 'add' ? editor.projectId : editor.project.id,
      existing: editor.mode === 'edit' ? editor.project : undefined,
      ownerUserId: currentUserId,
      now: getServerNow(),
    });
    if (!project) {
      setError(t('settings.projectGroups.errors.invalid'));
      return;
    }
    close();
    void saveForm(
      async () => {
        await registerProjectGroupDirectories({
          runtime,
          members: editor.value.members,
          timeoutMessage: t('localProjects.add.timeout'),
          changedMessage: t('settings.projectGroups.folderChanged'),
        });
        // Durable locally is done; the upload is not something to wait on.
        await upsert(project);
        if (editor.mode === 'add') editor.onCreated?.(project.id);
      },
      {
        failureTitle: t('common.saveNamedFailed', { name: project.name }),
        reopen: reopen(editor),
      }
    );
  };

  // A single folder or repository stays an ordinary project: a picked folder
  // is registered and listed, a folder used only by projects is listed again,
  // and a GitHub repository needs nothing at all.
  const finishSingle = (draft: ProjectGroupFormValue) => {
    const member = draft.members[0];
    if (!member || !runtime || !openEditor || !editor) return;
    const seed = editor.mode === 'add' ? editor.seed : undefined;
    close();
    void saveForm(
      async () => {
        if (member.directory) {
          await prepareAndWriteLocalProject({
            runtime,
            machineId: member.directory.machineId,
            rootPath: member.directory.rootPath,
            timeoutMessage: t('localProjects.add.timeout'),
          });
        } else if (member.source.kind === 'local') {
          await setLocalProjectStandaloneVisibility({
            runtime,
            machineId: member.source.machineId,
            localProjectId: member.source.localProjectId,
            visible: true,
          });
        }
        const folder = member.directory
          ? {
              machineId: member.directory.machineId,
              localProjectId: member.directory.localProjectId,
            }
          : member.source.kind === 'local'
            ? { machineId: member.source.machineId, localProjectId: member.source.localProjectId }
            : null;
        const replacedSeed =
          folder &&
          seed &&
          seed.sourceKey !== getProjectMemberSourceKey({ kind: 'local', ...folder });
        toast.success(
          replacedSeed
            ? t('settings.projectGroups.wizard.single.separateFolder', {
                name: labelOf(member),
                original: seed.label,
              })
            : member.source.kind === 'github' && !member.directory
              ? t('settings.projectGroups.wizard.single.repository', { name: labelOf(member) })
              : t('settings.projectGroups.wizard.single.folder', { name: labelOf(member) })
        );
        if (folder && editor.mode === 'add') editor.onFolderReady?.(folder);
      },
      {
        failureTitle: t('common.saveNamedFailed', { name: labelOf(member) }),
        reopen: reopen(editor),
      }
    );
  };

  return (
    <>
      <Dialog.Root
        open={openEditor !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
        onOpenChangeComplete={onOpenChangeComplete}
      >
        <Dialog.Content
          width={SETTINGS_EDITOR_DIALOG_WIDTH}
          centerOn={settingsPane}
          xstyle={settingsEditorDialogStyles.panel}
          style={readOnly ? undefined : { height: 'min(680px, 88dvh)' }}
        >
          {/* Creating and editing walk the same questions; only someone who
              may not change the project sees it read-only in the form. */}
          {editor && !readOnly ? (
            <ProjectCreateWizard
              key={editor.mode === 'add' ? editor.projectId : editor.project.id}
              mode={editor.mode === 'add' ? 'create' : 'edit'}
              value={value}
              onChange={(next) => {
                if (openEditor) onChange({ ...openEditor, value: next });
              }}
              sources={options}
              machines={wizardMachines}
              currentMachineId={currentMachineId}
              labelOf={labelOf}
              detailOf={detailOf}
              validation={validation}
              canBrowseFolders={(machineId) =>
                folderMachines.some((machine) => machine.id === machineId && machine.online)
              }
              onBrowseFolders={(machineId) => {
                if (systemPicker?.machineId === machineId) {
                  systemPicker.open(initialPathOn(machineId));
                  return;
                }
                setBrowseMachineId(machineId);
                setSelectingFolder(true);
              }}
              error={error}
              onSubmit={save}
              onFinishSingle={finishSingle}
              takenNames={takenNames}
              onCancel={close}
            />
          ) : null}
          {editor?.mode === 'edit' && readOnly ? (
            <>
              <Dialog.Header>
                <Dialog.Title>{editor.project.name}</Dialog.Title>
                <Dialog.Description>
                  {t('settings.projectGroups.readOnlyDescription')}
                </Dialog.Description>
              </Dialog.Header>
              <ProjectGroupView
                value={value}
                labelOf={labelOf}
                detailOf={detailOf}
                onClose={close}
              />
            </>
          ) : null}
        </Dialog.Content>
      </Dialog.Root>
      <AddLocalProjectDialog
        selectionOnly
        open={selectingFolder && openEditor !== null}
        onOpenChange={setSelectingFolder}
        machines={browseMachines}
        initialMachineId={browseMachineId}
        initialPath={browseMachineId ? initialPathOn(browseMachineId) : null}
        ops={folderController.ops}
        onAdded={() => undefined}
      />
    </>
  );
}
