import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import type { SinceYouCameStory, StoryQuotes } from '@/lib/annual-review';
import { copyTextToClipboard } from '@/lib/clipboard';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { exportPngBlob } from '@/lib/share-image-export';
import { after } from './after-film-styles';
import { BOATS, paperDark, paperLight } from './art';
import { EndingSection } from './ending/ending-section';
import { ExportButton, type RunExport } from './export-button';
import { buildCalendarGrid } from './film/calendar-grid';
import { buildDayFrames } from './film/day-frames';
import { film as filmStyles } from './film/film-styles';
import { FilmView, type FilmHandle } from './film/film-view';
import { nightPaper, paper } from './paper.stylex';
import { LodyName, Phrase } from './phrase';
import { PostcardSection } from './postcard';
import { Reveal } from './reveal';
import { buildStoryCopy } from './story-copy';
import { createStoryFormat } from './story-format';
import { storyLines, storyMarkdown } from './story-lines';
import { paintWallpaper, type WallpaperKind } from './wallpaper';

const styles = stylex.create({
  scroller: {
    /* The page is measured against itself: the sheet is smaller than the window. */
    containerType: 'size',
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
  },
  grain: (image: string) => ({ backgroundImage: image }),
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

function PaperPage({
  dark,
  scrollerRef,
  children,
}: {
  readonly dark: boolean;
  readonly scrollerRef?: React.RefObject<HTMLDivElement | null>;
  readonly children?: React.ReactNode;
}) {
  const ownRef = useRef<HTMLDivElement>(null);
  const ref = scrollerRef ?? ownRef;
  /* The blank sheet leaves when the story is ready, and takes the focus with it. */
  useEffect(() => {
    if (document.activeElement?.contains(ref.current)) ref.current?.focus({ preventScroll: true });
  }, [ref]);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      data-part="scroller"
      data-testid="annual-review-page"
      {...stylex.props(
        dark && nightPaper,
        styles.scroller,
        styles.grain(`url(${JSON.stringify(dark ? paperDark : paperLight)})`)
      )}
    >
      {children}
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

export function SinceYouCame({
  story,
  quotes,
  dark,
  noteOwner,
  runExport,
}: {
  /** Must keep its identity: a new story starts the film over. */
  readonly story: SinceYouCameStory;
  readonly quotes: StoryQuotes;
  readonly dark: boolean;
  readonly noteOwner: string;
  readonly runExport: RunExport;
}) {
  const { t, i18n } = useTranslation();
  const locale = toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const filmRef = useRef<FilmHandle>(null);
  const [hidden, setHidden] = useState(false);
  const [canPaint, setCanPaint] = useState(true);
  const [reached, setReached] = useState<string | null>(null);
  const [still] = useState(() => window.matchMedia?.(REDUCED_MOTION).matches ?? false);

  const format = useMemo(() => createStoryFormat(locale), [locale]);
  const grid = useMemo(() => buildCalendarGrid(story.dayDates), [story]);
  const frames = useMemo(() => buildDayFrames(story), [story]);
  const copy = useMemo(
    () => buildStoryCopy({ story, frames, quotes, hidden, locale, t }),
    [frames, hidden, locale, quotes, story, t]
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
    <PaperPage dark={dark} scrollerRef={scrollerRef}>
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
      <section data-text-selectable {...stylex.props(after.section, after.painting, after.columns)}>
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
      <EndingSection
        story={story}
        copy={copy.ending}
        card={copy.keepsake}
        dark={dark}
        still={still}
        hidden={hidden}
        onHiddenChange={setHidden}
        runExport={runExport}
      />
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
