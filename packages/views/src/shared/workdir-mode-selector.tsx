import { popup } from '@lody/ui/popup/popup.tokens.stylex';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { control, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { ChevronDown, Folder, GitBranch } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Menu as UiMenu } from '@lody/ui/menu';
import { Spinner } from '@lody/ui/spinner';
import { Tooltip } from '@lody/ui/tooltip';
import { Checkbox } from '@lody/ui/checkbox';
import type { ComponentProps, ReactNode } from 'react';
import { withClassName } from '../lib/stylex';

const styles = stylex.create({
  checkboxPill: {
    display: 'flex',
    alignItems: 'center',
    height: '24px',
    flexShrink: 0,
    gap: space[1.5],
    paddingInline: space[2],
    borderRadius: radius.mini,
    backgroundColor: {
      default: colors.secondaryBackground,
      ':hover': popup.highlight,
    },
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 400,
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    userSelect: 'none',
    cursor: 'pointer',
    transitionProperty:
      'color, background-color, border-color, text-decoration-color, fill, stroke',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  checkboxPillDisabled: {
    cursor: 'not-allowed',
    backgroundColor: { default: colors.secondaryBackground, ':hover': colors.secondaryBackground },
    color: { default: colors.secondaryLabel, ':hover': colors.secondaryLabel },
  },
  checkboxPillContext: {
    borderRadius: 0,
    backgroundColor: {
      default: 'transparent',
      ':hover': popup.highlight,
    },
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.label,
    },
  },
  checkboxPillContextDisabled: {
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.secondaryLabel,
    },
  },
  tooltipTrigger: { display: 'inline-flex' },
  tooltipCopy: { maxWidth: '288px' },
  readOnlyTrigger: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    height: control.small,
    gap: space[1.5],
    paddingInline: field.paddingXSmall,
    borderRadius: radius.small,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    letterSpacing: text.controlTracking,
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
    userSelect: 'none',
  },
  selectedIcon: { width: '14px', height: '14px', flexShrink: 0 },
  selectedLabel: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
  },
  chevron: { width: '14px', height: '14px', flexShrink: 0, opacity: 0.7 },
});

export type WorkdirMode = 'local' | 'worktree';

export type WorkdirMenuPrimitives = {
  Root: (props: ComponentProps<typeof UiMenu.Root>) => ReactNode;
  Trigger: typeof UiMenu.Trigger;
  Content: typeof UiMenu.Content;
  RadioGroup: typeof UiMenu.RadioGroup;
  RadioItem: typeof UiMenu.RadioItem;
};

export interface WorkdirModeSelectorProps {
  tone: 'light' | 'dark';
  mode: WorkdirMode;
  onModeChange?: (next: WorkdirMode) => void;
  worktreeAvailable: boolean;
  worktreeUnavailableReason?: string;
  modal?: boolean;
  Menu?: WorkdirMenuPrimitives;
}

export interface WorktreeCheckboxPillProps {
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
  loading?: boolean;
  disabledReason?: string;
  surface?: 'default' | 'context';
  className?: string;
}

export function WorktreeCheckboxPill({
  checked,
  onCheckedChange,
  disabled = false,
  loading = false,
  disabledReason,
  surface = 'default',
  className,
}: WorktreeCheckboxPillProps) {
  const { t } = useTranslation();
  const isDisabled = disabled || loading;
  const controlNode = (
    <label
      aria-busy={loading || undefined}
      {...withClassName(
        stylex.props(
          styles.checkboxPill,
          isDisabled && styles.checkboxPillDisabled,
          surface === 'context' && styles.checkboxPillContext,
          surface === 'context' && isDisabled && styles.checkboxPillContextDisabled
        ),
        className
      )}
    >
      {loading ? (
        <Spinner size="small" label={t('chat.workdir.loading', 'Loading Git status…')} />
      ) : (
        <Checkbox
          checked={checked}
          onCheckedChange={(next) => onCheckedChange?.(next)}
          disabled={isDisabled}
          aria-label={t('chat.workdir.worktreeToggle', 'Use worktree')}
        />
      )}
      <span>{t('chat.workdir.worktreePill', 'worktree')}</span>
    </label>
  );

  const tooltipMessage =
    disabledReason ??
    t(
      'chat.workdir.worktreeEnabledTooltip',
      'Runs this conversation in an isolated Git worktree branch without modifying your current checkout.'
    );

  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        delay={400}
        render={<span {...stylex.props(styles.tooltipTrigger)}>{controlNode}</span>}
      />
      <Tooltip.Content side="top">
        <span {...stylex.props(styles.tooltipCopy)}>{tooltipMessage}</span>
      </Tooltip.Content>
    </Tooltip.Root>
  );
}

const modeIcon = {
  local: Folder,
  worktree: GitBranch,
} as const;

export function WorkdirModeSelector({
  mode,
  onModeChange,
  worktreeAvailable,
  worktreeUnavailableReason,
  modal,
  Menu = UiMenu,
}: WorkdirModeSelectorProps) {
  const { t } = useTranslation();
  const readOnly = !onModeChange;
  const selectedMode = mode === 'worktree' && worktreeAvailable ? 'worktree' : 'local';
  const SelectedIcon = modeIcon[selectedMode];
  const options: Array<{
    value: WorkdirMode;
    label: string;
    description?: string;
    disabled?: boolean;
  }> = [
    {
      value: 'local',
      label: t('chat.workdir.local', 'Local'),
      description: t('chat.workdir.localDescription', 'Use the original local project folder.'),
    },
    {
      value: 'worktree',
      label: t('chat.workdir.worktree', 'Worktree'),
      description:
        worktreeUnavailableReason ??
        t('chat.workdir.worktreeDescription', 'Create an isolated git worktree for this session.'),
      disabled: !worktreeAvailable,
    },
  ];
  const selectedOption = options.find((option) => option.value === selectedMode) ?? options[0]!;

  const triggerContent = (
    <>
      <SelectedIcon {...stylex.props(styles.selectedIcon)} />
      <span {...stylex.props(styles.selectedLabel)}>{selectedOption.label}</span>
      {!readOnly ? <ChevronDown {...stylex.props(styles.chevron)} /> : null}
    </>
  );

  if (readOnly) {
    return (
      <Tooltip.Root>
        <Tooltip.Trigger
          delay={500}
          render={
            <span {...stylex.props(styles.tooltipTrigger)}>
              <span
                {...stylex.props(styles.readOnlyTrigger)}
                aria-label={t('chat.workdir.selectorLabel', 'Working directory mode')}
              >
                {triggerContent}
              </span>
            </span>
          }
        />
        <Tooltip.Content side="top">
          {t('chat.workdir.readOnly', 'Working directory mode cannot be changed after creation.')}
        </Tooltip.Content>
      </Tooltip.Root>
    );
  }

  const trigger = (
    <Button
      type="button"
      variant="ghost"
      size="small"
      aria-label={t('chat.workdir.selectorLabel', 'Working directory mode')}
    >
      {triggerContent}
    </Button>
  );

  return (
    <Menu.Root modal={modal}>
      <Menu.Trigger render={trigger}>{trigger}</Menu.Trigger>
      <Menu.Content align="end" width="compact">
        <Menu.RadioGroup
          value={selectedMode}
          onValueChange={(next) => onModeChange(next as WorkdirMode)}
        >
          {options.map((option) => {
            const Icon = modeIcon[option.value];
            const item = (
              <Menu.RadioItem
                key={option.value}
                value={option.value}
                disabled={option.disabled}
                icon={Icon}
                indicator="check"
                indicatorSide="end"
              >
                {option.label}
              </Menu.RadioItem>
            );

            if (option.description) {
              return (
                <Tooltip.Root key={option.value}>
                  <Tooltip.Trigger delay={500} render={item} />
                  <Tooltip.Content side="left">{option.description}</Tooltip.Content>
                </Tooltip.Root>
              );
            }
            return item;
          })}
        </Menu.RadioGroup>
      </Menu.Content>
    </Menu.Root>
  );
}
