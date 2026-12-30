import { useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Clock,
  GitMerge,
  GitPullRequestArrow,
  Info,
  Plus,
  Rocket,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Dialog } from '@lody/ui/dialog';
import { Toggle } from '@lody/ui/toggle';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import {
  formatPullRequestShortLabel,
  isAutoDeliveryMarkingPrReady,
  parsePullRequestUrl,
  type GitHostInstanceDescriptor,
  type GitHostKind,
  type SessionAutoDelivery,
} from '@lody/shared';
import type { AutoDeliverMergeMethod, AutoDeliverOptions } from '@lody/shared/automations';
import { formatLocalizedRelativeTime } from '@/lib/format-relative-time';
import type { SessionInfoBarAutoDeliveryDisabledReason } from './session-info-action-state';
import { themeColors } from '../../style/theme-colors.stylex';
import { themeFontWeight, themeRadius } from '../../style/theme-scale.stylex';
import {
  SessionAutomationNoteFooterSpacer,
  SessionAutomationNoteNudge,
  SessionAutomationNoteRow,
  SessionAutomationNoteShell,
  SessionAutomationTweakRow,
} from './session-continuation-note';
import type { SessionContinuationTone } from './session-continuation';

/** Fix CI, resolve conflicts, and merge on by default (using repository default merge method). */
export const DEFAULT_AUTO_DELIVER_OPTIONS: AutoDeliverOptions = {
  fixCi: true,
  resolveConflicts: true,
  merge: true,
  mergeMethod: 'auto',
};

const OPTION_ROWS = [
  {
    key: 'fixCi',
    icon: Wrench,
    labelKey: 'sessions.autoDelivery.option.fixCi',
    label: 'Fix CI',
  },
  {
    key: 'resolveConflicts',
    icon: GitMerge,
    labelKey: 'sessions.autoDelivery.option.resolveConflicts',
    label: 'Fix conflicts',
  },
  {
    key: 'merge',
    icon: GitPullRequestArrow,
    labelKey: 'sessions.autoDelivery.option.merge',
    label: 'Merge',
  },
] as const satisfies ReadonlyArray<{
  key: 'fixCi' | 'resolveConflicts' | 'merge';
  icon: LucideIcon;
  labelKey: string;
  label: string;
}>;

const MERGE_METHODS = [
  { value: 'auto', labelKey: 'sessions.autoDelivery.mergeMethod.auto', label: 'Default' },
  { value: 'squash', labelKey: 'sessions.autoDelivery.mergeMethod.squash', label: 'Squash' },
  { value: 'merge', labelKey: 'sessions.autoDelivery.mergeMethod.merge', label: 'Merge' },
  { value: 'rebase', labelKey: 'sessions.autoDelivery.mergeMethod.rebase', label: 'Rebase' },
] as const satisfies ReadonlyArray<{
  value: AutoDeliverMergeMethod;
  labelKey: string;
  label: string;
}>;

const styles = stylex.create({
  optionsStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
  },
  options: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1],
  },
  subRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
  },
  subRowIndented: {
    paddingInlineStart: 34,
    paddingBottom: space[1],
  },
  subLabel: {
    color: colors.tertiaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
  },
  dialogRows: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
  },
  dialogPrSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    paddingTop: space[1],
  },
  popoverSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  noPrCallout: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    paddingBlock: '10px',
    paddingInline: space[3],
    borderRadius: themeRadius.lg,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: themeColors.border,
    backgroundColor: 'hsl(var(--muted) / 0.55)',
    color: themeColors.mutedForeground,
  },
  noPrCalloutIcon: {
    flexShrink: 0,
    marginTop: '2px',
    color: colors.secondaryLabel,
  },
  noPrCalloutContent: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
  },
  noPrCalloutTitle: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: themeFontWeight.semibold,
    color: themeColors.foreground,
  },
  noPrCalloutBody: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: themeColors.mutedForeground,
  },
  dialogTitleRow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
  },
  dialogTitleIcon: {
    color: themeColors.mutedForeground,
    flexShrink: 0,
  },
  dialogTitleIconActive: {
    color: themeColors.statusSuccess,
  },
  dialogRowsMuted: {
    opacity: 0.55,
  },
});

function MergeMethodSelector({
  value,
  onChange,
  disabled,
  size = 'mini',
  indented = false,
}: {
  value: AutoDeliverMergeMethod;
  onChange: (method: AutoDeliverMergeMethod) => void;
  disabled?: boolean;
  size?: 'mini' | 'small';
  indented?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.subRow, indented && styles.subRowIndented)}>
      <span {...stylex.props(styles.subLabel)}>
        {t('sessions.autoDelivery.mergeMethod.label', 'Merge method')}
      </span>
      <div {...stylex.props(styles.options)}>
        {MERGE_METHODS.map((method) => (
          <Toggle
            key={method.value}
            size={size}
            shape="pill"
            data-auto-delivery-merge-method={method.value}
            pressed={value === method.value}
            disabled={disabled}
            onPressedChange={(pressed) => {
              if (pressed) onChange(method.value);
            }}
          >
            {t(method.labelKey, method.label)}
          </Toggle>
        ))}
      </div>
    </div>
  );
}

/** The steps and optional merge method a user hands to Auto delivery. */
export function AutoDeliveryOptionsFields({
  value,
  onChange,
  disabled,
  size = 'small',
}: {
  value: AutoDeliverOptions;
  onChange: (value: AutoDeliverOptions) => void;
  disabled?: boolean;
  /** `mini` where the pills sit under a menu row or inside a popover. */
  size?: 'mini' | 'small';
}) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.optionsStack)}>
      <div {...stylex.props(styles.options)}>
        {OPTION_ROWS.map((row) => (
          <Toggle
            key={row.key}
            size={size}
            shape="pill"
            data-auto-delivery-option={row.key}
            pressed={value[row.key]}
            disabled={disabled}
            onPressedChange={(pressed) => onChange({ ...value, [row.key]: pressed })}
          >
            {value[row.key] ? (
              <Check size={12} strokeWidth={2.25} aria-hidden="true" />
            ) : (
              <Plus size={12} strokeWidth={2.25} aria-hidden="true" />
            )}
            {t(row.labelKey, row.label)}
          </Toggle>
        ))}
      </div>
      {value.merge ? (
        <MergeMethodSelector
          size="mini"
          value={value.mergeMethod ?? 'auto'}
          disabled={disabled}
          onChange={(mergeMethod) => onChange({ ...value, mergeMethod })}
        />
      ) : null}
    </div>
  );
}

export type AutoDeliveryPullRequestChoice = {
  url: string;
  label: string;
};

export type AutoDeliveryStartPrState =
  | {
      kind: 'linked';
      openPullRequests: readonly [
        AutoDeliveryPullRequestChoice,
        ...AutoDeliveryPullRequestChoice[],
      ];
    }
  | {
      kind: 'no-pr-has-changes';
      onCreatePrOnly?: () => void;
      createPrDisabled?: boolean;
    }
  | { kind: 'no-pr-no-changes' };

type AutoDeliveryDialogBodyProps = {
  onOpenChange: (open: boolean) => void;
  provider?: GitHostKind;
} & (
  | {
      mode: 'manage';
      initialOptions?: AutoDeliverOptions | null;
      openPullRequests?: readonly AutoDeliveryPullRequestChoice[];
      onSave: (options: AutoDeliverOptions) => void;
      onTurnOff: () => void;
    }
  | {
      mode: 'start';
      initialOptions?: AutoDeliverOptions | null;
      prState: AutoDeliveryStartPrState;
      onStart: (options: AutoDeliverOptions) => void;
    }
);

export type AutoDeliveryDialogProps = AutoDeliveryDialogBodyProps & {
  open: boolean;
};

type AutoDeliveryDialogMode = 'manage' | 'linked' | 'no-pr-has-changes' | 'no-pr-no-changes';

function getAutoDeliveryDialogCopy(
  t: TFunction,
  provider: GitHostKind,
  mode: AutoDeliveryDialogMode
) {
  const isGitLab = provider === 'gitlab';
  const description = isGitLab
    ? t(
        'sessions.autoDelivery.descriptionMr',
        'The agent keeps this MR moving. Turns off after the merge.'
      )
    : t(
        'sessions.autoDelivery.description',
        'The agent keeps this PR moving. Turns off after the merge.'
      );
  const targetPrsLabel = isGitLab
    ? t('sessions.autoDelivery.targetMrs', 'Merge requests')
    : t('sessions.autoDelivery.targetPrs', 'Pull requests');
  const closeLabel =
    mode === 'no-pr-no-changes' ? t('common.close', 'Close') : t('common.cancel', 'Cancel');
  const createOnlyLabel = isGitLab
    ? t('sessions.autoDelivery.createMrOnly', 'Create MR only')
    : t('sessions.autoDelivery.createPrOnly', 'Create PR only');

  const callout =
    mode === 'no-pr-has-changes'
      ? {
          icon: GitPullRequestArrow,
          title: isGitLab
            ? t('sessions.autoDelivery.noMrTitle', 'This conversation is not linked to an MR yet')
            : t('sessions.autoDelivery.noPrTitle', 'This conversation is not linked to a PR yet'),
          body: isGitLab
            ? t(
                'sessions.autoDelivery.noMrHasChangesBody',
                'Changes were detected on this branch. Create an MR first, or start now to have the agent open one and continue automatically.'
              )
            : t(
                'sessions.autoDelivery.noPrHasChangesBody',
                'Changes were detected on this branch. Create a PR first, or start now to have the agent open one and continue automatically.'
              ),
        }
      : mode === 'no-pr-no-changes'
        ? {
            icon: Info,
            title: isGitLab
              ? t(
                  'sessions.autoDelivery.noMrNoChangesTitle',
                  'No MR is linked and there are no changes yet'
                )
              : t(
                  'sessions.autoDelivery.noPrNoChangesTitle',
                  'No PR is linked and there are no changes yet'
                ),
            body: isGitLab
              ? t(
                  'sessions.autoDelivery.noMrNoChangesBody',
                  'Auto delivery watches CI and merge status on a linked MR. Make changes or create an MR first, then turn it on.'
                )
              : t(
                  'sessions.autoDelivery.noPrNoChangesBody',
                  'Auto delivery watches CI and merge status on a linked PR. Make changes or create a PR first, then turn it on.'
                ),
          }
        : null;

  let submitLabel: string;
  switch (mode) {
    case 'manage':
      submitLabel = t('common.save', 'Save');
      break;
    case 'no-pr-no-changes':
      submitLabel = isGitLab
        ? t('sessions.autoDelivery.needChangesOrMr', 'Create changes or an MR first')
        : t('sessions.autoDelivery.needChangesOrPr', 'Create changes or a PR first');
      break;
    case 'no-pr-has-changes':
      submitLabel = isGitLab
        ? t('sessions.autoDelivery.createMrAndStart', 'Create MR & Start')
        : t('sessions.autoDelivery.createPrAndStart', 'Create PR & Start');
      break;
    case 'linked':
      submitLabel = t('sessions.autoDelivery.start', 'Start');
      break;
  }

  return { description, targetPrsLabel, closeLabel, createOnlyLabel, callout, submitLabel };
}

function AutoDeliveryDialogBody(props: AutoDeliveryDialogBodyProps) {
  const { onOpenChange, provider = 'github' } = props;
  const { t } = useTranslation();
  const [options, setOptions] = useState<AutoDeliverOptions>(
    () => props.initialOptions ?? DEFAULT_AUTO_DELIVER_OPTIONS
  );
  const [selectedPrUrls, setSelectedPrUrls] = useState<string[] | null>(
    () => props.initialOptions?.prUrls ?? null
  );

  const dialogMode: AutoDeliveryDialogMode =
    props.mode === 'manage' ? 'manage' : props.prState.kind;
  const openPullRequests =
    props.mode === 'manage'
      ? props.openPullRequests
      : props.prState.kind === 'linked'
        ? props.prState.openPullRequests
        : undefined;

  const blockedWithoutChanges = dialogMode === 'no-pr-no-changes';

  const multiPr = (openPullRequests?.length ?? 0) > 1;
  const validOpenUrls = multiPr ? new Set(openPullRequests!.map((pr) => pr.url)) : null;
  const activePrUrls = multiPr
    ? selectedPrUrls === null
      ? openPullRequests!.map((pr) => pr.url)
      : selectedPrUrls.filter((url) => validOpenUrls!.has(url))
    : undefined;
  const canSubmit = !blockedWithoutChanges && (!multiPr || (activePrUrls?.length ?? 0) > 0);

  const copy = getAutoDeliveryDialogCopy(t, provider, dialogMode);
  const CalloutIcon = copy.callout?.icon;

  const togglePr = (url: string, pressed: boolean) => {
    const base = activePrUrls ?? [];
    const next = pressed
      ? base.includes(url)
        ? base
        : [...base, url]
      : base.filter((item) => item !== url);
    setSelectedPrUrls(next);
  };

  // The choice shows in the conversation at once and a failure reports there, so
  // the dialog never waits for the machine that owns the setting.
  const handleSubmit = () => {
    const { prUrls: _ignoredPrUrls, ...baseOptions } = options;
    const payload: AutoDeliverOptions =
      multiPr && activePrUrls && activePrUrls.length < openPullRequests!.length
        ? { ...baseOptions, prUrls: activePrUrls }
        : baseOptions;
    onOpenChange(false);
    if (props.mode === 'manage') props.onSave(payload);
    else props.onStart(payload);
  };

  const handleTurnOff = () => {
    if (props.mode !== 'manage') return;
    onOpenChange(false);
    props.onTurnOff();
  };

  const handleCreatePrOnly = () => {
    if (
      props.mode !== 'start' ||
      props.prState.kind !== 'no-pr-has-changes' ||
      !props.prState.onCreatePrOnly
    ) {
      return;
    }
    onOpenChange(false);
    props.prState.onCreatePrOnly();
  };

  return (
    <Dialog.Content width="26rem">
      <Dialog.Header>
        <Dialog.Title>
          <span {...stylex.props(styles.dialogTitleRow)}>
            <Rocket
              size={15}
              strokeWidth={2}
              aria-hidden="true"
              {...stylex.props(
                styles.dialogTitleIcon,
                props.mode === 'manage' && styles.dialogTitleIconActive
              )}
            />
            {t('sessions.autoDelivery.title', 'Auto delivery')}
          </span>
        </Dialog.Title>
        <Dialog.Description>{copy.description}</Dialog.Description>
      </Dialog.Header>
      {copy.callout && CalloutIcon ? (
        <div
          data-auto-delivery-no-pr={
            dialogMode === 'no-pr-has-changes' ? 'has-changes' : 'no-changes'
          }
          {...stylex.props(styles.noPrCallout)}
        >
          <CalloutIcon
            size={14}
            strokeWidth={2}
            aria-hidden="true"
            {...stylex.props(styles.noPrCalloutIcon)}
          />
          <div {...stylex.props(styles.noPrCalloutContent)}>
            <div {...stylex.props(styles.noPrCalloutTitle)}>{copy.callout.title}</div>
            <div {...stylex.props(styles.noPrCalloutBody)}>{copy.callout.body}</div>
          </div>
        </div>
      ) : null}
      <div {...stylex.props(styles.dialogRows, blockedWithoutChanges && styles.dialogRowsMuted)}>
        {OPTION_ROWS.map((row) => (
          <div key={row.key}>
            <SessionAutomationTweakRow
              icon={row.icon}
              title={t(row.labelKey, row.label)}
              checked={options[row.key]}
              disabled={blockedWithoutChanges}
              onCheckedChange={(checked) => setOptions({ ...options, [row.key]: checked })}
              dataAttributes={{ 'data-auto-delivery-option': row.key }}
            />
            {row.key === 'merge' && options.merge ? (
              <MergeMethodSelector
                indented
                size="mini"
                value={options.mergeMethod ?? 'auto'}
                disabled={blockedWithoutChanges}
                onChange={(mergeMethod) => setOptions({ ...options, mergeMethod })}
              />
            ) : null}
          </div>
        ))}
        {multiPr && openPullRequests ? (
          <div {...stylex.props(styles.dialogPrSection)}>
            <span {...stylex.props(styles.subLabel)}>{copy.targetPrsLabel}</span>
            <div {...stylex.props(styles.options)}>
              {openPullRequests.map((pr) => {
                const pressed = activePrUrls?.includes(pr.url) ?? true;
                return (
                  <Toggle
                    key={pr.url}
                    size="mini"
                    shape="pill"
                    pressed={pressed}
                    disabled={blockedWithoutChanges}
                    onPressedChange={(next) => togglePr(pr.url, next)}
                  >
                    {pressed ? (
                      <Check size={12} strokeWidth={2.25} aria-hidden="true" />
                    ) : (
                      <Plus size={12} strokeWidth={2.25} aria-hidden="true" />
                    )}
                    {pr.label}
                  </Toggle>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
      <Dialog.Footer>
        <Dialog.Close render={<Button variant="ghost" />}>{copy.closeLabel}</Dialog.Close>
        {props.mode === 'manage' ? (
          <Button variant="secondary" onClick={handleTurnOff}>
            {t('sessions.autoDelivery.turnOff', 'Turn off')}
          </Button>
        ) : props.prState.kind === 'no-pr-has-changes' && props.prState.onCreatePrOnly ? (
          <Button
            variant="secondary"
            disabled={Boolean(props.prState.createPrDisabled)}
            onClick={handleCreatePrOnly}
          >
            {copy.createOnlyLabel}
          </Button>
        ) : null}
        <Button disabled={!canSubmit} onClick={handleSubmit}>
          {copy.submitLabel}
        </Button>
      </Dialog.Footer>
    </Dialog.Content>
  );
}

export function formatAutoDeliveryDisabledReason(
  reason: SessionInfoBarAutoDeliveryDisabledReason | null | undefined,
  t: TFunction
): string | undefined {
  switch (reason) {
    case 'encrypted-workspace':
      return t(
        'sessions.autoDelivery.encryptedUnavailable',
        'Encrypted workspaces do not observe pull requests yet.'
      );
    case 'machine-unreachable':
      return t(
        'sessions.autoDelivery.machineUnreachable',
        'Connect to the machine running this conversation to change Auto delivery.'
      );
    case null:
    case undefined:
      return undefined;
  }
}

/** Opened from the Info Bar More menu: checks PR linkage, edits options, or turns off an active delivery. */
export function AutoDeliveryDialog(props: AutoDeliveryDialogProps) {
  return (
    <Dialog.Root open={props.open} onOpenChange={props.onOpenChange}>
      {props.open ? <AutoDeliveryDialogBody {...props} /> : null}
    </Dialog.Root>
  );
}

function autoDeliveryBlockReasonLabel(blockReason: string, t: TFunction): string | undefined {
  const translated = t(`sessions.autoDelivery.blockReason.${blockReason}`, { defaultValue: '' });
  return translated || undefined;
}

function autoDeliveryStallReasonLabel(
  status: Extract<SessionAutoDelivery, { state: 'stalled' }>,
  t: TFunction,
  provider?: GitHostKind
): string {
  if (status.reason === 'request_blocked') {
    if (status.blockReason) {
      const translated = autoDeliveryBlockReasonLabel(status.blockReason, t);
      if (translated) return translated;
      const fallback = t('sessions.autoDelivery.reason.request_blocked', {
        defaultValue: '请求被阻塞，暂无法下发',
      });
      return `${fallback} (${status.blockReason})`;
    }
    return t('sessions.autoDelivery.reason.request_blocked', {
      defaultValue: '请求被阻塞，暂无法下发',
    });
  }
  const reason = status.reason ?? 'request_failed';
  if (
    provider === 'gitlab' &&
    (reason === 'merge_blocked' ||
      reason === 'merge_failed' ||
      reason === 'pr_closed' ||
      reason === 'pr_draft' ||
      reason === 'pr_not_created' ||
      reason === 'multiple_prs')
  ) {
    const mrKey = `sessions.autoDelivery.reason.${reason}_mr`;
    const translated = t(mrKey, { defaultValue: '' });
    if (translated) return translated;
  }
  return t(`sessions.autoDelivery.reason.${reason}`, {
    defaultValue: status.reason ?? '',
  });
}

function resolveAutoDeliveryProvider(
  prUrl: string | undefined,
  fallbackProvider: GitHostKind | undefined,
  knownInstances?: readonly GitHostInstanceDescriptor[]
): GitHostKind | undefined {
  if (prUrl) {
    const parsed = parsePullRequestUrl(prUrl, knownInstances)?.provider;
    if (parsed === 'github' || parsed === 'gitlab') return parsed;
  }
  return fallbackProvider;
}

export function autoDeliveryStatusLabel(
  status: SessionAutoDelivery,
  t: TFunction,
  provider?: GitHostKind,
  knownInstances?: readonly GitHostInstanceDescriptor[]
): string {
  const effectiveProvider = resolveAutoDeliveryProvider(status.prUrl, provider, knownInstances);
  const isGitLab = effectiveProvider === 'gitlab';
  switch (status.state) {
    case 'pr':
      if (isAutoDeliveryMarkingPrReady(status)) {
        return isGitLab
          ? t('sessions.autoDelivery.state.markingReadyMr', '正在将 MR 标记为可审阅')
          : t('sessions.autoDelivery.state.markingReady', '正在将 PR 标记为可审阅');
      }
      return isGitLab
        ? t('sessions.autoDelivery.state.mr', '等待创建 MR')
        : t('sessions.autoDelivery.state.pr', '等待创建 PR');
    case 'ci':
      return t('sessions.autoDelivery.state.ci', '等待 CI');
    case 'fix':
      return t('sessions.autoDelivery.state.fix', {
        defaultValue: '修复 CI 中（第 {{attempt}} 次）',
        attempt: status.attempt ?? 1,
      });
    case 'conflict':
      return t('sessions.autoDelivery.state.conflict', {
        defaultValue: '解决冲突中（第 {{attempt}} 次）',
        attempt: status.attempt ?? 1,
      });
    case 'merge':
      return t('sessions.autoDelivery.state.merge', '合入中');
    case 'ready':
      return t('sessions.autoDelivery.state.ready', '已就绪，等你合入');
    case 'merged':
      return t('sessions.autoDelivery.state.merged', '已合入');
    case 'stalled':
      return t('sessions.autoDelivery.state.stalled', {
        defaultValue: '停住了，等你：{{reason}}',
        reason: autoDeliveryStallReasonLabel(status, t, effectiveProvider),
      });
  }
}

function autoDeliveryTone(status: SessionAutoDelivery): SessionContinuationTone {
  if (status.state === 'stalled') return 'attention';
  if (status.state === 'fix' || status.state === 'conflict' || status.state === 'merge')
    return 'active';
  return 'calm';
}

function autoDeliveryIcon(status: SessionAutoDelivery): LucideIcon {
  if (status.state === 'stalled') return AlertTriangle;
  if (status.state === 'merged') return Check;
  return Rocket;
}

/**
 * In-conversation status chip for Auto delivery, built on the same automation
 * note shell and nudge banner as `SessionContinuationNote`.
 */
export function SessionAutoDeliveryNote({
  status,
  provider,
  knownInstances,
  now,
  compact = false,
  options,
  onOptionsChange,
  onTurnOff,
  onDismiss,
  onResume,
  onOpenTweaks,
  starting = false,
}: {
  status: SessionAutoDelivery;
  provider?: GitHostKind;
  knownInstances?: readonly GitHostInstanceDescriptor[];
  /** Stable product clock; when provided, shows last update time in the popover. */
  now?: number;
  compact?: boolean;
  options?: AutoDeliverOptions | null;
  onOptionsChange?: (options: AutoDeliverOptions) => void;
  onTurnOff?: () => void;
  /** Clears a finished status for every device; offered only after the merge. */
  onDismiss?: () => void;
  /** Restores collaboration when delivery paused because the Session was stopped. */
  onResume?: () => void;
  onOpenTweaks?: () => void;
  /** Just turned on: the Host has not published a status yet. */
  starting?: boolean;
}) {
  const { t } = useTranslation();
  const effectiveProvider = resolveAutoDeliveryProvider(status.prUrl, provider, knownInstances);
  const isGitLab = effectiveProvider === 'gitlab';
  const baseTitle = t('sessions.autoDelivery.title', 'Auto delivery');
  const title =
    status.prTotal && status.prTotal > 1
      ? `${baseTitle} (${status.prIndex ?? 1}/${status.prTotal})`
      : baseTitle;
  const detail = starting
    ? t('sessions.autoDelivery.starting', 'Starting…')
    : autoDeliveryStatusLabel(status, t, effectiveProvider, knownInstances);
  const merged = status.state === 'merged';

  if (status.state === 'stalled' && status.reason === 'stopped' && onResume) {
    return (
      <SessionAutomationNoteNudge
        title={detail}
        reason={title}
        dataAttributes={{ 'data-auto-delivery-state': status.state }}
        actions={
          <>
            <Button type="button" variant="primary" size="mini" onClick={onResume}>
              {t('sessions.continuation.resume', '恢复会话')}
            </Button>
            {onTurnOff ? (
              <Button type="button" variant="ghost" size="mini" onClick={onTurnOff}>
                {t('sessions.autoDelivery.turnOff', 'Turn off')}
              </Button>
            ) : null}
          </>
        }
      />
    );
  }

  const primaryAction = merged
    ? onDismiss
      ? { label: t('common.dismiss', 'Dismiss'), onClick: onDismiss }
      : null
    : onTurnOff
      ? {
          label: t('sessions.autoDelivery.turnOff', 'Turn off'),
          onClick: onTurnOff,
        }
      : null;

  const hasUpdatedAt = now !== undefined && status.updatedAt > 0;
  const showOptions = !merged && Boolean(options) && Boolean(onOptionsChange);
  const hasPrUrl = Boolean(status.prUrl);
  const blockReason =
    status.state === 'stalled' && status.reason === 'request_blocked'
      ? status.blockReason
      : undefined;

  return (
    <SessionAutomationNoteShell
      tone={autoDeliveryTone(status)}
      icon={autoDeliveryIcon(status)}
      title={title}
      detail={detail}
      compact={compact}
      showDetailInCompact
      inlineAction={primaryAction}
      dataAttributes={{ 'data-auto-delivery-state': starting ? 'starting' : status.state }}
      role="status"
      popoverBody={
        hasPrUrl || hasUpdatedAt || Boolean(blockReason) || showOptions ? (
          <div {...stylex.props(styles.popoverSection)}>
            {status.prUrl ? (
              <SessionAutomationNoteRow
                icon={GitPullRequestArrow}
                label={
                  isGitLab
                    ? t('sessions.autoDelivery.currentMr', 'Current MR')
                    : t('sessions.autoDelivery.currentPr', 'Current PR')
                }
                value={formatPullRequestShortLabel(status.prUrl, knownInstances)}
              />
            ) : null}
            {blockReason ? (
              <SessionAutomationNoteRow
                icon={AlertTriangle}
                label={t('sessions.autoDelivery.blockDetail', 'Blocked reason')}
                value={autoDeliveryBlockReasonLabel(blockReason, t) ?? blockReason}
              />
            ) : null}
            {hasUpdatedAt ? (
              <SessionAutomationNoteRow
                icon={Clock}
                label={t('sessions.continuation.lastChecked', '上次检查')}
                value={formatLocalizedRelativeTime(status.updatedAt, t, new Date(now))}
              />
            ) : null}
            {showOptions && options && onOptionsChange ? (
              <AutoDeliveryOptionsFields
                size="mini"
                value={options}

                onChange={onOptionsChange}
              />
            ) : null}
          </div>
        ) : null
      }
      popoverFooter={
        primaryAction || onOpenTweaks ? (
          <>
            {primaryAction ? (
              <Button type="button" variant="ghost" size="mini" onClick={primaryAction.onClick}>
                {primaryAction.label}
              </Button>
            ) : null}
            <SessionAutomationNoteFooterSpacer />
            {onOpenTweaks ? (
              <Button type="button" variant="ghost" size="mini" onClick={onOpenTweaks}>
                {t('sessions.continuation.moreTweaks', '自动化设置')}
                <ChevronRight size={14} strokeWidth={1.8} />
              </Button>
            ) : null}
          </>
        ) : null
      }
    />
  );
}
