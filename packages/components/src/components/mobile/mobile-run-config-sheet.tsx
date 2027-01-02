import { useFoldAwareSheetHeight } from './use-vertical-division';
import { useMemo, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useAtomValue } from 'jotai';
import { ListChecks, Plus, ShieldAlert, Sparkles, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { getAllAgentConfigAtom } from '@/atoms';
import { AgentIcon } from '@/components/icons/agent-icon';
import { getModeIcon as getPermissionModeIcon } from '@/components/chat/chat-landing-selectors';
import { composerSurface } from '@/components/shared/composer-surface';
import { RefreshGlyph } from '@/components/shared/refresh-glyph';
import { formatModelOptionsProgressText } from '@/components/settings/model-options-progress';
import { useAgentConfigRefresh } from '@/hooks/use-agent-config-refresh';
import {
  resolveConfigOptionValue,
  resolveOnOffConfigOptionEnabled,
  resolvePlanModeSelectorEnabled,
  toggleOnOffConfigOptionValue,
  togglePlanModeSelectorValue,
  type AcpConfigOptionSelector,
  type AcpConfigOptionValue,
  type AcpSelectConfigOptionSelector,
} from '@/components/shared/acp-selector-options';
import type { AcpSessionSelectOption } from '@/components/shared/acp-session-select';
import type { AgentSelection } from '@/components/shared/agent-selector';
import { resolveRunConfigAgentLock, type AgentLockMode } from '@/lib/session-agent-switch';
import { orderAcpConfigOptionSelectors } from '@/lib/acp-selector-order';
import { permissionModeControlLabel, resolvePermissionModeFace } from '@/lib/permission-mode-face';
import {
  AGENT_ROLE_UNAVAILABLE_REASON_KEYS,
  type ComposerAgentRoleItem,
} from '@/lib/composer-agent-roles';
import { inferSelectorVendor } from '@/components/harness/model-vendor';
import { shouldOfferOptionSearch } from '@/lib/fuzzy-option-filter';
import { useKeyboardAwareSheet } from '@/hooks/use-keyboard-aware-scroll-into-view';
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from '@/ui/drawer';
import { Switch } from '@lody/ui/switch';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  classifyPermissionModeFace,
  getAgentRoleEmoji,
  type AgentRoleId,
  type MachineId,
} from '@lody/shared';
import {
  MobileInlinePicker,
  MobileInlinePickerCoordinator,
  MobileInlinePickerRowSlot,
  type MobileInlinePickerOption,
} from './mobile-inline-picker';

const styles = stylex.create({
  /** The Agent value's trailing read-out while the selected Provider refreshes. */
  refreshStatus: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1],
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  sheet: { height: 'auto' },
  header: { paddingInline: space[4], paddingTop: space[2], paddingBottom: space[1] },
  title: {
    margin: 0,
    userSelect: 'none',
    textAlign: 'center',
    color: colors.label,
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    letterSpacing: text.controlTracking,
  },
  scroll: {
    flexGrow: 1,
    minHeight: 0,
    overflowY: 'auto',
    paddingInline: space[4],
    paddingTop: space[2],
  },
  rows: { display: 'flex', flexDirection: 'column', gap: space[1] },
  /** Said to a screen reader and to nobody else. */
  srOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    margin: '-1px',
    padding: 0,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },
  /**
   * One labelled setting: the card rung, so the sheet's rows lift off the modal
   * the way a settings card does. Picker rows drop their inline expansion
   * directly below the card.
   */
  pickerTrigger: { minHeight: '40px' },
  row: {
    minHeight: '48px',
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    minWidth: 0,
    paddingInline: space[3],
    paddingBlock: space[2],
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    borderRadius: radius.large,
    cornerShape: corner.shape,
  },
  /** A fixed label column, sentence case: about the value, so secondary. */
  label: {
    flexShrink: 0,
    alignSelf: 'center',
    width: '5rem',
    overflowWrap: 'anywhere',
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
  },
  control: { flexGrow: 1, minWidth: 0 },
  toggleControl: {
    display: 'flex',
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'space-between',
    minWidth: 0,
  },
  toggleMark: { display: 'flex', alignItems: 'center', color: colors.secondaryLabel },
  toggleMarkOn: { color: colors.label },
  emoji: { flexShrink: 0, fontSize: text.headlineSize, lineHeight: 1 },
  /** The mark a picker's value carries: an icon at rest, so a little quieter. */
  valueMark: { opacity: 0.8 },
});

/**
 * Expanded "run config" bottom sheet for the mobile composer. Opened by
 * `MobileRunConfigButton`, it consolidates the run knobs that used to be
 * split across the composer footer + below rows into one vertical form:
 *
 *   Agent · Model · Interaction · Reasoning · Permission · Plan · Fast
 *
 * Shared by the in-session composer and the mobile new-chat sheet so both
 * surfaces pick models the same way. Rows derive options from the same
 * `orderAcpConfigOptionSelectors` buckets + mode/model fallbacks the button
 * face uses, so values stay in lock-step with the collapsed control.
 *
 * - Agent: read-only when `agentLockMode` is `'locked'`; a picker while `'unlocked'`
 *   or `'switch-only'`. Options are scoped by `allowedMachineIds` when set.
 * - Model / Interaction / Reasoning / Permission: inline pickers (full names
 *   live here — the button face only shows an icon / short label).
 * - Plan / Fast: labelled switch rows.
 */
export type MobileRunConfigSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agentSelection: AgentSelection | null;
  /**
   * Restrict agent options to these machines. Empty array → no agents.
   * Omit to list every cached agent config (rare).
   */
  allowedMachineIds?: MachineId[];
  agentLockMode?: AgentLockMode;
  /**
   * Ends the Agent list with "Refresh <Provider>", which reads the selected
   * Provider's models and modes again on its machine (new conversations).
   */
  offerAgentRefresh?: boolean;
  onAgentConfigChange?: (selection: AgentSelection) => void;
  modelOptions: ReadonlyArray<AcpSessionSelectOption>;
  selectedModelId: string | null;
  onModelChange: (value: string) => void;
  modeOptions: ReadonlyArray<AcpSessionSelectOption>;
  selectedModeId: string | null;
  onModeChange: (value: string) => void;
  configOptionSelectors?: AcpConfigOptionSelector[];
  configOptionValues?: Record<string, AcpConfigOptionValue>;
  onConfigOptionChange?: (configId: string, value: AcpConfigOptionValue) => void;
  /**
   * Agent Roles for the machine this chat starts on, as the row above Agent.
   *
   * Omit to leave the row out: a surface where the agent cannot change has
   * nothing a Role could apply. Mobile deliberately has no detail pane and no
   * create action — this is the picker, and a Role's full binding is read on
   * desktop or in Settings.
   */
  agentRoles?: {
    items: ReadonlyArray<ComposerAgentRoleItem>;
    /** The Role the current configuration still IS, not merely the last picked. */
    selectedRoleId: AgentRoleId | null;
    /** `null` clears the Role and leaves the configuration exactly as it stands. */
    onSelect: (roleId: AgentRoleId | null) => void;
    /** Opens the Role editor seeded with what the composer is set to right now. */
    onCreate?: () => void;
  };
};

export function MobileRunConfigSheet({
  open,
  onOpenChange,
  ...contentProps
}: MobileRunConfigSheetProps) {
  const { t } = useTranslation();
  const title = t('chat.runConfig.title', 'Run configuration');

  /* This sheet's rows OPEN pickers with search fields (Model above all, which a
     provider can fill with dozens of entries). Tapping one puts the caret at the
     bottom of the screen, exactly where the soft keyboard lands. */
  const keyboard = useKeyboardAwareSheet();
  const maxHeight = useFoldAwareSheetHeight(85, true);

  return (
    <Drawer open={open} onOpenChange={onOpenChange} repositionInputs={false}>
      <DrawerContent
        style={{
          maxHeight: `min(${maxHeight}, calc(100dvh - var(--native-keyboard-height, 0px)))`,
        }}
        xstyle={[styles.sheet, keyboard.contentXstyle]}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <DrawerTitle {...stylex.props(styles.srOnly)}>{title}</DrawerTitle>
        <DrawerDescription {...stylex.props(styles.srOnly)}>{title}</DrawerDescription>
        <header {...stylex.props(styles.header)}>
          <h2 {...stylex.props(styles.title)}>{title}</h2>
        </header>
        <div ref={keyboard.scrollRef} {...stylex.props(styles.scroll)} style={keyboard.scrollStyle}>
          <MobileInlinePickerCoordinator>
            <MobileRunConfigSheetRows {...contentProps} />
          </MobileInlinePickerCoordinator>
        </div>
      </DrawerContent>
    </Drawer>
  );
}

/* Icon for a permission mode inside the sheet. Warning-tone modes (Full
   access) get the amber `ShieldAlert` used by the button face
   (`PermissionModeFaceIndicator`), so the collapsed button and the expanded
   picker agree; every other mode keeps its neutral per-mode icon. */
function permissionModeIcon(modeId: string | null): ReactNode {
  const face = classifyPermissionModeFace(modeId);
  if (face.kind !== 'hidden' && face.tone === 'warning') {
    return (
      <ShieldAlert
        {...stylex.props(composerSurface.glyph16, composerSurface.faceWarning)}
        strokeWidth={1.5}
        aria-hidden="true"
      />
    );
  }
  return getPermissionModeIcon(modeId);
}

/* The picker carries strings, so "no Role" needs a value of its own. Not the
   empty string: an option with a falsy value is indistinguishable from "nothing
   selected" in the picker's own comparisons. `__create__` is the same trick for
   the one row that is an ACTION rather than a value — the desktop submenu ends
   with the same entry. */
const ROLE_NONE_VALUE = '__none__';
const ROLE_CREATE_VALUE = '__create__';
/** The Agent list's trailing action; never a `configId:machineId` key. */
const AGENT_REFRESH_VALUE = '__refresh__';

type MobileRunConfigSheetRowsProps = Omit<MobileRunConfigSheetProps, 'open' | 'onOpenChange'>;

function MobileRunConfigSheetRows({
  agentSelection,
  allowedMachineIds,
  agentLockMode = 'unlocked',
  offerAgentRefresh = false,
  onAgentConfigChange,
  modelOptions,
  selectedModelId,
  onModelChange,
  modeOptions,
  selectedModeId,
  onModeChange,
  configOptionSelectors = [],
  configOptionValues,
  onConfigOptionChange,
  agentRoles,
}: MobileRunConfigSheetRowsProps) {
  const { t } = useTranslation();
  const executorConfigs = useAtomValue(getAllAgentConfigAtom);

  const {
    modelSelectors,
    interactionModeSelectors,
    thoughtLevelSelectors,
    speedTierSelectors,
    planModeSelectors,
    fastModeSelectors,
    toggleSelectors,
    otherSelectors,
  } = useMemo(() => orderAcpConfigOptionSelectors(configOptionSelectors), [configOptionSelectors]);
  const extraSelectSelectors = useMemo(
    () =>
      otherSelectors.filter(
        (selector): selector is AcpSelectConfigOptionSelector => selector.type === 'select'
      ),
    [otherSelectors]
  );

  /* ── Role (the row above Agent, because a Role ANSWERS every row under it) ──
     `None` leads the list: leaving a Role clears the NAME, not the
     configuration, and that is not the same gesture as picking one. An
     non-available Role stays listed and disabled, carrying its reason/status,
     so a Role that cannot run is visibly broken rather than missing. */
  const roleNoneLabel = t('chat.runConfig.roles.none', 'None');
  const roleOptions = useMemo<MobileInlinePickerOption<string>[]>(() => {
    if (!agentRoles) return [];
    return [
      {
        value: ROLE_NONE_VALUE,
        label: roleNoneLabel,
        searchText: roleNoneLabel,
        // An EMPTY glyph, not a missing one: the picker only renders its
        // fixed-size icon box when an option has an icon, so without this the
        // one row with no emoji would start its label further left than every
        // Role under it.
        icon: <span aria-hidden="true" />,
      },
      ...agentRoles.items.map(({ role, availability }) => {
        // Listed either way, so the reason is what makes a disabled row
        // readable rather than broken-looking.
        const reason =
          availability.kind === 'unavailable'
            ? t(AGENT_ROLE_UNAVAILABLE_REASON_KEYS[availability.reason])
            : availability.kind === 'unknown'
              ? t('settings.agentRoles.status.checking')
              : null;
        return {
          value: role.id as string,
          label: role.name,
          searchText: role.name,
          icon: (
            <span {...stylex.props(styles.emoji)} aria-hidden="true">
              {getAgentRoleEmoji(role)}
            </span>
          ),
          disabled: reason !== null,
          ...(reason ? { description: reason, disabledReason: reason } : {}),
        };
      }),
      ...(agentRoles.onCreate
        ? [
            {
              value: ROLE_CREATE_VALUE,
              label: t('chat.runConfig.roles.create', 'New role'),
              searchText: t('chat.runConfig.roles.create', 'New role'),
              icon: <Plus {...stylex.props(composerSurface.glyph14)} aria-hidden="true" />,
            },
          ]
        : []),
    ];
  }, [agentRoles, roleNoneLabel, t]);
  const selectedRole = agentRoles?.selectedRoleId
    ? agentRoles.items.find((item) => item.role.id === agentRoles.selectedRoleId)?.role
    : undefined;

  /* ── Agent (options scoped by allowedMachineIds when provided) ──
     The list ends with "Refresh <Provider>" for the selected one; picking it
     closes the list and the row's value then shows the read in progress, so
     the Provider can still be changed while a long read runs. */
  const selectedAgentKey =
    agentSelection?.agentId && agentSelection.machineId
      ? `${agentSelection.agentId}:${agentSelection.machineId}`
      : null;
  const selectedAgentConfig = useMemo(
    () =>
      agentSelection
        ? executorConfigs.find(
            (cfg) => cfg.id === agentSelection.agentId && cfg.machineId === agentSelection.machineId
          )
        : null,
    [agentSelection, executorConfigs]
  );
  const agentRefresh = useAgentConfigRefresh(offerAgentRefresh ? selectedAgentConfig : null);
  const agentConfigOptions = useMemo<MobileInlinePickerOption<string>[]>(() => {
    const scoped =
      allowedMachineIds === undefined
        ? executorConfigs
        : executorConfigs.filter((cfg) => allowedMachineIds.includes(cfg.machineId as MachineId));
    return scoped.map((cfg) => ({
      value: `${cfg.id}:${cfg.machineId}`,
      label: cfg.name,
      searchText: cfg.name,
      icon: (
        <AgentIcon
          cliType={cfg.cliType}
          agentType={cfg.agentType}
          brandId={cfg.brandId}
          env={cfg.env}
          className={stylex.props(composerSurface.glyph16).className}
        />
      ),
    }));
  }, [allowedMachineIds, executorConfigs]);
  const agentOptions = useMemo<MobileInlinePickerOption<string>[]>(() => {
    if (!agentRefresh.available || !selectedAgentConfig) return agentConfigOptions;
    const label = agentRefresh.refreshing
      ? t('chat.runConfig.refreshingAgent', 'Refreshing {{name}}…', {
          name: selectedAgentConfig.name,
        })
      : t('chat.runConfig.refreshAgent', 'Refresh {{name}}', { name: selectedAgentConfig.name });
    return [
      ...agentConfigOptions,
      {
        value: AGENT_REFRESH_VALUE,
        label,
        searchText: label,
        icon: <RefreshGlyph spinning={agentRefresh.refreshing} xstyle={composerSurface.glyph14} />,
        disabled: agentRefresh.refreshing,
        ...(agentRefresh.modelProgress
          ? { description: formatModelOptionsProgressText(t, agentRefresh.modelProgress) }
          : {}),
      },
    ];
  }, [
    agentConfigOptions,
    agentRefresh.available,
    agentRefresh.refreshing,
    agentRefresh.modelProgress,
    selectedAgentConfig,
    t,
  ]);
  const { agentLocked: agentRowLocked, presetLocked } = resolveRunConfigAgentLock({
    agentLockMode,
    hasChangeHandler: onAgentConfigChange != null,
    optionCount: agentConfigOptions.length,
  });
  const showAgent = agentConfigOptions.length > 0 || selectedAgentConfig != null;

  /* ── Model (free-text modelOptions first, else the model selector) ── */
  const modelConfigSelector: AcpSelectConfigOptionSelector | undefined = modelSelectors[0];
  const modelPickerOptions = useMemo<MobileInlinePickerOption<string>[]>(() => {
    const source = modelOptions.length > 0 ? modelOptions : (modelConfigSelector?.options ?? []);
    return source.map((opt) => {
      const vendor = inferSelectorVendor(opt.value, opt.label);
      return {
        value: opt.value,
        label: opt.label,
        searchText: [opt.label, vendor, opt.description, opt.value].filter(Boolean).join(' '),
        description: opt.description,
        disabled: opt.disabled,
      };
    });
  }, [modelConfigSelector, modelOptions]);
  const modelValue: string | null =
    modelOptions.length > 0
      ? selectedModelId
      : modelConfigSelector
        ? ((resolveConfigOptionValue(
            modelConfigSelector,
            configOptionValues?.[modelConfigSelector.configId]
          ) as string) ?? null)
        : null;
  const modelLabel = useMemo(
    () => modelPickerOptions.find((opt) => opt.value === modelValue)?.label ?? modelValue,
    [modelPickerOptions, modelValue]
  );

  /* ── Provider-specific interaction mode (for example Grok Agent / Plan / Ask) ── */
  const interactionSelector = interactionModeSelectors[0];
  const interactionValue = interactionSelector
    ? ((resolveConfigOptionValue(
        interactionSelector,
        configOptionValues?.[interactionSelector.configId]
      ) as string) ?? null)
    : null;
  const interactionOptions = useMemo<MobileInlinePickerOption<string>[]>(
    () =>
      (interactionSelector?.options ?? []).map((option) => ({
        value: option.value,
        label: option.label,
        searchText: option.label,
        description: option.description,
        disabled: option.disabled,
      })),
    [interactionSelector]
  );
  const interactionLabel = useMemo(
    () =>
      interactionOptions.find((option) => option.value === interactionValue)?.label ??
      interactionValue,
    [interactionOptions, interactionValue]
  );

  /* ── Reasoning / thought level (first thought-level select selector) ── */
  const thinkingSelector = useMemo(
    () =>
      thoughtLevelSelectors.find((s) => s.type === 'select') as
        | AcpSelectConfigOptionSelector
        | undefined,
    [thoughtLevelSelectors]
  );
  const thinkingValue = thinkingSelector
    ? ((resolveConfigOptionValue(
        thinkingSelector,
        configOptionValues?.[thinkingSelector.configId]
      ) as string) ?? null)
    : null;
  const thinkingOptions = useMemo<MobileInlinePickerOption<string>[]>(
    () =>
      (thinkingSelector?.options ?? []).map((option) => ({
        value: option.value,
        label: option.label,
        searchText: option.label,
        description: option.description,
        disabled: option.disabled,
      })),
    [thinkingSelector]
  );
  const thinkingLabel = useMemo(
    () => thinkingOptions.find((option) => option.value === thinkingValue)?.label ?? thinkingValue,
    [thinkingOptions, thinkingValue]
  );

  /* ── Speed tier (when model supports multiple speed tiers, e.g. Fast + Ultrafast) ── */
  const speedTierSelector = speedTierSelectors[0];
  const speedTierValue = speedTierSelector
    ? ((resolveConfigOptionValue(
        speedTierSelector,
        configOptionValues?.[speedTierSelector.configId]
      ) as string) ?? null)
    : null;
  const speedTierOptions = useMemo<MobileInlinePickerOption<string>[]>(
    () =>
      (speedTierSelector?.options ?? []).map((option) => ({
        value: option.value,
        label: option.label,
        searchText: option.label,
        description: option.description,
        disabled: option.disabled,
      })),
    [speedTierSelector]
  );
  const speedTierLabel = useMemo(
    () =>
      speedTierOptions.find((option) => option.value === speedTierValue)?.label ?? speedTierValue,
    [speedTierOptions, speedTierValue]
  );

  /* ── Permission / mode — resolved by the one shared rule, so the sheet, the
     desktop button, and the Role pane cannot disagree about which knob this
     is or what to call it. ── */
  const permissionFace = useMemo(
    () =>
      resolvePermissionModeFace({
        modeOptions,
        selectedModeId,
        configOptionSelectors,
        configOptionValues,
      }),
    [configOptionSelectors, configOptionValues, modeOptions, selectedModeId]
  );
  const permissionOptions = useMemo<MobileInlinePickerOption<string>[]>(
    () =>
      permissionFace.options.map((opt) => ({
        value: opt.value,
        label: opt.label,
        searchText: opt.label,
        description: opt.description,
        disabled: opt.disabled,
        icon: permissionModeIcon(opt.value),
      })),
    [permissionFace]
  );
  const permissionValue = permissionFace.value;
  const permissionLabel = useMemo(
    () => permissionOptions.find((opt) => opt.value === permissionValue)?.label ?? null,
    [permissionOptions, permissionValue]
  );

  /* ── Plan / Fast toggles ── */
  const planSelector = planModeSelectors[0];
  const planOn = planSelector
    ? resolvePlanModeSelectorEnabled(planSelector, configOptionValues?.[planSelector.configId])
    : false;
  const fastSelector = fastModeSelectors[0];
  const fastOn = fastSelector
    ? resolveOnOffConfigOptionEnabled(fastSelector, configOptionValues?.[fastSelector.configId])
    : false;

  const roleRowLabel = t('chat.runConfig.roles.label', 'Role');
  const agentLabel = t('chat.agentSelector.placeholder', 'Agent');
  const modelRowLabel = t('chat.runConfig.modelLabel', 'Model');
  const modelSearchPlaceholder = t('chat.runConfig.modelSearchPlaceholder', 'Search models');
  const modelSearchEmptyLabel = t('chat.runConfig.modelSearchEmpty', 'No models match');
  const reasoningLabel = t('chat.runConfig.reasoningLabel', 'Reasoning');
  const permissionRowLabel =
    permissionFace.semantics === 'mode' && permissionFace.selectorLabel === 'Mode'
      ? t('chat.runConfig.modeLabel', 'Mode')
      : permissionModeControlLabel(permissionFace, t);
  const planRowLabel = t('chat.mobileNewChat.planModeLabel', 'Plan');
  const fastRowLabel = t('chat.runConfig.fastLabel', 'Fast');

  return (
    <div {...stylex.props(styles.rows)}>
      {/* Rendered whenever the caller offers Roles at all, even with none to
          list: the row then reads `None` and its list is the way to make the
          first one, which is what the desktop row does too. */}
      {agentRoles ? (
        <RunConfigRow label={roleRowLabel}>
          <MobileInlinePicker<string>
            triggerXstyle={styles.pickerTrigger}
            id="run-config-role"
            value={agentRoles.selectedRoleId ?? ROLE_NONE_VALUE}
            onChange={(value) => {
              if (value === ROLE_CREATE_VALUE) {
                agentRoles.onCreate?.();
                return;
              }
              agentRoles.onSelect(value === ROLE_NONE_VALUE ? null : (value as AgentRoleId));
            }}
            options={roleOptions}
            ariaLabel={roleRowLabel}
            searchable={shouldOfferOptionSearch(roleOptions.length)}
            triggerContent={
              <>
                {/* No reserved slot here: the trigger is one value, not a list,
                    so `None` reads better flush against the row than indented
                    past an empty box. The OPTIONS keep the slot, because there
                    the labels are read as a column. */}
                {selectedRole ? (
                  <span {...stylex.props(styles.emoji)} aria-hidden="true">
                    {getAgentRoleEmoji(selectedRole)}
                  </span>
                ) : null}
                <span {...stylex.props(composerSurface.truncate)}>
                  {selectedRole?.name ?? roleNoneLabel}
                </span>
              </>
            }
          />
        </RunConfigRow>
      ) : null}

      {showAgent ? (
        <RunConfigRow label={agentLabel}>
          <MobileInlinePicker<string>
            triggerXstyle={styles.pickerTrigger}
            id="run-config-agent"
            value={selectedAgentKey}
            onChange={(key) => {
              if (key === AGENT_REFRESH_VALUE) {
                void agentRefresh.refresh();
                return;
              }
              if (agentRowLocked) return;
              const [agentId, machineId] = key.split(':');
              if (!agentId || !machineId) return;
              onAgentConfigChange?.({
                agentId: agentId as AgentSelection['agentId'],
                machineId: machineId as MachineId,
              });
            }}
            options={agentOptions}
            ariaLabel={agentLabel}
            searchable={shouldOfferOptionSearch(agentOptions.length)}
            disabled={agentRowLocked}
            triggerContent={
              <>
                {selectedAgentConfig ? (
                  <AgentIcon
                    cliType={selectedAgentConfig.cliType}
                    agentType={selectedAgentConfig.agentType}
                    brandId={selectedAgentConfig.brandId}
                    env={selectedAgentConfig.env}
                    className={stylex.props(composerSurface.glyph16, styles.valueMark).className}
                  />
                ) : null}
                <span {...stylex.props(composerSurface.truncate)}>
                  {selectedAgentConfig?.name ?? agentLabel}
                </span>
                {agentRefresh.refreshing ? (
                  <span
                    role="status"
                    aria-label={
                      agentRefresh.modelProgress
                        ? formatModelOptionsProgressText(t, agentRefresh.modelProgress)
                        : t('chat.runConfig.refreshingAgent', 'Refreshing {{name}}…', {
                            name: selectedAgentConfig?.name ?? agentLabel,
                          })
                    }
                    {...stylex.props(styles.refreshStatus)}
                  >
                    <RefreshGlyph spinning xstyle={composerSurface.glyph14} />
                    {agentRefresh.modelProgress ? (
                      <span aria-hidden="true">
                        {agentRefresh.modelProgress.index}/{agentRefresh.modelProgress.total}
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </>
            }
          />
        </RunConfigRow>
      ) : null}

      {extraSelectSelectors.map((selector) => {
        const selectedValue =
          (resolveConfigOptionValue(selector, configOptionValues?.[selector.configId]) as string) ??
          null;
        const pickerOptions: MobileInlinePickerOption<string>[] = selector.options.map(
          (option) => ({
            value: option.value,
            label: option.label,
            searchText: option.label,
            description: option.description,
            disabled: option.disabled,
          })
        );
        const selectedLabel =
          pickerOptions.find((option) => option.value === selectedValue)?.label ?? selectedValue;
        const locked = selector.configId === 'agent_preset' && presetLocked;
        return (
          <RunConfigRow key={selector.configId} label={selector.label}>
            <MobileInlinePicker<string>
              triggerXstyle={styles.pickerTrigger}
              id={`run-config-option:${selector.configId}`}
              value={selectedValue}
              onChange={(nextValue) =>
                onConfigOptionChange?.(selector.configId, nextValue as AcpConfigOptionValue)
              }
              options={pickerOptions}
              ariaLabel={selector.label}
              searchable={shouldOfferOptionSearch(pickerOptions.length)}
              disabled={locked}
              triggerContent={
                <span {...stylex.props(composerSurface.truncate)}>
                  {selectedLabel ?? selector.label}
                </span>
              }
            />
          </RunConfigRow>
        );
      })}

      {modelPickerOptions.length > 0 ? (
        <RunConfigRow label={modelRowLabel}>
          <MobileInlinePicker<string>
            triggerXstyle={styles.pickerTrigger}
            id="run-config-model"
            value={modelValue}
            onChange={(value) => {
              if (modelOptions.length > 0) {
                onModelChange(value);
              } else if (modelConfigSelector) {
                onConfigOptionChange?.(modelConfigSelector.configId, value as AcpConfigOptionValue);
              }
            }}
            options={modelPickerOptions}
            ariaLabel={modelRowLabel}
            /* A provider can publish dozens of models, so this row is the one
               that most needs typing at — name the search and say when nothing
               matched rather than leaving an unlabelled field and a dash. */
            searchable={shouldOfferOptionSearch(modelPickerOptions.length)}
            searchAnalyticsPicker="model"
            searchPlaceholder={modelSearchPlaceholder}
            emptyText={modelSearchEmptyLabel}
            triggerContent={
              <span {...stylex.props(composerSurface.truncate)}>{modelLabel ?? modelRowLabel}</span>
            }
          />
        </RunConfigRow>
      ) : null}

      {interactionSelector && interactionOptions.length > 0 ? (
        <RunConfigRow label={interactionSelector.label}>
          <MobileInlinePicker<string>
            triggerXstyle={styles.pickerTrigger}
            id="run-config-interaction"
            value={interactionValue}
            onChange={(value) =>
              onConfigOptionChange?.(interactionSelector.configId, value as AcpConfigOptionValue)
            }
            options={interactionOptions}
            ariaLabel={interactionSelector.label}
            triggerContent={
              <span {...stylex.props(composerSurface.truncate)}>
                {interactionLabel ?? interactionSelector.label}
              </span>
            }
          />
        </RunConfigRow>
      ) : null}

      {thinkingSelector && thinkingOptions.length > 0 ? (
        <RunConfigRow label={reasoningLabel}>
          <MobileInlinePicker<string>
            triggerXstyle={styles.pickerTrigger}
            id="run-config-reasoning"
            value={thinkingValue}
            onChange={(value) =>
              onConfigOptionChange?.(thinkingSelector.configId, value as AcpConfigOptionValue)
            }
            options={thinkingOptions}
            ariaLabel={reasoningLabel}
            triggerContent={
              <span {...stylex.props(composerSurface.truncate)}>
                {thinkingLabel ?? reasoningLabel}
              </span>
            }
          />
        </RunConfigRow>
      ) : null}

      {speedTierSelector && speedTierOptions.length > 0 ? (
        <RunConfigRow label={speedTierSelector.label}>
          <MobileInlinePicker<string>
            triggerXstyle={styles.pickerTrigger}
            id="run-config-speed"
            value={speedTierValue}
            onChange={(value) =>
              onConfigOptionChange?.(speedTierSelector.configId, value as AcpConfigOptionValue)
            }
            options={speedTierOptions}
            ariaLabel={speedTierSelector.label}
            triggerContent={
              <span {...stylex.props(composerSurface.truncate)}>
                {speedTierLabel ?? speedTierSelector.label}
              </span>
            }
          />
        </RunConfigRow>
      ) : null}

      {permissionOptions.length > 0 ? (
        <RunConfigRow label={permissionRowLabel}>
          <MobileInlinePicker<string>
            triggerXstyle={styles.pickerTrigger}
            id="run-config-permission"
            value={permissionValue}
            onChange={(value) => {
              const source = permissionFace.source;
              if (source?.kind === 'configOption') {
                onConfigOptionChange?.(source.configId, value as AcpConfigOptionValue);
              } else {
                onModeChange(value);
              }
            }}
            options={permissionOptions}
            ariaLabel={permissionRowLabel}
            triggerContent={
              <>
                <span {...stylex.props(composerSurface.glyph, styles.valueMark)}>
                  {permissionModeIcon(permissionValue ?? null)}
                </span>
                <span {...stylex.props(composerSurface.truncate)}>
                  {permissionLabel ?? permissionRowLabel}
                </span>
              </>
            }
          />
        </RunConfigRow>
      ) : null}

      {planSelector ? (
        <ToggleRow
          icon={
            <ListChecks
              {...stylex.props(composerSurface.glyph16)}
              strokeWidth={1.8}
              aria-hidden="true"
            />
          }
          label={planRowLabel}
          checked={planOn}
          onCheckedChange={() =>
            onConfigOptionChange?.(
              planSelector.configId,
              togglePlanModeSelectorValue(planSelector, configOptionValues?.[planSelector.configId])
            )
          }
        />
      ) : null}

      {fastSelector ? (
        <ToggleRow
          icon={
            <Zap {...stylex.props(composerSurface.glyph16)} strokeWidth={1.8} aria-hidden="true" />
          }
          label={fastRowLabel}
          checked={fastOn}
          onCheckedChange={() =>
            onConfigOptionChange?.(
              fastSelector.configId,
              toggleOnOffConfigOptionValue(
                fastSelector,
                configOptionValues?.[fastSelector.configId]
              )
            )
          }
        />
      ) : null}

      {toggleSelectors.map((selector) => {
        const checked = resolveOnOffConfigOptionEnabled(
          selector,
          configOptionValues?.[selector.configId]
        );
        return (
          <ToggleRow
            key={selector.configId}
            icon={
              <Sparkles
                {...stylex.props(composerSurface.glyph16)}
                strokeWidth={1.8}
                aria-hidden="true"
              />
            }
            label={selector.label}
            checked={checked}
            onCheckedChange={() =>
              onConfigOptionChange?.(
                selector.configId,
                toggleOnOffConfigOptionValue(selector, configOptionValues?.[selector.configId])
              )
            }
          />
        );
      })}
    </div>
  );
}

/* Labelled card row — the card rung with a fixed label column, so the sheet
   reads as a settings surface. Labels are sentence case, not uppercase.
   Picker rows wrap in `MobileInlinePickerRowSlot` so the picker's inline
   expansion drops directly below the card (the coordinator keeps one open
   at a time). */
function RunConfigRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  const inner = (
    <div {...stylex.props(styles.row)}>
      <span {...stylex.props(styles.label)}>{label}</span>
      <div {...stylex.props(styles.control)}>{children}</div>
    </div>
  );
  return <MobileInlinePickerRowSlot>{inner}</MobileInlinePickerRowSlot>;
}

/* Labelled switch card for Plan / Fast — label + on-state icon on the
   left, a Switch pinned right. Reuses the same on/off config helpers as
   the composer's icon toggles, just a sheet-friendly presentation. */
function ToggleRow({
  icon,
  label,
  checked,
  onCheckedChange,
}: {
  icon: ReactNode;
  label: string;
  checked: boolean;
  onCheckedChange: () => void;
}) {
  return (
    <label {...stylex.props(styles.row)}>
      <span {...stylex.props(styles.label)}>{label}</span>
      <span {...stylex.props(styles.toggleControl)}>
        <span {...stylex.props(styles.toggleMark, checked && styles.toggleMarkOn)}>{icon}</span>
        <Switch checked={checked} onCheckedChange={onCheckedChange} aria-label={label} />
      </span>
    </label>
  );
}
