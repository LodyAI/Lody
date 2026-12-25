import { useCallback, useMemo } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { useRouter } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { ArrowRight, X } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  annualReviewDismissedVersionAtom,
  createAnnualReviewSessionsAtom,
} from '@/atoms/annual-review';
import { docMetaCacheReadyAtom } from '@/atoms/doc-meta';
import { conversationWideModeAtom } from '@/atoms/settings';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import type { ChatLandingTone } from '@/components/chat/chat-landing-view';
import { GitHubStarCardHost } from '@/components/chat/github-star-card';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { formatCompactNumber } from '@/lib/format-compact-number';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import {
  dismissAnnualReview,
  resolveFeaturedReviewYear,
  shouldShowAnnualReviewInvitation,
  type AnnualReviewSessionInput,
} from '@/lib/annual-review';

const WIDE_CONTAINER = '@container (min-width: 1024px)';

const cardStyles = stylex.create({
  card: {
    position: 'relative',
    isolation: 'isolate',
    overflow: 'hidden',
    boxSizing: 'border-box',
    width: '296px',
    maxWidth: 'calc(100vw - 32px)',
    padding: space[4],
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    color: colors.label,
    boxShadow: shadow.card,
    userSelect: 'none',
  },
  cardDark: {
    backgroundColor: '#191D26',
    color: '#F2F0EA',
    boxShadow:
      '0 0 0 0.5px rgba(242, 240, 234, 0.10), 0 4px 12px rgba(0, 0, 0, 0.35), 0 18px 40px -12px rgba(0, 0, 0, 0.55)',
  },
  pigmentBloomLight: {
    position: 'absolute',
    inset: '0 0 0 42%',
    zIndex: -2,
    pointerEvents: 'none',
    backgroundImage:
      'radial-gradient(68% 64% at 84% 26%, rgba(59,130,246,0.14), transparent 72%), radial-gradient(58% 58% at 72% 84%, rgba(244,162,97,0.14), transparent 70%)',
  },
  pigmentBloomDark: {
    position: 'absolute',
    inset: '0 0 0 42%',
    zIndex: -2,
    pointerEvents: 'none',
    backgroundImage:
      'radial-gradient(68% 64% at 84% 26%, rgba(96,165,250,0.16), transparent 72%), radial-gradient(58% 58% at 72% 84%, rgba(246,173,123,0.12), transparent 70%)',
  },
  orbitArt: {
    position: 'absolute',
    top: '8px',
    right: '-14px',
    width: '124px',
    height: '124px',
    zIndex: -1,
    pointerEvents: 'none',
    opacity: 0.75,
  },
  close: {
    position: 'absolute',
    top: '10px',
    right: '10px',
    zIndex: 2,
    width: '24px',
    height: '24px',
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.mini,
    cornerShape: corner.round,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    color: {
      default: colors.tertiaryLabel,
      ':hover': colors.label,
    },
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    outlineStyle: 'none',
    cursor: 'pointer',
    transitionProperty: 'background-color, color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  closeDark: {
    color: {
      default: '#7E8696',
      ':hover': '#F2F0EA',
    },
    backgroundColor: {
      default: 'transparent',
      ':hover': 'rgba(255, 255, 255, 0.08)',
    },
  },
  eyebrow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    fontSize: text.captionSize,
    lineHeight: 1.2,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  eyebrowDark: {
    color: '#A3AAB8',
  },
  eyebrowDot: {
    width: '6px',
    height: '6px',
    borderRadius: '9999px',
    backgroundColor: '#3B82F6',
  },
  title: {
    margin: '6px 0 0',
    maxWidth: '185px',
    fontSize: '15px',
    lineHeight: 1.3,
    fontWeight: 600,
    letterSpacing: '-0.02em',
    color: colors.label,
  },
  titleDark: {
    color: '#F2F0EA',
  },
  body: {
    margin: '4px 0 0',
    maxWidth: '205px',
    fontSize: text.footnoteSize,
    lineHeight: 1.4,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  bodyDark: {
    color: '#A3AAB8',
  },
  openBtn: {
    marginTop: '14px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    height: '28px',
    paddingInline: '12px',
    borderWidth: 0,
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: colors.label,
    color: colors.background,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    fontWeight: 500,
    cursor: 'pointer',
    transitionProperty: 'transform, opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
    ':active': { transform: 'scale(0.96)' },
    ':focus-visible': {
      outline: 'none',
      boxShadow: `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
  },
  openBtnDark: {
    backgroundColor: '#F2F0EA',
    color: '#12151B',
  },
  compactWrap: {
    display: {
      default: 'flex',
      [WIDE_CONTAINER]: 'none',
    },
    justifyContent: 'center',
  },
  compactWrapWideMode: {
    display: 'flex',
    justifyContent: 'center',
  },
  compactPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    height: '30px',
    padding: '0 6px 0 10px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    color: colors.label,
    fontSize: text.footnoteSize,
    fontWeight: 500,
  },
  compactAction: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    fontWeight: 500,
    cursor: 'pointer',
    padding: '2px 4px',
    borderRadius: radius.full,
    ':focus-visible': {
      outline: 'none',
      boxShadow: `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
  },
  compactDismiss: {
    width: '20px',
    height: '20px',
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    color: colors.tertiaryLabel,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    ':focus-visible': {
      outline: 'none',
      boxShadow: `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
  },
});

function summarizeYearTeaser(
  sessions: readonly AnnualReviewSessionInput[],
  year: number
): { readonly sessions: number; readonly lines: number } {
  const startMs = new Date(year, 0, 1, 0, 0, 0, 0).getTime();
  const endMs = new Date(year + 1, 0, 1, 0, 0, 0, 0).getTime();
  let count = 0;
  let lines = 0;
  for (const s of sessions) {
    const createdMs = typeof s.createdAt === 'number' ? s.createdAt : Date.parse(s.createdAt);
    const inCreated = Number.isFinite(createdMs) && createdMs >= startMs && createdMs < endMs;
    const inLast =
      s.lastMessageAt !== undefined && s.lastMessageAt >= startMs && s.lastMessageAt < endMs;
    if (!inCreated && !inLast) continue;
    count += 1;
    lines += (s.diffStats?.allChange?.add ?? 0) + (s.diffStats?.allChange?.del ?? 0);
  }
  return { sessions: count, lines };
}

export function AnnualReviewInvitationCard({
  year,
  tone,
  teaserSessions = 0,
  teaserLines = 0,
  locale = 'en',
  onOpen,
  onDismiss,
}: {
  readonly year: number;
  readonly tone: ChatLandingTone;
  readonly teaserSessions?: number;
  readonly teaserLines?: number;
  readonly locale?: string;
  readonly onOpen: () => void;
  readonly onDismiss: () => void;
}) {
  const { t } = useTranslation();

  const subtitle =
    teaserSessions > 0
      ? t('annualReview.prompt.teaserStats', '{{sessions}} sessions · {{lines}} lines shipped', {
          sessions: formatCompactNumber(teaserSessions, locale),
          lines: formatCompactNumber(teaserLines, locale),
        })
      : t('annualReview.prompt.teaserReady', 'Your {{year}} annual report is ready.', { year });

  return (
    <div
      data-testid="annual-review-invitation-card"
      {...stylex.props(cardStyles.card, tone === 'dark' && cardStyles.cardDark)}
    >
      <div
        aria-hidden="true"
        {...stylex.props(
          tone === 'dark' ? cardStyles.pigmentBloomDark : cardStyles.pigmentBloomLight
        )}
      />

      <svg viewBox="0 0 120 120" aria-hidden="true" {...stylex.props(cardStyles.orbitArt)}>
        <g fill="none" stroke={tone === 'dark' ? '#93C5FD' : '#3B82F6'} strokeWidth="0.9">
          <circle cx="62" cy="60" r="46" strokeOpacity="0.28" />
          <circle cx="62" cy="60" r="28.4" strokeOpacity="0.34" strokeDasharray="3 4" />
          <circle cx="62" cy="60" r="17.5" strokeOpacity="0.4" />
        </g>
        <circle cx="96" cy="28" r="2.6" fill="#E68A45" fillOpacity="0.85" />
        <circle cx="38" cy="96" r="2.2" fill="#14B8A6" fillOpacity="0.8" />
      </svg>

      <button
        type="button"
        aria-label={t('annualReview.prompt.dismiss', 'Dismiss annual review prompt')}
        onClick={onDismiss}
        {...stylex.props(cardStyles.close, tone === 'dark' && cardStyles.closeDark)}
      >
        <X size={13} strokeWidth={1.75} />
      </button>

      <span {...stylex.props(cardStyles.eyebrow, tone === 'dark' && cardStyles.eyebrowDark)}>
        <span {...stylex.props(cardStyles.eyebrowDot)} />
        <span>{t('annualReview.arrival.eyebrow', '{{year}} in review', { year })}</span>
      </span>

      <h3 {...stylex.props(cardStyles.title, tone === 'dark' && cardStyles.titleDark)}>
        {t('annualReview.prompt.title', 'Your year in Lody')}
      </h3>

      <p {...stylex.props(cardStyles.body, tone === 'dark' && cardStyles.bodyDark)}>{subtitle}</p>

      <button
        type="button"
        onClick={onOpen}
        {...stylex.props(cardStyles.openBtn, tone === 'dark' && cardStyles.openBtnDark)}
      >
        <span>{t('annualReview.prompt.open', 'Open review')}</span>
        <ArrowRight size={13} strokeWidth={1.75} />
      </button>
    </div>
  );
}

function useAnnualReviewPromptController(args: {
  readonly hasLandingHint: boolean;
  readonly hasComposerNotice: boolean;
  readonly hasActiveDraft: boolean;
}) {
  const router = useRouter();
  const currentUserId = useWorkspaceLocalAccountId();
  const metaReady = useAtomValue(docMetaCacheReadyAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const [dismissVersion, setDismissVersion] = useAtom(annualReviewDismissedVersionAtom);
  const sessionsAtom = useMemo(
    () => createAnnualReviewSessionsAtom(currentUserId),
    [currentUserId]
  );
  const sessions = useAtomValue(sessionsAtom);

  const now = useMemo(() => new Date(), []);
  const year = useMemo(() => resolveFeaturedReviewYear(now), [now]);
  const workspaceKey = workspaceId || workspaceSlug || 'local';
  const isE2e = typeof window !== 'undefined' && window.__LODY_E2E__ === true;

  const show = useMemo(() => {
    void dismissVersion;
    if (!metaReady) return false;
    return shouldShowAnnualReviewInvitation({
      now,
      workspaceKey,
      year,
      isE2e,
      hasLandingHint: args.hasLandingHint,
      hasComposerNotice: args.hasComposerNotice,
      hasActiveDraft: args.hasActiveDraft,
    });
  }, [
    args.hasActiveDraft,
    args.hasComposerNotice,
    args.hasLandingHint,
    dismissVersion,
    isE2e,
    metaReady,
    now,
    workspaceKey,
    year,
  ]);

  const teaser = useMemo(() => summarizeYearTeaser(sessions, year), [sessions, year]);

  const handleOpen = useCallback(() => {
    if (!workspaceSlug) return;
    void router.navigate({
      to: '/$workspaceName/annual-review',
      params: { workspaceName: workspaceSlug },
      search: { year },
    });
  }, [router, workspaceSlug, year]);

  const handleDismiss = useCallback(() => {
    dismissAnnualReview(workspaceKey, year);
    setDismissVersion((v) => v + 1);
  }, [setDismissVersion, workspaceKey, year]);

  return { show, year, teaser, handleOpen, handleDismiss };
}

/**
 * Coordinates the desktop landing corner card: surfaces the Annual Review
 * arrival card during season until dismissed, then falls back cleanly to the
 * GitHub Star card.
 */
export function LandingCornerAccessoryHost({
  tone,
  hasLandingHint,
  hasComposerNotice,
  hasActiveDraft,
}: {
  readonly tone: ChatLandingTone;
  readonly hasLandingHint: boolean;
  readonly hasComposerNotice: boolean;
  readonly hasActiveDraft: boolean;
}) {
  const { i18n } = useTranslation();
  const locale = toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language);
  const { show, year, teaser, handleOpen, handleDismiss } = useAnnualReviewPromptController({
    hasLandingHint,
    hasComposerNotice,
    hasActiveDraft,
  });

  if (show) {
    return (
      <AnnualReviewInvitationCard
        year={year}
        tone={tone}
        teaserSessions={teaser.sessions}
        teaserLines={teaser.lines}
        locale={locale}
        onOpen={handleOpen}
        onDismiss={handleDismiss}
      />
    );
  }

  return (
    <GitHubStarCardHost
      tone={tone}
      hasLandingHint={hasLandingHint}
      hasComposerNotice={hasComposerNotice}
      hasActiveDraft={hasActiveDraft}
    />
  );
}

/**
 * Compact arrival pill shown above the greeting only when the corner slot is
 * hidden (narrow window < 1024px or wide-composer mode) so desktop never shows
 * duplicate prompts.
 */
export function AnnualReviewCompactPillHost({
  hasLandingHint,
  hasComposerNotice,
  hasActiveDraft,
}: {
  readonly hasLandingHint: boolean;
  readonly hasComposerNotice: boolean;
  readonly hasActiveDraft: boolean;
}) {
  const { t } = useTranslation();
  const wideComposer = useAtomValue(conversationWideModeAtom);
  const { show, year, handleOpen, handleDismiss } = useAnnualReviewPromptController({
    hasLandingHint,
    hasComposerNotice,
    hasActiveDraft,
  });

  if (!show) return null;

  return (
    <div {...stylex.props(wideComposer ? cardStyles.compactWrapWideMode : cardStyles.compactWrap)}>
      <div {...stylex.props(cardStyles.compactPill)}>
        <button type="button" onClick={handleOpen} {...stylex.props(cardStyles.compactAction)}>
          <span {...stylex.props(cardStyles.eyebrowDot)} />
          <span>{t('annualReview.prompt.compact', '{{year}} in review · Open', { year })}</span>
        </button>
        <button
          type="button"
          aria-label={t('annualReview.prompt.dismiss', 'Dismiss annual review prompt')}
          onClick={handleDismiss}
          {...stylex.props(cardStyles.compactDismiss)}
        >
          <X size={12} strokeWidth={1.75} />
        </button>
      </div>
    </div>
  );
}
