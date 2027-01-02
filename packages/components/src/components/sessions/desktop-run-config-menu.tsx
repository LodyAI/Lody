import { useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useAtomValue } from 'jotai';
import {
  Bot,
  Check,
  Cloud,
  ListChecks,
  LockKeyhole,
  Monitor,
  Pin,
  PinOff,
  Plus,
  ShieldAlert,
  Sparkles,
  Zap,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  ACP_FAST_MODE_VALUE_ULTRAFAST,
  classifyPermissionModeFace,
  getAgentRoleEmoji,
  type AgentConfigCliType,
  type AgentConfigMeta,
  type AgentRole,
  type AgentRoleId,
  type LodyMachinePresenceResources,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';

import { getRunnableAgentConfigsAtom } from '@/atoms';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { onlineMachineResourcesAtom } from '@/atoms/presence';
import {
  AgentQuotaHoverCard,
  AgentWeeklyQuotaChip,
} from '@/components/sessions/agent-quota-indicator';
import { resolveAgentConfigQuotaSummary, type AgentQuotaSummary } from '@/lib/session-usage';
import { RefreshGlyph } from '@/components/shared/refresh-glyph';
import { useAgentConfigRefresh } from '@/hooks/use-agent-config-refresh';
import { getModeIcon as getPermissionModeIcon } from '@/components/chat/chat-landing-selectors';
import { AgentIcon } from '@/components/icons/agent-icon';
import { StackedZapIcon } from '@/components/icons/stacked-zap-icon';
import { ComposerAgentRolePanel } from '@/components/sessions/composer-agent-role-panel';
import { resolveRunConfigAgentLock, type AgentLockMode } from '@/lib/session-agent-switch';
import {
  RecentRunConfigMenuGroup,
  type RecentRunConfigItem,
} from '@/components/sessions/recent-run-config-menu-group';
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
import { composerSurface as surface } from '@/components/shared/composer-surface';
import { ComposerFooterTrigger } from '@/components/shared/composer-footer-trigger';
import {
  CloudMachineSpecBadge,
  CloudMachineStatusIndicator,
} from '@/components/shared/cloud-machine-status';
import { MachineResourceSummary } from '@/components/shared/machine-resource-summary';
import { MenuOptionSearchList } from '@/components/shared/menu-option-search-list';
import {
  formatCloudMachineDisplayStateShortLabel,
  formatCloudMachineShapeCompactLabel,
  type CloudMachineDisplayInfo,
} from '@/lib/cloud-machines';
import { formatModelOptionsProgressText } from '@/components/settings/model-options-progress';
import { orderAcpConfigOptionSelectors } from '@/lib/acp-selector-order';
import { shouldOfferOptionSearch } from '@/lib/fuzzy-option-filter';
import { permissionModeControlLabel, resolvePermissionModeFace } from '@/lib/permission-mode-face';
import {
  canBePermissionDefault,
  type PermissionDefaultSource,
} from '@/lib/agent-permission-default';
import {
  doesAgentRolePinPermissionMode,
  type ComposerAgentRoleItem,
} from '@/lib/composer-agent-roles';
import { useOnlineMachines } from '@/hooks/use-online-machines';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Switch } from '@lody/ui/switch';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, duration, ease, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Tooltip } from '@lody/ui/tooltip';
import { tooltip } from '@lody/ui/tooltip/tooltip.tokens.stylex';
import { Menu } from '@/ui/menu';

/**
 * Desktop composer run-config controls. Two buttons on the composer footer:
 *
 *   [ agent icon + model · reasoning (· plan/fast glyphs) ⌄ ]  [ permission icon + name ⌄ ]
 *
 * `DesktopRunConfigMenu` consolidates Agent / Model / Interaction / Reasoning
 * (side submenus) plus Plan / Fast (toggle rows) into one dropdown;
 * `DesktopPermissionModeButton` stays a separate button because permission is
 * the knob users flip most — its face shows the full permission name and opens
 * a flat permission list.
 *
 * Both menus use the app-wide DropdownMenu surface.
 */

const styles = stylex.create({
  compactOption: { width: 'max-content' },
  noOverflowY: { overflowY: 'hidden' },
  visualSwitch: { pointerEvents: 'none' },
  machineTooltip: { [tooltip.maxWidth]: 'calc(var(--spacing) * 64)' },
  permissionTooltip: { whiteSpace: 'pre-wrap', [tooltip.maxWidth]: 'calc(var(--spacing) * 72)' },
  agentQuotaTooltip: {
    [tooltip.paddingX]: '0px',
    [tooltip.paddingY]: '0px',
    [tooltip.radius]: radius.large,
    [tooltip.maxWidth]: '240px',
  },
  agentRowEnd: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
  },
  agentCheckSlot: {
    width: '14px',
    height: '14px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  /** A row's current value, after its name: the secondary label, truncating. */
  rowValue: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    flexShrink: 1,
    minWidth: 0,
    maxWidth: '10rem',
    marginInlineStart: 'auto',
    paddingInlineStart: space[4],
    color: colors.secondaryLabel,
    fontWeight: 400,
  },
  agentValue: { maxWidth: '9rem' },
  machineName: { maxWidth: '9.5rem' },
  cloudPillTrigger: {
    boxSizing: 'border-box',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    height: '24px',
    margin: 0,
    paddingInline: space[2],
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: 0,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.label,
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    outlineStyle: 'none',
    fontFamily: 'inherit',
    whiteSpace: 'nowrap',
    userSelect: 'none',
    cursor: { default: 'pointer', ':disabled': 'default' },
    opacity: { default: 1, ':disabled': control.disabledOpacity },
    transitionProperty: 'background-color, color, box-shadow, opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  cloudPillTriggerOpen: {
    backgroundColor: colors.hoverFill,
  },
  cloudSpecButton: {
    boxSizing: 'border-box',
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: space[1.5],
    height: '24px',
    margin: 0,
    paddingInline: space[2],
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: 0,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    outlineStyle: 'none',
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    userSelect: 'none',
    cursor: 'pointer',
    transitionProperty: 'background-color, color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  cloudSpecInline: {
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: space[1.5],
    paddingInlineStart: space[1],
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  roleName: { maxWidth: '11rem' },
  /** The agent keeps its (capped) width: the model is what gives way first. */
  agentName: { flexShrink: 0, maxWidth: '9rem' },
  modelList: {
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    maxHeight: 'min(20rem, var(--available-height, 20rem))',
  },
  /**
   * The model shows in full while the face has room, and only truncates once
   * the slot runs out. It keeps its tail when it does: `provider/model` loses
   * the prefix.
   */
  modelName: { direction: 'rtl' },
  /** The "create a Role" mark at the end of the empty Role row. */
  createMark: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '20px',
    height: '20px',
    color: colors.tertiaryLabel,
  },
  machineMenuItemWithResources: {
    flexShrink: 0,
    alignItems: 'stretch',
    paddingBlock: '6px',
  },
  machineItemStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: '3px',
    minWidth: 0,
    width: '100%',
    flex: '1 1 0%',
  },
  machineItemHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minHeight: '20px',
    minWidth: 0,
    width: '100%',
  },
  machineItemIconBox: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '16px',
    height: '16px',
    color: colors.tertiaryLabel,
  },
  machineItemIconGlyph: {
    display: 'block',
    width: '100%',
    height: '100%',
  },
  machineItemTitleGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    flex: '1 1 0%',
  },
  machineItemLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 500,
  },
  machineItemCheck: {
    flexShrink: 0,
  },
  refreshProgress: {
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  machineItemMetrics: {
    paddingInlineStart: '24px',
  },
});

/* Option-only submenus hug the longest label instead of inheriting the
   200px surface floor. 108px is the floor so a short name is not a sliver;
   `max-w-80` still caps a long provider list. */
const compactOptionSubmenuStyles = stylex.create({
  bounds: {
    minWidth: '108px',
    maxWidth: 'calc(var(--spacing) * 80)',
  },
});
const COMPACT_OPTION_SUBMENU_BOUNDS = {
  minWidth: '108px',
  maxWidth: 'calc(var(--spacing) * 80)',
} as const;

/* Option row with a trailing check. Title only — no description — so submenus
   stay as compact as the parent. Selecting keeps the menu OPEN. */
function OptionItem({
  identity,
  icon,
  label,
  selected,
  disabled,
  onSelect,
}: {
  identity?: Pick<AgentConfigMeta, 'id' | 'machineId'>;
  icon?: ReactNode;
  label: string;
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <Menu.Item
      data-testid={identity ? 'chat-agent-option' : undefined}
      data-agent-config-id={identity?.id}
      data-machine-id={identity?.machineId}
      disabled={disabled}
      role="menuitemradio"
      aria-checked={selected}
      closeOnClick={false}
      onClick={onSelect}
      icon={icon}
      endContent={selected ? <Check {...stylex.props(surface.glyph14)} aria-hidden="true" /> : null}
    >
      {label}
    </Menu.Item>
  );
}

/* Agent option row with optional weekly quota ring + fixed-width check slot +
   on-hover full quota card (5-hour & Weekly + machine CPU/RAM). */
function AgentOptionItem({
  config,
  selected,
  onSelect,
  quotaSummary,
  machineName,
  machineResources,
  reserveCheckSlot,
}: {
  config: AgentConfigMeta;
  selected: boolean;
  onSelect: () => void;
  quotaSummary: AgentQuotaSummary | null;
  machineName?: string | null;
  machineResources?: LodyMachinePresenceResources | null;
  reserveCheckSlot: boolean;
}) {
  const weekly = quotaSummary?.weekly ?? null;
  const endContent =
    weekly || selected || reserveCheckSlot ? (
      <span {...stylex.props(styles.agentRowEnd)}>
        {weekly ? (
          <AgentWeeklyQuotaChip usedPercent={weekly.usedPercent} tone={weekly.tone} />
        ) : null}
        {reserveCheckSlot || selected ? (
          <span {...stylex.props(styles.agentCheckSlot)}>
            {selected ? <Check {...stylex.props(surface.glyph14)} aria-hidden="true" /> : null}
          </span>
        ) : null}
      </span>
    ) : null;

  const item = (
    <Menu.Item
      data-testid="chat-agent-option"
      data-agent-config-id={config.id}
      data-machine-id={config.machineId}
      role="menuitemradio"
      aria-checked={selected}
      closeOnClick={false}
      onClick={onSelect}
      icon={
        <AgentIcon
          cliType={config.cliType}
          agentType={config.agentType}
          brandId={config.brandId}
          env={config.env}
          className={stylex.props(surface.glyph16).className}
        />
      }
      endContent={endContent}
    >
      {config.name}
    </Menu.Item>
  );

  if (!quotaSummary || quotaSummary.windows.length === 0) {
    return item;
  }

  return (
    <Tooltip.Root>
      <Tooltip.Trigger delay={150} render={item} />
      <Tooltip.Content
        side="right"
        align="start"
        sideOffset={8}
        className={stylex.props(styles.agentQuotaTooltip).className}
      >
        <AgentQuotaHoverCard
          agentName={config.name}
          summary={quotaSummary}
          machineName={machineName}
          machineResources={machineResources}
          bare
        />
      </Tooltip.Content>
    </Tooltip.Root>
  );
}

/* Submenu row: label left, current value + chevron right. */
function ValueSubTrigger({
  label,
  value,
  icon,
  disabled = false,
  testId,
}: {
  label: string;
  value: string | null;
  /** Rides beside the value, for a row whose value has a mark of its own. */
  icon?: ReactNode;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <Menu.SubmenuTrigger data-testid={testId} disabled={disabled}>
      {label}
      <span {...stylex.props(styles.rowValue)}>
        {icon}
        <span {...stylex.props(surface.truncate)}>{value}</span>
      </span>
    </Menu.SubmenuTrigger>
  );
}

/* Switch row that keeps the menu open on click. The whole row is the control;
   the Switch is a purely visual state indicator (clicks land on the item). */
function ToggleItem({
  icon,
  label,
  checked,
  onToggle,
}: {
  icon: ReactNode;
  label: string;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <Menu.Item
      role="menuitemcheckbox"
      aria-checked={checked}
      closeOnClick={false}
      onClick={onToggle}
      icon={icon}
      endContent={
        <Switch
          checked={checked}
          aria-hidden="true"
          tabIndex={-1}
          className={stylex.props(styles.visualSwitch).className}
        />
      }
    >
      {label}
    </Menu.Item>
  );
}

export type DesktopMachineMenuOption = {
  value: MachineId;
  label: string;
  disabled?: boolean;
  isPrivate?: boolean;
  resources?: LodyMachinePresenceResources;
  cloud?: CloudMachineDisplayInfo | null;
};

export function DesktopMachineMenu({
  value,
  visibleLocalMachineId = null,
  selectedLabel,
  offline = false,
  options,
  onChange,
  disabled = false,
  disabledReason,
  onOpenCloudMachineSettings,
  onAddMachine,
}: {
  value: MachineId | null;
  visibleLocalMachineId?: MachineId | null;
  selectedLabel?: string | null;
  /** The selected machine is definitely offline; never set for an unknown status. */
  offline?: boolean;
  options: ReadonlyArray<DesktopMachineMenuOption>;
  onChange: (machineId: MachineId) => void;
  disabled?: boolean;
  disabledReason?: string;
  onOpenCloudMachineSettings?: (machineId: MachineId) => void;
  onAddMachine?: () => void;
}) {
  const { t } = useTranslation();
  const selectedOption = options.find((option) => option.value === value);
  const selectedCloud = selectedOption?.cloud ?? null;
  const selectedIsLocal = selectedOption?.value === visibleLocalMachineId;
  const label =
    selectedOption?.label ?? selectedLabel ?? t('chat.machineSelector.placeholder', 'Machine');
  const isDisabled = disabled || (options.length === 0 && !onAddMachine);
  const hasAnyResources = options.some((option) => option.resources != null);
  const hasAnyCloud = options.some((option) => option.cloud != null);
  const showCloudSettingsSegment = Boolean(selectedCloud && onOpenCloudMachineSettings && value);

  return (
    <Menu.Root>
      {showCloudSettingsSegment && selectedCloud && value && onOpenCloudMachineSettings ? (
        <div {...stylex.props(surface.contextPill)}>
          <Menu.Trigger
            disabled={isDisabled}
            title={disabledReason}
            data-testid="chat-machine-trigger"
            aria-label={t('chat.machineSelector.placeholder', 'Machine')}
            className={(state) =>
              stylex.props(styles.cloudPillTrigger, state.open && styles.cloudPillTriggerOpen)
                .className ?? ''
            }
          >
            <Cloud {...stylex.props(surface.glyph14)} aria-hidden="true" />
            <span {...stylex.props(surface.contextLabel, surface.truncate, styles.machineName)}>
              {label}
            </span>
            {selectedOption?.isPrivate ? (
              <LockKeyhole {...stylex.props(surface.glyph12, surface.hint)} aria-hidden="true" />
            ) : null}
          </Menu.Trigger>
          <span aria-hidden="true" {...stylex.props(surface.contextPillDivider)} />
          <Tooltip.Root>
            <Tooltip.Trigger
              render={
                <button
                  type="button"
                  data-testid="chat-cloud-machine-settings"
                  aria-label={t('cloudMachines.openSettingsAction', 'Cloud machine settings')}
                  onClick={() => onOpenCloudMachineSettings(value)}
                  {...stylex.props(styles.cloudSpecButton)}
                />
              }
            >
              <CloudMachineStatusIndicator displayState={selectedCloud.displayState} size="xs" />
              <span>{formatCloudMachineShapeCompactLabel(selectedCloud.shape, t)}</span>
            </Tooltip.Trigger>
            <Tooltip.Content side="top">
              {`${formatCloudMachineDisplayStateShortLabel(selectedCloud.displayState, t)} · ${t('cloudMachines.openSettingsTooltip', 'Cloud machine power & compute size')}`}
            </Tooltip.Content>
          </Tooltip.Root>
        </div>
      ) : (
        <Menu.Trigger
          disabled={isDisabled}
          title={disabledReason}
          data-testid="chat-machine-trigger"
          aria-label={t('chat.machineSelector.placeholder', 'Machine')}
          render={<Button type="button" variant="secondary" size="mini" />}
        >
          {selectedCloud ? (
            <Cloud {...stylex.props(surface.glyph14)} aria-hidden="true" />
          ) : (
            <Monitor {...stylex.props(surface.glyph14)} aria-hidden="true" />
          )}
          <span {...stylex.props(surface.contextLabel, surface.truncate, styles.machineName)}>
            {label}
          </span>
          {selectedCloud ? (
            <span {...stylex.props(styles.cloudSpecInline)}>
              <CloudMachineStatusIndicator displayState={selectedCloud.displayState} size="xs" />
              <span>{formatCloudMachineShapeCompactLabel(selectedCloud.shape, t)}</span>
            </span>
          ) : null}
          {selectedIsLocal ? <Badge>{t('chat.machineSelector.local', 'Local')}</Badge> : null}
          {offline && !selectedCloud ? (
            <Badge>{t('chat.machineSelector.offline', 'Offline')}</Badge>
          ) : null}
          {selectedOption?.isPrivate ? (
            <LockKeyhole {...stylex.props(surface.glyph12, surface.hint)} aria-hidden="true" />
          ) : null}
        </Menu.Trigger>
      )}
      <Menu.Content
        side="top"
        align="start"
        collisionAvoidance={{ side: 'none', align: 'shift', fallbackAxisSide: 'none' }}
        minWidth={hasAnyResources ? '304px' : 'calc(var(--spacing) * 52)'}
        maxWidth={hasAnyResources || hasAnyCloud ? '368px' : 'calc(var(--spacing) * 72)'}
      >
        <Menu.GroupLabel>{t('chat.machineSelector.placeholder', 'Machine')}</Menu.GroupLabel>
        {options.map((option) => {
          const hasResources = option.resources != null;
          const badges = (
            <>
              {option.cloud ? (
                <>
                  <CloudMachineSpecBadge shape={option.cloud.shape} showIcon={false} />
                  <CloudMachineStatusIndicator
                    displayState={option.cloud.displayState}
                    label={formatCloudMachineDisplayStateShortLabel(option.cloud.displayState, t)}
                    size="xs"
                  />
                  {option.cloud.displayState !== 'awake' ? (
                    <Badge>
                      {formatCloudMachineDisplayStateShortLabel(option.cloud.displayState, t)}
                    </Badge>
                  ) : null}
                </>
              ) : null}
              {option.value === visibleLocalMachineId ? (
                <Badge>{t('chat.machineSelector.local', 'Local')}</Badge>
              ) : null}
              {option.isPrivate ? (
                <Tooltip.Root>
                  <Tooltip.Trigger
                    delay={250}
                    render={
                      <Badge icon={<LockKeyhole size="100%" aria-hidden="true" />}>
                        {t('sharing.private', 'Private')}
                      </Badge>
                    }
                  />
                  <Tooltip.Content
                    side="right"
                    className={stylex.props(styles.machineTooltip).className}
                  >
                    {t(
                      'sharing.machinePrivateHelp',
                      'Only you can use this machine. Share it from machine settings so teammates can see its shared projects and conversations.'
                    )}
                  </Tooltip.Content>
                </Tooltip.Root>
              ) : null}
            </>
          );
          const ItemIcon = option.cloud ? Cloud : Monitor;
          return (
            <Menu.Item
              key={option.value}
              data-testid="chat-machine-option"
              data-machine-id={option.value}
              disabled={option.disabled}
              onClick={() => onChange(option.value)}
              xstyle={hasResources ? styles.machineMenuItemWithResources : undefined}
              icon={hasResources ? undefined : ItemIcon}
              endContent={
                !hasResources && option.value === value ? (
                  <Check {...stylex.props(surface.glyph14)} aria-hidden="true" />
                ) : null
              }
            >
              {hasResources ? (
                <span {...stylex.props(styles.machineItemStack)}>
                  <span {...stylex.props(styles.machineItemHeader)}>
                    <span {...stylex.props(styles.machineItemIconBox)}>
                      <ItemIcon {...stylex.props(styles.machineItemIconGlyph)} aria-hidden="true" />
                    </span>
                    <span {...stylex.props(styles.machineItemTitleGroup)}>
                      <span {...stylex.props(styles.machineItemLabel)}>{option.label}</span>
                      {badges}
                    </span>
                    {option.value === value ? (
                      <Check
                        {...stylex.props(surface.glyph14, styles.machineItemCheck)}
                        aria-hidden="true"
                      />
                    ) : null}
                  </span>
                  <span {...stylex.props(styles.machineItemMetrics)}>
                    <MachineResourceSummary resources={option.resources!} />
                  </span>
                </span>
              ) : (
                <>
                  <span {...stylex.props(surface.truncate)}>{option.label}</span>
                  {badges}
                </>
              )}
            </Menu.Item>
          );
        })}
        {onAddMachine ? (
          <>
            {options.length > 0 ? <Menu.Separator /> : null}
            <Menu.Item onClick={onAddMachine} icon={Plus}>
              {t('machinePairing.addMachine', 'Add machine')}
            </Menu.Item>
          </>
        ) : null}
      </Menu.Content>
    </Menu.Root>
  );
}

/** Placement for a `menuSide` caller; nothing for the default placement. */
function menuSideProps(menuSide: 'top' | undefined) {
  return menuSide === 'top'
    ? ({
        side: 'top',
        collisionAvoidance: { side: 'none', align: 'shift', fallbackAxisSide: 'none' },
      } as const)
    : {};
}

/* ── Run config (agent + model + reasoning + plan/fast) ──────────────── */

export type DesktopRunConfigMenuProps = {
  agentSelection: AgentSelection | null;
  /** Restrict agents to the session/project machine. Omit for new chats that
   * may run on any online machine. */
  allowedMachineIds?: MachineId[];
  /**
   * Explicit agent pool for non-composer surfaces such as machine settings.
   * Unlike the default pool, these configs are not filtered by online presence.
   */
  availableAgentConfigs?: ReadonlyArray<AgentConfigMeta>;
  /** Include the selected agent name in the trigger face. */
  showAgentNameInTrigger?: boolean;
  /** Trigger copy while no agent has been selected. */
  emptyAgentLabel?: string;
  /** Keep the whole run-config menu inert and explain why on hover/focus. */
  disabledReason?: string;
  agentLockMode?: AgentLockMode;
  /**
   * Ends the Agent list with "Refresh <Provider>", which reads the selected
   * Provider's models and modes again on its machine. For new conversations,
   * where a stale catalog would otherwise only be fixable from Settings.
   */
  offerAgentRefresh?: boolean;
  fallbackAgent?: {
    cliType?: AgentConfigCliType | null;
    agentType?: string | null;
  };
  onAgentConfigChange?: (selection: AgentSelection) => void;
  modelOptions: ReadonlyArray<AcpSessionSelectOption>;
  selectedModelId: string | null;
  onModelChange?: (value: string) => void;
  /**
   * Permission inputs, read-only here: the standalone
   * `DesktopPermissionModeButton` is still the control. They are needed because
   * a selected Role pins permission too, and its face states everything the
   * Role decided rather than leaving one knob's value somewhere else.
   */
  modeOptions?: ReadonlyArray<AcpSessionSelectOption>;
  selectedModeId?: string | null;
  configOptionSelectors?: AcpConfigOptionSelector[];
  configOptionValues?: Record<string, AcpConfigOptionValue>;
  onConfigOptionChange?: (configId: string, value: AcpConfigOptionValue) => void;
  /**
   * Whole run configurations the user recently started a chat with, already
   * filtered (current selection removed, unusable entries dropped) and capped
   * by the caller. Empty renders no section at all.
   */
  recentRunConfigs?: ReadonlyArray<RecentRunConfigItem>;
  onRecentRunConfigSelect?: (id: string) => void;
  /**
   * Agent Roles, shown above Agent. The caller scopes them to what this
   * surface can apply: full configuration on new chats and schedules, run
   * configuration only in existing sessions. Omit for non-Role surfaces such
   * as review-policy settings.
   */
  agentRoles?: {
    items: ReadonlyArray<ComposerAgentRoleItem>;
    /** The Role the current configuration still IS, not merely the last picked. */
    selectedRoleId: AgentRoleId | null;
    /** `null` clears the Role and leaves the configuration exactly as it stands. */
    onSelect: (roleId: AgentRoleId | null) => void;
    /** Opens the Role editor seeded with what the composer is set to right now. */
    onCreate?: () => void;
    onEdit?: (roleId: AgentRoleId) => void;
    /** The machine those Roles are bound to, for resolving their stored ids. */
    machine?: MachineViewMeta | null;
  };
  /** Quiet action opening Lody Agent setup when the target machine does not have it yet. */
  onSetupLodyAgent?: () => void;
  /**
   * `top` opens the menu upward and keeps it there, for a control placed
   * above content it must not cover (a create dialog's footer actions).
   * Omitted, it opens below and flips when there is no room.
   */
  menuSide?: 'top';
};

export function DesktopRunConfigMenu({
  agentSelection,
  allowedMachineIds,
  availableAgentConfigs,
  showAgentNameInTrigger = false,
  emptyAgentLabel,
  disabledReason,
  agentLockMode = 'unlocked',
  offerAgentRefresh = false,
  fallbackAgent,
  onAgentConfigChange,
  modelOptions,
  selectedModelId,
  onModelChange,
  modeOptions = [],
  selectedModeId = null,
  configOptionSelectors = [],
  configOptionValues,
  onConfigOptionChange,
  recentRunConfigs,
  onRecentRunConfigSelect,
  agentRoles,
  onSetupLodyAgent,
  menuSide,
}: DesktopRunConfigMenuProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (disabledReason && open) setOpen(false);
  // Each submenu remains anchored to its own trigger, including during filtering.
  const submenuPlacement = {
    align: 'start',
    collisionAvoidance: { side: 'flip', align: 'shift', fallbackAxisSide: 'none' },
  } satisfies Pick<ComponentProps<typeof Menu.Content>, 'align' | 'collisionAvoidance'>;
  const executorConfigs = useAtomValue(getRunnableAgentConfigsAtom);
  const machineMetaMap = useAtomValue(getMachineMetaMapAtom);
  const onlineMachineResources = useAtomValue(onlineMachineResourcesAtom);
  const onlineMachines = useOnlineMachines(allowedMachineIds);
  const selectableAgentConfigs = availableAgentConfigs ?? executorConfigs;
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

  /* Agent options follow the caller's machine scope. On chat landing the
     explicit machine picker owns that scope, including GitHub/no-project drafts. */
  const agentOptions = useMemo(() => {
    if (availableAgentConfigs) {
      return availableAgentConfigs.map((config) => ({ config, machineName: '' }));
    }
    // A scoped composer already owns its machine. Presence can lag or drop
    // while editing a draft; it must not remove that machine's known Agents.
    if (allowedMachineIds !== undefined) {
      return executorConfigs
        .filter((config) => allowedMachineIds.includes(config.machineId))
        .map((config) => ({ config, machineName: '' }));
    }
    const machineNames = new Map(onlineMachines.map((machine) => [machine.id, machine.name]));
    return executorConfigs.flatMap((config) => {
      const machineName = machineNames.get(config.machineId);
      return machineName ? [{ config, machineName }] : [];
    });
  }, [allowedMachineIds, availableAgentConfigs, executorConfigs, onlineMachines]);
  const selectedAgentConfig = useMemo(
    () =>
      agentSelection
        ? selectableAgentConfigs.find(
            (cfg) => cfg.id === agentSelection.agentId && cfg.machineId === agentSelection.machineId
          )
        : null,
    [agentSelection, selectableAgentConfigs]
  );
  const agentRefresh = useAgentConfigRefresh(offerAgentRefresh ? selectedAgentConfig : null);
  const { agentLocked: isAgentLocked, presetLocked } = resolveRunConfigAgentLock({
    agentLockMode,
    hasChangeHandler: onAgentConfigChange != null,
    optionCount: agentOptions.length,
  });

  /* Model (free-standing modelOptions first, else the model config selector). */
  const modelConfigSelector: AcpSelectConfigOptionSelector | undefined = modelSelectors[0];
  const modelPickerOptions = useMemo(
    () => (modelOptions.length > 0 ? modelOptions : (modelConfigSelector?.options ?? [])),
    [modelConfigSelector, modelOptions]
  );
  const modelValue: string | null =
    modelOptions.length > 0
      ? selectedModelId
      : modelConfigSelector
        ? ((resolveConfigOptionValue(
            modelConfigSelector,
            configOptionValues?.[modelConfigSelector.configId]
          ) as string) ?? null)
        : null;
  const modelLabel =
    modelPickerOptions.find((opt) => opt.value === modelValue)?.label ?? modelValue;
  const handleModelSelect = (value: string) => {
    if (modelOptions.length > 0) {
      onModelChange?.(value);
    } else if (modelConfigSelector) {
      onConfigOptionChange?.(modelConfigSelector.configId, value as AcpConfigOptionValue);
    }
  };

  /* Provider-specific interaction mode (for example Grok Agent / Plan / Ask). */
  const interactionSelector = interactionModeSelectors[0];
  const interactionValue = interactionSelector
    ? ((resolveConfigOptionValue(
        interactionSelector,
        configOptionValues?.[interactionSelector.configId]
      ) as string) ?? null)
    : null;
  const interactionLabel =
    interactionSelector?.options.find((opt) => opt.value === interactionValue)?.label ??
    interactionValue;

  /* Reasoning (first thought-level select selector). */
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
  const thinkingLabel =
    thinkingSelector?.options.find((opt) => opt.value === thinkingValue)?.label ?? thinkingValue;

  /* Speed tier dropdown (when model supports multiple speed tiers, e.g. Fast + Ultrafast). */
  const speedTierSelector = speedTierSelectors[0];
  const speedTierValue = speedTierSelector
    ? ((resolveConfigOptionValue(
        speedTierSelector,
        configOptionValues?.[speedTierSelector.configId]
      ) as string) ?? null)
    : null;
  const speedTierLabel =
    speedTierSelector?.options.find((opt) => opt.value === speedTierValue)?.label ?? speedTierValue;
  const speedTierActive = Boolean(speedTierValue && speedTierValue !== 'off');

  /* Plan / Fast. */
  const planSelector = planModeSelectors[0];
  const planOn = planSelector
    ? resolvePlanModeSelectorEnabled(planSelector, configOptionValues?.[planSelector.configId])
    : false;
  const fastSelector = fastModeSelectors[0];
  const fastOn = fastSelector
    ? resolveOnOffConfigOptionEnabled(fastSelector, configOptionValues?.[fastSelector.configId])
    : false;

  /* The Role the composer currently IS: the caller only passes an id while the
     live configuration still matches that Role, so the face can name it. */
  const selectedRole: AgentRole | undefined = useMemo(
    () =>
      agentRoles?.selectedRoleId
        ? agentRoles.items.find((item) => item.role.id === agentRoles.selectedRoleId)?.role
        : undefined,
    [agentRoles]
  );

  /* The half of the face that describes the run configuration rather than what
     was picked. Built as parts so the separator dots can be placed by the
     caller: inside the trigger it continues the agent name, while a Role
     renders it OUTSIDE the trigger, where a leading dot would dangle. */
  const configFaceParts: ReactNode[] = [];
  if (modelLabel) {
    configFaceParts.push(
      <span
        key="model"
        data-run-config-truncate=""
        {...stylex.props(surface.faceText, styles.modelName)}
      >
        <span dir="ltr">{modelLabel}</span>
      </span>
    );
  }
  if (thinkingLabel) {
    configFaceParts.push(
      <span key="thinking" {...stylex.props(surface.faceFixed)}>
        {thinkingLabel}
      </span>
    );
  }
  if (planOn) {
    configFaceParts.push(
      <ListChecks key="plan" {...stylex.props(surface.faceLive)} aria-hidden="true" />
    );
  }
  /* Speed is a glyph only: the tier's words live in the menu, and a word here
     wraps the chip. Ultra Fast stacks two bolts so it still reads apart. */
  const fastRowLabel = t('chat.runConfig.fastLabel', 'Fast');
  const speedFaceLabel = fastOn ? fastRowLabel : speedTierActive ? speedTierLabel : null;
  if (speedFaceLabel) {
    const SpeedIcon =
      !fastOn && speedTierValue === ACP_FAST_MODE_VALUE_ULTRAFAST ? StackedZapIcon : Zap;
    configFaceParts.push(
      <SpeedIcon
        key="speed"
        {...stylex.props(surface.faceLive)}
        role="img"
        aria-label={speedFaceLabel}
      />
    );
  }
  /* Permission joins the face ONLY behind a Role, and only one the Role pins:
     otherwise the standalone permission button is showing the same value a step
     to the right, and saying it twice is worse than saying it once. */
  const permissionFace = resolvePermissionModeFace({
    modeOptions,
    selectedModeId,
    configOptionSelectors,
    configOptionValues,
  });
  if (
    selectedRole &&
    permissionFace.label &&
    doesAgentRolePinPermissionMode(selectedRole, permissionFace.source)
  ) {
    // A warning-tone permission (full access / skip permissions) keeps its
    // amber shield here. The rest of the face is deliberately quiet because a
    // Role already decided it — but "this Role runs with full access" is not a
    // detail, and it is the one value that no longer has a button carrying it.
    const warning = classifyPermissionModeFace(permissionFace.value);
    configFaceParts.push(
      warning.kind !== 'hidden' && warning.tone === 'warning' ? (
        <span key="permission" {...stylex.props(surface.faceGroup, surface.faceWarning)}>
          <ShieldAlert {...stylex.props(surface.glyph14)} aria-hidden="true" />
          {permissionFace.label}
        </span>
      ) : (
        <span key="permission" {...stylex.props(surface.faceFixed)}>
          {permissionFace.label}
        </span>
      )
    );
  }
  const withFaceDots = (parts: ReactNode[], leadingDot: boolean): ReactNode[] =>
    parts.flatMap((part, index) =>
      index === 0 && !leadingDot ? [part] : [<FaceDot key={`dot-${index}`} />, part]
    );

  const agentLabel = t('chat.agentSelector.placeholder', 'Agent');
  const modelRowLabel = t('chat.runConfig.modelLabel', 'Model');
  const modelSearchPlaceholder = t('chat.runConfig.modelSearchPlaceholder', 'Search models');
  const modelSearchEmptyLabel = t('chat.runConfig.modelSearchEmpty', 'No models match');
  const reasoningLabel = t('chat.runConfig.reasoningLabel', 'Reasoning');
  const planRowLabel = t('chat.mobileNewChat.planModeLabel', 'Plan');

  const roleLabel = t('chat.runConfig.roles.label', 'Role');
  const hasAnyRow =
    agentRoles != null ||
    agentOptions.length > 0 ||
    selectedAgentConfig != null ||
    modelPickerOptions.length > 0 ||
    extraSelectSelectors.length > 0 ||
    interactionSelector != null ||
    thinkingSelector != null ||
    speedTierSelector != null ||
    planSelector != null ||
    fastSelector != null ||
    toggleSelectors.length > 0;
  if (!hasAnyRow) return null;

  const runConfigButtonAriaLabel = t('chat.runConfig.buttonAriaLabel', 'Run configuration');
  /* The face, shared by the menu trigger and the inert (tooltip-only) button. */
  const triggerFace = (
    <>
      {selectedRole ? (
        <span {...stylex.props(surface.emoji)} aria-hidden="true">
          {getAgentRoleEmoji(selectedRole)}
        </span>
      ) : selectedAgentConfig ? (
        <AgentIcon
          cliType={selectedAgentConfig.cliType}
          agentType={selectedAgentConfig.agentType}
          brandId={selectedAgentConfig.brandId}
          env={selectedAgentConfig.env}
          className={stylex.props(surface.glyph16).className}
        />
      ) : fallbackAgent?.cliType && fallbackAgent.agentType ? (
        <AgentIcon
          cliType={fallbackAgent.cliType}
          agentType={fallbackAgent.agentType}
          className={stylex.props(surface.glyph16).className}
        />
      ) : (
        <Bot {...stylex.props(surface.glyph16)} strokeWidth={1.5} aria-hidden="true" />
      )}
      {/* A Role names itself and nothing else: it IS the whole run
          configuration, so its values belong beside the button rather than
          crowding the one thing there is to click. */}
      {selectedRole ? (
        <span data-run-config-truncate="" {...stylex.props(surface.faceText, styles.roleName)}>
          {selectedRole.name}
        </span>
      ) : (
        <>
          {showAgentNameInTrigger ? (
            <span data-run-config-truncate="" {...stylex.props(surface.faceText, styles.agentName)}>
              {selectedAgentConfig?.name ?? emptyAgentLabel ?? agentLabel}
            </span>
          ) : null}
          {withFaceDots(configFaceParts, showAgentNameInTrigger)}
        </>
      )}
    </>
  );

  const menu = (
    <Menu.Root open={open} onOpenChange={setOpen}>
      {disabledReason ? (
        <Tooltip.Root>
          {/* A native disabled button cannot reliably trigger hover/focus events.
              Keep this focusable but outside DropdownMenuTrigger so it stays inert. */}
          <Tooltip.Trigger
            delay={300}
            render={
              <ComposerFooterTrigger
                compact
                inert
                aria-label={runConfigButtonAriaLabel}
                aria-disabled
                data-testid="run-config-trigger"
                data-run-config-trigger=""
                data-agent-config-id={selectedAgentConfig?.id}
                data-machine-id={selectedAgentConfig?.machineId}
              >
                {triggerFace}
              </ComposerFooterTrigger>
            }
          />
          <Tooltip.Content side="top">{disabledReason}</Tooltip.Content>
        </Tooltip.Root>
      ) : (
        <Menu.Trigger
          aria-label={runConfigButtonAriaLabel}
          data-testid="run-config-trigger"
          data-run-config-trigger=""
          data-agent-config-id={selectedAgentConfig?.id}
          data-machine-id={selectedAgentConfig?.machineId}
          render={<ComposerFooterTrigger compact />}
        >
          {triggerFace}
        </Menu.Trigger>
      )}
      <Menu.Content align="start" minWidth="calc(var(--spacing) * 60)" {...menuSideProps(menuSide)}>
        <div {...stylex.props(surface.menuList)}>
          {onRecentRunConfigSelect ? (
            <RecentRunConfigMenuGroup
              items={recentRunConfigs ?? []}
              onSelect={onRecentRunConfigSelect}
            />
          ) : null}
          {/* Above Agent, because a Role ANSWERS every row under it at once. With
            no Role to pick yet the row's value is the way to make one, seeded
            with whatever those rows are set to right now. */}
          {agentRoles ? (
            agentRoles.items.length === 0 ? (
              <Menu.Item
                disabled={!agentRoles.onCreate}
                onClick={() => agentRoles.onCreate?.()}
                endContent={
                  <Tooltip.Root>
                    <Tooltip.Trigger
                      delay={300}
                      render={
                        <span
                          {...stylex.props(styles.createMark)}
                          aria-label={t(
                            'chat.runConfig.roles.createFromSettings',
                            'Create role from current settings'
                          )}
                        >
                          <Plus {...stylex.props(surface.glyph14)} aria-hidden="true" />
                        </span>
                      }
                    />
                    <Tooltip.Content side="right">
                      {t(
                        'chat.runConfig.roles.createFromSettings',
                        'Create role from current settings'
                      )}
                    </Tooltip.Content>
                  </Tooltip.Root>
                }
              >
                {roleLabel}
              </Menu.Item>
            ) : (
              <Menu.Submenu>
                <ValueSubTrigger
                  testId="run-config-role-trigger"
                  label={roleLabel}
                  value={selectedRole?.name ?? t('chat.runConfig.roles.none', 'None')}
                  icon={
                    selectedRole ? (
                      <span {...stylex.props(surface.emoji)} aria-hidden="true">
                        {getAgentRoleEmoji(selectedRole)}
                      </span>
                    ) : null
                  }
                />
                <Menu.Content
                  {...submenuPlacement}
                  maxWidth="min(29.5rem, var(--available-width, 29.5rem))"
                >
                  <ComposerAgentRolePanel
                    items={agentRoles.items}
                    machine={agentRoles.machine}
                    selectedRoleId={agentRoles.selectedRoleId}
                    onSelect={agentRoles.onSelect}
                    onCreate={agentRoles.onCreate}
                    onEdit={agentRoles.onEdit}
                  />
                </Menu.Content>
              </Menu.Submenu>
            )
          ) : null}
          {agentOptions.length > 0 || selectedAgentConfig ? (
            isAgentLocked ? (
              <Menu.Item disabled>
                {agentLabel}
                <span {...stylex.props(styles.rowValue, styles.agentValue)}>
                  {selectedAgentConfig ? (
                    <AgentIcon
                      cliType={selectedAgentConfig.cliType}
                      agentType={selectedAgentConfig.agentType}
                      brandId={selectedAgentConfig.brandId}
                      env={selectedAgentConfig.env}
                      className={stylex.props(surface.glyph12).className}
                    />
                  ) : null}
                  <span {...stylex.props(surface.truncate)}>{selectedAgentConfig?.name}</span>
                </span>
              </Menu.Item>
            ) : (
              <Menu.Submenu>
                <ValueSubTrigger
                  testId="run-config-agent-trigger"
                  label={agentLabel}
                  value={selectedAgentConfig?.name ?? null}
                />
                <Menu.Content
                  {...submenuPlacement}
                  {...COMPACT_OPTION_SUBMENU_BOUNDS}
                  xstyle={styles.compactOption}
                >
                  {(() => {
                    const resolvedAgentRows = agentOptions.map(({ config }) => {
                      const isSelected =
                        config.id === agentSelection?.agentId &&
                        config.machineId === agentSelection.machineId;
                      const machine = machineMetaMap.get(config.machineId);
                      const quotaSummary = resolveAgentConfigQuotaSummary({
                        config,
                        machine,
                        modelId: isSelected ? modelValue : null,
                      });
                      return {
                        config,
                        isSelected,
                        machineName: machine?.name ?? null,
                        machineResources: onlineMachineResources.get(config.machineId) ?? null,
                        quotaSummary,
                      };
                    });
                    const hasAnyWeeklyQuota = resolvedAgentRows.some(
                      (row) => row.quotaSummary?.weekly != null
                    );
                    return resolvedAgentRows.map((row) => (
                      <AgentOptionItem
                        key={`${row.config.id}:${row.config.machineId}`}
                        config={row.config}
                        selected={row.isSelected}
                        quotaSummary={row.quotaSummary}
                        machineName={row.machineName}
                        machineResources={row.machineResources}
                        reserveCheckSlot={hasAnyWeeklyQuota}
                        onSelect={() =>
                          onAgentConfigChange?.({
                            agentId: row.config.id as AgentSelection['agentId'],
                            machineId: row.config.machineId as MachineId,
                          })
                        }
                      />
                    ));
                  })()}
                  {agentRefresh.available && selectedAgentConfig ? (
                    <>
                      <Menu.Separator />
                      <Menu.Item
                        data-testid="run-config-agent-refresh"
                        closeOnClick={false}
                        disabled={agentRefresh.refreshing}
                        aria-busy={agentRefresh.refreshing || undefined}
                        title={
                          agentRefresh.modelProgress
                            ? formatModelOptionsProgressText(t, agentRefresh.modelProgress)
                            : undefined
                        }
                        icon={
                          <RefreshGlyph
                            spinning={agentRefresh.refreshing}
                            strokeWidth={1.5}
                            xstyle={surface.glyph16}
                          />
                        }
                        endContent={
                          agentRefresh.modelProgress ? (
                            <span {...stylex.props(styles.refreshProgress)}>
                              {agentRefresh.modelProgress.index}/{agentRefresh.modelProgress.total}
                            </span>
                          ) : null
                        }
                        onClick={() => void agentRefresh.refresh()}
                      >
                        <span {...stylex.props(surface.truncate)}>
                          {agentRefresh.refreshing
                            ? t('chat.runConfig.refreshingAgent', 'Refreshing {{name}}…', {
                                name: selectedAgentConfig.name,
                              })
                            : t('chat.runConfig.refreshAgent', 'Refresh {{name}}', {
                                name: selectedAgentConfig.name,
                              })}
                        </span>
                      </Menu.Item>
                    </>
                  ) : null}
                  {onSetupLodyAgent ? (
                    <>
                      {!agentRefresh.available || !selectedAgentConfig ? <Menu.Separator /> : null}
                      <Menu.Item
                        data-testid="run-config-setup-lody-agent"
                        icon={
                          <AgentIcon
                            cliType="builtin"
                            agentType="sorbet"
                            className={stylex.props(surface.glyph16).className}
                          />
                        }
                        onClick={() => onSetupLodyAgent()}
                      >
                        <span {...stylex.props(surface.truncate)}>
                          {t('chat.cliHint.setupLodyAgent', 'Set up Lody Agent')}
                        </span>
                      </Menu.Item>
                    </>
                  ) : null}
                </Menu.Content>
              </Menu.Submenu>
            )
          ) : null}

          {extraSelectSelectors.map((selector) => {
            const selectedValue =
              (resolveConfigOptionValue(
                selector,
                configOptionValues?.[selector.configId]
              ) as string) ?? null;
            const selectedLabel =
              selector.options.find((option) => option.value === selectedValue)?.label ??
              selectedValue;
            const locked = selector.configId === 'agent_preset' && presetLocked;
            return (
              <Menu.Submenu key={selector.configId}>
                <ValueSubTrigger label={selector.label} value={selectedLabel} disabled={locked} />
                <Menu.Content
                  {...submenuPlacement}
                  {...COMPACT_OPTION_SUBMENU_BOUNDS}
                  xstyle={styles.compactOption}
                >
                  {selector.options.map((option) => (
                    <OptionItem
                      key={option.value}
                      label={option.label}
                      selected={option.value === selectedValue}
                      disabled={option.disabled || locked}
                      onSelect={() =>
                        onConfigOptionChange?.(
                          selector.configId,
                          option.value as AcpConfigOptionValue
                        )
                      }
                    />
                  ))}
                </Menu.Content>
              </Menu.Submenu>
            );
          })}

          {modelPickerOptions.length > 0 ? (
            <Menu.Submenu>
              <ValueSubTrigger label={modelRowLabel} value={modelLabel} />
              <Menu.Content
                {...submenuPlacement}
                // Lift the 28px search field + 4px gap above the trigger so the
                // option area, not the input, starts beside the Model row.
                {...COMPACT_OPTION_SUBMENU_BOUNDS}
                alignOffset={shouldOfferOptionSearch(modelPickerOptions.length) ? -32 : 0}
                // The popup is already a column: holding its own overflow keeps the
                // search row put while only the options under it scroll.
                xstyle={[styles.compactOption, styles.noOverflowY]}
              >
                {/* Menu.Content's style prop sizes the positioner, so cap
                    the list inside the popup to keep its measured height accurate. */}
                <div {...stylex.props(styles.modelList)}>
                  <MenuOptionSearchList
                    options={modelPickerOptions}
                    onSelect={(opt) => handleModelSelect(opt.value)}
                    searchAnalyticsPicker="model"
                    searchPlaceholder={modelSearchPlaceholder}
                    emptyText={modelSearchEmptyLabel}
                    renderOption={(opt, select) => (
                      <OptionItem
                        key={opt.value}
                        label={opt.label}
                        selected={opt.value === modelValue}
                        disabled={opt.disabled}
                        onSelect={select}
                      />
                    )}
                  />
                </div>
              </Menu.Content>
            </Menu.Submenu>
          ) : null}

          {interactionSelector ? (
            <Menu.Submenu>
              <ValueSubTrigger label={interactionSelector.label} value={interactionLabel} />
              <Menu.Content
                {...submenuPlacement}
                {...COMPACT_OPTION_SUBMENU_BOUNDS}
                xstyle={styles.compactOption}
              >
                {interactionSelector.options.map((opt) => (
                  <OptionItem
                    key={opt.value}
                    label={opt.label}
                    selected={opt.value === interactionValue}
                    disabled={opt.disabled}
                    onSelect={() =>
                      onConfigOptionChange?.(
                        interactionSelector.configId,
                        opt.value as AcpConfigOptionValue
                      )
                    }
                  />
                ))}
              </Menu.Content>
            </Menu.Submenu>
          ) : null}

          {thinkingSelector ? (
            <Menu.Submenu>
              <ValueSubTrigger label={reasoningLabel} value={thinkingLabel} />
              <Menu.Content
                {...submenuPlacement}
                {...COMPACT_OPTION_SUBMENU_BOUNDS}
                xstyle={styles.compactOption}
              >
                {thinkingSelector.options.map((opt) => (
                  <OptionItem
                    key={opt.value}
                    label={opt.label}
                    selected={opt.value === thinkingValue}
                    disabled={opt.disabled}
                    onSelect={() =>
                      onConfigOptionChange?.(
                        thinkingSelector.configId,
                        opt.value as AcpConfigOptionValue
                      )
                    }
                  />
                ))}
              </Menu.Content>
            </Menu.Submenu>
          ) : null}

          {speedTierSelector ? (
            <Menu.Submenu>
              <ValueSubTrigger label={speedTierSelector.label} value={speedTierLabel} />
              <Menu.Content {...submenuPlacement} xstyle={compactOptionSubmenuStyles.bounds}>
                {speedTierSelector.options.map((opt) => (
                  <OptionItem
                    key={opt.value}
                    label={opt.label}
                    selected={opt.value === speedTierValue}
                    disabled={opt.disabled}
                    onSelect={() =>
                      onConfigOptionChange?.(
                        speedTierSelector.configId,
                        opt.value as AcpConfigOptionValue
                      )
                    }
                  />
                ))}
              </Menu.Content>
            </Menu.Submenu>
          ) : null}

          {planSelector || fastSelector || toggleSelectors.length > 0 ? <Menu.Separator /> : null}
          {planSelector ? (
            <ToggleItem
              icon={
                <ListChecks
                  {...stylex.props(surface.glyph16)}
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
              }
              label={planRowLabel}
              checked={planOn}
              onToggle={() =>
                onConfigOptionChange?.(
                  planSelector.configId,
                  togglePlanModeSelectorValue(
                    planSelector,
                    configOptionValues?.[planSelector.configId]
                  )
                )
              }
            />
          ) : null}
          {fastSelector ? (
            <ToggleItem
              icon={<Zap {...stylex.props(surface.glyph16)} strokeWidth={1.5} aria-hidden="true" />}
              label={fastRowLabel}
              checked={fastOn}
              onToggle={() =>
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
              <ToggleItem
                key={selector.configId}
                icon={
                  <Sparkles
                    {...stylex.props(surface.glyph16)}
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                }
                label={selector.label}
                checked={checked}
                onToggle={() =>
                  onConfigOptionChange?.(
                    selector.configId,
                    toggleOnOffConfigOptionValue(selector, configOptionValues?.[selector.configId])
                  )
                }
              />
            );
          })}
        </div>
      </Menu.Content>
    </Menu.Root>
  );

  /* The values a Role pins, stated but INERT: only the Role itself is a control,
     because changing one of these by hand is what stops the configuration being
     that Role — and a knob that silently unnames the thing beside it is a trap.
     The Detailed tab is where they are changed. */
  const roleConfigFace =
    selectedRole && configFaceParts.length > 0 ? (
      <span {...stylex.props(surface.faceInert)}>{withFaceDots(configFaceParts, false)}</span>
    ) : null;

  return roleConfigFace ? (
    <>
      {menu}
      {roleConfigFace}
    </>
  ) : (
    menu
  );
}

function FaceDot() {
  return (
    <span aria-hidden="true" {...stylex.props(surface.faceDot)}>
      ·
    </span>
  );
}

/* ── Permission mode (standalone button) ─────────────────────────────── */

function PermissionModeItem({
  option,
  selected,
  onSelect,
}: {
  option: AcpSessionSelectOption;
  selected: boolean;
  onSelect: () => void;
}) {
  const item = (
    <Menu.Item
      disabled={option.disabled}
      onClick={onSelect}
      icon={permissionModeIcon(option.value)}
      endContent={selected ? <Check {...stylex.props(surface.glyph14)} aria-hidden="true" /> : null}
    >
      {option.label}
    </Menu.Item>
  );
  if (!option.description) return item;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger delay={300} render={item} />
      <Tooltip.Content
        side="right"
        align="start"
        className={stylex.props(styles.permissionTooltip).className}
      >
        {option.description}
      </Tooltip.Content>
    </Tooltip.Root>
  );
}

/* Warning-tone modes (full access / skip permissions) share the amber shield
   with the mobile face; everything else keeps its neutral per-mode icon. */
function permissionModeIcon(modeId: string | null): ReactNode {
  const face = classifyPermissionModeFace(modeId);
  if (face.kind !== 'hidden' && face.tone === 'warning') {
    return (
      <ShieldAlert
        {...stylex.props(surface.glyph16, surface.faceWarning)}
        strokeWidth={1.5}
        aria-hidden="true"
      />
    );
  }
  return getPermissionModeIcon(modeId);
}

export type DesktopPermissionModeButtonProps = {
  disabled?: boolean;
  modeOptions: ReadonlyArray<AcpSessionSelectOption>;
  selectedModeId: string | null;
  onModeChange?: (value: string) => void;
  configOptionSelectors?: AcpConfigOptionSelector[];
  configOptionValues?: Record<string, AcpConfigOptionValue>;
  onConfigOptionChange?: (configId: string, value: AcpConfigOptionValue) => void;
  /** See `DesktopRunConfigMenuProps.menuSide`. */
  menuSide?: 'top';
  /**
   * The agent's synced default permission for new conversations. When given,
   * the menu offers to make the current value that default, or to clear it.
   */
  permissionDefault?: {
    value: (source: PermissionDefaultSource) => string | null;
    onChange: (source: PermissionDefaultSource, value: string | null) => void;
  };
};

export function DesktopPermissionModeButton({
  modeOptions,
  selectedModeId,
  onModeChange,
  configOptionSelectors = [],
  configOptionValues,
  onConfigOptionChange,
  disabled = false,
  menuSide,
  permissionDefault,
}: DesktopPermissionModeButtonProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (disabled && open) setOpen(false);
  const face = useMemo(
    () =>
      resolvePermissionModeFace({
        modeOptions,
        selectedModeId,
        configOptionSelectors,
        configOptionValues,
      }),
    [configOptionSelectors, configOptionValues, modeOptions, selectedModeId]
  );
  const { options, value, label, source } = face;
  const controlLabel = permissionModeControlLabel(face, t);
  const ariaLabel = label ? `${controlLabel}: ${label}` : controlLabel;

  if (options.length === 0) return null;

  const handleSelect = (next: string) => {
    if (source?.kind === 'configOption') {
      onConfigOptionChange?.(source.configId, next as AcpConfigOptionValue);
    } else if (source?.kind === 'modeId') {
      onModeChange?.(next);
    }
  };

  return (
    <Menu.Root open={open} onOpenChange={setOpen}>
      {/* Icon only: every mode has an icon (warning modes the amber shield),
          and a label such as "Bypass permissions" took most of the control
          row. The mode's name is the tooltip and the accessible name. */}
      <Menu.Trigger
        disabled={disabled}
        aria-label={ariaLabel}
        title={ariaLabel}
        render={<ComposerFooterTrigger icon />}
      >
        {permissionModeIcon(value ?? null)}
      </Menu.Trigger>
      <Menu.Content
        align="start"
        minWidth="calc(var(--spacing) * 44)"
        maxWidth="calc(var(--spacing) * 64)"
        xstyle={styles.compactOption}
        {...menuSideProps(menuSide)}
      >
        <div {...stylex.props(surface.menuList)}>
          {options.map((opt) => (
            <PermissionModeItem
              key={opt.value}
              option={opt}
              selected={opt.value === value}
              onSelect={() => handleSelect(opt.value)}
            />
          ))}
          {permissionDefault && source && value && canBePermissionDefault(value) ? (
            <>
              <Menu.Separator />
              {permissionDefault.value(source) === value ? (
                <Menu.Item
                  icon={
                    <PinOff
                      {...stylex.props(surface.glyph16)}
                      strokeWidth={1.5}
                      aria-hidden="true"
                    />
                  }
                  onClick={() => permissionDefault.onChange(source, null)}
                >
                  {t('chat.runConfig.permissionDefaultClear', 'Stop using as default')}
                </Menu.Item>
              ) : (
                <Menu.Item
                  icon={
                    <Pin {...stylex.props(surface.glyph16)} strokeWidth={1.5} aria-hidden="true" />
                  }
                  onClick={() => permissionDefault.onChange(source, value)}
                >
                  {t('chat.runConfig.permissionDefaultSet', 'Use for new conversations')}
                </Menu.Item>
              )}
            </>
          ) : null}
        </div>
      </Menu.Content>
    </Menu.Root>
  );
}
