import { RoleMemoryPicker } from './memory-setting';
import { useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { usePostHog } from '@/lib/posthog-context';
import { useTranslation } from 'react-i18next';
import {
  getServerNow,
  type AgentConfigMeta,
  type AgentRole,
  type AgentRoleId,
  type MachineId,
} from '@lody/shared';

import { userAtom } from '@/atoms';
import { getAllAgentConfigAtom } from '@/atoms/agents';
import { onlineMachineIdsAtom } from '@/atoms/presence';
import { buildAcpSelectorOptions } from '@/components/shared/acp-selector-options';
import { useAcpSelectorOptions } from '@/hooks/use-acp-selector-options';
import { useDialogExitSnapshot } from '@/hooks/use-dialog-exit-snapshot';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useWorkspaceAgentRoleActions } from '@/hooks/use-workspace-agent-roles';
import {
  applyAgentRoleRunConfigDefaults,
  getAgentRoleFormTarget,
  putAgentRoleFormTarget,
  suggestAgentRoleTarget,
  type AgentRoleTargetFormValue,
  buildAgentRoleFormValue,
  buildAgentRoleFromForm,
  buildAgentRoleRunConfig,
  carryAgentRoleOptionsToModel,
  findAgentRoleRunConfigIssues,
  validateAgentRoleForm,
  type AgentRoleFormValue,
} from '@/lib/agent-role-form';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { Button } from '@lody/ui/button';
import { Menu } from '@lody/ui/menu';
import { useMemoryAssociations } from '@/hooks/use-memory-associations';
import { AlertDialog, Dialog } from '@/ui/dialog';
import { AgentRoleForm, MachineStatusDot, type AddMachineItemProps } from './agent-role-form';
import { useSettingsPane } from './settings-page-header';
import { settingsEditorDialogStyles, SETTINGS_EDITOR_DIALOG_WIDTH } from './surface';

/**
 * A `create` carries its id from the moment the form opens.
 *
 * The id is what the name check must ignore, and a `create` becomes a catalog
 * row the instant its local write lands — while the dialog is still open. An id
 * allocated at save time would leave a window where the form finds the row it
 * just wrote and reports its own name as taken.
 */
export type AgentRoleEditorState =
  | { mode: 'add'; roleId: AgentRoleId; value: AgentRoleFormValue }
  | { mode: 'edit'; role: AgentRole; value: AgentRoleFormValue };

export const openAgentRoleEditorForCreate = (value: AgentRoleFormValue): AgentRoleEditorState => ({
  mode: 'add',
  roleId: crypto.randomUUID() as AgentRoleId,
  value,
});

export const openAgentRoleEditorForEdit = (
  role: AgentRole,
  activeMachineId?: MachineId
): AgentRoleEditorState => ({
  mode: 'edit',
  role,
  value: buildAgentRoleFormValue(role, activeMachineId),
});

/**
 * The one Role editor.
 *
 * Settings and the composer's Role picker both create and edit Roles, and the
 * rules that must not be got wrong — when `revision` moves, which option keys a
 * Role may store, whether a saved value is still supported — live in
 * `lib/agent-role-form.ts` behind this single dialog rather than being wired up
 * twice.
 */
export function AgentRoleEditorDialog({
  editor: openEditor,
  accessibleRoles,
  onChange,
  onClose,
  onSaved,
  source,
}: {
  editor: AgentRoleEditorState | null;
  /** Roles this user can see, for the mention-token uniqueness check. */
  accessibleRoles: readonly AgentRole[];
  onChange: (editor: AgentRoleEditorState) => void;
  onClose: () => void;
  /**
   * The Role that was just written, once it is durable. `created` separates a
   * new Role from an edit, because a surface that OPENED the create — the
   * composer — means to start using what it just made, while an edit is only an
   * edit.
   */
  onSaved?: (role: AgentRole, meta: { created: boolean }) => void;
  /** Entry point that opened the editor; used only for product analytics. */
  source: 'settings' | 'chat_landing' | 'session_composer';
}) {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  const postHog = usePostHog();
  const currentUserId = useAtomValue(userAtom)?.id ?? null;
  const onlineMachineIds = useAtomValue(onlineMachineIdsAtom);
  const agentConfigs = useAtomValue(getAllAgentConfigAtom);
  const { machines } = useVisibleMachineMetas();
  const { upsert } = useWorkspaceAgentRoleActions();
  const settingsPane = useSettingsPane();
  // Everything below renders the editor the dialog was open with, so a closing
  // panel fades out with its form rather than emptying first.
  const { shown: editor, onOpenChangeComplete } = useDialogExitSnapshot(openEditor);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [pendingLeave, setPendingLeave] = useState<{
    kind: 'agents' | 'memory';
    machineId: MachineId;
  } | null>(null);
  const openEditorKey = openEditor
    ? `${openEditor.mode}:${openEditor.mode === 'edit' ? openEditor.role.id : openEditor.roleId}`
    : null;
  const initialValueRef = useRef<{ key: string; value: AgentRoleFormValue } | null>(null);
  if (openEditor && openEditorKey && initialValueRef.current?.key !== openEditorKey) {
    initialValueRef.current = { key: openEditorKey, value: openEditor.value };
  }
  if (!openEditor) initialValueRef.current = null;

  const targetMachineIds = editor?.value.targets.map((target) => target.machineId) ?? [];
  const targetMachineKey = targetMachineIds.join('\0');
  // The Role's own machines lead, in authoring order, then every other machine
  // it could be added to. A target on a machine this user cannot see stays
  // listed so it is never dropped from the Role by saving.
  const machineOptions = useMemo(() => {
    const own = targetMachineKey ? (targetMachineKey.split('\0') as MachineId[]) : [];
    const option = (machineId: MachineId) => {
      const machine = machines.get(machineId);
      return {
        machineId,
        label: machine?.name || (machine ? machineId : t('settings.agentRoles.unknownMachine')),
        online: onlineMachineIds.has(machineId),
      };
    };
    const others = [...machines.keys()]
      .filter((machineId) => !own.includes(machineId))
      .map(option)
      .sort(
        (left, right) =>
          Number(right.online) - Number(left.online) || left.label.localeCompare(right.label)
      );
    return [...own.map(option), ...others];
  }, [machines, onlineMachineIds, t, targetMachineKey]);

  const activeMachineId: MachineId | null = editor?.value.activeMachineId ?? null;
  const activeTarget = editor ? getAgentRoleFormTarget(editor.value) : undefined;
  const machineAgentConfigs = useMemo(
    () => agentConfigs.filter((config) => config.machineId === activeMachineId),
    [agentConfigs, activeMachineId]
  );
  const selectedAgentConfig = useMemo(
    () => machineAgentConfigs.find((config) => config.id === activeTarget?.agentConfigId),
    [activeTarget?.agentConfigId, machineAgentConfigs]
  );
  const selectorTarget = selectedAgentConfig
    ? {
        configId: selectedAgentConfig.id,
        cliType: selectedAgentConfig.cliType,
        agentType: selectedAgentConfig.agentType,
        runtimeOverrides: selectedAgentConfig.runtimeOverrides,
        machine: activeMachineId ? (machines.get(activeMachineId) ?? null) : null,
      }
    : undefined;
  const selectorOptions = useAcpSelectorOptions(
    selectorTarget && {
      ...selectorTarget,
      // A Role pins its model: the effort ladder must follow the model
      // being edited, not the probe-time current one, so the picker and
      // the compatibility check agree on the same ladder.
      selectedModelId: activeTarget?.modelId ?? null,
    }
  );

  // A Role pins concrete values, so as soon as an agent config's capabilities
  // are known its own defaults fill the unset fields of the target being
  // edited. The user then adjusts a real selection instead of accepting an
  // "Agent default" that says nothing about what would run. A stored value is
  // never overwritten — that is what keeps an incompatible one visible.
  // Derived rather than written back: the defaults are a function of the value
  // and the capabilities, and the helper returns the value itself when it
  // changes nothing.
  const editorValue = editor
    ? activeTarget && selectedAgentConfig
      ? putAgentRoleFormTarget(
          editor.value,
          applyAgentRoleRunConfigDefaults(activeTarget, selectorOptions)
        )
      : editor.value
    : null;
  const editorTarget = editorValue ? getAgentRoleFormTarget(editorValue) : undefined;

  const formErrors = useMemo(
    () =>
      editorValue
        ? validateAgentRoleForm(editorValue, {
            accessibleRoles,
            editingRoleId: editor
              ? editor.mode === 'edit'
                ? editor.role.id
                : editor.roleId
              : null,
          })
        : [],
    [accessibleRoles, editor, editorValue]
  );
  const runConfigIssues = useMemo(
    () =>
      editorTarget && selectedAgentConfig
        ? findAgentRoleRunConfigIssues(buildAgentRoleRunConfig(editorTarget), selectorOptions)
        : [],
    [editorTarget, selectedAgentConfig, selectorOptions]
  );

  // What "Add machine" starts from: the first target with an agent.
  const sourceTarget = editorValue?.targets.find((target) => target.agentConfigId);
  const sourceConfig = agentConfigs.find((config) => config.id === sourceTarget?.agentConfigId);
  const addMachineItem = useMemo(
    () =>
      function SuggestedAddMachineItem(props: AddMachineItemProps) {
        return (
          <AddAgentRoleTargetItem
            {...props}
            source={sourceTarget}
            sourceConfig={sourceConfig}
            machineConfigs={agentConfigs.filter(
              (config) => config.machineId === props.machine.machineId
            )}
          />
        );
      },
    [agentConfigs, sourceConfig, sourceTarget]
  );
  const targetAgentLabels = useMemo(
    () =>
      Object.fromEntries(
        (editorValue?.targets ?? []).flatMap((target) => {
          const config = agentConfigs.find((candidate) => candidate.id === target.agentConfigId);
          return config ? [[target.machineId, config.name]] : [];
        })
      ),
    [agentConfigs, editorValue?.targets]
  );

  const close = () => {
    setError(undefined);
    setPendingLeave(null);
    onClose();
  };

  const leaveForSettings = (leave: { kind: 'agents' | 'memory'; machineId: MachineId }) => {
    close();
    openSettings(leave.kind, { machineId: leave.machineId });
  };
  const requestLeaveForSettings = (kind: 'agents' | 'memory', machineId: MachineId) => {
    const leave = { kind, machineId };
    const dirty =
      openEditor &&
      initialValueRef.current &&
      !structurallyEqual(openEditor.value, initialValueRef.current.value);
    if (dirty) setPendingLeave(leave);
    else leaveForSettings(leave);
  };

  const save = async () => {
    if (!openEditor || !editor || !editorValue || formErrors.length > 0 || !currentUserId) return;
    const role = buildAgentRoleFromForm(editorValue, {
      existing: editor.mode === 'edit' ? editor.role : undefined,
      ownerUserId: currentUserId,
      now: getServerNow(),
      createId: () => (editor.mode === 'add' ? editor.roleId : editor.role.id),
      selectorOptions: selectedAgentConfig ? selectorOptions : null,
    });

    setSubmitting(true);
    setError(undefined);
    try {
      // Resolves on durability: the row exists, so the editor is done. The
      // upload runs on its own and is deliberately not reported — a deferred
      // upload is not a failed save and there is nothing to act on.
      await upsert(role);
      if (editor.mode === 'add') {
        capturePostHogEvent(postHog, 'settings/agent_role_created', {
          source,
          visibility: role.visibility,
          has_prompt_prefix: Boolean(role.promptPrefix),
          run_config_option_count: Object.keys(role.runConfig.configOptionValues ?? {}).length,
          machine_target_count: 1 + (role.additionalTargets?.length ?? 0),
        });
      }
      onSaved?.(role, { created: editor.mode === 'add' });
      close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  };

  return (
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
        style={{ height: 'min(680px, 88dvh)' }}
      >
        <Dialog.Header>
          <Dialog.Title>
            {editor?.mode === 'edit'
              ? t('settings.agentRoles.editTitle')
              : t('settings.agentRoles.addTitle')}
          </Dialog.Title>
          <Dialog.Description>{t('settings.agentRoles.dialogDescription')}</Dialog.Description>
        </Dialog.Header>
        {editor && editorValue ? (
          <AgentRoleForm
            value={editorValue}
            targetAgentLabels={targetAgentLabels}
            addMachineItem={addMachineItem}
            memoryPicker={
              editorTarget ? (
                <RoleMemoryPicker
                  key={editorTarget.machineId}
                  machineId={editorTarget.machineId}
                  value={editorTarget.memory}
                  onChange={(memory) => {
                    if (openEditor)
                      onChange({
                        ...openEditor,
                        value: putAgentRoleFormTarget(editorValue, { ...editorTarget, memory }),
                      });
                  }}
                  onAddMemory={() => requestLeaveForSettings('memory', editorTarget.machineId)}
                />
              ) : undefined
            }
            // A panel fading out is not edited: a change there would reopen it.
            onChange={(value) => {
              if (!openEditor) return;
              const nextTarget = getAgentRoleFormTarget(value);
              const modelChanged =
                nextTarget !== undefined &&
                editorTarget !== undefined &&
                nextTarget.machineId === editorTarget.machineId &&
                nextTarget.agentConfigId === editorTarget.agentConfigId &&
                nextTarget.modelId !== editorTarget.modelId;
              onChange({
                ...openEditor,
                value:
                  modelChanged && nextTarget
                    ? putAgentRoleFormTarget(value, {
                        ...nextTarget,
                        configOptionValues: carryAgentRoleOptionsToModel(
                          nextTarget.configOptionValues,
                          selectorOptions.configOptionSelectors,
                          buildAcpSelectorOptions(
                            selectorTarget && {
                              ...selectorTarget,
                              selectedModelId: nextTarget.modelId,
                            }
                          ).configOptionSelectors
                        ),
                      })
                    : value,
              });
            }}
            machines={machineOptions}
            agentConfigs={machineAgentConfigs.map((config) => ({
              agentConfigId: config.id,
              label: config.name,
            }))}
            selectorOptions={selectedAgentConfig ? selectorOptions : null}
            issues={runConfigIssues}
            errors={formErrors}
            submitting={submitting}
            error={error}
            isEditing={editor.mode === 'edit'}
            onSubmit={() => void save()}
            onCancel={close}
            onAddAgent={(machineId) => requestLeaveForSettings('agents', machineId)}
          />
        ) : null}
        <AlertDialog.Root
          open={pendingLeave !== null}
          onOpenChange={(open) => {
            if (!open) setPendingLeave(null);
          }}
        >
          <AlertDialog.Content>
            <AlertDialog.Header>
              <AlertDialog.Title>
                {t('settings.agentRoles.leaveTitle', 'Leave without saving?')}
              </AlertDialog.Title>
              <AlertDialog.Description>
                {t(
                  'settings.agentRoles.leaveDescription',
                  'Your changes to this role will be lost.'
                )}
              </AlertDialog.Description>
            </AlertDialog.Header>
            <AlertDialog.Footer>
              <AlertDialog.Cancel>{t('common.cancel')}</AlertDialog.Cancel>
              <Button
                variant="destructive"
                onClick={() => {
                  if (pendingLeave) leaveForSettings(pendingLeave);
                }}
              >
                {t('settings.agentRoles.leaveConfirm', 'Leave')}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        </AlertDialog.Root>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function structurallyEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => structurallyEqual(value, right[index]))
    );
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  const leftEntries = Object.entries(left as Record<string, unknown>).filter(
    ([, value]) => value !== undefined
  );
  const rightRecord = right as Record<string, unknown>;
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
  return (
    leftEntries.length === rightKeys.length &&
    leftEntries.every(
      ([key, value]) =>
        Object.prototype.hasOwnProperty.call(rightRecord, key) &&
        structurallyEqual(value, rightRecord[key])
    )
  );
}

/**
 * One "Add machine" entry: it adds the Role to that machine in one step,
 * starting from the same agent and settings when the machine has that agent.
 * Unsupported values are kept and shown as issues on the new row, never dropped.
 */
function AddAgentRoleTargetItem({
  machine,
  onAdd,
  source,
  sourceConfig,
  machineConfigs,
}: AddMachineItemProps & {
  source: AgentRoleTargetFormValue | undefined;
  sourceConfig: AgentConfigMeta | undefined;
  machineConfigs: readonly AgentConfigMeta[];
}) {
  const { entries } = useMemoryAssociations(machine.machineId);
  return (
    <Menu.Item
      icon={<MachineStatusDot online={machine.online} />}
      onClick={() =>
        onAdd(
          suggestAgentRoleTarget({
            machineId: machine.machineId,
            source,
            sourceConfig,
            machineConfigs,
            memories: entries,
          })
        )
      }
    >
      {machine.label}
    </Menu.Item>
  );
}
