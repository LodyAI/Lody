import {
  Fragment,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentType,
  type FormEvent,
  type ReactNode,
} from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Plus } from 'lucide-react';
import {
  AGENT_ROLE_ALIAS_MAX_LENGTH,
  AGENT_ROLE_DESCRIPTION_MAX_LENGTH,
  AGENT_ROLE_NAME_MAX_LENGTH,
  getAgentRoleTargetMentionSlug,
  DEFAULT_AGENT_ROLE_EMOJI,
  type AgentConfigId,
  type MachineId,
} from '@lody/shared';
import type { AcpSelectorOptions } from '@/components/shared/acp-selector-options';
import {
  createAgentRoleTargetFormValue,
  getAgentRoleFormTarget,
  putAgentRoleFormTarget,
  removeAgentRoleFormTarget,
  selectAuthorableAgentRoleConfigOptions,
  type AgentRoleFormError,
  type AgentRoleFormValue,
  type AgentRoleRunConfigIssue,
  type AgentRoleTargetFormValue,
} from '@/lib/agent-role-form';
import { withClassName } from '@/lib/stylex';
import { filterTextareaInsertions } from '@/lib/textarea-input';
import { Button } from '@lody/ui/button';
import { Dialog } from '@lody/ui/dialog';
import { Input } from '@lody/ui/input';
import { Menu } from '@lody/ui/menu';
import { Field as UiField } from '@lody/ui/field';
import { Select } from '@lody/ui/select';
import { SearchableSelect } from '@/components/shared/searchable-select';
import { Switch } from '@lody/ui/switch';
import { Textarea } from '@lody/ui/textarea';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, ease, space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { EmojiField } from './emoji-field';
import { Field, FieldError, FormMessage, settingsFieldStack } from './form-primitives';
import { SettingsInfo } from './settings-info';
import { settingsRecordsCard } from './compact-layout';
import { settingsCatalog as catalog, settingsSurface as surface } from './surface';

const styles = stylex.create({
  /** A target's header: which machine, what runs there, and how to `@` it. */
  targetHead: { width: '100%', gap: space[2] },
  targetMachine: {
    flexShrink: 0,
    maxWidth: '40%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.footnoteSize,
    color: colors.label,
  },
  targetAgent: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
  targetAgentMissing: { color: colors.warning },
  /** The token typed in the composer, set as code so it reads as something to type. */
  mention: {
    flexShrink: 0,
    maxWidth: '55%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    paddingInline: space[1.5],
    height: '20px',
    lineHeight: '20px',
    borderRadius: '4px',
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 5%)`,
    fontFamily: 'var(--font-mono, ui-monospace, monospace)',
    fontSize: uiText.captionSize,
    color: colors.secondaryLabel,
  },
  mentionOffline: { color: colors.tertiaryLabel },
  chevron: {
    flexShrink: 0,
    width: '14px',
    height: '14px',
    color: colors.tertiaryLabel,
    transitionProperty: 'transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  chevronOpen: { transform: 'rotate(180deg)' },
  /** An open row is one tint deeper; it needs no edge of its own. */
  targetOpen: { backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3%)` },
  /**
   * The open target's own settings: label on the left, control on the right,
   * so a machine's half-dozen answers read as one compact block under its name.
   */
  targetBody: {
    display: 'grid',
    gridTemplateColumns: '112px minmax(0, 1fr)',
    alignItems: 'center',
    columnGap: space[3],
    rowGap: space[2],
    minWidth: 0,
    paddingInlineStart: space[4],
    paddingInlineEnd: space[4],
    paddingTop: space[1],
    paddingBottom: space[3],
  },
  /** A block that spans both columns: messages, memory, the remove action. */
  span: { gridColumn: '1 / -1', minWidth: 0 },
  propLabel: {
    display: 'flex',
    alignItems: 'center',
    alignSelf: 'start',
    minHeight: '32px',
    gap: space[1],
    minWidth: 0,
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
  headAction: { display: 'flex' },
  propSwitch: { display: 'flex', justifyContent: 'flex-end' },
  sectionHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minHeight: '28px',
  },
  /** Set like every field label in the form, so "Runs on" reads as one of them. */
  sectionTitle: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    fontWeight: 500,
    color: colors.label,
  },
  /** One rhythm for the whole form: a group's parts sit close, groups keep apart. */
  groups: { display: 'flex', flexDirection: 'column', gap: space[6], minWidth: 0 },
  group: { display: 'flex', flexDirection: 'column', gap: space[2], minWidth: 0 },
  machineHint: {
    transitionProperty: 'color',
    transitionDuration: '160ms',
    transitionTimingFunction: 'ease',
  },
  machineHintError: { color: colors.destructive },
  dot: {
    flexShrink: 0,
    width: '6px',
    height: '6px',
    borderRadius: '999px',
    backgroundColor: colors.tertiaryLabel,
  },
  dotOnline: { backgroundColor: colors.success },
  removeTarget: { display: 'flex', justifyContent: 'flex-end' },
  issuesTitle: { display: 'block' },
  issues: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    margin: 0,
    marginTop: space[1],
    paddingInlineStart: space[4],
    listStyleType: 'disc',
  },
});

const limitDescription = (text: string, retained: string) => {
  if (text.length + retained.length <= AGENT_ROLE_DESCRIPTION_MAX_LENGTH) return text;
  let remaining = AGENT_ROLE_DESCRIPTION_MAX_LENGTH - Array.from(retained).length;
  let accepted = '';
  for (const point of text) {
    if (remaining <= 0) break;
    accepted += point;
    remaining -= 1;
  }
  return accepted;
};

const filterDescriptionInput = filterTextareaInsertions(limitDescription);

const commitDescription = (field: HTMLTextAreaElement): string => {
  const { value, selectionEnd } = field;
  const prefix = value.slice(0, selectionEnd);
  const suffix = value.slice(selectionEnd);
  const kept = limitDescription(prefix, suffix);
  if (kept !== prefix) {
    field.value = kept + suffix;
    field.setSelectionRange(kept.length, kept.length);
  }
  return field.value;
};

export type AgentRoleMachineOption = {
  machineId: MachineId;
  label: string;
  online: boolean;
};

export type AgentRoleAgentConfigOption = {
  agentConfigId: AgentConfigId;
  label: string;
  agentLabel?: string;
};

export type AgentRoleFormProps = {
  value: AgentRoleFormValue;
  onChange: (value: AgentRoleFormValue) => void;
  /** Machine tabs, in display order: the Role's own machines first. */
  machines: readonly AgentRoleMachineOption[];
  /** Configs on the active machine only — each target binds one exact pair. */
  agentConfigs: readonly AgentRoleAgentConfigOption[];
  /** Capability-derived controls for the active target, or null when it has no config. */
  selectorOptions: AcpSelectorOptions | null;
  /** Parts of the active target's run config its agent does not support. */
  issues: readonly AgentRoleRunConfigIssue[];
  errors: readonly AgentRoleFormError[];
  /** A write that failed, or one that is saved locally but not yet synced. */
  error?: string;
  isEditing?: boolean;
  onSubmit: () => void;
  onCancel: () => void;
  className?: string;
  xstyle?: stylex.StyleXStyles;
  /** Memory choices for the active machine's target. */
  memoryPicker?: ReactNode;
  /** The agent config name of every target, for the collapsed rows. */
  targetAgentLabels?: Partial<Record<MachineId, string>>;
  /**
   * One "Add machine" menu entry. The owner supplies one that suggests the
   * same agent and settings for that machine; without it a machine is added
   * with nothing selected.
   */
  addMachineItem?: ComponentType<AddMachineItemProps>;
  /** Guarded navigation into Agents settings when the active machine has no configs. */
  onAddAgent?: (machineId: MachineId) => void;
};

export type AddMachineItemProps = {
  machine: AgentRoleMachineOption;
  onAdd: (target: AgentRoleTargetFormValue) => void;
};

/**
 * The Role editor body.
 *
 * Presentational on purpose: the surface that owns the catalog passes machines,
 * configs, and capability-derived selectors in, so this renders the same in
 * Storybook as it does in Settings.
 *
 * Every run-config control is generated from the selected agent's published
 * capabilities. There is no free-text model or reasoning field, and no control
 * appears for an agent whose capabilities are unknown — offering one would let
 * a user author a Role that can only fail at Session creation.
 */
export function AgentRoleForm({
  value,
  onChange,
  machines,
  agentConfigs,
  selectorOptions,
  issues,
  errors,
  error,
  isEditing = false,
  onSubmit,
  onCancel,
  className,
  xstyle,
  memoryPicker,
  targetAgentLabels = {},
  addMachineItem: AddMachineItem = PlainAddMachineItem,
  onAddAgent,
}: AgentRoleFormProps) {
  const { t } = useTranslation();
  const fieldId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const agentConfigTriggerRef = useRef<HTMLButtonElement>(null);
  const addMachineButtonRef = useRef<HTMLButtonElement>(null);
  const aliasRef = useRef<HTMLInputElement>(null);
  const pendingFocusRef = useRef<'agentConfig' | 'alias' | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [nameTouched, setNameTouched] = useState(false);
  const [targetsTouched, setTargetsTouched] = useState(false);
  const [touchedAgentConfigs, setTouchedAgentConfigs] = useState<ReadonlySet<MachineId>>(
    () => new Set()
  );
  const [touchedAliases, setTouchedAliases] = useState<ReadonlySet<MachineId>>(() => new Set());
  const markAgentConfigTouched = (machineId: MachineId) =>
    setTouchedAgentConfigs((previous) =>
      previous.has(machineId) ? previous : new Set([...previous, machineId])
    );
  const markAliasTouched = (machineId: MachineId) =>
    setTouchedAliases((previous) =>
      previous.has(machineId) ? previous : new Set([...previous, machineId])
    );
  const modelSearch = {
    searchPlaceholder: t('chat.runConfig.modelSearchPlaceholder', 'Search models'),
    emptyText: t('chat.runConfig.modelSearchEmpty', 'No models match'),
  };
  const optionSearch = {
    searchPlaceholder: t('settings.agent.dialog.optionSearchPlaceholder', 'Search options'),
    emptyText: t('settings.agent.dialog.optionSearchEmpty', 'No options match'),
  };
  const notSetPlaceholder = t('settings.agentRoles.form.notSet', 'Not set');
  const update = (patch: Partial<AgentRoleFormValue>) => onChange({ ...value, ...patch });
  const target = getAgentRoleFormTarget(value);
  const updateTarget = (patch: Partial<AgentRoleTargetFormValue>) => {
    if (target) onChange(putAgentRoleFormTarget(value, { ...target, ...patch }));
  };
  const multiTarget = value.targets.length > 1;
  const machineOf = (machineId: MachineId): AgentRoleMachineOption =>
    machines.find((machine) => machine.machineId === machineId) ?? {
      machineId,
      label: machineId,
      online: false,
    };
  const activeMachine = value.activeMachineId ? machineOf(value.activeMachineId) : undefined;
  const addable = machines.filter(
    (machine) => !value.targets.some((target) => target.machineId === machine.machineId)
  );
  const mentionOf = (target: AgentRoleTargetFormValue) =>
    getAgentRoleTargetMentionSlug({
      roleName: value.name.trim(),
      alias: target.alias.trim(),
      machineName: machineOf(target.machineId).label,
      multiTarget,
    });

  useEffect(() => {
    const focusTarget = pendingFocusRef.current;
    if (!focusTarget) return;
    pendingFocusRef.current = null;
    if (focusTarget === 'agentConfig') agentConfigTriggerRef.current?.focus();
    else if (focusTarget === 'alias') aliasRef.current?.focus();
  }, [value.activeMachineId]);

  const hasError = (code: AgentRoleFormError) => errors.includes(code);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (errors.length === 0) {
      onSubmit();
      return;
    }
    setSubmitted(true);
    if (hasError('name_required') || hasError('name_taken')) {
      nameRef.current?.focus();
      return;
    }
    if (hasError('machine_required')) {
      addMachineButtonRef.current?.focus();
      return;
    }
    if (hasError('agent_config_required')) {
      const incomplete =
        target && !target.agentConfigId
          ? target
          : value.targets.find((candidate) => !candidate.agentConfigId);
      if (!incomplete) return;
      if (incomplete.machineId !== value.activeMachineId) {
        pendingFocusRef.current = 'agentConfig';
        update({ activeMachineId: incomplete.machineId });
      } else {
        agentConfigTriggerRef.current?.focus();
      }
      return;
    }
    if (hasError('alias_taken')) {
      const offending =
        (target && target.alias.trim().length > 0 ? target : undefined) ??
        value.targets.find((candidate) => candidate.alias.trim().length > 0) ??
        value.targets[0];
      if (!offending) return;
      if (offending.machineId !== value.activeMachineId) {
        pendingFocusRef.current = 'alias';
        update({ activeMachineId: offending.machineId });
      } else {
        aliasRef.current?.focus();
      }
    }
  };

  const configOptionSelectors = selectorOptions
    ? selectAuthorableAgentRoleConfigOptions(selectorOptions.configOptionSelectors)
    : [];
  const capabilitiesUnavailable = selectorOptions?.capabilityAuthority === 'unavailable';
  const showNameRequired = hasError('name_required') && (submitted || nameTouched);
  const showNameTaken =
    hasError('name_taken') && (submitted || nameTouched || value.name.trim().length > 0);
  const showMachineRequired =
    value.targets.length === 0 && machines.length > 0 && (submitted || targetsTouched);
  const showTargetAgentConfigError = (machineId: MachineId) =>
    submitted || touchedAgentConfigs.has(machineId);
  const showOtherMachineIncomplete =
    hasError('agent_config_required') &&
    (!target || Boolean(target.agentConfigId)) &&
    (submitted || targetsTouched);

  /** One answer of the open machine: its name on the left, its control on the right. */
  const prop = (label: string, control: ReactNode, id?: string, info?: ReactNode) => (
    <>
      <span {...stylex.props(styles.propLabel)}>
        {id ? <label htmlFor={id}>{label}</label> : label}
        {info ? <SettingsInfo label={label}>{info}</SettingsInfo> : null}
      </span>
      <div {...stylex.props(settingsFieldStack)}>{control}</div>
    </>
  );

  /** The open machine's own settings: its agent, its `@` name, its run config and memory. */
  const renderTarget = (open: AgentRoleTargetFormValue) => {
    const showOpenAgentConfigError =
      showTargetAgentConfigError(open.machineId) &&
      hasError('agent_config_required') &&
      !open.agentConfigId;
    const showOpenAliasTaken =
      hasError('alias_taken') &&
      (submitted || touchedAliases.has(open.machineId) || open.alias.trim().length > 0);
    const agentConfigErrorId = `${fieldId}-agent-config-error`;
    const aliasErrorId = `${fieldId}-alias-error`;
    return (
      <>
        {prop(
          t('settings.agentRoles.form.agentConfig'),
          <>
            <Select.Root
              items={agentConfigs.map((config) => ({
                value: config.agentConfigId,
                label: config.label,
              }))}
              value={open.agentConfigId ?? null}
              disabled={agentConfigs.length === 0}
              onOpenChange={(isOpen) => {
                if (!isOpen) markAgentConfigTouched(open.machineId);
              }}
              onValueChange={(agentConfigId) => {
                if (agentConfigId == null) return;
                updateTarget({
                  agentConfigId: agentConfigId as AgentConfigId,
                  // Capabilities belong to the config; keeping the old model
                  // would carry a selection the new agent may not publish.
                  modeId: null,
                  modelId: null,
                  configOptionValues: {},
                });
              }}
            >
              <Select.Trigger
                ref={agentConfigTriggerRef}
                aria-label={t('settings.agentRoles.form.agentConfig')}
                aria-invalid={showOpenAgentConfigError || undefined}
                aria-describedby={
                  showOpenAgentConfigError && agentConfigs.length > 0
                    ? agentConfigErrorId
                    : undefined
                }
                onBlur={(event) => {
                  if (event.currentTarget.getAttribute('aria-expanded') !== 'true') {
                    markAgentConfigTouched(open.machineId);
                  }
                }}
              >
                <Select.Value placeholder={t('settings.agentRoles.form.agentConfigPlaceholder')} />
              </Select.Trigger>
              <Select.Content>
                {agentConfigs.map((config) => (
                  <Select.Item key={config.agentConfigId} value={config.agentConfigId}>
                    {config.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
            <FieldError
              id={agentConfigErrorId}
              message={
                showOpenAgentConfigError && agentConfigs.length > 0
                  ? t('settings.agentRoles.errors.agentConfigRequired', 'Select an agent config.')
                  : undefined
              }
            />
          </>
        )}
        {agentConfigs.length === 0 ? (
          <div {...stylex.props(styles.span)}>
            <FormMessage tone="warning">{t('settings.agentRoles.form.noAgentConfigs')}</FormMessage>
            {onAddAgent ? (
              <Button
                type="button"
                variant="secondary"
                size="small"
                onClick={() => onAddAgent(open.machineId)}
              >
                {t('settings.agentRoles.form.addAgentOnMachine', 'Add an agent on {{machine}}', {
                  machine: machineOf(open.machineId).label,
                })}
              </Button>
            ) : null}
          </div>
        ) : null}
        {multiTarget
          ? prop(
              t('settings.agentRoles.form.alias'),
              <>
                <Input
                  ref={aliasRef}
                  id={`${fieldId}-alias`}
                  autoComplete="off"
                  maxLength={AGENT_ROLE_ALIAS_MAX_LENGTH}
                  leading={<span aria-hidden="true">@</span>}
                  placeholder={mentionOf({ ...open, alias: '' })}
                  aria-invalid={showOpenAliasTaken || undefined}
                  aria-describedby={showOpenAliasTaken ? aliasErrorId : undefined}
                  value={open.alias}
                  onBlur={() => markAliasTouched(open.machineId)}
                  onChange={(event) => updateTarget({ alias: event.target.value })}
                />
                <FieldError
                  id={aliasErrorId}
                  message={
                    showOpenAliasTaken ? t('settings.agentRoles.errors.aliasTaken') : undefined
                  }
                />
              </>,
              `${fieldId}-alias`
            )
          : null}
        {open.agentConfigId ? (
          capabilitiesUnavailable || !selectorOptions ? (
            <div {...stylex.props(styles.span)}>
              <FormMessage tone="warning">
                {t('settings.agentRoles.form.capabilitiesUnavailable')}
              </FormMessage>
            </div>
          ) : (
            <>
              {selectorOptions.modelOptions.length > 0
                ? prop(
                    t('settings.agentRoles.form.model'),
                    <SearchableSelect
                      ariaLabel={t('settings.agentRoles.form.model')}
                      value={open.modelId}
                      placeholder={notSetPlaceholder}
                      options={selectorOptions.modelOptions}
                      searchText={(option) => [option.description]}
                      onChange={(modelId) => updateTarget({ modelId })}
                      {...modelSearch}
                    />
                  )
                : null}
              {selectorOptions.modeOptions.length > 0
                ? prop(
                    t('settings.agentRoles.form.mode'),
                    <SearchableSelect
                      ariaLabel={t('settings.agentRoles.form.mode')}
                      value={open.modeId}
                      placeholder={notSetPlaceholder}
                      options={selectorOptions.modeOptions}
                      onChange={(modeId) => updateTarget({ modeId })}
                      {...optionSearch}
                    />
                  )
                : null}
              {configOptionSelectors.map((selector) => {
                const value = open.configOptionValues[selector.configId];
                const onOptionChange = (next: string | boolean) =>
                  updateTarget({
                    configOptionValues: { ...open.configOptionValues, [selector.configId]: next },
                  });
                const id = `${fieldId}-option-${selector.configId}`;
                return (
                  <Fragment key={selector.configId}>
                    {prop(
                      selector.label,
                      selector.type === 'boolean' ? (
                        <div {...stylex.props(styles.propSwitch)}>
                          <Switch
                            id={id}
                            checked={value === true}
                            onCheckedChange={(checked) => onOptionChange(checked)}
                          />
                        </div>
                      ) : (
                        <SearchableSelect
                          ariaLabel={selector.label}
                          value={typeof value === 'string' ? value : null}
                          placeholder={notSetPlaceholder}
                          options={selector.options}
                          onChange={(next) => {
                            if (next !== null) onOptionChange(next);
                          }}
                          {...optionSearch}
                        />
                      ),
                      selector.type === 'boolean' ? id : undefined,
                      selector.description
                    )}
                  </Fragment>
                );
              })}
            </>
          )
        ) : null}
        {issues.length > 0 ? (
          <div {...stylex.props(styles.span)}>
            <FormMessage tone="warning">
              <span {...stylex.props(styles.issuesTitle)}>
                {t('settings.agentRoles.form.incompatibleTitle')}
              </span>
              <ul {...stylex.props(styles.issues)}>
                {issues.map((issue, index) => (
                  <li key={`${issue.kind}-${index}`}>
                    <RunConfigIssueText issue={issue} />
                  </li>
                ))}
              </ul>
            </FormMessage>
          </div>
        ) : null}
        {memoryPicker ? (
          <div {...stylex.props(styles.span, styles.group)}>
            <span {...stylex.props(styles.propLabel)}>{t('settings.agentRoles.form.memory')}</span>
            {memoryPicker}
          </div>
        ) : null}
        <div {...stylex.props(styles.span, styles.removeTarget)}>
          <Button
            type="button"
            size="small"
            variant="ghost"
            tone="destructive"
            onClick={() => {
              setTargetsTouched(true);
              onChange(removeAgentRoleFormTarget(value, open.machineId));
            }}
          >
            {t('settings.agentRoles.form.removeFromMachine', {
              machine: activeMachine?.label ?? '',
            })}
          </Button>
        </div>
      </>
    );
  };

  return (
    <form {...withClassName(stylex.props(catalog.editorForm, xstyle), className)} onSubmit={submit}>
      <div {...withClassName(stylex.props(catalog.editorBody), 'scrollbar-pro')}>
        <div {...stylex.props(styles.groups)}>
          {/* The Role's own label, shown as itself: an emoji and a name need no
              heading to be read. */}
          <div {...stylex.props(settingsFieldStack)}>
            <Input
              ref={nameRef}
              id={`${fieldId}-name`}
              autoComplete="off"
              aria-label={t('settings.agentRoles.form.name')}
              leading={
                <EmojiField
                  value={value.emoji}
                  defaultEmoji={DEFAULT_AGENT_ROLE_EMOJI}
                  onChange={(emoji) => update({ emoji })}
                />
              }
              maxLength={AGENT_ROLE_NAME_MAX_LENGTH}
              placeholder={t('settings.agentRoles.form.name')}
              aria-invalid={showNameRequired || showNameTaken || undefined}
              aria-describedby={
                showNameRequired || showNameTaken ? `${fieldId}-name-error` : undefined
              }
              value={value.name}
              onBlur={() => setNameTouched(true)}
              onChange={(event) => update({ name: event.target.value })}
            />
            <FieldError
              id={`${fieldId}-name-error`}
              message={
                showNameRequired
                  ? t('settings.agentRoles.errors.nameRequired', 'Give this role a name.')
                  : showNameTaken
                    ? t('settings.agentRoles.errors.nameTaken')
                    : undefined
              }
            />
          </div>

          {/* Where the Role runs comes straight after its name. The list IS the
              set of machines the Role runs on, and each row shows the `@` token
              that runs it there — no default, no fallback. Everything inside a
              row is that machine's alone; the fields below are shared. */}
          <section {...stylex.props(styles.group)} aria-labelledby={`${fieldId}-targets`}>
            <div {...stylex.props(styles.sectionHead)}>
              <h3 id={`${fieldId}-targets`} {...stylex.props(styles.sectionTitle)}>
                {t('settings.agentRoles.form.sectionTarget')}
              </h3>
              {addable.length > 0 ? (
                <span {...stylex.props(styles.headAction)}>
                  <Menu.Root>
                    <Menu.Trigger
                      render={
                        <Button
                          ref={addMachineButtonRef}
                          type="button"
                          size="small"
                          variant="ghost"
                        >
                          <Plus aria-hidden="true" {...stylex.props(catalog.icon)} />
                          {t('settings.agentRoles.form.addMachine')}
                        </Button>
                      }
                    />
                    <Menu.Content align="end" width="compact">
                      {addable.map((machine) => (
                        <AddMachineItem
                          key={machine.machineId}
                          machine={machine}
                          onAdd={(added) =>
                            onChange({
                              ...putAgentRoleFormTarget(value, added),
                              activeMachineId: added.machineId,
                            })
                          }
                        />
                      ))}
                    </Menu.Content>
                  </Menu.Root>
                </span>
              ) : null}
            </div>
            {value.targets.length === 0 ? (
              machines.length === 0 ? (
                <FormMessage tone="warning">{t('settings.agentRoles.form.noMachines')}</FormMessage>
              ) : (
                <p
                  role={showMachineRequired ? 'alert' : undefined}
                  {...stylex.props(
                    catalog.meta,
                    styles.machineHint,
                    showMachineRequired && styles.machineHintError
                  )}
                >
                  {showMachineRequired
                    ? t('settings.agentRoles.errors.machineRequired')
                    : t('settings.agentRoles.form.machinePlaceholder', 'Select a machine')}
                </p>
              )
            ) : (
              <div {...stylex.props(settingsFieldStack)}>
                <div {...stylex.props(settingsRecordsCard)}>
                  {value.targets.map((candidate, index) => {
                    const machine = machineOf(candidate.machineId);
                    const open = candidate.machineId === value.activeMachineId && !!target;
                    const agentLabel = targetAgentLabels[candidate.machineId];
                    return (
                      <div
                        key={candidate.machineId}
                        data-machine-id={candidate.machineId}
                        {...stylex.props(
                          surface.line,
                          index > 0 && surface.lineRuled,
                          open && styles.targetOpen
                        )}
                      >
                        <button
                          type="button"
                          aria-expanded={open}
                          onClick={() =>
                            update({ activeMachineId: open ? null : candidate.machineId })
                          }
                          {...stylex.props(
                            catalog.rowMain,
                            surface.pressableLine,
                            styles.targetHead
                          )}
                        >
                          <span
                            aria-hidden="true"
                            {...stylex.props(styles.dot, machine.online && styles.dotOnline)}
                          />
                          <span {...stylex.props(styles.targetMachine)}>{machine.label}</span>
                          <span
                            {...stylex.props(
                              styles.targetAgent,
                              !candidate.agentConfigId &&
                                showTargetAgentConfigError(candidate.machineId) &&
                                styles.targetAgentMissing
                            )}
                          >
                            {candidate.agentConfigId
                              ? (agentLabel ?? '')
                              : t('settings.agentRoles.form.agentConfigPlaceholder')}
                          </span>
                          {value.name.trim() ? (
                            <span
                              {...stylex.props(
                                styles.mention,
                                !machine.online && styles.mentionOffline
                              )}
                            >
                              @{mentionOf(candidate)}
                            </span>
                          ) : null}
                          <ChevronDown
                            aria-hidden="true"
                            {...stylex.props(styles.chevron, open && styles.chevronOpen)}
                          />
                        </button>
                        {open && target ? (
                          <div {...stylex.props(styles.targetBody)}>{renderTarget(target)}</div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
                <FieldError
                  message={
                    showOtherMachineIncomplete ? (
                      <Button
                        type="button"
                        variant="link"
                        size="small"
                        tone="destructive"
                        onClick={() => {
                          const incomplete = value.targets.find(
                            (candidate) => !candidate.agentConfigId
                          );
                          if (incomplete) update({ activeMachineId: incomplete.machineId });
                        }}
                      >
                        {t('settings.agentRoles.errors.otherMachineIncomplete')}
                      </Button>
                    ) : undefined
                  }
                />
              </div>
            )}
          </section>

          <Field
            htmlFor={`${fieldId}-description`}
            label={t('settings.agentRoles.form.description')}
            hint={t('settings.agentRoles.form.descriptionHint')}
          >
            <Textarea
              id={`${fieldId}-description`}
              ref={filterDescriptionInput}
              rows={2}
              resize="none"
              value={value.description}
              onChange={(event) =>
                update({
                  description: (event.nativeEvent as InputEvent).isComposing
                    ? event.target.value
                    : commitDescription(event.target),
                })
              }
              onCompositionEnd={(event) =>
                update({ description: commitDescription(event.currentTarget) })
              }
            />
          </Field>

          <Field
            htmlFor={`${fieldId}-prompt`}
            label={t('settings.agentRoles.form.sectionPrompt')}
            hint={t('settings.agentRoles.form.sectionPromptHint')}
          >
            <Textarea
              id={`${fieldId}-prompt`}
              rows={4}
              resize="none"
              aria-label={t('settings.agentRoles.form.promptPrefix')}
              placeholder={t('settings.agentRoles.form.promptPrefixPlaceholder')}
              value={value.promptPrefix}
              onChange={(event) => update({ promptPrefix: event.target.value })}
            />
          </Field>

          <div {...stylex.props(surface.formBlock, catalog.blockRow)}>
            <div {...stylex.props(catalog.blockText)}>
              <UiField.Label htmlFor={`${fieldId}-share`}>
                {t('settings.agentRoles.form.share')}
              </UiField.Label>
              <p {...stylex.props(catalog.blockHint)}>{t('settings.agentRoles.form.shareHint')}</p>
            </div>
            <Switch
              id={`${fieldId}-share`}
              checked={value.shareWithWorkspace}
              onCheckedChange={(shareWithWorkspace) => update({ shareWithWorkspace })}
            />
          </div>
        </div>
        {error ? <FormMessage tone="error">{error}</FormMessage> : null}
      </div>

      <Dialog.Footer>
        <Button type="button" variant="secondary" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button type="submit">
          {isEditing ? t('common.save') : t('settings.agentRoles.form.create')}
        </Button>
      </Dialog.Footer>
    </form>
  );
}

function RunConfigIssueText({ issue }: { issue: AgentRoleRunConfigIssue }) {
  const { t } = useTranslation();
  const describe = (): string => {
    switch (issue.kind) {
      case 'capabilities_unknown':
        return t('settings.agentRoles.issues.capabilitiesUnknown');
      case 'mode_unsupported':
        return t('settings.agentRoles.issues.modeUnsupported', { value: issue.value });
      case 'model_unsupported':
        return t('settings.agentRoles.issues.modelUnsupported', { value: issue.value });
      case 'option_unsupported':
        return t('settings.agentRoles.issues.optionUnsupported', { option: issue.configId });
      case 'option_value_unsupported':
        return t('settings.agentRoles.issues.optionValueUnsupported', {
          option: issue.configId,
          value: issue.value,
        });
      default: {
        const exhaustive: never = issue;
        return String(exhaustive);
      }
    }
  };
  return <>{describe()}</>;
}

/**
 * A capability selector over the values the agent publishes.
 *
 * There is no "agent default" entry: a Role that stores nothing tells its owner
 * nothing about what will run, so the form seeds the agent's own default and the
 * control always shows a concrete choice.
 */
/** A machine's online state, the same dot in the list and in the add menu. */
export function MachineStatusDot({ online }: { online: boolean }) {
  return <span aria-hidden="true" {...stylex.props(styles.dot, online && styles.dotOnline)} />;
}

/** Adds a machine with nothing selected, for owners without a suggestion. */
function PlainAddMachineItem({ machine, onAdd }: AddMachineItemProps) {
  return (
    <Menu.Item
      icon={<MachineStatusDot online={machine.online} />}
      onClick={() => onAdd(createAgentRoleTargetFormValue(machine.machineId))}
    >
      {machine.label}
    </Menu.Item>
  );
}
