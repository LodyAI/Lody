import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { ChevronRight, Plus, RotateCcw, Trash2 } from 'lucide-react';
import {
  lodyCommands,
  lodyQueries,
  useLody,
  useLodyCommand,
  useLodyQuery,
  useMutation,
  useQuery,
  type AgentRoleSummary,
  type MachineRef,
  type MachineSettingsProps,
  type ProjectSummary,
  type ScheduleSummary,
  type WorkspaceRef,
} from '@lody/plugin-sdk/client';
import { Alert } from '@lody/ui/alert';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Collapsible } from '@lody/ui/collapsible';
import { Input } from '@lody/ui/input';
import { Select } from '@lody/ui/select';
import { Switch } from '@lody/ui/switch';
import { Textarea } from '@lody/ui/textarea';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, ease, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  DEFAULT_TRIAGE_SETTINGS,
  FEEDBACK_TRIAGE_DESCRIPTORS,
  FEEDBACK_TRIAGE_PLUGIN_ID,
  normalizeTriageSettings,
  triageIntakeNeedsRepo,
  type TriageActionPreset,
  type TriageSettings,
  type TriageSortBy,
} from '@lody/shared/plugins/feedback-triage';
import { userAtom } from '../../../atoms';
import { activeWorkspaceRuntimeAtom } from '../../../atoms/runtime';
import { CompactRow, CompactSection } from '../../../components/settings/compact-layout';
import { usePlaintextCopy } from '../../../hooks/use-plaintext-copy';
import { useWorkspaceLocalAccountId } from '../../../lib/e2ee-account';
import { usePluginTargetMachine } from '../plugin-machines';
import { getTriageSortOptions, useFeedbackTriageCopy, type FeedbackTriageCopy } from './copy';
import {
  buildFeedbackTriageRecipeZip,
  matchesFeedbackTriageIntakeSchedule,
} from './workflow-recipe';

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
    flexShrink: 0,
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
});

function formatRoleLabel(role: AgentRoleSummary): string {
  return role.emoji ? `${role.emoji} ${role.name}` : role.name;
}

function formatScheduleRunAt(timestamp: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(timestamp));
  } catch {
    return new Date(timestamp).toISOString();
  }
}

export function makePresetId(label: string, existing: readonly TriageActionPreset[]): string {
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

function OptionSelect<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
  ariaLabelledBy,
  testId,
}: {
  items: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (next: T) => void;
  ariaLabel: string;
  ariaLabelledBy?: string;
  testId?: string;
}) {
  return (
    <Select.Root
      items={items}
      value={value}
      onValueChange={(next) => {
        if (next) onChange(next);
      }}
    >
      <Select.Trigger aria-label={ariaLabel} aria-labelledby={ariaLabelledBy} data-testid={testId}>
        <Select.Value />
      </Select.Trigger>
      <Select.Content>
        {items.map((item) => (
          <Select.Item key={item.value} value={item.value}>
            {item.label}
          </Select.Item>
        ))}
      </Select.Content>
    </Select.Root>
  );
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
                size={14}
                {...stylex.props(styles.presetChevron, open && styles.presetChevronOpen)}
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
              <OptionSelect
                items={roleItems}
                value={preset.roleId ?? UNSET_VALUE}
                ariaLabel={roleAriaLabel}
                onChange={(next) => onChange({ roleId: next === UNSET_VALUE ? undefined : next })}
              />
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

export function MachineTriageSettingsForm({
  workspace,
  machine,
  machineName,
  roles,
  projects,
  copy,
}: {
  workspace?: WorkspaceRef;
  machine: MachineRef;
  machineName: string;
  roles: readonly AgentRoleSummary[];
  projects: readonly ProjectSummary[];
  copy: FeedbackTriageCopy;
}) {
  const { t } = useTranslation();
  const lody = useLody();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentUser = useAtomValue(userAtom);
  const accountId = useWorkspaceLocalAccountId();
  const plaintextCopy = usePlaintextCopy(
    runtime,
    runtime ? `${runtime.workspaceId}:${machine.machineId}` : null
  );
  const resolvedWorkspace = useMemo(
    () => workspace ?? ({ workspaceId: machine.workspaceId } as WorkspaceRef),
    [workspace, machine.workspaceId]
  );
  const settingsQuery = useQuery(machine, FEEDBACK_TRIAGE_DESCRIPTORS.getSettings, {});
  const saveSettings = useMutation(machine, FEEDBACK_TRIAGE_DESCRIPTORS.saveSettings);
  const schedulesQuery = useLodyQuery(machine, lodyQueries.schedules);
  const setScheduleEnabled = useLodyCommand(machine, lodyCommands.scheduleSetEnabled);
  const membersQuery = useLodyQuery(resolvedWorkspace, lodyQueries.members);

  // `draft` stays null while pristine so background refreshes flow straight into the form.
  const [draft, setDraft] = useState<TriageSettings | null>(null);
  // Holds the saved settings until async query invalidation catches up, avoiding a 1-frame flash.
  const [committed, setCommitted] = useState<{
    forServer: TriageSettings;
    value: TriageSettings;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openPresets, setOpenPresets] = useState<ReadonlySet<string>>(() => new Set());
  const [authorDraft, setAuthorDraft] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [scheduleOverrides, setScheduleOverrides] = useState<Readonly<Record<string, boolean>>>(
    {}
  );
  const [pendingScheduleIds, setPendingScheduleIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  const schedulesItems = schedulesQuery.status === 'ready' ? schedulesQuery.data.items : [];
  useEffect(() => {
    if (schedulesQuery.status !== 'ready') return;
    setScheduleOverrides((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [scheduleId, targetEnabled] of Object.entries(prev)) {
        const live = schedulesItems.find((item) => item.scheduleId === scheduleId);
        if (live && live.enabled !== targetEnabled) {
          next[scheduleId] = targetEnabled;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [schedulesItems, schedulesQuery.status]);

  const defaultAuthor = useMemo(() => {
    const currentUserId = accountId ?? currentUser?.id ?? null;
    const memberItems = membersQuery.status === 'ready' ? membersQuery.data.items : [];
    const matchedMember = currentUserId
      ? memberItems.find((item) => item.userId === currentUserId)
      : memberItems.length === 1
        ? memberItems[0]
        : undefined;
    return matchedMember?.displayName?.trim() || currentUser?.name?.trim() || '';
  }, [accountId, currentUser?.id, currentUser?.name, membersQuery]);

  const author = authorDraft ?? defaultAuthor;

  const setPresetOpen = (key: string, open: boolean) => {
    setOpenPresets((prev) => {
      const next = new Set(prev);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const roleItems = useMemo(
    () => [
      { value: UNSET_VALUE, label: copy.settings.defaultAgent },
      ...roles.map((role) => ({ value: role.roleId, label: formatRoleLabel(role) })),
    ],
    [roles, copy.settings.defaultAgent]
  );

  const overrideRoleItems = useMemo(
    () => [
      { value: UNSET_VALUE, label: copy.settings.inheritRole },
      ...roles.map((role) => ({ value: role.roleId, label: formatRoleLabel(role) })),
    ],
    [roles, copy.settings.inheritRole]
  );

  const projectItems = useMemo(
    () => [
      { value: UNSET_VALUE, label: copy.settings.noProject },
      ...projects
        .filter((item) => item.project.machineId === machine.machineId)
        .map((item) => ({ value: item.project.projectId, label: item.name })),
    ],
    [projects, machine.machineId, copy.settings.noProject]
  );

  const sortOptions = useMemo(() => getTriageSortOptions(copy), [copy]);

  if (settingsQuery.status === 'loading') return null;
  if (settingsQuery.status === 'unavailable') {
    return (
      <Alert.Root tone="warning">
        <Alert.Description>
          {t(
            'extensions.feedbackTriage.machineDisabledInSettings',
            'Enable Feedback Triage on {{name}} above to configure dispatch and swipe actions.',
            { name: machineName }
          )}
        </Alert.Description>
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

  const baseline =
    committed?.forServer === settingsQuery.data ? committed.value : settingsQuery.data;
  const current = draft ?? baseline;
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(baseline);

  const matchingSchedules = schedulesItems.filter(
    (item) =>
      (!item.machine || item.machine.machineId === machine.machineId) &&
      matchesFeedbackTriageIntakeSchedule(item, current)
  );
  const selectedProjectRepo = current.targetProjectId
    ? projects.find(
        (item) =>
          item.project.machineId === machine.machineId &&
          item.project.projectId === current.targetProjectId
      )?.repository
    : undefined;
  const exportNeedsRepo = triageIntakeNeedsRepo({
    ...current,
    defaultRepo: current.defaultRepo?.trim() || selectedProjectRepo?.trim() || '',
  });

  const handleToggleSchedule = async (schedule: ScheduleSummary, next: boolean) => {
    setError(null);
    setScheduleOverrides((prev) => ({
      ...prev,
      [schedule.scheduleId]: next,
    }));
    setPendingScheduleIds((prev) => new Set(prev).add(schedule.scheduleId));
    try {
      await setScheduleEnabled.mutate({
        scheduleId: schedule.scheduleId,
        enabled: next,
      });
    } catch (err) {
      setScheduleOverrides((prev) => {
        const { [schedule.scheduleId]: _removed, ...rest } = prev;
        return rest;
      });
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPendingScheduleIds((prev) => {
        const nextSet = new Set(prev);
        nextSet.delete(schedule.scheduleId);
        return nextSet;
      });
    }
  };

  const handleExportRecipe = async () => {
    setError(null);
    const trimmedAuthor = author.trim();
    if (!trimmedAuthor || exportNeedsRepo || exporting) return;
    setExporting(true);
    try {
      await plaintextCopy.run(async (assertCurrent, admitOutput) => {
        assertCurrent();
        const { zipBytes } = buildFeedbackTriageRecipeZip({
          author: trimmedAuthor,
          settings: current,
          projectRepo: selectedProjectRepo,
        });
        assertCurrent();
        await admitOutput();
        const url = URL.createObjectURL(
          new Blob([new Uint8Array(zipBytes)], { type: 'application/zip' })
        );
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'feedback-triage-workflow.zip';
        anchor.click();
        URL.revokeObjectURL(url);
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  };

  const updateDraft = (fn: (prev: TriageSettings) => TriageSettings) => {
    setDraft((prev) => fn(prev ?? baseline));
  };

  const updateRightPreset = (index: number, patch: Partial<TriageActionPreset>) => {
    updateDraft((prev) => ({
      ...prev,
      rightActions: prev.rightActions.map((item, idx) =>
        idx === index ? { ...item, ...patch } : item
      ),
    }));
  };

  const addRightPreset = () => {
    const label = copy.settings.newActionLabel;
    const id = makePresetId(label, current.rightActions);
    updateDraft((prev) => ({
      ...prev,
      rightActions: [
        ...prev.rightActions,
        { id, label, promptTemplate: 'Follow up on this item:\n\n{{card}}' },
      ],
    }));
    setPresetOpen(`right:${id}`, true);
  };

  const removeRightPreset = (index: number) => {
    updateDraft((prev) => {
      if (prev.rightActions.length <= 1) return prev;
      const removed = prev.rightActions[index];
      const nextActions = prev.rightActions.filter((_, idx) => idx !== index);
      const nextDefault =
        removed && removed.id === prev.defaultRightActionId
          ? nextActions[0]!.id
          : prev.defaultRightActionId;
      return { ...prev, rightActions: nextActions, defaultRightActionId: nextDefault };
    });
  };

  const handleSave = async () => {
    setError(null);
    if (!current.leftAction.label.trim() || !current.leftAction.promptTemplate.trim()) {
      setError(copy.settings.validationLeft);
      setPresetOpen('left', true);
      return;
    }
    const incomplete = current.rightActions.find(
      (action) => !action.label.trim() || !action.promptTemplate.trim()
    );
    if (incomplete) {
      setError(copy.settings.validationRight);
      setPresetOpen(`right:${incomplete.id}`, true);
      return;
    }
    const payload = normalizeTriageSettings({
      ...current,
      customReplyTemplate:
        current.customReplyTemplate.trim() || DEFAULT_TRIAGE_SETTINGS.customReplyTemplate,
      intakePromptTemplate:
        current.intakePromptTemplate.trim() || DEFAULT_TRIAGE_SETTINGS.intakePromptTemplate,
    });
    try {
      const saved = await saveSettings.mutate(payload);
      setCommitted({ forServer: settingsQuery.data, value: saved });
      setDraft(null);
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
            <OptionSelect
              items={roleItems}
              value={current.defaultRoleId ?? UNSET_VALUE}
              ariaLabel={copy.settings.defaultRole}
              onChange={(next) =>
                updateDraft((prev) => ({
                  ...prev,
                  defaultRoleId: next === UNSET_VALUE ? undefined : next,
                }))
              }
            />
          </div>
        </CompactRow>

        <CompactRow label={copy.settings.targetProject}>
          <div {...stylex.props(styles.field)}>
            <OptionSelect
              items={projectItems}
              value={current.targetProjectId ?? UNSET_VALUE}
              ariaLabel={copy.settings.targetProject}
              onChange={(next) =>
                updateDraft((prev) => ({
                  ...prev,
                  targetProjectId: next === UNSET_VALUE ? undefined : next,
                }))
              }
            />
          </div>
        </CompactRow>

        <CompactRow label={copy.settings.defaultRepo}>
          <div {...stylex.props(styles.field)}>
            <Input
              aria-label={copy.settings.defaultRepo}
              value={current.defaultRepo ?? ''}
              placeholder="owner/repo"
              onChange={(event) => {
                const value = event.currentTarget.value;
                updateDraft((prev) => ({ ...prev, defaultRepo: value || undefined }));
              }}
            />
          </div>
        </CompactRow>

        <CompactRow label={copy.settings.defaultSortBy}>
          <div {...stylex.props(styles.field)}>
            <OptionSelect<TriageSortBy>
              items={sortOptions}
              value={current.defaultSortBy}
              ariaLabel={copy.settings.defaultSortBy}
              testId="triage-default-sort-select"
              onChange={(next) => updateDraft((prev) => ({ ...prev, defaultSortBy: next }))}
            />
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
            updateDraft((prev) => ({ ...prev, leftAction: { ...prev.leftAction, ...patch } }))
          }
          copy={copy}
        />
      </CompactSection>

      <CompactSection
        boxed
        title={copy.settings.rightSection}
        actions={
          <Button icon={false} size="small" variant="ghost" onClick={addRightPreset}>
            <Plus size={14} />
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
                onClick={() =>
                  updateDraft((prev) => ({ ...prev, defaultRightActionId: preset.id }))
                }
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
                <Trash2 size={14} />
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
              onChange={(event) => {
                const value = event.currentTarget.value;
                updateDraft((prev) => ({ ...prev, customReplyTemplate: value }));
              }}
            />
          </label>
        </div>
      </CompactSection>

      <CompactSection boxed title={copy.settings.intakeSection}>
        <CompactRow label={copy.settings.intakeRole}>
          <div {...stylex.props(styles.field)}>
            <OptionSelect
              items={overrideRoleItems}
              value={current.intakeRoleId ?? UNSET_VALUE}
              ariaLabel={copy.settings.intakeRole}
              onChange={(next) =>
                updateDraft((prev) => ({
                  ...prev,
                  intakeRoleId: next === UNSET_VALUE ? undefined : next,
                }))
              }
            />
          </div>
        </CompactRow>
        <div {...stylex.props(styles.textareaBlock)}>
          <label {...stylex.props(styles.fieldStack)}>
            <span {...stylex.props(styles.fieldLabel)}>{copy.settings.intakePrompt}</span>
            <Textarea
              rows={4}
              value={current.intakePromptTemplate}
              onChange={(event) => {
                const value = event.currentTarget.value;
                updateDraft((prev) => ({ ...prev, intakePromptTemplate: value }));
              }}
            />
          </label>
        </div>
      </CompactSection>

      <CompactSection boxed title={copy.settings.scheduledIntakeSection}>
        {matchingSchedules.map((schedule) => {
          const enabled = scheduleOverrides[schedule.scheduleId] ?? schedule.enabled;
          const helper = !enabled
            ? copy.settings.schedulePaused
            : typeof schedule.nextRunAt === 'number'
              ? copy.settings.scheduleNextRun(
                  formatScheduleRunAt(schedule.nextRunAt, copy.locale)
                )
              : undefined;
          return (
            <CompactRow key={schedule.scheduleId} label={schedule.title} helper={helper}>
              <Switch
                aria-label={schedule.title}
                checked={enabled}
                disabled={pendingScheduleIds.has(schedule.scheduleId)}
                onCheckedChange={(next) => void handleToggleSchedule(schedule, next)}
              />
            </CompactRow>
          );
        })}

        <CompactRow label={copy.settings.exportAuthorLabel}>
          <div {...stylex.props(styles.field)}>
            <Input
              aria-label={copy.settings.exportAuthorLabel}
              placeholder={copy.settings.exportAuthorPlaceholder}
              value={author}
              onChange={(event) => setAuthorDraft(event.currentTarget.value)}
            />
          </div>
        </CompactRow>

        <CompactRow
          label={copy.settings.exportWorkflowRow}
          helper={exportNeedsRepo ? copy.status.intakeNeedsRepo : undefined}
        >
          <Button
            size="small"
            variant="secondary"
            disabled={exporting || exportNeedsRepo || !author.trim()}
            onClick={() => void handleExportRecipe()}
          >
            {copy.settings.exportWorkflowButton}
          </Button>
        </CompactRow>
      </CompactSection>

      <div {...stylex.props(styles.footerRow)}>
        <Button
          size="small"
          variant="ghost"
          disabled={saveSettings.pending}
          onClick={() => setDraft(DEFAULT_TRIAGE_SETTINGS)}
        >
          <RotateCcw size={14} />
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
                setDraft(null);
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
  const copy = useFeedbackTriageCopy();
  const machineLabelId = useId();
  const [chosenMachine, setChosenMachine] = useState<string | null>(null);
  const { loading, rows, targetRow } = usePluginTargetMachine(
    workspace,
    FEEDBACK_TRIAGE_PLUGIN_ID,
    chosenMachine
  );
  const roles = useLodyQuery(workspace, lodyQueries.agentRoles);
  const projects = useLodyQuery(workspace, lodyQueries.projects);

  if (loading) return null;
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
              <OptionSelect
                items={machineItems}
                value={targetRow.machine.machineId}
                ariaLabel={copy.settings.machine}
                ariaLabelledBy={machineLabelId}
                onChange={setChosenMachine}
              />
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
          key={targetRow.machine.machineId}
          workspace={workspace}
          machine={targetRow.machine}
          machineName={targetRow.name}
          roles={roles.status === 'ready' ? roles.data.items : []}
          projects={projects.status === 'ready' ? projects.data.items : []}
          copy={copy}
        />
      )}
    </div>
  );
}
