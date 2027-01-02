import { useMemo } from 'react';
import type { ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { ShieldCheck, Compass, GitBranch, PenLine, ShieldOff, Eye, Monitor } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { AcpSessionSelect, OptionSelector, type AcpSessionSelectOption } from '@/components/shared';
import { composerSurface } from '@/components/shared/composer-surface';
import type { OptionSelectorOption } from '@/components/shared/option-selector';
import type {
  AcpConfigOptionSelector,
  AcpConfigOptionValue,
} from '@/components/shared/acp-selector-options';
import { normalizePermissionModeId, type MachineId } from '@lody/shared';
import { useTranslation } from 'react-i18next';
import { useOnlineMachines } from '@/hooks/use-online-machines';

export type ChatLandingTone = 'light' | 'dark';

const MODE_ICON_STROKE_WIDTH = 1.5;

const styles = stylex.create({
  machineTrigger: { maxWidth: 160 },
});

/**
 * Get icon for permission mode
 */
export const getModeIcon = (modeId: string | null): ReactNode => {
  const glyph = stylex.props(composerSurface.glyph16);
  switch (modeId ? normalizePermissionModeId(modeId) : modeId) {
    case 'plan':
      return <Compass {...glyph} strokeWidth={MODE_ICON_STROKE_WIDTH} aria-hidden="true" />;
    case 'agent':
    case 'accept-edits':
      return <PenLine {...glyph} strokeWidth={MODE_ICON_STROKE_WIDTH} aria-hidden="true" />;
    case 'dont-ask':
      return <ShieldOff {...glyph} strokeWidth={MODE_ICON_STROKE_WIDTH} aria-hidden="true" />;
    case 'read-only':
      return <Eye {...glyph} strokeWidth={MODE_ICON_STROKE_WIDTH} aria-hidden="true" />;
    default:
      return <ShieldCheck {...glyph} strokeWidth={MODE_ICON_STROKE_WIDTH} aria-hidden="true" />;
  }
};

export interface ModeSelectorProps {
  value: string | null;
  onChange: (value: string) => void;
  options: AcpSessionSelectOption[];
  tone: ChatLandingTone;
  disabled?: boolean;
}

/**
 * Mode selector component for ChatLanding
 */
export function ModeSelector({
  value,
  onChange,
  options,
  tone,
  disabled = false,
}: ModeSelectorProps) {
  const { t } = useTranslation();
  if (options.length === 0) {
    return null;
  }
  const modeLabel = t('chat.runConfig.modeLabel', 'Mode');
  const currentModeLabel = options.find((option) => option.value === value)?.label;
  const triggerTitle = currentModeLabel ? `${modeLabel}: ${currentModeLabel}` : modeLabel;

  return (
    <AcpSessionSelect
      tone={tone}
      variant="compact"
      value={value}
      onChange={onChange}
      options={options}
      placeholder={modeLabel}
      disabled={disabled || options.length === 0}
      align="start"
      icon={getModeIcon(value)}
      // Icon only (every mode has one): the mode's name is the tooltip. A label
      // such as "Bypass permissions" otherwise took most of the control row.
      iconOnly
      ariaLabel={modeLabel}
      triggerTitle={triggerTitle}
    />
  );
}

export interface ModelSelectorProps {
  value: string | null;
  onChange: (value: string) => void;
  options: AcpSessionSelectOption[];
  tone?: ChatLandingTone;
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
}

/**
 * Model selector component for ChatLanding
 */
export function ModelSelector({
  value,
  onChange,
  options,
  tone = 'light',
  placeholder,
  ariaLabel,
  disabled = false,
}: ModelSelectorProps) {
  const { t } = useTranslation();
  if (options.length === 0) {
    return null;
  }

  return (
    <AcpSessionSelect
      tone={tone}
      value={value}
      onChange={onChange}
      options={options}
      placeholder={placeholder ?? t('chat.runConfig.modelLabel', 'Model')}
      disabled={disabled || options.length === 0}
      align="start"
      ariaLabel={ariaLabel ?? t('chat.runConfig.modelLabel', 'Model')}
    />
  );
}

export interface ConfigOptionSelectorsProps {
  selectors: AcpConfigOptionSelector[];
  values: Record<string, AcpConfigOptionValue>;
  onChange: (configId: string, value: AcpConfigOptionValue) => void;
  tone?: ChatLandingTone;
}

/**
 * Renders dynamic config option selectors from the agent's configOptions.
 */
export function ConfigOptionSelectors({
  selectors,
  values,
  onChange,
  tone = 'light',
}: ConfigOptionSelectorsProps) {
  if (selectors.length === 0) return null;
  return (
    <>
      {selectors.map((selector) =>
        selector.type === 'select' ? (
          <AcpSessionSelect
            key={selector.configId}
            tone={tone}
            value={(values[selector.configId] as string | undefined) ?? selector.currentValue}
            onChange={(v) => onChange(selector.configId, v)}
            options={selector.options}
            placeholder={selector.label}
            disabled={selector.options.length === 0}
            align="start"
            showDescription
            ariaLabel={selector.label}
          />
        ) : null
      )}
    </>
  );
}

export interface BranchSelectorProps {
  value: string | null;
  /** Display label for `value` when `options` does not currently include it. */
  valueLabel?: string;
  onChange: (value: string) => void;
  options: AcpSessionSelectOption[];
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  loading?: boolean;
  loadingText?: string;
  className?: string;
  xstyle?: stylex.StyleXStyles;
  contentClassName?: string;
  contentXstyle?: stylex.StyleXStyles;
  hasMore?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSearchQueryChange?: (query: string) => void;
  remoteSearchable?: boolean;
  disableClientFilter?: boolean;
  onReachEnd?: () => void;
  footer?: ReactNode;
}

/**
 * Branch selector component for ChatLanding.
 */
export function BranchSelector({
  value,
  valueLabel,
  onChange,
  options,
  placeholder: placeholderProp,
  searchPlaceholder,
  emptyText,
  disabled = false,
  loading = false,
  loadingText: loadingTextProp,
  className,
  xstyle,
  contentClassName,
  contentXstyle,
  hasMore = false,
  onOpenChange,
  onSearchQueryChange,
  remoteSearchable = false,
  disableClientFilter = false,
  onReachEnd,
  footer,
}: BranchSelectorProps) {
  const { t } = useTranslation();
  const placeholder = placeholderProp ?? t('chat.mobileNewChat.branchLabel', 'Branch');
  const loadingText = loadingTextProp ?? t('chat.branchLoading', 'Loading branches...');
  const showTriggerLoading = loading && options.length === 0 && !value;
  return (
    <OptionSelector
      value={value}
      onSelect={(option) => onChange(option.value)}
      options={options}
      placeholder={placeholder}
      disabled={disabled || showTriggerLoading || (!remoteSearchable && options.length === 0)}
      align="start"
      side="top"
      avoidCollisions={false}
      placeholderIcon={GitBranch}
      searchable={remoteSearchable || (!showTriggerLoading && (hasMore || options.length > 6))}
      searchPlaceholder={searchPlaceholder}
      emptyText={loading && options.length === 0 ? loadingText : emptyText}
      onOpenChange={onOpenChange}
      onQueryChange={onSearchQueryChange}
      disableClientFilter={disableClientFilter}
      onReachEnd={hasMore ? onReachEnd : undefined}
      footer={footer}
      appearance="toolbar"
      size="sm"
      className={className}
      xstyle={xstyle}
      contentClassName={contentClassName}
      contentXstyle={contentXstyle}
      contentMinWidth="20rem"
      contentMaxWidth="min(36rem, calc(100vw - 2rem))"
      renderTriggerValue={(option) => (
        <>
          {showTriggerLoading ? (
            <Spinner size="small" label={null} />
          ) : (
            <GitBranch {...stylex.props(composerSurface.glyph16)} aria-hidden="true" />
          )}
          <span {...stylex.props(composerSurface.truncate)}>
            {showTriggerLoading
              ? loadingText
              : (option?.label ?? valueLabel ?? value ?? placeholder ?? '')}
          </span>
        </>
      )}
      renderOption={(option) => (
        <span
          {...stylex.props(
            composerSurface.rowText,
            !!option.description && composerSurface.rowTextStacked
          )}
        >
          <span {...stylex.props(composerSurface.rowLabelWrap)}>{option.label}</span>
          {option.description && (
            <span {...stylex.props(composerSurface.rowDescription)}>{option.description}</span>
          )}
        </span>
      )}
      showChevron={false}
    />
  );
}

export interface MachineSelectorProps {
  value: MachineId | null;
  onChange: (machineId: MachineId) => void;
  disabled?: boolean;
  /**
   * When true, the selector renders a loading placeholder instead of being
   * hidden — used during initial app launch while machine/agent metadata is
   * still arriving so the picker slot does not flicker in/out.
   */
  loading?: boolean;
  className?: string;
  xstyle?: stylex.StyleXStyles;
  /** Restrict selectable machines to these IDs. */
  allowedMachineIds?: MachineId[];
}

/**
 * Machine selector component for ChatLanding.
 * Shows online machines as a standalone dropdown.
 */
export function MachineSelector({
  value,
  onChange,
  disabled = false,
  loading = false,
  className,
  xstyle,
  allowedMachineIds,
}: MachineSelectorProps) {
  const { t } = useTranslation();
  const onlineMachines = useOnlineMachines(allowedMachineIds);
  const machineOptions = useMemo<OptionSelectorOption<string>[]>(() => {
    return onlineMachines.map((m) => ({
      value: m.id,
      label: m.name,
    }));
  }, [onlineMachines]);

  if (!loading && machineOptions.length === 0) {
    return null;
  }

  const placeholder = t('chat.machineSelector.placeholder', 'Machine');
  const loadingText = t('chat.machineSelector.loading', 'Loading machine...');

  return (
    <OptionSelector
      value={value ?? undefined}
      options={machineOptions}
      onSelect={(option) => onChange(option.value as MachineId)}
      placeholder={placeholder}
      placeholderIcon={Monitor}
      disabled={disabled || loading || machineOptions.length === 0}
      align="start"
      searchable={!loading && machineOptions.length > 5}
      searchPlaceholder={t('chat.machineSelector.searchPlaceholder', 'Search machines')}
      emptyText={t('chat.machineSelector.emptyText', 'No machines online')}
      appearance="toolbar"
      size="sm"
      className={className}
      xstyle={[styles.machineTrigger, xstyle]}
      contentWidth="calc(var(--spacing) * 56)"
      renderTriggerValue={(option) => (
        <>
          {loading ? (
            <Spinner size="small" label={null} />
          ) : (
            <Monitor
              {...stylex.props(composerSurface.glyph14, composerSurface.hint)}
              aria-hidden="true"
            />
          )}
          <span {...stylex.props(composerSurface.truncate)} title={option?.label}>
            {loading ? loadingText : (option?.label ?? placeholder)}
          </span>
        </>
      )}
      renderOption={(option) => (
        <>
          <span {...stylex.props(composerSurface.rowIcon)}>
            <Monitor {...stylex.props(composerSurface.glyph16)} aria-hidden="true" />
          </span>
          <span {...stylex.props(composerSurface.rowLabel)}>{option.label}</span>
        </>
      )}
    />
  );
}
