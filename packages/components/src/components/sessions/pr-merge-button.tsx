import { ChevronDown, GitMerge } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import type { GitHubMergeMethod } from '@lody/shared';
import { Button, ButtonGroup } from '@lody/ui/button';
import { button as buttonTokens } from '@lody/ui/button/button.tokens.stylex';
import { Menu } from '@/ui/menu';
import { themeSpace } from '../../style/theme-scale.stylex';

const styles = stylex.create({
  fullMainGap: { [buttonTokens.gap]: 'calc(var(--spacing) * 1)' },
  fullTriggerPadding: { [buttonTokens.paddingXSmall]: 'calc(var(--spacing) * 1.5)' },
  compactMain: { gap: themeSpace[1], paddingInline: themeSpace[1.5] },
  compactTrigger: { paddingInline: 0 },
  icon: { width: themeSpace[3.5], height: themeSpace[3.5] },
});

export type PrMergeButtonMode = 'merge' | 'merge-queue' | 'auto-merge';

export const PR_MERGE_METHODS: Array<{
  value: GitHubMergeMethod;
  labelKey: string;
  labelFallback: string;
}> = [
  {
    value: 'merge',
    labelKey: 'sessions.prTab.mergeMerge',
    labelFallback: 'Create a merge commit',
  },
  {
    value: 'squash',
    labelKey: 'sessions.prTab.mergeSquash',
    labelFallback: 'Squash and merge',
  },
  {
    value: 'rebase',
    labelKey: 'sessions.prTab.mergeRebase',
    labelFallback: 'Rebase and merge',
  },
];

/**
 * The active merge method as a label. Exported because the info bar can demote
 * Merge into the overflow menu (a dirty worktree outranks it), and that plain
 * menu item has to name the same method the split button would have performed.
 */
export function PrMergeMethodLabel({
  method,
  mode = 'merge',
}: {
  method: GitHubMergeMethod;
  mode?: PrMergeButtonMode;
}) {
  const { t } = useTranslation();
  if (mode === 'merge-queue') {
    return <>{t('sessions.prTab.mergeWhenReady', 'Merge when ready')}</>;
  }
  if (mode === 'auto-merge') {
    return <>{t('sessions.prTab.enableAutoMerge', 'Enable auto-merge')}</>;
  }
  if (method === 'squash') {
    return <>{t('sessions.prTab.mergeSquashAction', 'Squash and merge')}</>;
  }
  if (method === 'rebase') {
    return <>{t('sessions.prTab.mergeRebaseAction', 'Rebase and merge')}</>;
  }
  return <>{t('sessions.prTab.mergeAction', 'Merge pull request')}</>;
}

/** Merge method radio list shared between `PrMergeButton` and the Info Bar's unified overflow menu. */
export function PrMergeMethodRadioGroup({
  method,
  onSelectMethod,
  labeled = false,
}: {
  method: GitHubMergeMethod;
  onSelectMethod?: (method: GitHubMergeMethod) => void;
  labeled?: boolean;
}) {
  const { t } = useTranslation();
  const radios = (
    <Menu.RadioGroup
      value={method}
      onValueChange={(value) => onSelectMethod?.(value as GitHubMergeMethod)}
    >
      {PR_MERGE_METHODS.map((candidate) => (
        <Menu.RadioItem key={candidate.value} value={candidate.value} indicator="check">
          {t(candidate.labelKey, candidate.labelFallback)}
        </Menu.RadioItem>
      ))}
    </Menu.RadioGroup>
  );
  if (!labeled) return radios;
  return (
    <Menu.Group>
      <Menu.GroupLabel>
        {t('sessions.prTab.chooseMergeMethod', 'Choose merge method')}
      </Menu.GroupLabel>
      {radios}
    </Menu.Group>
  );
}

function resolvePrMergeButtonVariant({
  tone,
  compact,
  disabled,
  isMerging,
  hasOnMerge,
}: {
  tone: 'ready' | 'conflict' | 'neutral';
  compact: boolean;
  disabled: boolean;
  isMerging: boolean;
  hasOnMerge: boolean;
}): 'primary' | 'secondary' {
  return tone === 'ready' && !compact && !disabled && (isMerging || hasOnMerge)
    ? 'primary'
    : 'secondary';
}

/** Primary half of the merge split button; exported so `ContextChipActions` can attach its own overflow menu. */
export function PrMergeMainButton({
  method,
  mode = 'merge',
  isMerging = false,
  disabled = false,
  compact = false,
  tone = 'ready',
  standalone = false,
  onMerge,
}: {
  method: GitHubMergeMethod;
  mode?: PrMergeButtonMode;
  isMerging?: boolean;
  disabled?: boolean;
  compact?: boolean;
  tone?: 'ready' | 'conflict' | 'neutral';
  standalone?: boolean;
  onMerge?: (method: GitHubMergeMethod) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const buttonVariant = resolvePrMergeButtonVariant({
    tone,
    compact,
    disabled,
    isMerging,
    hasOnMerge: Boolean(onMerge),
  });
  return (
    <Button
      data-pr-merge-control={standalone ? '' : undefined}
      type="button"
      size={compact ? 'mini' : 'small'}
      height={compact ? themeSpace[5] : themeSpace[8]}
      variant={buttonVariant}
      disabled={disabled || isMerging || !onMerge}
      onClick={() => void onMerge?.(method)}
      xstyle={compact ? styles.compactMain : styles.fullMainGap}
    >
      {isMerging ? (
        <Spinner diameter="calc(var(--spacing) * 3.5)" />
      ) : (
        <GitMerge {...stylex.props(styles.icon)} />
      )}
      {isMerging ? (
        t('sessions.prTab.merging', 'Merging…')
      ) : (
        <PrMergeMethodLabel method={method} mode={mode} />
      )}
    </Button>
  );
}

export function PrMergeButton({
  method,
  mode = 'merge',
  isMerging = false,
  disabled = false,
  compact = false,
  tone = 'ready',
  onMerge,
  onSelectMethod,
}: {
  method: GitHubMergeMethod;
  mode?: PrMergeButtonMode;
  isMerging?: boolean;
  disabled?: boolean;
  compact?: boolean;
  tone?: 'ready' | 'conflict' | 'neutral';
  onMerge?: (method: GitHubMergeMethod) => void | Promise<void>;
  onSelectMethod?: (method: GitHubMergeMethod) => void;
}) {
  const { t } = useTranslation();
  const buttonVariant = resolvePrMergeButtonVariant({
    tone,
    compact,
    disabled,
    isMerging,
    hasOnMerge: Boolean(onMerge),
  });
  const mainButton = (
    <PrMergeMainButton
      method={method}
      mode={mode}
      isMerging={isMerging}
      disabled={disabled}
      compact={compact}
      tone={tone}
      standalone={mode === 'merge-queue'}
      onMerge={onMerge}
    />
  );

  if (mode === 'merge-queue') return mainButton;

  return (
    <ButtonGroup data-pr-merge-control="">
      {mainButton}
      <Menu.Root>
        <Menu.Trigger
          render={
            <Button
              type="button"
              size={compact ? 'mini' : 'small'}
              height={compact ? themeSpace[5] : themeSpace[8]}
              width={compact ? themeSpace[5] : undefined}
              variant={buttonVariant}
              disabled={isMerging || !onSelectMethod}
              aria-label={t('sessions.prTab.chooseMergeMethod', 'Choose merge method')}
              xstyle={compact ? styles.compactTrigger : styles.fullTriggerPadding}
            >
              <ChevronDown {...stylex.props(styles.icon)} />
            </Button>
          }
        />
        <Menu.Content align="end" side={compact ? 'top' : 'bottom'}>
          <PrMergeMethodRadioGroup method={method} onSelectMethod={onSelectMethod} />
        </Menu.Content>
      </Menu.Root>
    </ButtonGroup>
  );
}
