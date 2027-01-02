import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { text as textScale } from '@lody/ui/tokens/scales.stylex';
import { BookOpen, Search, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export interface BotSkillNoticeMeta {
  readonly query?: string;
  readonly resultsCount?: number;
  readonly count?: number;
  readonly skillName?: string;
  readonly skillPath?: string;
  readonly source?: string;
}

const styles = stylex.create({
  row: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    color: colors.secondaryLabel,
    minWidth: 0,
  },
  icon: {
    color: colors.tertiaryLabel,
    flexShrink: 0,
  },
  strong: {
    fontWeight: 600,
    color: colors.label,
  },
  muted: {
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
});

export function BotSkillNoticeRow({
  kind,
  meta,
}: {
  readonly kind: 'bot_skill_searched' | 'bot_skills_listed' | 'bot_skill_activated';
  readonly meta: BotSkillNoticeMeta;
}) {
  const { t } = useTranslation();

  if (kind === 'bot_skill_searched') {
    const query = meta.query?.trim() ?? '';
    const count = typeof meta.resultsCount === 'number' ? meta.resultsCount : 0;
    return (
      <div {...stylex.props(styles.row)} data-bot-skill-event="searched">
        <Search size={13} {...stylex.props(styles.icon)} aria-hidden="true" />
        <span>
          {t('bot.skills.searchedPrefix', 'Searched skills for')}{' '}
          <span {...stylex.props(styles.strong)}>{query}</span>
        </span>
        <span {...stylex.props(styles.muted)}>
          {t('bot.skills.resultCount', '{{count}} matches', { count })}
        </span>
      </div>
    );
  }

  if (kind === 'bot_skills_listed') {
    const count = typeof meta.count === 'number' ? meta.count : 0;
    return (
      <div {...stylex.props(styles.row)} data-bot-skill-event="listed">
        <BookOpen size={13} {...stylex.props(styles.icon)} aria-hidden="true" />
        <span>{t('bot.skills.listed', 'Listed {{count}} available skills', { count })}</span>
      </div>
    );
  }

  const skillName = meta.skillName?.trim();
  if (!skillName) return null;
  return (
    <div {...stylex.props(styles.row)} data-bot-skill-event="activated">
      <Sparkles size={13} {...stylex.props(styles.icon)} aria-hidden="true" />
      <span>
        {t('bot.skills.activatedPrefix', 'Activated skill:')}{' '}
        <span {...stylex.props(styles.strong)}>{skillName}</span>
      </span>
    </div>
  );
}
