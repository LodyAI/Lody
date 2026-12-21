import type { ReactNode } from 'react';
import { ArrowUp, GitBranch, Github, ShieldCheck, Zap, ZapOff } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Toggle } from '@lody/ui/toggle';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { withClassName } from '../lib/stylex';
import { StackedZapIcon } from '../icons/stacked-zap-icon';
import { composerSurface } from './composer-surface';
import { OptionSelector, type OptionSelectorOption } from './option-selector';

const styles = stylex.create({
  shell: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  contextRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
  },
  box: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[3],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: 'hsl(var(--composer))',
    boxShadow: shadow.card,
  },
  input: {
    width: '100%',
    minHeight: '56px',
    resize: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    outlineStyle: 'none',
    '::placeholder': { color: colors.tertiaryLabel },
  },
  footer: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  footerLeft: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
  },
  footerRight: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
  },
  chip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    height: '28px',
    borderRadius: radius.small,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
    paddingInline: space[2],
    fontSize: text.footnoteSize,
    fontWeight: 500,
    color: colors.label,
  },
  chipMuted: {
    color: colors.secondaryLabel,
    fontWeight: 400,
  },
  fastToggle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
  },
  glyph14: { width: '14px', height: '14px', flexShrink: 0 },
});

export interface RepoBranchPickerBarProps {
  repositories: OptionSelectorOption<string>[];
  selectedRepo?: string | null;
  onSelectRepo: (repo: string) => void;
  branches: OptionSelectorOption<string>[];
  selectedBranch?: string | null;
  onSelectBranch: (branch: string) => void;
  repoPlaceholder?: string;
  branchPlaceholder?: string;
  trailingSlot?: ReactNode;
  className?: string;
}

export function RepoBranchPickerBar({
  repositories,
  selectedRepo,
  onSelectRepo,
  branches,
  selectedBranch,
  onSelectBranch,
  repoPlaceholder,
  branchPlaceholder,
  trailingSlot,
  className,
}: RepoBranchPickerBarProps) {
  const { t } = useTranslation();
  return (
    <div {...withClassName(stylex.props(styles.contextRow), className)}>
      <OptionSelector
        appearance="field"
        size="sm"
        value={selectedRepo}
        options={repositories}
        placeholder={repoPlaceholder ?? t('composer.selectRepository', 'Select repository')}
        placeholderIcon={Github}
        searchable
        onSelect={(option) => onSelectRepo(option.value)}
      />
      <OptionSelector
        appearance="field"
        size="sm"
        value={selectedBranch}
        options={branches}
        placeholder={branchPlaceholder ?? t('composer.selectBranch', 'Select branch')}
        placeholderIcon={GitBranch}
        searchable
        onSelect={(option) => onSelectBranch(option.value)}
      />
      {trailingSlot}
    </div>
  );
}

export interface RunConfigTriggerChipProps {
  icon?: ReactNode;
  modelLabel: string;
  thinkingLabel?: string;
  permissionLabel?: string;
  className?: string;
}

export function RunConfigTriggerChip({
  icon,
  modelLabel,
  thinkingLabel,
  permissionLabel,
  className,
}: RunConfigTriggerChipProps) {
  return (
    <div {...withClassName(stylex.props(styles.footerLeft), className)}>
      <span {...stylex.props(styles.chip)}>
        {icon}
        <span>{modelLabel}</span>
        {thinkingLabel ? <span {...stylex.props(styles.chipMuted)}>· {thinkingLabel}</span> : null}
      </span>
      {permissionLabel ? (
        <span {...stylex.props(styles.chip, styles.chipMuted)}>
          <ShieldCheck {...stylex.props(styles.glyph14)} aria-hidden="true" />
          <span>{permissionLabel}</span>
        </span>
      ) : null}
    </div>
  );
}

export type FastModeTier = 'off' | 'fast' | 'ultrafast';

export interface FastModeToggleViewProps {
  tier: FastModeTier;
  onTierChange?: (next: FastModeTier) => void;
  label?: string;
  activeLabel?: string;
  disabled?: boolean;
  className?: string;
}

export function FastModeToggleView({
  tier,
  onTierChange,
  label: labelProp,
  activeLabel,
  disabled = false,
  className,
}: FastModeToggleViewProps) {
  const { t } = useTranslation();
  const label = labelProp ?? t('chat.runConfig.fastLabel', 'Fast');
  const active = tier !== 'off';
  const nextTier: FastModeTier = tier === 'off' ? 'fast' : tier === 'fast' ? 'ultrafast' : 'off';

  return (
    <Toggle
      pressed={active}
      disabled={disabled}
      onPressedChange={() => onTierChange?.(nextTier)}
      aria-label={label}
      className={className}
    >
      <span {...stylex.props(styles.fastToggle)}>
        {tier === 'ultrafast' ? (
          <StackedZapIcon
            {...stylex.props(composerSurface.glyph16)}
            strokeWidth={1.8}
            aria-hidden="true"
          />
        ) : active ? (
          <Zap {...stylex.props(composerSurface.glyph16)} strokeWidth={1.8} aria-hidden="true" />
        ) : (
          <ZapOff {...stylex.props(composerSurface.glyph16)} strokeWidth={1.8} aria-hidden="true" />
        )}
        <span>{label}</span>
        {active && activeLabel ? <span>· {activeLabel}</span> : null}
      </span>
    </Toggle>
  );
}

export interface ComposerShellProps {
  value: string;
  onChange?: (value: string) => void;
  onSubmit?: () => void;
  placeholder?: string;
  headerSlot?: ReactNode;
  footerLeft?: ReactNode;
  footerRight?: ReactNode;
  submitLabel?: string;
  disabled?: boolean;
  className?: string;
}

export function ComposerShell({
  value,
  onChange,
  onSubmit,
  placeholder,
  headerSlot,
  footerLeft,
  footerRight,
  submitLabel: submitLabelProp,
  disabled = false,
  className,
}: ComposerShellProps) {
  const { t } = useTranslation();
  const submitLabel = submitLabelProp ?? t('chat.send', 'Send');
  return (
    <div {...withClassName(stylex.props(styles.shell), className)}>
      {headerSlot}
      <div {...stylex.props(styles.box)}>
        <textarea
          value={value}
          onChange={(e) => onChange?.(e.target.value)}
          placeholder={placeholder}
          disabled={disabled}
          rows={2}
          {...stylex.props(styles.input)}
        />
        <div {...stylex.props(styles.footer)}>
          <div {...stylex.props(styles.footerLeft)}>{footerLeft}</div>
          <div {...stylex.props(styles.footerRight)}>
            {footerRight}
            <Button
              type="button"
              variant="primary"
              size="small"
              icon
              disabled={disabled || !value.trim()}
              onClick={onSubmit}
              aria-label={submitLabel}
            >
              <ArrowUp {...stylex.props(styles.glyph14)} />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
