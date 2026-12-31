import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { ChevronRight, Plus, RotateCcw, Trash2 } from 'lucide-react';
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
import { Collapsible } from '@lody/ui/collapsible';
import { Input } from '@lody/ui/input';
import { Select } from '@lody/ui/select';
import { Textarea } from '@lody/ui/textarea';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, ease, space, text } from '@lody/ui/tokens/scales.stylex';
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
  presetHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minHeight: '44px',
    paddingInlineEnd: space[3],
  },
  presetTrigger: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flex: '1 1 0%',
    minWidth: 0,
    alignSelf: 'stretch',
    paddingBlock: 0,
    paddingInlineStart: space[4],
    paddingInlineEnd: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    textAlign: 'start',
    cursor: 'pointer',
  },
  presetName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    flexShrink: 0,
    maxWidth: '50%',
  },
  presetHint: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.footnoteSize,
    color: colors.tertiaryLabel,
  },
  presetChevron: {
    color: colors.tertiaryLabel,
    transitionProperty: 'transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  presetChevronOpen: { transform: 'rotate(90deg)' },
  presetFields: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingInline: space[4],
    paddingTop: space[1],
    paddingBottom: space[4],
  },
  presetInputsRow: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
    gap: space[2],
    width: '100%',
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
    flexShrink: 0,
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

/** One swipe action: a line that names it, opening onto what it sends. */
function ActionPresetRow({
  preset,
  roleItems,
  roleAriaLabel,
  open,
  onOpenChange,
  onChange,
  copy,
  children,
}: {
  preset: TriageActionPreset;
  roleItems: ReadonlyArray<{ value: string; label: string }>;
  roleAriaLabel: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (patch: Partial<TriageActionPreset>) => void;
  copy: FeedbackTriageCopy;
  /** Controls that belong to the line itself, such as removing it. */
  children?: ReactNode;
}) {
  return (
    <Collapsible.Root open={open} onOpenChange={onOpenChange}>
      <div {...stylex.props(styles.presetHeader)}>
        <Collapsible.Trigger
          render={(props) => (
            <button {...props} type="button" {...stylex.props(styles.presetTrigger)}>
              <ChevronRight
                aria-hidden="true"
                {...stylex.props(
                  styles.icon14,
                  styles.presetChevron,
                  open && styles.presetChevronOpen
                )}
              />
              <span {...stylex.props(styles.presetName)}>{preset.label}</span>
              {open ? null : (
                <span {...stylex.props(styles.presetHint)}>
                  {preset.promptTemplate.split('\n')[0]}
                </span>
              )}
            </button>
          )}
        />
        {children}
      </div>
      <Collapsible.Panel>
        <div {...stylex.props(styles.presetFields)}>
          <div {...stylex.props(styles.presetInputsRow)}>
            <label {...stylex.props(styles.fieldStack)}>
              <span {...stylex.props(styles.fieldLabel)}>{copy.settings.buttonLabel}</span>
              <Input
                value={preset.label}
                onChange={(event) => onChange({ label: event.currentTarget.value })}
              />
            </label>
            <div {...stylex.props(styles.fieldStack)}>
              <span {...stylex.props(styles.fieldLabel)}>{copy.settings.roleOverride}</span>
              <Select.Root
                items={roleItems}
                value={preset.roleId ?? UNSET_VALUE}
                onValueChange={(next) =>
                  onChange({ roleId: next && next !== UNSET_VALUE ? next : undefined })
                }
              >
                <Select.Trigger aria-label={roleAriaLabel}>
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
          </div>
          <label {...stylex.props(styles.fieldStack)}>
            <span {...stylex.props(styles.fieldLabel)}>{copy.settings.promptTemplate}</span>
            <Textarea
              rows={5}
              value={preset.promptTemplate}
              onChange={(event) => onChange({ promptTemplate: event.currentTarget.value })}
            />
          </label>
        </div>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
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
  const [openPresets, setOpenPresets] = useState<ReadonlySet<string>>(() => new Set());
  const setPresetOpen = (key: string, open: boolean) => {
    setOpenPresets((prev) => {
      const next = new Set(prev);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  };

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
    const label = copy.settings.newActionLabel;
    const id = makePresetId(label, current.rightActions);
    setDraft({
      ...current,
      rightActions: [
        ...current.rightActions,
        { id, label, promptTemplate: 'Follow up on this item:\n\n{{card}}' },
      ],
    });
    setPresetOpen(`right:${id}`, true);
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
      setPresetOpen('left', true);
      return;
    }
    const incomplete = cleanedRight.find((action) => !action.label || !action.promptTemplate);
    if (incomplete) {
      setError(copy.settings.validationRight);
      setPresetOpen(`right:${incomplete.id}`, true);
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
              onChange={(event) => setDraft({ ...current, defaultRepo: event.currentTarget.value })}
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
        <ActionPresetRow
          preset={current.leftAction}
          roleItems={overrideRoleItems}
          roleAriaLabel={copy.settings.leftRoleOverride}
          open={openPresets.has('left')}
          onOpenChange={(open) => setPresetOpen('left', open)}
          onChange={(patch) =>
            setDraft({ ...current, leftAction: { ...current.leftAction, ...patch } })
          }
          copy={copy}
        />
      </CompactSection>

      <CompactSection
        boxed
        title={copy.settings.rightSection}
        actions={
          <Button icon={false} size="small" variant="ghost" onClick={addRightPreset}>
            <Plus {...stylex.props(styles.icon14)} />
            {copy.settings.addAction}
          </Button>
        }
      >
        {current.rightActions.map((preset, index) => (
          <ActionPresetRow
            key={preset.id}
            preset={preset}
            roleItems={overrideRoleItems}
            roleAriaLabel={`${preset.label} role`}
            open={openPresets.has(`right:${preset.id}`)}
            onOpenChange={(open) => setPresetOpen(`right:${preset.id}`, open)}
            onChange={(patch) => updateRightPreset(index, patch)}
            copy={copy}
          >
            {preset.id === current.defaultRightActionId ? (
              <Badge>{copy.settings.defaultRight}</Badge>
            ) : (
              <Button
                size="mini"
                variant="ghost"
                onClick={() => setDraft({ ...current, defaultRightActionId: preset.id })}
              >
                {copy.settings.setDefault}
              </Button>
            )}
            {current.rightActions.length > 1 ? (
              <Button
                icon
                size="mini"
                variant="ghost"
                aria-label={`${copy.actions.delete} ${preset.label}`}
                onClick={() => removeRightPreset(index)}
              >
                <Trash2 {...stylex.props(styles.icon14)} />
              </Button>
            ) : null}
          </ActionPresetRow>
        ))}
      </CompactSection>

      <CompactSection boxed title={copy.settings.replySection}>
        <div {...stylex.props(styles.textareaBlock)}>
          <label {...stylex.props(styles.fieldStack)}>
            <span {...stylex.props(styles.fieldLabel)}>{copy.settings.replyTemplateLabel}</span>
            <Textarea
              rows={5}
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

export function FeedbackTriageSettingsPage({ workspace }: Omit<MachineSettingsProps, 'machine'>) {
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
    label: row.presence === 'online' ? row.name : copy.status.machineOfflineLabel(row.name),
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
                <Select.Trigger aria-label={copy.settings.machine} aria-labelledby={machineLabelId}>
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
