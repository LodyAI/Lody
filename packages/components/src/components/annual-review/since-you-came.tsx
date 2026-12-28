import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import type {
  SinceYouCameStory,
  StoryIdentity,
  StoryQuotes,
  StoryWorkspace,
} from '@/lib/annual-review';
import { radius } from '@lody/ui/tokens/scales.stylex';
import { WorkspaceAvatar } from '@/components/workspace-avatar';
import { copyTextToClipboard } from '@/lib/clipboard';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { exportPngBlob } from '@/lib/share-image-export';
import { after } from './after-film-styles';
import { BOATS, paperDark, paperLight } from './art';
import { EndingSection } from './ending/ending-section';
import { atNight, useReached } from './dusk';
import { ExportButton, type RunExport } from './export-button';
import { buildCalendarGrid } from './film/calendar-grid';
import { buildDayFrames } from './film/day-frames';
import { film as filmStyles } from './film/film-styles';
import { FilmView, type FilmHandle } from './film/film-view';
import { WayInContext } from './opening/way-in';
import { paper } from './paper.stylex';
import { LodyName, Phrase } from './phrase';
import { PostcardSection } from './postcard';
import { Reveal } from './reveal';
import { buildStoryCopy } from './story-copy';
import { createStoryFormat } from './story-format';
import { storyLines, storyMarkdown } from './story-lines';
import { paintWallpaper, type WallpaperKind } from './wallpaper';

const REDUCED = '@media (prefers-reduced-motion: reduce)';

const styles = stylex.create({
  scroller: {
    /* The page is measured against itself: the sheet is smaller than the window. */
    containerType: 'size',
    /* Keeps the night under the words from sinking below the paper. */
    isolation: 'isolate',
    position: 'relative',
    width: '100%',
    height: '100%',
    overflowX: 'hidden',
    overflowY: 'auto',
    /* A gutter would leave a strip of bare paper beside every scene that fills the page. */
    scrollbarWidth: 'none',
    '::-webkit-scrollbar': { display: 'none' },
    backgroundColor: paper.ground,
    backgroundSize: '460px auto',
    color: paper.ink,
    fontSize: '17px',
    lineHeight: 1.75,
    fontVariantNumeric: 'tabular-nums',
    /* Focus only makes it scroll by keyboard; a ring would frame the whole picture. */
    outlineStyle: 'none',
    boxShadow: 'none',
    /* Words turn all at once, when the paper under them is half dark. */
    transitionProperty: 'color',
    transitionDuration: { default: '.14s', [REDUCED]: '0s' },
    transitionDelay: { default: '.17s', [REDUCED]: '0s' },
  },
  /* Night on top of the day's paper and under the words, so one can melt into the other. */
  nightfall: { position: 'sticky', top: 0, height: 0, zIndex: -1, pointerEvents: 'none' },
  nightSheet: {
    position: 'absolute',
    insetInline: 0,
    top: 0,
    height: '100cqh',
    backgroundColor: '#10151f',
    backgroundSize: '460px auto',
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: { default: '.9s', [REDUCED]: '0s' },
  },
  fallen: { opacity: 1 },
  grain: (image: string) => ({ backgroundImage: image }),
  /* From where the first scene has been scrolled away, its sentence with it, to the ending. */
  days: { position: 'relative' },
  underWay: { position: 'absolute', insetBlock: '105cqh 0', insetInlineStart: 0, width: '1px' },
  nameplate: { position: 'sticky', top: 0, height: 0, zIndex: 5, pointerEvents: 'none' },
  plate: {
    position: 'absolute',
    insetBlockStart: 'calc(14px + env(safe-area-inset-top, 0px))',
    insetInlineStart: 'calc(14px + env(safe-area-inset-left, 0px))',
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: '7px',
    /* Leaves the close button its corner. */
    maxWidth: 'min(280px,calc(100cqw - 92px))',
    paddingBlock: '4px',
    paddingInline: '5px 12px',
    borderRadius: radius.full,
    backgroundColor: paper.sheet,
    boxShadow: paper.card,
    color: paper.ink,
    fontSize: '13px',
    lineHeight: '20px',
    fontWeight: 500,
    transitionProperty: 'opacity',
    transitionDuration: { default: '.3s', [REDUCED]: '0s' },
  },
  away: { opacity: 0 },
  plateName: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  empty: {
    display: 'grid',
    placeContent: 'center',
    justifyItems: 'center',
    gap: '14px',
    minHeight: '100cqh',
    padding: '40px',
    textAlign: 'center',
    boxSizing: 'border-box',
  },
  emptyAction: { marginTop: '14px' },
});

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

const grain = (image: string) => styles.grain(`url(${JSON.stringify(image)})`);

function PaperPage({
  dark,
  dusk = false,
  scrollerRef,
  children,
}: {
  readonly dark: boolean;
  /** Night has fallen over a page that began by day. */
  readonly dusk?: boolean;
  readonly scrollerRef?: React.RefObject<HTMLDivElement | null>;
  readonly children?: React.ReactNode;
}) {
  const ownRef = useRef<HTMLDivElement>(null);
  const ref = scrollerRef ?? ownRef;
  /* The blank sheet leaves when the story is ready, and takes the focus with it. */
  useEffect(() => {
    if (document.activeElement?.contains(ref.current)) ref.current?.focus({ preventScroll: true });
  }, [ref]);
  const look = [styles.scroller, grain(dark ? paperDark : paperLight)];
  return (
    <div
      ref={ref}
      tabIndex={-1}
      data-part="scroller"
      data-testid="annual-review-page"
      {...(dark || dusk ? atNight(...look) : stylex.props(...look))}
    >
      {dark ? null : (
        <div aria-hidden="true" {...stylex.props(styles.nightfall)}>
          <div {...stylex.props(styles.nightSheet, grain(paperDark), dusk && styles.fallen)} />
        </div>
      )}
      {children}
    </div>
  );
}

/** Whose days these are, in the corner across from the close button. */
function Nameplate({
  workspace,
  shown,
}: {
  readonly workspace: StoryWorkspace;
  readonly shown: boolean;
}) {
  return (
    <div aria-hidden="true" data-part="nameplate" {...stylex.props(styles.nameplate)}>
      <div {...stylex.props(styles.plate, !shown && styles.away)}>
        <WorkspaceAvatar workspace={workspace} size="small" />
        <span {...stylex.props(styles.plateName)}>{workspace.name}</span>
      </div>
    </div>
  );
}

/** Clean paper: shown while the story is being read, so nothing flashes before it. */
export function BlankPaper({ dark }: { readonly dark: boolean }) {
  return <PaperPage dark={dark} />;
}

export function EmptyPaper({
  dark,
  onStart,
}: {
  readonly dark: boolean;
  readonly onStart: () => void;
}) {
  const { t } = useTranslation();
  return (
    <PaperPage dark={dark}>
      <div {...stylex.props(styles.empty)}>
        <h1 {...stylex.props(after.title)}>
          {t('annualReview.empty.title', 'The paper is still blank')}
        </h1>
        <p {...stylex.props(after.body, after.soft)}>
          {t('annualReview.empty.body', 'Say the first thing, and it begins.')}
        </p>
        <div {...stylex.props(styles.emptyAction)}>
          <Button variant="primary" size="large" onClick={onStart}>
            {t('annualReview.empty.start', 'Say something')}
          </Button>
        </div>
      </div>
    </PaperPage>
  );
}

export function SinceYouCame(props: SinceYouCameProps) {
  /* Setting up the story would stall the first moves of the way in. */
  return useContext(WayInContext) !== 'sinking' ? (
    <WholeStory {...props} />
  ) : (
    <BlankPaper dark={props.dark} />
  );
}

type SinceYouCameProps = {
  /** Must keep its identity: a new story starts the film over. */
  readonly story: SinceYouCameStory;
  readonly quotes: StoryQuotes;
  readonly identity: StoryIdentity | null;
  readonly dark: boolean;
  readonly noteOwner: string;
  readonly runExport: RunExport;
};

function WholeStory({ story, quotes, identity, dark, noteOwner, runExport }: SinceYouCameProps) {
  const { t, i18n } = useTranslation();
  const locale = toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const endingRef = useRef<HTMLDivElement>(null);
  const dusk = useReached(endingRef, scrollerRef);
  const underWayRef = useRef<HTMLElement>(null);
  const underWay = useReached(underWayRef, scrollerRef);
  const filmRef = useRef<FilmHandle>(null);
  const [hidden, setHidden] = useState(false);
  const [canPaint, setCanPaint] = useState(true);
  const [reached, setReached] = useState<string | null>(null);
  const [still] = useState(() => window.matchMedia?.(REDUCED_MOTION).matches ?? false);

  const format = useMemo(() => createStoryFormat(locale), [locale]);
  const grid = useMemo(() => buildCalendarGrid(story.dayDates), [story]);
  const frames = useMemo(() => buildDayFrames(story), [story]);
  const copy = useMemo(
    () => buildStoryCopy({ story, identity, frames, quotes, hidden, locale, t }),
    [frames, hidden, identity, locale, quotes, story, t]
  );
  const title = t('annualReview.entry', 'Since you came');

  const onReplay = useCallback(
    (days: { readonly from: number; readonly to: number } | null) =>
      setReached(days && format.range(story.dayDates[days.from]!, story.dayDates[days.to]!)),
    [format, story]
  );
  const onPlain = useCallback(() => setCanPaint(false), []);

  const saveWallpaper = async (kind: WallpaperKind): Promise<boolean> => {
    const result = await runExport(async (assertCurrent, admitOutput) => {
      const blob = await paintWallpaper(story, kind, dark, assertCurrent);
      assertCurrent();
      return exportPngBlob(blob, title, 'since-you-came', assertCurrent, admitOutput);
    });
    return result?.saved ?? false;
  };
  const copyText = async (): Promise<boolean> =>
    (await runExport(async (assertCurrent, admitOutput) => {
      await admitOutput();
      assertCurrent();
      await copyTextToClipboard(storyMarkdown(title, copy));
      return true;
    })) ?? false;

  return (
    <PaperPage dark={dark} dusk={dusk} scrollerRef={scrollerRef}>
      {copy.workspace ? (
        /* The last picture has it over its title. */
        <Nameplate workspace={copy.workspace} shown={underWay && !dusk} />
      ) : null}
      <div {...stylex.props(styles.days)}>
        <i ref={underWayRef} aria-hidden="true" {...stylex.props(styles.underWay)} />
        <div {...stylex.props(filmStyles.srOnly)}>
          {storyLines(copy)
            .slice(0, -2)
            .map((lines, index) => (
              <p key={index}>{lines.join(' ')}</p>
            ))}
        </div>
        <FilmView
          scrollerRef={scrollerRef}
          handleRef={filmRef}
          story={story}
          copy={copy}
          grid={grid}
          frames={frames}
          formatMonth={format.month}
          dark={dark}
          still={still}
          onReplay={onReplay}
          onPlain={onPlain}
        />
        <section
          data-text-selectable
          {...stylex.props(after.section, after.painting, after.columns)}
        >
          <Reveal>
            <h2 {...stylex.props(after.title)}>
              <Phrase text={copy.painting.title} />
            </h2>
            <p aria-hidden="true" {...stylex.props(after.now)}>
              {reached}
            </p>
          </Reveal>
          <Reveal delayed>
            <p {...stylex.props(after.body)}>{copy.painting.body}</p>
            {canPaint ? (
              <>
                <p {...stylex.props(after.body, after.soft, after.spaced)}>
                  {t(
                    'annualReview.painting.hint',
                    'Point at any patch to see which day it was. Come back tomorrow, and it goes on from here.'
                  )}
                </p>
                <div {...stylex.props(after.actions, after.paintingActions)}>
                  <Button variant="primary" size="large" onClick={() => filmRef.current?.replay()}>
                    {t('annualReview.painting.replay', 'Paint it from the first day')}
                  </Button>
                  <ExportButton
                    label={t('annualReview.painting.saveDesktop', 'Save as desktop wallpaper')}
                    doneLabel={t('annualReview.export.saved', 'Saved')}
                    onExport={() => saveWallpaper('desktop')}
                  />
                  <ExportButton
                    label={t('annualReview.painting.savePhone', 'Save as phone wallpaper')}
                    doneLabel={t('annualReview.export.saved', 'Saved')}
                    onExport={() => saveWallpaper('phone')}
                  />
                </div>
              </>
            ) : null}
          </Reveal>
        </section>
        <PostcardSection
          copy={copy.postcard}
          jellyfish={story.jellyfish}
          hidden={hidden}
          onHiddenChange={setHidden}
          now={story.now}
          noteOwner={noteOwner}
          format={format}
          runExport={runExport}
          onCopyText={copyText}
        />
      </div>
      <div ref={endingRef}>
        <EndingSection
          story={story}
          workspace={copy.workspace}
          copy={copy.ending}
          card={copy.keepsake}
          still={still}
          hidden={hidden}
          onHiddenChange={setHidden}
          runExport={runExport}
        />
      </div>
      <section {...stylex.props(after.bye)}>
        <Reveal>
          <h2 {...stylex.props(after.title)}>
            <Phrase
              text={t('annualReview.bye', 'There is still room on the paper.|See you tomorrow.')}
            />
          </h2>
          <p {...stylex.props(after.signature)}>
            <LodyName />
          </p>
          <p {...stylex.props(after.local)}>
            <Phrase
              text={t(
                'annualReview.local',
                'All of this was worked out on this device, with local data.|None of it was uploaded, your workspace’s name and icon included.'
              )}
            />
          </p>
        </Reveal>
        <div aria-hidden="true" {...stylex.props(after.sailing)}>
          {[0, 2, 4].map((boat, index) => (
            <img
              key={boat}
              src={BOATS[boat]}
              alt=""
              draggable={false}
              {...stylex.props(after.smallBoatMotion, after.smallBoat(index))}
            />
          ))}
        </div>
      </section>
    </PaperPage>
  );
}
