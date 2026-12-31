import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Plus, RotateCcw, Star, Trash2 } from 'lucide-react';
import {
  lodyQueries,
  useLody,
  useLodyQuery,
  useMutation,
  useQuery,
  type AgentRoleSummary,
  type MachineRef,
  type MachineSettingsProps,
  type ProjectSummary,
} from '@lody/plugin-sdk/client';
import { Alert } from '@lody/ui/alert';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Select } from '@lody/ui/select';
import { Textarea } from '@lody/ui/textarea';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  DEFAULT_TRIAGE_SETTINGS,
  type TriageActionPreset,
  type TriageSettings,
  type TriageSortBy,
} from '@lody/shared/plugins/feedback-triage';
import { CompactRow, CompactSection } from '../../../components/settings/compact-layout';
import { getFeedbackTriageCopy, getTriageSortOptions, type FeedbackTriageCopy } from './copy';
import {
  getSettingsDescriptor,
  saveSettingsDescriptor,
  triageMachineInstallations,
} from './descriptors';

const UNSET_VALUE = '__none__';

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minWidth: 0,
  },
  field: {
    width: { default: '100%', '@media (min-width: 640px)': '260px' },
    maxWidth: '100%',
  },
  presetStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingInline: space[4],
    paddingBlock: space[3],
  },
  presetCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    padding: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.background,
  },
  presetHeader: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  presetInputsRow: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
    gap: space[2],
    width: '100%',
  },
  presetActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
  },
  fieldStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    minWidth: 0,
  },
  fieldLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  textareaBlock: {
    paddingInline: space[4],
    paddingBlock: space[3],
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  footerRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  footerButtons: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
  icon14: {
    width: '14px',
    height: '14px',
  },
});

function formatRoleLabel(role: AgentRoleSummary): string {
  const prefix = role.emoji ? `${role.emoji} ` : '';
  return `${prefix}${role.name}`;
}

function makePresetId(label: string, existing: readonly TriageActionPreset[]): string {
  const slug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'action';
  const taken = new Set(existing.map((item) => item.id));
  if (!taken.has(slug)) return slug;
  let suffix = 2;
  while (taken.has(`${slug}-${suffix}`)) suffix += 1;
  return `${slug}-${suffix}`;
}

function MachineTriageSettingsForm({
  machine,
  roles,
  projects,
  copy,
}: {
  machine: MachineRef;
  roles: readonly AgentRoleSummary[];
  projects: readonly ProjectSummary[];
  copy: FeedbackTriageCopy;
}) {
  const lody = useLody();
  const settingsQuery = useQuery(machine, getSettingsDescriptor, {});
  const saveSettings = useMutation(machine, saveSettingsDescriptor);

  const [draft, setDraft] = useState<TriageSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  const serverSettings = settingsQuery.status === 'ready' ? settingsQuery.data : null;

  useEffect(() => {
    if (serverSettings && !draft) {
      setDraft(serverSettings);
    }
  }, [serverSettings, draft]);

  const roleItems = useMemo(
    () => [
      { value: UNSET_VALUE, label: copy.settings.defaultAgent },
      ...roles.map((role) => ({
        value: role.roleId,
        label: formatRoleLabel(role),
      })),
    ],
    [roles, copy.settings.defaultAgent]
  );

  const overrideRoleItems = useMemo(
    () => [
      { value: UNSET_VALUE, label: copy.settings.inheritRole },
      ...roles.map((role) => ({
        value: role.roleId,
        label: formatRoleLabel(role),
      })),
    ],
    [roles, copy.settings.inheritRole]
  );

  const machineProjects = useMemo(
    () => projects.filter((item) => item.project.machineId === machine.machineId),
    [projects, machine.machineId]
  );

  const projectItems = useMemo(
    () => [
      { value: UNSET_VALUE, label: copy.settings.noProject },
      ...machineProjects.map((item) => ({
        value: item.project.projectId,
        label: item.name,
      })),
    ],
    [machineProjects, copy.settings.noProject]
  );

  const sortOptions = useMemo(() => getTriageSortOptions(copy), [copy]);

  if (settingsQuery.status === 'loading') return null;

  if (settingsQuery.status === 'unavailable') {
    return (
      <Alert.Root tone="warning">
        <Alert.Description>{copy.status.machineDisabled}</Alert.Description>
      </Alert.Root>
    );
  }

  if (settingsQuery.status === 'error') {
    return (
      <Alert.Root tone="danger">
        <Alert.Description>{settingsQuery.message}</Alert.Description>
      </Alert.Root>
    );
  }

  const current = draft ?? settingsQuery.data;
  const dirty = JSON.stringify(current) !== JSON.stringify(settingsQuery.data);

  const updateRightPreset = (index: number, patch: Partial<TriageActionPreset>) => {
    setDraft((prev) => {
      const base = prev ?? settingsQuery.data;
      const nextActions = base.rightActions.map((item, idx) =>
        idx === index ? { ...item, ...patch } : item
      );
      return { ...base, rightActions: nextActions };
    });
  };

  const addRightPreset = () => {
    setDraft((prev) => {
      const base = prev ?? settingsQuery.data;
      const label = copy.settings.newActionLabel;
      const id = makePresetId(label, base.rightActions);
      return {
        ...base,
        rightActions: [
          ...base.rightActions,
          {
            id,
            label,
            promptTemplate: 'Follow up on this item:\n\n{{card}}',
          },
        ],
      };
    });
  };

  const removeRightPreset = (index: number) => {
    setDraft((prev) => {
      const base = prev ?? settingsQuery.data;
      if (base.rightActions.length <= 1) return base;
      const removed = base.rightActions[index];
      const nextActions = base.rightActions.filter((_, idx) => idx !== index);
      const nextDefault =
        removed && removed.id === base.defaultRightActionId
          ? nextActions[0]!.id
          : base.defaultRightActionId;
      return { ...base, rightActions: nextActions, defaultRightActionId: nextDefault };
    });
  };

  const handleSave = async () => {
    setError(null);
    const cleanedRight = current.rightActions.map((action) => ({
      ...action,
      label: action.label.trim(),
      promptTemplate: action.promptTemplate.trim(),
      ...(action.roleId ? { roleId: action.roleId } : {}),
    }));
    if (!current.leftAction.label.trim() || !current.leftAction.promptTemplate.trim()) {
      setError(copy.settings.validationLeft);
      return;
    }
    if (cleanedRight.some((action) => !action.label || !action.promptTemplate)) {
      setError(copy.settings.validationRight);
      return;
    }
    const payload: TriageSettings = {
      ...(current.defaultRoleId ? { defaultRoleId: current.defaultRoleId } : {}),
      ...(current.intakeRoleId ? { intakeRoleId: current.intakeRoleId } : {}),
      ...(current.targetProjectId ? { targetProjectId: current.targetProjectId } : {}),
      ...(current.defaultRepo?.trim() ? { defaultRepo: current.defaultRepo.trim() } : {}),
      defaultSortBy: current.defaultSortBy ?? DEFAULT_TRIAGE_SETTINGS.defaultSortBy,
      leftAction: {
        ...current.leftAction,
        label: current.leftAction.label.trim(),
        promptTemplate: current.leftAction.promptTemplate.trim(),
      },
      rightActions: cleanedRight,
      defaultRightActionId: cleanedRight.some((a) => a.id === current.defaultRightActionId)
        ? current.defaultRightActionId
        : cleanedRight[0]!.id,
      customReplyTemplate:
        current.customReplyTemplate.trim() || DEFAULT_TRIAGE_SETTINGS.customReplyTemplate,
      intakePromptTemplate:
        current.intakePromptTemplate.trim() || DEFAULT_TRIAGE_SETTINGS.intakePromptTemplate,
    };
    try {
      const saved = await saveSettings.mutate(payload);
      setDraft(saved);
      lody.ui.toast(copy.settings.saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div {...stylex.props(styles.root)}>
      {error ? (
        <Alert.Root tone="danger">
          <Alert.Description>{error}</Alert.Description>
        </Alert.Root>
      ) : null}

      <CompactSection boxed title={copy.settings.dispatchSection}>
        <CompactRow label={copy.settings.defaultRole}>
          <div {...stylex.props(styles.field)}>
            <Select.Root
              items={roleItems}
              value={current.defaultRoleId ?? UNSET_VALUE}
              onValueChange={(next) =>
                setDraft({
                  ...current,
                  defaultRoleId: next && next !== UNSET_VALUE ? next : undefined,
                })
              }
            >
              <Select.Trigger aria-label={copy.settings.defaultRole}>
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {roleItems.map((item) => (
                  <Select.Item key={item.value} value={item.value}>
                    {item.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </div>
        </CompactRow>

        <CompactRow label={copy.settings.targetProject}>
          <div {...stylex.props(styles.field)}>
            <Select.Root
              items={projectItems}
              value={current.targetProjectId ?? UNSET_VALUE}
              onValueChange={(next) =>
                setDraft({
                  ...current,
                  targetProjectId: next && next !== UNSET_VALUE ? next : undefined,
                })
              }
            >
              <Select.Trigger aria-label={copy.settings.targetProject}>
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {projectItems.map((item) => (
                  <Select.Item key={item.value} value={item.value}>
                    {item.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </div>
        </CompactRow>

        <CompactRow label={copy.settings.defaultRepo}>
          <div {...stylex.props(styles.field)}>
            <Input
              aria-label={copy.settings.defaultRepo}
              value={current.defaultRepo ?? ''}
              placeholder="LodyAI/Lody"
              onChange={(event) =>
                setDraft({ ...current, defaultRepo: event.currentTarget.value })
              }
            />
          </div>
        </CompactRow>

        <CompactRow label={copy.settings.defaultSortBy}>
          <div {...stylex.props(styles.field)}>
            <Select.Root
              items={sortOptions}
              value={current.defaultSortBy ?? DEFAULT_TRIAGE_SETTINGS.defaultSortBy ?? 'priority'}
              onValueChange={(next) => {
                if (next) setDraft({ ...current, defaultSortBy: next as TriageSortBy });
              }}
            >
              <Select.Trigger
                aria-label={copy.settings.defaultSortBy}
                data-testid="triage-default-sort-select"
              >
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {sortOptions.map((item) => (
                  <Select.Item key={item.value} value={item.value}>
                    {item.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </div>
        </CompactRow>
      </CompactSection>

      <CompactSection boxed title={copy.settings.leftSection}>
        <div {...stylex.props(styles.presetStack)}>
          <div {...stylex.props(styles.presetInputsRow)}>
            <label {...stylex.props(styles.fieldStack)}>
              <span {...stylex.props(styles.fieldLabel)}>{copy.settings.buttonLabel}</span>
              <Input
                value={current.leftAction.label}
                onChange={(event) =>
                  setDraft({
                    ...current,
                    leftAction: { ...current.leftAction, label: event.currentTarget.value },
                  })
                }
              />
            </label>
            <div {...stylex.props(styles.fieldStack)}>
              <span {...stylex.props(styles.fieldLabel)}>{copy.settings.roleOverride}</span>
              <Select.Root
                items={overrideRoleItems}
                value={current.leftAction.roleId ?? UNSET_VALUE}
                onValueChange={(next) =>
                  setDraft({
                    ...current,
                    leftAction: {
                      ...current.leftAction,
                      roleId: next && next !== UNSET_VALUE ? next : undefined,
                    },
                  })
                }
              >
                <Select.Trigger aria-label={copy.settings.leftRoleOverride}>
                  <Select.Value />
                </Select.Trigger>
                <Select.Content>
                  {overrideRoleItems.map((item) => (
                    <Select.Item key={item.value} value={item.value}>
                      {item.label}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
            </div>
          </div>
          <label {...stylex.props(styles.fieldStack)}>
            <span {...stylex.props(styles.fieldLabel)}>{copy.settings.promptTemplate}</span>
            <Textarea
              rows={4}
              value={current.leftAction.promptTemplate}
              onChange={(event) =>
                setDraft({
                  ...current,
                  leftAction: {
                    ...current.leftAction,
                    promptTemplate: event.currentTarget.value,
                  },
                })
              }
            />
          </label>
        </div>
      </CompactSection>

      <CompactSection
        boxed
        title={copy.settings.rightSection}
        actions={
          <Button size="mini" variant="secondary" onClick={addRightPreset}>
            <Plus {...stylex.props(styles.icon14)} />
            {copy.settings.addAction}
          </Button>
        }
      >
        <div {...stylex.props(styles.presetStack)}>
          {current.rightActions.map((preset, index) => {
            const isDefault = preset.id === current.defaultRightActionId;
            return (
              <div key={preset.id} {...stylex.props(styles.presetCard)}>
                <div {...stylex.props(styles.presetHeader)}>
                  <Badge tone={isDefault ? 'running' : 'neutral'}>
                    {isDefault ? copy.settings.defaultRight : `#${index + 1}`}
                  </Badge>
                  <div {...stylex.props(styles.presetActions)}>
                    {!isDefault ? (
                      <Button
                        size="mini"
                        variant="ghost"
                        onClick={() =>
                          setDraft({ ...current, defaultRightActionId: preset.id })
                        }
                      >
                        <Star {...stylex.props(styles.icon14)} />
                        {copy.settings.setDefault}
                      </Button>
                    ) : null}
                    {current.rightActions.length > 1 ? (
                      <Button
                        icon
                        size="mini"
                        variant="ghost"
                        aria-label={copy.actions.delete}
                        onClick={() => removeRightPreset(index)}
                      >
                        <Trash2 {...stylex.props(styles.icon14)} />
                      </Button>
                    ) : null}
                  </div>
                </div>
                <div {...stylex.props(styles.presetInputsRow)}>
                  <label {...stylex.props(styles.fieldStack)}>
                    <span {...stylex.props(styles.fieldLabel)}>{copy.settings.buttonLabel}</span>
                    <Input
                      value={preset.label}
                      onChange={(event) =>
                        updateRightPreset(index, { label: event.currentTarget.value })
                      }
                    />
                  </label>
                  <div {...stylex.props(styles.fieldStack)}>
                    <span {...stylex.props(styles.fieldLabel)}>{copy.settings.roleOverride}</span>
                    <Select.Root
                      items={overrideRoleItems}
                      value={preset.roleId ?? UNSET_VALUE}
                      onValueChange={(next) =>
                        updateRightPreset(index, {
                          roleId: next && next !== UNSET_VALUE ? next : undefined,
                        })
                      }
                    >
                      <Select.Trigger aria-label={`${preset.label} role`}>
                        <Select.Value />
                      </Select.Trigger>
                      <Select.Content>
                        {overrideRoleItems.map((item) => (
                          <Select.Item key={item.value} value={item.value}>
                            {item.label}
                          </Select.Item>
                        ))}
                      </Select.Content>
                    </Select.Root>
                  </div>
                </div>
                <label {...stylex.props(styles.fieldStack)}>
                  <span {...stylex.props(styles.fieldLabel)}>{copy.settings.promptTemplate}</span>
                  <Textarea
                    rows={3}
                    value={preset.promptTemplate}
                    onChange={(event) =>
                      updateRightPreset(index, { promptTemplate: event.currentTarget.value })
                    }
                  />
                </label>
              </div>
            );
          })}
        </div>
      </CompactSection>

      <CompactSection boxed title={copy.settings.replySection}>
        <div {...stylex.props(styles.textareaBlock)}>
          <label {...stylex.props(styles.fieldStack)}>
            <span {...stylex.props(styles.fieldLabel)}>{copy.settings.replyTemplateLabel}</span>
            <Textarea
              rows={3}
              value={current.customReplyTemplate}
              onChange={(event) =>
                setDraft({ ...current, customReplyTemplate: event.currentTarget.value })
              }
            />
          </label>
        </div>
      </CompactSection>

      <CompactSection boxed title={copy.settings.intakeSection}>
        <CompactRow label={copy.settings.intakeRole}>
          <div {...stylex.props(styles.field)}>
            <Select.Root
              items={overrideRoleItems}
              value={current.intakeRoleId ?? UNSET_VALUE}
              onValueChange={(next) =>
                setDraft({
                  ...current,
                  intakeRoleId: next && next !== UNSET_VALUE ? next : undefined,
                })
              }
            >
              <Select.Trigger aria-label={copy.settings.intakeRole}>
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {overrideRoleItems.map((item) => (
                  <Select.Item key={item.value} value={item.value}>
                    {item.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </div>
        </CompactRow>
        <div {...stylex.props(styles.textareaBlock)}>
          <label {...stylex.props(styles.fieldStack)}>
            <span {...stylex.props(styles.fieldLabel)}>{copy.settings.intakePrompt}</span>
            <Textarea
              rows={4}
              value={current.intakePromptTemplate}
              onChange={(event) =>
                setDraft({ ...current, intakePromptTemplate: event.currentTarget.value })
              }
            />
          </label>
        </div>
      </CompactSection>

      <div {...stylex.props(styles.footerRow)}>
        <Button
          size="small"
          variant="ghost"
          disabled={saveSettings.pending}
          onClick={() => setDraft(DEFAULT_TRIAGE_SETTINGS)}
        >
          <RotateCcw {...stylex.props(styles.icon14)} />
          {copy.settings.resetDefaults}
        </Button>
        <div {...stylex.props(styles.footerButtons)}>
          {dirty ? (
            <Button
              size="small"
              variant="secondary"
              disabled={saveSettings.pending}
              onClick={() => {
                setError(null);
                setDraft(settingsQuery.data);
              }}
            >
              {copy.settings.cancel}
            </Button>
          ) : null}
          <Button
            size="small"
            variant="primary"
            disabled={!dirty || saveSettings.pending}
            onClick={() => void handleSave()}
          >
            {saveSettings.pending ? copy.settings.saving : copy.settings.save}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function FeedbackTriageSettingsPage({
  workspace,
}: Omit<MachineSettingsProps, 'machine'>) {
  const { i18n } = useTranslation();
  const copy = useMemo(
    () => getFeedbackTriageCopy(i18n.resolvedLanguage ?? i18n.language),
    [i18n.language, i18n.resolvedLanguage]
  );
  const machineLabelId = useId();
  const machines = useLodyQuery(workspace, lodyQueries.machines);
  const installed = useLodyQuery(workspace, lodyQueries.plugins);
  const roles = useLodyQuery(workspace, lodyQueries.agentRoles);
  const projects = useLodyQuery(workspace, lodyQueries.projects);

  const rows = machines.status === 'ready' ? machines.data.items : [];
  const { installed: installedMachines, enabled: enabledMachines } = useMemo(
    () =>
      installed.status === 'ready'
        ? triageMachineInstallations(installed.data.items)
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
        <Alert.Description>{copy.status.noMachine}</Alert.Description>
      </Alert.Root>
    );
  }

  const machineItems = rows.map((row) => ({
    value: row.machine.machineId,
    label:
      row.presence === 'online' ? row.name : copy.status.machineOfflineLabel(row.name),
  }));

  return (
    <div {...stylex.props(styles.root)}>
      {rows.length > 1 ? (
        <CompactSection boxed>
          <CompactRow label={copy.settings.machine} labelId={machineLabelId}>
            <div {...stylex.props(styles.field)}>
              <Select.Root
                items={machineItems}
                value={targetRow.machine.machineId}
                onValueChange={(next) => {
                  if (next) setChosenMachine(next);
                }}
              >
                <Select.Trigger
                  aria-label={copy.settings.machine}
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
            </div>
          </CompactRow>
        </CompactSection>
      ) : null}

      {targetRow.presence !== 'online' ? (
        <Alert.Root tone="warning">
          <Alert.Description>{copy.status.machineOffline(targetRow.name)}</Alert.Description>
        </Alert.Root>
      ) : (
        <MachineTriageSettingsForm
          machine={targetRow.machine}
          roles={roles.status === 'ready' ? roles.data.items : []}
          projects={projects.status === 'ready' ? projects.data.items : []}
          copy={copy}
        />
      )}
    </div>
  );
}
