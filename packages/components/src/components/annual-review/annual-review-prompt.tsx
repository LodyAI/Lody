import { useCallback, useMemo, useState } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { corner, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  annualReviewDismissedVersionAtom,
  createStorySessionsAtom,
  openAnnualReviewAtom,
} from '@/atoms/annual-review';
import { docMetaCacheReadyAtom } from '@/atoms/doc-meta';
import { conversationWideModeAtom } from '@/atoms/settings';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import type { ChatLandingTone } from '@/components/chat/chat-landing-view';
import { GitHubStarCardHost } from '@/components/chat/github-star-card';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import {
  dateKeysBetween,
  dismissAnnualReview,
  resolveFeaturedReviewYear,
  shouldShowAnnualReviewInvitation,
  storyDayStart,
  type StorySessionInput,
} from '@/lib/annual-review';
import { loadAnnualReviewDialog } from '@/lib/workspace-route-code';
import { useResolvedTheme } from '@/theme-provider';
import { jellyfishBlue, paperDark, paperLight } from './art';
import { nightPaper, paper } from './paper.stylex';
import { createUnits } from './story-copy';
import { createStoryFormat } from './story-format';

const WIDE_CONTAINER = '@container (min-width: 1024px)';

const REDUCED = '@media (prefers-reduced-motion: reduce)';

const cardStyles = stylex.create({
  card: {
    position: 'relative',
    isolation: 'isolate',
    overflow: 'hidden',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    width: '296px',
    maxWidth: 'calc(100vw - 32px)',
    padding: space[4],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: paper.ground,
    backgroundSize: '460px auto',
    boxShadow: paper.card,
    color: paper.ink,
    userSelect: 'none',
    transitionProperty: 'opacity,translate',
    transitionDuration: { default: '.5s', [REDUCED]: '0s' },
    transitionTimingFunction: ease.standard,
  },
  /* Comes up whole: until its picture is there it would be seen filling in. */
  onItsWay: { opacity: 0, translate: { default: '0 10px', [REDUCED]: 'none' } },
  grain: (image: string) => ({ backgroundImage: image }),
  jellyfish: {
    position: 'absolute',
    top: '14px',
    right: '-6px',
    zIndex: -1,
    width: '122px',
    height: '122px',
    rotate: '9deg',
    pointerEvents: 'none',
  },
  close: { position: 'absolute', top: '8px', right: '8px' },
  title: {
    margin: 0,
    maxWidth: '168px',
    fontSize: '15px',
    lineHeight: 1.35,
    fontWeight: 600,
    letterSpacing: '-0.01em',
  },
  body: {
    margin: '4px 0 0',
    maxWidth: '168px',
    color: paper.softInk,
    fontSize: text.footnoteSize,
    lineHeight: 1.5,
    fontVariantNumeric: 'tabular-nums',
  },
  open: { marginTop: '14px' },
  compactWrap: {
    display: { default: 'flex', [WIDE_CONTAINER]: 'none' },
    justifyContent: 'center',
  },
  compactWrapWideMode: { display: 'flex', justifyContent: 'center' },
  compact: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    borderRadius: radius.full,
    backgroundColor: paper.sheet,
    boxShadow: paper.card,
    color: paper.ink,
  },
  compactJellyfish: { width: '20px', height: '20px' },
});

/** Someone is about to open it: whatever that takes a moment to load can start now. */
function prepareOpening(): void {
  void loadAnnualReviewDialog().catch(() => {});
  void import('./opening/water').then(
    ({ prepareWater }) => prepareWater(),
    () => {}
  );
}

/** How long someone has been here, and how much they have said. */
function measureStay(sessions: readonly StorySessionInput[], now: number) {
  let firstOwn = Number.POSITIVE_INFINITY;
  let firstAny = Number.POSITIVE_INFINITY;
  let own = 0;
  let any = 0;
  for (const session of sessions) {
    const at =
      typeof session.createdAt === 'number' ? session.createdAt : Date.parse(session.createdAt);
    if (!Number.isFinite(at) || at <= 0 || at > now) continue;
    any += 1;
    firstAny = Math.min(firstAny, at);
    if (session.parentSessionId || session.openedBySessionId || session.scheduleId) continue;
    own += 1;
    firstOwn = Math.min(firstOwn, at);
  }
  /* Mirrors the story: the sessions someone opened, or every session when agents opened them all. */
  const first = own > 0 ? firstOwn : firstAny;
  const count = own > 0 ? own : any;
  return {
    days: count > 0 ? dateKeysBetween(storyDayStart(first), storyDayStart(now)).length : 0,
    sessions: count,
  };
}

export function AnnualReviewInvitationCard({
  tone,
  days,
  sessions,
  onOpen,
  onDismiss,
}: {
  readonly tone: ChatLandingTone;
  readonly days: number;
  readonly sessions: number;
  readonly onOpen: (pressed: Element) => void;
  readonly onDismiss: () => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language);
  const units = createUnits(t, createStoryFormat(locale));
  const dark = tone === 'dark';
  const [arrived, setArrived] = useState(false);
  return (
    <div
      data-testid="annual-review-invitation-card"
      onPointerEnter={prepareOpening}
      onFocus={prepareOpening}
      {...stylex.props(
        dark && nightPaper,
        cardStyles.card,
        !arrived && cardStyles.onItsWay,
        cardStyles.grain(`url(${JSON.stringify(dark ? paperDark : paperLight)})`)
      )}
    >
      <img
        src={jellyfishBlue}
        alt=""
        draggable={false}
        onLoad={() => setArrived(true)}
        onError={() => setArrived(true)}
        {...stylex.props(cardStyles.jellyfish)}
      />
      <Button
        variant="ghost"
        size="mini"
        icon
        aria-label={t('annualReview.prompt.dismiss', 'Not now')}
        onClick={onDismiss}
        xstyle={cardStyles.close}
      >
        <X size={13} strokeWidth={1.75} />
      </Button>
      <h3 {...stylex.props(cardStyles.title)}>{t('annualReview.entry', 'Since you came')}</h3>
      <p {...stylex.props(cardStyles.body)}>
        {t('annualReview.prompt.body', '{{days}}, {{sessions}}, painted for you', {
          days: units.days(days),
          sessions: units.sessions(sessions),
        })}
      </p>
      <Button
        variant="primary"
        size="small"
        onClick={(event) => onOpen(event.currentTarget)}
        xstyle={cardStyles.open}
      >
        {t('annualReview.prompt.open', 'Take a look')}
      </Button>
    </div>
  );
}

function useAnnualReviewPromptController(args: {
  readonly hasLandingHint: boolean;
  readonly hasComposerNotice: boolean;
  readonly hasActiveDraft: boolean;
}) {
  const handleOpen = useSetAtom(openAnnualReviewAtom);
  const currentUserId = useWorkspaceLocalAccountId();
  const metaReady = useAtomValue(docMetaCacheReadyAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const [dismissVersion, setDismissVersion] = useAtom(annualReviewDismissedVersionAtom);
  const sessionsAtom = useMemo(() => createStorySessionsAtom(currentUserId), [currentUserId]);
  const sessions = useAtomValue(sessionsAtom);

  const now = useMemo(() => new Date(), []);
  const year = useMemo(() => resolveFeaturedReviewYear(now), [now]);
  const workspaceKey = workspaceId || workspaceSlug || 'local';
  const isE2e = typeof window !== 'undefined' && window.__LODY_E2E__ === true;

  const stay = useMemo(() => measureStay(sessions, now.getTime()), [now, sessions]);
  const show = useMemo(() => {
    void dismissVersion;
    if (!metaReady) return false;
    return shouldShowAnnualReviewInvitation({
      now,
      workspaceKey,
      year,
      dayCount: stay.days,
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
    stay.days,
    workspaceKey,
    year,
  ]);

  const handleDismiss = useCallback(() => {
    dismissAnnualReview(workspaceKey, year);
    setDismissVersion((v) => v + 1);
  }, [setDismissVersion, workspaceKey, year]);

  return { show, stay, handleOpen, handleDismiss };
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
  const { show, stay, handleOpen, handleDismiss } = useAnnualReviewPromptController({
    hasLandingHint,
    hasComposerNotice,
    hasActiveDraft,
  });

  if (show) {
    return (
      <AnnualReviewInvitationCard
        tone={tone}
        days={stay.days}
        sessions={stay.sessions}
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
  const dark = useResolvedTheme() === 'dark';
  const wideComposer = useAtomValue(conversationWideModeAtom);
  const { show, handleOpen, handleDismiss } = useAnnualReviewPromptController({
    hasLandingHint,
    hasComposerNotice,
    hasActiveDraft,
  });

  if (!show) return null;

  return (
    <div {...stylex.props(wideComposer ? cardStyles.compactWrapWideMode : cardStyles.compactWrap)}>
      <div
        onPointerEnter={prepareOpening}
        onFocus={prepareOpening}
        {...stylex.props(dark && nightPaper, cardStyles.compact)}
      >
        <Button
          variant="ghost"
          size="small"
          shape="pill"
          onClick={(event) => handleOpen(event.currentTarget)}
        >
          <img
            src={jellyfishBlue}
            alt=""
            draggable={false}
            {...stylex.props(cardStyles.compactJellyfish)}
          />
          {t('annualReview.entry', 'Since you came')}
        </Button>
        <Button
          variant="ghost"
          size="small"
          shape="pill"
          icon
          aria-label={t('annualReview.prompt.dismiss', 'Not now')}
          onClick={handleDismiss}
        >
          <X size={12} strokeWidth={1.75} />
        </Button>
      </div>
    </div>
  );
}
