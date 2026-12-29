import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useReducedMotion } from 'framer-motion';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { normalizeSupportedLanguage } from '@lody/shared/language';
import * as stylex from '@stylexjs/stylex';
import { cn } from '@lody/views/lib/cn';
import queueCurrent from '@/assets/onboarding/intro/queue-current.png';
import quietWork from '@/assets/onboarding/intro/quiet-work.png';
import continuousScroll from '@/assets/onboarding/intro/continuous-scroll.png';
import readyToBegin from '@/assets/onboarding/intro/ready-to-begin.png';
import { Button } from '@lody/ui/button';
import { isDomNode, isEditableFormControl } from '@lody/ui/dom-realm';
import { WINDOW_DRAG_EXEMPT_CLASS } from '@/ui/window-drag-region';
import type { AudioLayers } from './use-onboarding-audio';
import { playBack, playClick, playCut, playReveal, playSelect } from './ui-sounds';
import { ceremonySurface } from './ceremony-surface';

// The ceremony is ONE composition, not two half-screens: a block of words and
// a small pile of polaroids standing shoulder to shoulder, centred together on
// the stage. The stage is width-bounded, so the distance the eye travels
// between the sentence and the picture is a design decision instead of a
// function of the user's monitor — a full-bleed `grid-cols-2` parks the two
// masses ~700px apart on a wide display and every beat costs a saccade across
// dead space. Here they stay one glance apart at any window size.
//
// Everything that can shift is pinned: the copy lives in a fixed-height slot
// (so a two-line beat and a five-line beat don't move the button or the pile's
// vertical centre), and every card is exactly the same size (so the pile reads
// as one stable object instead of breathing with each illustration's ratio).

type IntroBeat = {
  /** Hold duration in seconds before auto-advancing; final beat waits for the user. */
  hold: number;
  art: string;
  titleKey: string;
  titleFallback: string;
  descriptionKey?: string;
  descriptionFallback?: string;
  score: { energy: number; layers: Partial<AudioLayers>; cue?: 'cut' | 'reveal' };
  final?: boolean;
};

const INTRO_BEATS: IntroBeat[] = [
  {
    hold: 4.5,
    art: queueCurrent,
    titleKey: 'onboarding.intro.problem',
    titleFallback: 'Stay in the flow.',
    descriptionKey: 'onboarding.intro.problem.description',
    descriptionFallback: 'Lody takes over, so the work keeps moving.',
    score: { energy: 0.22, layers: { pad: 1, arp: 0.08, bass: 0.2 } },
  },
  {
    hold: 5.0,
    art: quietWork,
    titleKey: 'onboarding.intro.turn',
    titleFallback: 'Step away with confidence.',
    descriptionKey: 'onboarding.intro.turn.description',
    descriptionFallback: 'Handle other things while the work keeps moving.',
    score: { energy: 0.5, layers: { pad: 0.95, arp: 0.48, bass: 0.52 }, cue: 'cut' },
  },
  {
    hold: 5.5,
    art: continuousScroll,
    titleKey: 'onboarding.intro.multiDevice',
    titleFallback: 'Pick up anytime.',
    descriptionKey: 'onboarding.intro.multiDevice.description',
    descriptionFallback:
      'Continue seamlessly across devices and remotely control progress while you are out.',
    score: { energy: 0.72, layers: { pad: 1, arp: 0.78, bass: 0.7 }, cue: 'cut' },
  },
  {
    hold: Number.POSITIVE_INFINITY,
    art: readyToBegin,
    titleKey: 'onboarding.intro.invitation.title',
    titleFallback: 'Start exploring!',
    score: { energy: 0.56, layers: { pad: 1, arp: 0.44, bass: 0.58 }, cue: 'reveal' },
    final: true,
  },
];

const LAST = INTRO_BEATS.length - 1;

export const INTRO_SHOT_COUNT = INTRO_BEATS.length;

const CJK_CEREMONY_FONT =
  "'Hiragino Sans GB', 'PingFang TC', 'Hiragino Sans', 'Apple SD Gothic Neo', 'Noto Sans CJK SC', 'Noto Sans CJK TC', 'Noto Sans CJK JP', 'Noto Sans CJK KR', 'Microsoft YaHei', sans-serif";

const INTRO_EASE = 'cubic-bezier(.22,1,.36,1)';

/**
 * Every measurement of the stage lives here, as custom properties, so the one
 * breakpoint in the ceremony is declared exactly once and the two knobs worth
 * touching (`--gutter`, `--card-h`) are next to each other.
 */
const INTRO_MOTION_CSS = `
.lody-intro-stage {
  /* The pile. Height leads, so the composition shrinks in short windows; the
     vw cap stops it crowding the words in narrow ones. */
  --card-h: min(clamp(280px, 54vh, 512px), 42vw);
  --card-w: calc(var(--card-h) * 0.77);
  /* A reading measure for the 58px headline (~13ch) — not "half the screen". */
  --copy-w: min(46vw, 410px);
  /* The eye-travel budget: the only thing between the two masses. */
  --gutter: clamp(24px, 2.8vw, 46px);
  /* Reserved height for the tallest beat so the button slot and the pile's
     vertical centre never move. Tracks both axes: the headline scales with vw
     while the stage scales with vh. */
  --copy-slot: max(220px, min(38vh, 360px), min(27vw, 360px));
}
.lody-intro-row { flex-direction: column-reverse; }
@media (min-width: 900px) {
  .lody-intro-row { flex-direction: row; }
}
@media (max-width: 899px) {
  .lody-intro-stage {
    --card-h: min(34vh, 300px);
    --copy-w: min(90vw, 480px);
    --gutter: clamp(18px, 3.4vh, 36px);
    --copy-slot: max(150px, min(26vh, 260px));
  }
}

/* A card is held slightly above its spot, tipped toward the viewer, then
   dropped onto the pile — the shadow travels with it, wide and faint while
   airborne, tight once it makes contact. */
@keyframes lody-intro-card-in {
  0% {
    opacity: 0;
    transform: translate(-50%, -50%) translate(var(--x), calc(var(--y) - 14px))
      rotate(var(--tilt-from)) scale(1.014);
    box-shadow: 0 24px 46px -18px rgba(15, 23, 42, .2), 0 2px 6px rgba(15, 23, 42, .03);
  }
  58% {
    opacity: 1;
  }
  100% {
    opacity: 1;
    transform: translate(-50%, -50%) translate(var(--x), var(--y)) rotate(var(--tilt)) scale(1);
    box-shadow: 0 1px 2px rgba(15, 23, 42, .05), 0 12px 28px -10px rgba(15, 23, 42, .16);
  }
}
@keyframes lody-intro-copy-in {
  from { opacity: 0; transform: translateY(12px); }
  to { opacity: 1; transform: translateY(0); }
}
@keyframes lody-intro-copy-out {
  from { opacity: 1; transform: translateY(0); }
  to { opacity: 0; transform: translateY(-8px); }
}
@keyframes lody-intro-pill-fill {
  from { transform: scaleX(0); }
  to { transform: scaleX(1); }
}
/* Keep departing copy hidden when reduced motion removes its animation.
   A running animation still overrides this resting state for the crossfade. */
.lody-intro-copy-leaving { opacity: 0; }
@media (prefers-reduced-motion: reduce) {
  .lody-intro-motion { animation: none !important; transition-duration: 0ms !important; }
}
`;

/**
 * Resting spot for each card, in percent of the card's own size. A card never
 * moves once it has landed — later cards simply cover it while its own corner
 * keeps peeking out. The offsets are deliberately tiny (±4%, ~15px): the pile
 * has to read as a single object standing next to the sentence so the two can
 * share one optical centre. `tape` shifts the masking-tape strip so four
 * stacked cards don't line their tape up into a stripe.
 */
const CARD_SPOTS: { x: number; y: number; tilt: number; tape: number }[] = [
  { x: -3.5, y: 2.5, tilt: -3.4, tape: -14 },
  { x: 3, y: -2, tilt: 2.6, tape: 10 },
  { x: -2, y: -3.5, tilt: -1.4, tape: -5 },
  { x: 2.5, y: 3, tilt: 2.2, tape: 16 },
];

const CARD_LANDED_SHADOW = '0 1px 2px rgba(15,23,42,.05), 0 12px 28px -10px rgba(15,23,42,.16)';

function PolaroidCard({
  beat,
  index,
  front,
}: {
  beat: IntroBeat;
  index: number;
  /** The most recently landed card; it casts the deepest shadow. */
  front: boolean;
}): React.JSX.Element {
  const spot = CARD_SPOTS[index % CARD_SPOTS.length]!;
  const card = stylex.props(ceremonySurface.card);
  return (
    <figure
      aria-hidden={!front}
      className={cn(card.className, 'lody-intro-motion')}
      style={
        {
          '--tilt': `${spot.tilt}deg`,
          '--tilt-from': `${spot.tilt + 6}deg`,
          '--x': `${spot.x}%`,
          '--y': `${spot.y}%`,
          width: 'var(--card-w)',
          height: 'var(--card-h)',
          zIndex: index + 1,
          transform: `translate(-50%, -50%) translate(${spot.x}%, ${spot.y}%) rotate(${spot.tilt}deg)`,
          boxShadow: CARD_LANDED_SHADOW,
          animation: front ? `lody-intro-card-in 900ms ${INTRO_EASE} both` : 'none',
        } as React.CSSProperties
      }
    >
      <span
        {...stylex.props(ceremonySurface.tape)}
        style={{ transform: `translateX(calc(-50% + ${spot.tape}px)) rotate(-3.5deg)` }}
        aria-hidden
      />
      {/* Fixed photo window: every illustration gets the same frame, so the
          pile never changes size between beats. `contain` keeps the artwork
          uncropped — switch to `object-cover` if the art is full-bleed. */}
      <span {...stylex.props(ceremonySurface.photo)}>
        <img
          src={beat.art}
          alt=""
          draggable={false}
          {...stylex.props(ceremonySurface.illustration)}
        />
      </span>
    </figure>
  );
}

function PolaroidStack({ current }: { current: number }): React.JSX.Element {
  const stack = stylex.props(ceremonySurface.stack);
  return (
    <div
      className={stack.className}
      style={{ width: 'var(--card-w)', height: 'var(--card-h)' }}
      aria-hidden
    >
      {INTRO_BEATS.slice(0, current + 1).map((beat, index) => (
        <PolaroidCard key={beat.art} beat={beat} index={index} front={index === current} />
      ))}
    </div>
  );
}

/**
 * CJK copy reads better broken at its own punctuation. The trailing trim
 * matters: with `whitespace-pre-line`, a break after the final full stop leaves
 * a phantom empty line that silently adds a line of height to the headline.
 */
function breakAtPunctuation(value: string): string {
  return value.replace(/([，。！？；：,.!?;:])\s*/g, '$1\n').trimEnd();
}

function IntroCopy({
  chinese,
  title,
  description,
}: {
  chinese: boolean;
  title: string;
  description?: string;
}): React.JSX.Element {
  return (
    <>
      <h1
        {...stylex.props(
          ceremonySurface.headline,
          chinese ? ceremonySurface.headlineChinese : ceremonySurface.headlineLatin
        )}
        style={chinese ? { fontFamily: CJK_CEREMONY_FONT } : undefined}
      >
        {breakAtPunctuation(title)}
      </h1>
      {description ? (
        <p
          {...stylex.props(
            ceremonySurface.description,
            chinese ? ceremonySurface.descriptionChinese : ceremonySurface.descriptionLatin
          )}
          style={chinese ? { fontFamily: CJK_CEREMONY_FONT } : undefined}
        >
          {description}
        </p>
      ) : null}
    </>
  );
}

export function IntroSequence({
  playing,
  onStart,
  setEnergy,
  setLayers,
}: {
  playing: boolean;
  onStart: () => void;
  setEnergy: (value: number) => void;
  setLayers: (layers: Partial<AudioLayers>) => void;
}): React.JSX.Element {
  const [current, setCurrent] = useState(0);
  const [manualPaused, setManualPaused] = useState(false);
  const [controlsHovered, setControlsHovered] = useState(false);
  const [controlsFocused, setControlsFocused] = useState(false);
  const handoffTimer = useRef<number | null>(null);
  const remainingRef = useRef<{ beatIndex: number; remainingMs: number }>({
    beatIndex: 0,
    remainingMs: INTRO_BEATS[0]!.hold * 1000,
  });
  const shouldReduceMotion = useReducedMotion() ?? false;
  const { t, i18n } = useTranslation();
  const resolvedLang = normalizeSupportedLanguage(i18n.resolvedLanguage ?? i18n.language) ?? 'en';
  const chinese =
    resolvedLang === 'zh_CN' ||
    resolvedLang === 'zh_Hant' ||
    resolvedLang === 'ja' ||
    resolvedLang === 'ko';
  const [departing, setDeparting] = useState(false);

  // Remember the beat we came from so its sentence can fade out underneath the
  // incoming one — a remount on its own hard-cuts the old copy.
  const seenRef = useRef(current);
  const outgoingRef = useRef<number | null>(null);
  if (seenRef.current !== current) {
    outgoingRef.current = seenRef.current;
    seenRef.current = current;
  }

  useEffect(
    () => () => {
      if (handoffTimer.current !== null) window.clearTimeout(handoffTimer.current);
    },
    []
  );

  const beginSetup = useCallback(() => {
    if (departing) return;
    playSelect();
    setDeparting(true);
    if (handoffTimer.current !== null) window.clearTimeout(handoffTimer.current);
    handoffTimer.current = window.setTimeout(onStart, shouldReduceMotion ? 0 : 480);
  }, [departing, onStart, shouldReduceMotion]);

  const stepTo = useCallback((nextIndex: number, direction: 'forward' | 'back') => {
    setManualPaused(true);
    if (direction === 'back') playBack();
    else playClick();
    setCurrent(Math.max(0, Math.min(LAST, nextIndex)));
  }, []);

  const controlsEngaged = controlsHovered || controlsFocused;
  const autoAdvanceAllowed =
    playing && !departing && current < LAST && !manualPaused && !shouldReduceMotion;

  useEffect(() => {
    if (!autoAdvanceAllowed) {
      remainingRef.current = { beatIndex: -1, remainingMs: 0 };
      return undefined;
    }
    if (controlsEngaged) return undefined;
    if (remainingRef.current.beatIndex !== current) {
      remainingRef.current = {
        beatIndex: current,
        remainingMs: INTRO_BEATS[current]!.hold * 1000,
      };
    }
    const beatIndex = current;
    const delay = Math.max(100, remainingRef.current.remainingMs);
    const startedAt = Date.now();
    const timer = window.setTimeout(() => {
      setCurrent((step) => Math.min(LAST, step + 1));
    }, delay);
    return () => {
      window.clearTimeout(timer);
      remainingRef.current = {
        beatIndex,
        remainingMs: Math.max(100, delay - (Date.now() - startedAt)),
      };
    };
  }, [autoAdvanceAllowed, controlsEngaged, current]);

  useEffect(() => {
    if (!playing || departing) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableFormControl(event.target, { includeNonTextInputs: true })) return;
      if (event.key === 'ArrowRight' && current < LAST) {
        event.preventDefault();
        stepTo(current + 1, 'forward');
      } else if (event.key === 'ArrowLeft' && current > 0) {
        event.preventDefault();
        stepTo(current - 1, 'back');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [current, departing, playing, stepTo]);

  useEffect(() => {
    if (!playing) return;
    const { energy, layers, cue } = INTRO_BEATS[current]!.score;
    setEnergy(energy);
    setLayers(layers);
    if (cue === 'cut') playCut();
    if (cue === 'reveal') playReveal();
  }, [current, playing, setEnergy, setLayers]);

  const beat = INTRO_BEATS[current]!;
  const copyFor = (index: number) => {
    const item = INTRO_BEATS[index]!;
    return {
      title: t(item.titleKey, item.titleFallback),
      description:
        item.descriptionKey && item.descriptionFallback
          ? t(item.descriptionKey, item.descriptionFallback)
          : undefined,
    };
  };
  const outgoing = outgoingRef.current;
  const stage = stylex.props(ceremonySurface.stage);
  const row = stylex.props(ceremonySurface.row);
  const copyColumn = stylex.props(ceremonySurface.copyColumn);
  const copySlot = stylex.props(ceremonySurface.copySlot);
  const copyLayer = stylex.props(ceremonySurface.copyLayer);
  const controlAnchor = stylex.props(ceremonySurface.controlAnchor);
  const pillFill = stylex.props(ceremonySurface.pillFill);
  const skip = stylex.props(ceremonySurface.skip, ceremonySurface.skipHover);
  const prevButton = stylex.props(
    ceremonySurface.stepButton,
    current === 0 || departing
      ? ceremonySurface.stepButtonDisabled
      : ceremonySurface.stepButtonHover
  );
  const nextButton = stylex.props(
    ceremonySurface.stepButton,
    departing ? ceremonySurface.stepButtonDisabled : ceremonySurface.stepButtonHover
  );

  return (
    <div
      className={cn(stage.className, 'lody-intro-stage')}
      style={{
        opacity: departing ? 0 : 1,
        transform: departing ? 'scale(0.985)' : 'scale(1)',
        transformOrigin: 'center',
        transition: 'opacity 420ms ease, transform 520ms cubic-bezier(.22,1,.36,1)',
        pointerEvents: departing ? 'none' : 'auto',
      }}
    >
      <style>{INTRO_MOTION_CSS}</style>

      {/* Words and pile, adjacent and centred as one block. Nothing is pinned
          to the window edges, so the composition can never spread apart. */}
      <div className={cn(row.className, 'lody-intro-row')}>
        <div className={copyColumn.className} style={{ width: 'var(--copy-w)' }}>
          {/* Fixed slot, vertically centred: the sentence's optical centre
              stays locked to the pile's centre however many lines it runs to,
              and the button slot below never moves. */}
          <div className={copySlot.className} style={{ height: 'var(--copy-slot)' }}>
            {outgoing !== null && outgoing !== current ? (
              <div
                key={`out-${outgoing}`}
                aria-hidden
                className={cn(copyLayer.className, 'lody-intro-motion', 'lody-intro-copy-leaving')}
                style={{ animation: 'lody-intro-copy-out 320ms ease both' }}
              >
                <IntroCopy chinese={chinese} {...copyFor(outgoing)} />
              </div>
            ) : null}
            <div
              key={`in-${current}`}
              aria-live="polite"
              className={cn(copyLayer.className, 'lody-intro-motion')}
              style={{ animation: `lody-intro-copy-in 700ms ${INTRO_EASE} 130ms both` }}
            >
              <IntroCopy chinese={chinese} {...copyFor(current)} />
            </div>
          </div>

          {/* One control anchor, fixed height, aligned to the headline's left
              rule: interactive beat pills + quiet stepper + Skip on beats 0–2,
              and the Configure Lody primary CTA revealed on beat 4. */}
          <div
            className={cn(controlAnchor.className, WINDOW_DRAG_EXEMPT_CLASS)}
            onMouseEnter={() => setControlsHovered(true)}
            onMouseLeave={() => setControlsHovered(false)}
            onFocus={() => setControlsFocused(true)}
            onBlur={(event) => {
              const related = event.relatedTarget;
              if (!isDomNode(related) || !event.currentTarget.contains(related)) {
                setControlsFocused(false);
              }
            }}
          >
            <div {...stylex.props(ceremonySurface.controlRow)}>
              <div
                role="group"
                aria-label={t('onboarding.intro.progressLabel', 'Intro progress')}
                {...stylex.props(ceremonySurface.pillBar)}
              >
                {INTRO_BEATS.map((item, index) => {
                  const isActive = index === current;
                  const isDone = index < current;
                  const itemTitle = t(item.titleKey, item.titleFallback);
                  return (
                    <button
                      key={item.titleKey}
                      type="button"
                      disabled={departing}
                      aria-current={isActive ? 'step' : undefined}
                      aria-label={t(
                        'onboarding.intro.beatLabel',
                        'Step {{current}} of {{total}}: {{title}}',
                        {
                          current: index + 1,
                          total: INTRO_SHOT_COUNT,
                          title: itemTitle,
                        }
                      )}
                      onClick={() => stepTo(index, index < current ? 'back' : 'forward')}
                      {...stylex.props(ceremonySurface.pillButton)}
                    >
                      <span
                        aria-hidden
                        {...stylex.props(
                          ceremonySurface.pillTrack,
                          isActive && ceremonySurface.pillTrackActive,
                          isDone && ceremonySurface.pillTrackDone
                        )}
                      >
                        {isActive ? (
                          <span
                            key={`fill-${current}-${autoAdvanceAllowed ? 'auto' : 'static'}`}
                            className={cn(pillFill.className, 'lody-intro-motion')}
                            style={
                              autoAdvanceAllowed
                                ? {
                                    animation: `lody-intro-pill-fill ${beat.hold}s linear both`,
                                    animationPlayState: controlsEngaged ? 'paused' : 'running',
                                  }
                                : { transform: 'scaleX(1)' }
                            }
                          />
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div {...stylex.props(ceremonySurface.stepper)}>
                <button
                  type="button"
                  disabled={current === 0 || departing}
                  aria-label={t('onboarding.intro.previous', 'Previous step')}
                  onClick={() => stepTo(current - 1, 'back')}
                  {...prevButton}
                >
                  <ArrowLeft {...stylex.props(ceremonySurface.stepGlyph)} aria-hidden />
                </button>
                {!beat.final ? (
                  <button
                    type="button"
                    disabled={departing}
                    aria-label={t('onboarding.intro.next', 'Next step')}
                    onClick={() => stepTo(current + 1, 'forward')}
                    {...nextButton}
                  >
                    <ArrowRight {...stylex.props(ceremonySurface.stepGlyph)} aria-hidden />
                  </button>
                ) : null}
              </div>

              {!beat.final ? (
                <button
                  type="button"
                  disabled={departing}
                  onClick={() => stepTo(LAST, 'forward')}
                  {...skip}
                >
                  {t('onboarding.intro.skip', 'Skip intro')}
                </button>
              ) : null}
            </div>

            <div {...stylex.props(ceremonySurface.ctaSlot)}>
              {beat.final ? (
                <Button
                  size="large"
                  disabled={departing}
                  autoFocus
                  className="lody-intro-motion"
                  style={{ animation: `lody-intro-copy-in 520ms ${INTRO_EASE} 180ms both` }}
                  onClick={beginSetup}
                >
                  {t('onboarding.intro.cta', 'Configure Lody')}
                </Button>
              ) : null}
            </div>
          </div>
        </div>

        <PolaroidStack current={current} />
      </div>
    </div>
  );
}
