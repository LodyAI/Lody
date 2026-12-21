import { useMemo, useState } from 'react';
import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';
import { useAtomValue, useSetAtom } from 'jotai';
import * as stylex from '@stylexjs/stylex';
import { ArrowUpRight, GitPullRequest, Paperclip, Plus } from 'lucide-react';
import { useCloudQuery } from '@lody/platform/react';
import type { UserFeedbackItem, UserFeedbackStatus } from '@lody/cloud-api';
import { Button } from '@lody/ui/button';
import { Skeleton } from '@lody/ui/skeleton';
import { Tabs } from '@lody/ui/tabs';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import { bugReportDialogOpenAtom, userAtom } from '@/atoms';
import { useAppCapability } from '@/lib/app-platform';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { openExternalUrl } from '@/lib/native-browser';
import { settingContainerClass } from '.';
import { SettingsEmptyList, SettingsEmptyState, settingsRecordsCard } from './compact-layout';
import { SettingsPageActions, SettingsPageLead } from './settings-page-header';
import { settingsType as type } from './type.stylex';

const MONO = 'var(--font-mono, ui-monospace, monospace)';

export type FeedbackFilter = 'all' | 'unresolved' | 'resolved';

function isUnresolvedStatus(status: UserFeedbackStatus): boolean {
  return status === 'open' || status === 'in_progress';
}

function matchesFeedbackFilter(status: UserFeedbackStatus, filter: FeedbackFilter): boolean {
  if (filter === 'unresolved') return isUnresolvedStatus(status);
  if (filter === 'resolved') return !isUnresolvedStatus(status);
  return true;
}

const styles = stylex.create({
  content: {
    display: 'grid',
    gap: space[3],
  },
  filterBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-start',
  },
  filterCount: {
    fontSize: uiText.captionSize,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  list: {
    overflow: 'hidden',
  },
  row: {
    display: 'grid',
    gap: space[2],
    paddingInline: space[4],
    paddingBlock: space[3],
  },
  rowDivider: {
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  topBar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  metaGroup: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    paddingBlock: '2px',
    paddingInline: space[2],
    borderRadius: radius.full,
    fontSize: uiText.captionSize,
    fontWeight: type.headingWeight,
    lineHeight: uiText.captionLeading,
  },
  badgeOpen: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    color: colors.secondaryLabel,
  },
  badgeInProgress: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.accent} 14%)`,
    color: colors.accent,
  },
  badgeFixed: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.success} 14%)`,
    color: colors.success,
  },
  badgeWontfix: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 5%)`,
    color: colors.tertiaryLabel,
  },
  sourcePill: {
    display: 'inline-flex',
    alignItems: 'center',
    paddingBlock: '2px',
    paddingInline: space[1.5],
    borderRadius: radius.small,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 4%)`,
    fontSize: uiText.captionSize,
    color: colors.secondaryLabel,
  },
  metaText: {
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
  diagnosticsTag: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '3px',
    fontSize: uiText.captionSize,
    color: colors.tertiaryLabel,
  },
  description: {
    margin: 0,
    fontSize: uiText.subheadlineSize,
    lineHeight: uiText.subheadlineLeading,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  resolution: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: radius.medium,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3%)`,
  },
  resolutionMeta: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
  },
  prLink: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: uiText.footnoteSize,
    fontWeight: type.headingWeight,
    color: colors.accent,
    cursor: 'pointer',
  },
  versionTag: {
    display: 'inline-flex',
    alignItems: 'center',
    paddingBlock: '1px',
    paddingInline: space[1.5],
    borderRadius: radius.small,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.success} 12%)`,
    fontSize: uiText.captionSize,
    fontFamily: MONO,
    color: colors.success,
  },
  note: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  icon: {
    width: '13px',
    height: '13px',
    flexShrink: 0,
  },
  actionIcon: {
    width: '15px',
    height: '15px',
    flexShrink: 0,
  },
  skeletonRow: {
    display: 'grid',
    gap: space[2],
    paddingInline: space[4],
    paddingBlock: space[3],
  },
});

function statusStyle(status: UserFeedbackStatus) {
  switch (status) {
    case 'in_progress':
      return styles.badgeInProgress;
    case 'fixed':
      return styles.badgeFixed;
    case 'wontfix':
      return styles.badgeWontfix;
    case 'open':
    default:
      return styles.badgeOpen;
  }
}

function FeedbackRow({
  item,
  hasDivider,
  dateFormatter,
}: {
  item: UserFeedbackItem;
  hasDivider: boolean;
  dateFormatter: Intl.DateTimeFormat;
}) {
  const { t } = useTranslation();
  const statusLabel = (() => {
    switch (item.status) {
      case 'in_progress':
        return t('settings.feedback.status.inProgress', 'In progress');
      case 'fixed':
        return t('settings.feedback.status.fixed', 'Fixed');
      case 'wontfix':
        return t('settings.feedback.status.wontfix', "Won't fix");
      case 'open':
      default:
        return t('settings.feedback.status.open', 'Submitted');
    }
  })();

  const sourceLabel = (() => {
    switch (item.source) {
      case 'mcp':
        return t('settings.feedback.source.mcp', 'MCP');
      case 'cli':
        return t('settings.feedback.source.cli', 'CLI');
      case 'app':
      default:
        return t('settings.feedback.source.app', 'App');
    }
  })();

  const showResolution = Boolean(
    item.publicPrUrl || item.fixedInVersion || item.note || item.status === 'fixed'
  );

  return (
    <article {...stylex.props(styles.row, hasDivider && styles.rowDivider)}>
      <div {...stylex.props(styles.topBar)}>
        <div {...stylex.props(styles.metaGroup)}>
          <span {...stylex.props(styles.badge, statusStyle(item.status))}>{statusLabel}</span>
          <span {...stylex.props(styles.sourcePill)}>{sourceLabel}</span>
          {item.hasDiagnostics ? (
            <span
              {...stylex.props(styles.diagnosticsTag)}
              title={t('settings.feedback.diagnosticsAttached', 'Diagnostics attached')}
            >
              <Paperclip {...stylex.props(styles.icon)} aria-hidden="true" />
              {t('settings.feedback.logs', 'Logs')}
            </span>
          ) : null}
        </div>
        <span {...stylex.props(styles.metaText)}>{dateFormatter.format(item.createdAt)}</span>
      </div>

      <p {...stylex.props(styles.description)}>{item.description}</p>

      {showResolution ? (
        <div {...stylex.props(styles.resolution)}>
          {item.publicPrUrl || item.fixedInVersion || item.status === 'fixed' ? (
            <div {...stylex.props(styles.resolutionMeta)}>
              {item.publicPrUrl ? (
                <button
                  type="button"
                  {...stylex.props(styles.prLink)}
                  onClick={() => openExternalUrl(item.publicPrUrl!)}
                >
                  <GitPullRequest {...stylex.props(styles.icon)} aria-hidden="true" />
                  <span>
                    {item.publicPrNumber != null
                      ? `LodyAI/Lody #${item.publicPrNumber}`
                      : t('settings.feedback.viewPr', 'View pull request')}
                  </span>
                  <ArrowUpRight {...stylex.props(styles.icon)} aria-hidden="true" />
                </button>
              ) : null}
              {item.fixedInVersion ? (
                <span {...stylex.props(styles.versionTag)}>
                  {t('settings.feedback.fixedInVersion', 'Fixed in v{{version}}', {
                    version: item.fixedInVersion,
                  })}
                </span>
              ) : item.status === 'fixed' && !item.note ? (
                <span {...stylex.props(styles.metaText)}>
                  {t(
                    'settings.feedback.fixedUpcoming',
                    'Fix merged — will ship in the next release'
                  )}
                </span>
              ) : null}
            </div>
          ) : null}
          {item.note ? <p {...stylex.props(styles.note)}>{item.note}</p> : null}
        </div>
      ) : null}
    </article>
  );
}

export function FeedbackSettingsComponent() {
  const { t, i18n } = useTranslation();
  const canReportBug = useAppCapability('bugReport');
  const user = useAtomValue(userAtom);
  const setBugReportDialogOpen = useSetAtom(bugReportDialogOpenAtom);
  const [filter, setFilter] = useState<FeedbackFilter>('all');
  const enabled = canReportBug && Boolean(user?.id);
  const items = useCloudQuery(cloudOperations.feedback.listMine, enabled ? { limit: 100 } : 'skip');
  const locale = toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language);
  const dateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }),
    [locale]
  );

  const counts = useMemo(() => {
    if (!items) return { all: 0, unresolved: 0, resolved: 0 };
    let unresolved = 0;
    for (const item of items) {
      if (isUnresolvedStatus(item.status)) unresolved += 1;
    }
    return {
      all: items.length,
      unresolved,
      resolved: items.length - unresolved,
    };
  }, [items]);

  const filteredItems = useMemo(
    () => (items ? items.filter((item) => matchesFeedbackFilter(item.status, filter)) : undefined),
    [items, filter]
  );

  if (!canReportBug) return null;

  return (
    <div className={settingContainerClass}>
      <SettingsPageLead>
        {t(
          'settings.feedback.lead',
          'Track bug reports and product feedback you submitted from Lody or MCP.'
        )}
      </SettingsPageLead>
      {items?.length !== 0 ? (
        <SettingsPageActions>
          <Button size="small" onClick={() => setBugReportDialogOpen(true)}>
            <Plus {...stylex.props(styles.actionIcon)} aria-hidden="true" />
            {t('settings.feedback.submitAction', 'Submit feedback')}
          </Button>
        </SettingsPageActions>
      ) : null}

      {items === undefined ? (
        <div {...stylex.props(...settingsRecordsCard, styles.list)}>
          {[0, 1, 2].map((index) => (
            <div key={index} {...stylex.props(styles.skeletonRow, index > 0 && styles.rowDivider)}>
              <Skeleton width="35%" height={16} />
              <Skeleton width="90%" height={16} />
            </div>
          ))}
        </div>
      ) : items.length === 0 ? (
        <SettingsEmptyState
          title={t('settings.feedback.emptyTitle', 'No feedback submitted yet')}
          description={t(
            'settings.feedback.emptyDescription',
            'Reports you submit from here or through Lody MCP will appear in this list with their fix status.'
          )}
          action={
            <Button size="small" variant="secondary" onClick={() => setBugReportDialogOpen(true)}>
              {t('settings.feedback.submitAction', 'Submit feedback')}
            </Button>
          }
        />
      ) : (
        <div {...stylex.props(styles.content)}>
          <div {...stylex.props(styles.filterBar)}>
            <Tabs.Root
              value={filter}
              onValueChange={(value) => {
                if (value === 'all' || value === 'unresolved' || value === 'resolved') {
                  setFilter(value);
                }
              }}
            >
              <Tabs.List
                size="small"
                aria-label={t('settings.feedback.filter.label', 'Filter feedback')}
              >
                <Tabs.Tab value="all">
                  {t('settings.feedback.filter.all', 'All')}
                  <span {...stylex.props(styles.filterCount)}>{counts.all}</span>
                </Tabs.Tab>
                <Tabs.Tab value="unresolved">
                  {t('settings.feedback.filter.unresolved', 'Unresolved')}
                  <span {...stylex.props(styles.filterCount)}>{counts.unresolved}</span>
                </Tabs.Tab>
                <Tabs.Tab value="resolved">
                  {t('settings.feedback.filter.resolved', 'Resolved')}
                  <span {...stylex.props(styles.filterCount)}>{counts.resolved}</span>
                </Tabs.Tab>
              </Tabs.List>
            </Tabs.Root>
          </div>

          {filteredItems && filteredItems.length > 0 ? (
            <div {...stylex.props(...settingsRecordsCard, styles.list)}>
              {filteredItems.map((item, index) => (
                <FeedbackRow
                  key={item.id}
                  item={item}
                  hasDivider={index > 0}
                  dateFormatter={dateFormatter}
                />
              ))}
            </div>
          ) : (
            <SettingsEmptyList
              action={
                <Button size="small" variant="secondary" onClick={() => setFilter('all')}>
                  {t('settings.feedback.showAll', 'Show all')}
                </Button>
              }
            >
              {filter === 'unresolved'
                ? t('settings.feedback.emptyUnresolved', 'No unresolved feedback.')
                : t('settings.feedback.emptyResolved', 'No resolved feedback yet.')}
            </SettingsEmptyList>
          )}
        </div>
      )}
    </div>
  );
}
