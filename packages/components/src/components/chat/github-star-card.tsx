import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtom, atom, useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { button } from '@lody/ui/button/button.tokens.stylex';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { docMetaCacheReadyAtom } from '@/atoms/doc-meta';
import { createHomeNowInputAtom } from '@/atoms/home-now';
import { createHomeWeekInputAtom } from '@/atoms/home-week';
import { createSessionListAtom } from '@/atoms/session-meta-cache';
import { sidebarPromoBannerVisibleAtom } from '@/components/sidebar-promo-banner';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import {
  GITHUB_STAR_IMPRESSION_DWELL_MS,
  createGitHubStarCardState,
  markGitHubStarCardClicked,
  markGitHubStarCardDismissed,
  normalizeGitHubStarCardState,
  recordGitHubStarCardImpression,
  resolveGitHubStarCardBlockReason,
  type GitHubStarCardState,
  type GitHubStarEngagementSignals,
} from '@/lib/github-star-card-policy';
import { buildHomeNow } from '@/lib/home-now';
import { LODY_GITHUB_URL } from '@/lib/lody-urls';
import { openExternalUrl } from '@/lib/native-browser';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { usePostHog } from '@/lib/posthog-context';
import { isSessionInMyScope } from '@/lib/session-visibility';
import type { ChatLandingTone } from './chat-landing-view';

export const GITHUB_STAR_CARD_STORAGE_KEY = 'lody:github-star-card:v1';

const CANVAS_WIDTH = 122;
const CANVAS_HEIGHT = 126;
const TAU = Math.PI * 2;
const REPULSION_RADIUS = 40;
const REPULSION_STRENGTH = 12;

type StarPoint = readonly [x: number, y: number, z: number, weight: number];

const STAR_POLYGON: readonly (readonly [number, number])[] = Array.from({ length: 10 }, (_, i) => {
  const angle = (i * Math.PI) / 5 - Math.PI / 2;
  const r = i % 2 ? 0.47 : 1;
  return [Math.cos(angle) * r, Math.sin(angle) * r] as const;
});

function isPointInsideStar(x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = STAR_POLYGON.length - 1; i < STAR_POLYGON.length; j = i++) {
    const [ax, ay] = STAR_POLYGON[i]!;
    const [bx, by] = STAR_POLYGON[j]!;
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Deterministic 620-point 3D star volume (`04 / Signal`), generated once at
 * module load with the studio prototype's LCG seed so every render is identical.
 */
const SIGNAL_STAR_POINTS: readonly StarPoint[] = (() => {
  let seed = 19;
  const nextRandom = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const points: StarPoint[] = [];
  while (points.length < 620) {
    const x = nextRandom() * 2 - 1;
    const y = nextRandom() * 2 - 1;
    if (isPointInsideStar(x, y)) {
      points.push([x, y, (nextRandom() - 0.5) * 0.26, nextRandom()] as const);
    }
  }
  return points;
})();

const REGISTRATION_CROSSHAIRS: readonly (readonly [number, number])[] = [
  [14, 22],
  [111, 22],
  [14, 104],
  [111, 104],
];

const styles = stylex.create({
  card: {
    position: 'relative',
    isolation: 'isolate',
    overflow: 'hidden',
    boxSizing: 'border-box',
    width: '296px',
    maxWidth: 'calc(100vw - 32px)',
    minHeight: '154px',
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
  dotField: {
    position: 'absolute',
    inset: '0 0 0 56%',
    zIndex: -2,
    pointerEvents: 'none',
    backgroundImage: 'radial-gradient(currentColor 0.55px, transparent 0.65px)',
    backgroundSize: '6px 6px',
    opacity: 0.09,
    maskImage: 'linear-gradient(90deg, transparent, #000 32%)',
  },
  dotFieldDark: {
    opacity: 0.12,
  },
  art: {
    position: 'absolute',
    top: '15px',
    right: '0px',
    width: `${CANVAS_WIDTH}px`,
    height: `${CANVAS_HEIGHT}px`,
    zIndex: -1,
    pointerEvents: 'none',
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
  closeGlyph: {
    width: '13px',
    height: '13px',
  },
  eyebrow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    fontSize: text.captionSize,
    lineHeight: 1.2,
    fontWeight: 500,
    letterSpacing: '0.01em',
    color: colors.tertiaryLabel,
  },
  githubMark: {
    width: '12px',
    height: '12px',
    flexShrink: 0,
  },
  title: {
    marginTop: space[2],
    marginBottom: '7px',
    marginInline: 0,
    maxWidth: '172px',
    fontSize: 'calc(var(--ui-font-size, 14px) * 15 / 14)',
    lineHeight: 1.25,
    letterSpacing: '-0.02em',
    fontWeight: 600,
    color: colors.label,
    textWrap: 'balance',
  },
  copy: {
    margin: 0,
    maxWidth: 'calc(var(--ui-font-size, 14px) * 156 / 14)',
    fontSize: text.footnoteSize,
    lineHeight: 'calc(var(--ui-font-size, 14px) * 19 / 14)',
    color: colors.secondaryLabel,
    textWrap: 'pretty',
  },
  copyCjk: {
    maxWidth: 'calc(var(--ui-font-size, 14px) * 170 / 14)',
  },
  ctaWrap: {
    marginTop: '15px',
  },
  ctaButton: {
    [button.heightMini]: '24px',
    [button.paddingXMini]: '10px',
    [button.gap]: '5.5px',
    [button.textMini]: 'calc(var(--ui-font-size, 14px) * 11.5 / 14)',
    letterSpacing: '0',
  },
  starGlyph: {
    width: '11px',
    height: '11px',
    flexShrink: 0,
  },
});

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
  );
}

function drawSignalStarFrame(
  canvas: HTMLCanvasElement,
  tone: ChatLandingTone,
  state: {
    rx: number;
    ry: number;
    hoverStrength: number;
    pointerX: number;
    pointerY: number;
    yawOffset: number;
  }
): void {
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2);
  const pixelWidth = Math.round(CANVAS_WIDTH * dpr);
  const pixelHeight = Math.round(CANVAS_HEIGHT * dpr);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

  const rot = 0.2 + state.ry + state.yawOffset;
  const tilt = -0.18 + state.rx;
  const roll = -0.15;
  const cosRot = Math.cos(rot);
  const sinRot = Math.sin(rot);
  const cosTilt = Math.cos(tilt);
  const sinTilt = Math.sin(tilt);
  const cosRoll = Math.cos(roll);
  const sinRoll = Math.sin(roll);
  const cx = 67;
  const cy = 63;
  const scale = 42;

  const cursorCanvasX = ((state.pointerX + 1) * CANVAS_WIDTH) / 2;
  const cursorCanvasY = ((state.pointerY + 1) * CANVAS_HEIGHT) / 2;

  ctx.fillStyle = tone === 'dark' ? '#ededec' : '#242523';
  for (const [x, y, z, weight] of SIGNAL_STAR_POINTS) {
    const rx3 = x * cosRot + z * sinRot;
    const rz3 = -x * sinRot + z * cosRot;
    const ry3 = y * cosTilt - rz3 * sinTilt;
    const px = cx + scale * (rx3 * cosRoll - ry3 * sinRoll);
    const py = cy + scale * (rx3 * sinRoll + ry3 * cosRoll);

    let drawX = px;
    let drawY = py;
    if (state.hoverStrength > 0.001) {
      const dx = px - cursorCanvasX;
      const dy = py - cursorCanvasY;
      const dist = Math.hypot(dx, dy);
      if (dist < REPULSION_RADIUS) {
        const force = state.hoverStrength * (1 - dist / REPULSION_RADIUS) * REPULSION_STRENGTH;
        const safeDist = dist || 1;
        drawX = px + (dx / safeDist) * force;
        drawY = py + (dy / safeDist) * force;
      }
    }

    ctx.globalAlpha = (tone === 'dark' ? 0.28 : 0.34) + weight * 0.6;
    ctx.beginPath();
    ctx.arc(drawX, drawY, 0.44 + weight * 0.68, 0, TAU);
    ctx.fill();
  }

  ctx.globalAlpha = 1;
  ctx.strokeStyle = tone === 'dark' ? '#464649' : '#c7c7c5';
  ctx.lineWidth = 0.75;
  for (const [x, y] of REGISTRATION_CROSSHAIRS) {
    ctx.beginPath();
    ctx.moveTo(x - 3, y);
    ctx.lineTo(x + 3, y);
    ctx.moveTo(x, y - 3);
    ctx.lineTo(x, y + 3);
    ctx.stroke();
  }
}

export interface GitHubStarCardProps {
  tone: ChatLandingTone;
  eyebrow?: string;
  title?: string;
  description?: string;
  ctaLabel?: string;
  dismissLabel?: string;
  onStarClick: () => void;
  onDismiss: () => void;
}

/**
 * Presentational `04 / Signal` open-source Star card.
 *
 * Draws one static DPR-scaled frame at rest (zero idle CPU/GPU wakeups);
 * wakes `requestAnimationFrame` only while the pointer interacts with the card
 * and settles cleanly back to sleep after `pointerleave`.
 */
export function GitHubStarCard({
  tone,
  eyebrow,
  title,
  description,
  ctaLabel,
  dismissLabel,
  onStarClick,
  onDismiss,
}: GitHubStarCardProps) {
  const { t, i18n } = useTranslation();
  const isCjk = /^(zh|ja|ko)/i.test(i18n.resolvedLanguage ?? i18n.language ?? '');
  const cardRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const toneRef = useRef(tone);
  toneRef.current = tone;

  const animRef = useRef({
    frameId: 0,
    hovering: false,
    pointerX: 0,
    pointerY: 0,
    rx: 0,
    ry: 0,
    hoverStrength: 0,
    hoverStartMs: 0,
  });

  const stopAndSchedule = useCallback(() => {
    const anim = animRef.current;
    if (anim.frameId !== 0) return;

    const step = (now: number) => {
      const canvas = canvasRef.current;
      if (!canvas) {
        anim.frameId = 0;
        return;
      }
      const reduced = prefersReducedMotion();
      const targetRx =
        anim.hovering && !reduced ? Math.max(-1, Math.min(1, anim.pointerY)) * 0.23 : 0;
      const targetRy =
        anim.hovering && !reduced ? Math.max(-1, Math.min(1, anim.pointerX)) * 0.43 : 0;
      const targetHover = anim.hovering && !reduced ? 1 : 0;

      anim.rx += (targetRx - anim.rx) * 0.14;
      anim.ry += (targetRy - anim.ry) * 0.14;
      anim.hoverStrength += (targetHover - anim.hoverStrength) * 0.16;

      const yawOffset =
        anim.hovering && !reduced ? Math.sin((now - anim.hoverStartMs) * 0.0014) * 0.06 : 0;

      drawSignalStarFrame(canvas, toneRef.current, {
        rx: anim.rx,
        ry: anim.ry,
        hoverStrength: anim.hoverStrength,
        pointerX: anim.pointerX,
        pointerY: anim.pointerY,
        yawOffset,
      });

      const settled =
        !anim.hovering &&
        Math.abs(anim.rx) < 0.0015 &&
        Math.abs(anim.ry) < 0.0015 &&
        anim.hoverStrength < 0.005;

      if (settled) {
        anim.rx = 0;
        anim.ry = 0;
        anim.hoverStrength = 0;
        drawSignalStarFrame(canvas, toneRef.current, {
          rx: 0,
          ry: 0,
          hoverStrength: 0,
          pointerX: 0,
          pointerY: 0,
          yawOffset: 0,
        });
        anim.frameId = 0;
        return;
      }

      anim.frameId = requestAnimationFrame(step);
    };

    anim.frameId = requestAnimationFrame(step);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    drawSignalStarFrame(canvas, tone, {
      rx: animRef.current.rx,
      ry: animRef.current.ry,
      hoverStrength: animRef.current.hoverStrength,
      pointerX: animRef.current.pointerX,
      pointerY: animRef.current.pointerY,
      yawOffset: 0,
    });
    return undefined;
  }, [tone]);

  useEffect(() => {
    return () => {
      if (animRef.current.frameId !== 0) {
        cancelAnimationFrame(animRef.current.frameId);
        animRef.current.frameId = 0;
      }
    };
  }, []);

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const anim = animRef.current;
      if (!anim.hovering) {
        anim.hoverStartMs = performance.now();
      }
      anim.hovering = true;
      anim.pointerX = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      anim.pointerY = ((event.clientY - rect.top) / rect.height) * 2 - 1;
      stopAndSchedule();
    },
    [stopAndSchedule]
  );

  const handlePointerLeave = useCallback(() => {
    animRef.current.hovering = false;
    stopAndSchedule();
  }, [stopAndSchedule]);

  const resolvedEyebrow = eyebrow ?? t('chat.starCard.eyebrow', 'Open source');
  const resolvedTitle = title ?? t('chat.starCard.title', 'Built in the open.');
  const resolvedDescription =
    description ?? t('chat.starCard.description', 'If Lody made your day, leave us a star.');
  const resolvedCta = ctaLabel ?? t('chat.starCard.cta', 'Star on GitHub');
  const resolvedDismiss = dismissLabel ?? t('chat.starCard.dismiss', 'Dismiss');

  return (
    <aside
      ref={cardRef}
      data-testid="chat-landing-star-card"
      aria-label={resolvedTitle}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      {...stylex.props(styles.card)}
    >
      <div
        aria-hidden="true"
        {...stylex.props(styles.dotField, tone === 'dark' && styles.dotFieldDark)}
      />
      <canvas ref={canvasRef} aria-hidden="true" {...stylex.props(styles.art)} />
      <button
        type="button"
        data-testid="chat-landing-star-card-dismiss"
        aria-label={resolvedDismiss}
        onClick={onDismiss}
        {...stylex.props(styles.close)}
      >
        <X aria-hidden="true" {...stylex.props(styles.closeGlyph)} />
      </button>
      <div {...stylex.props(styles.eyebrow)}>
        <svg
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
          {...stylex.props(styles.githubMark)}
        >
          <path d="M12 .9a11.1 11.1 0 0 0-3.5 21.6c.55.1.76-.24.76-.53v-2.1c-3.1.67-3.76-1.32-3.76-1.32-.5-1.28-1.23-1.62-1.23-1.62-1-.7.07-.68.07-.68 1.1.08 1.7 1.14 1.7 1.14 1 1.7 2.6 1.2 3.24.92.1-.72.4-1.2.7-1.48-2.48-.28-5.08-1.24-5.08-5.5 0-1.22.44-2.22 1.14-3-.12-.28-.5-1.42.1-2.95 0 0 .94-.3 3.06 1.15a10.7 10.7 0 0 1 5.58 0c2.12-1.44 3.05-1.15 3.05-1.15.61 1.53.23 2.67.12 2.95.71.78 1.14 1.78 1.14 3 0 4.28-2.6 5.21-5.1 5.49.4.35.76 1.03.76 2.08v3.07c0 .29.2.64.77.53A11.1 11.1 0 0 0 12 .9z" />
        </svg>
        <span>{resolvedEyebrow}</span>
      </div>
      <h2 {...stylex.props(styles.title)}>{resolvedTitle}</h2>
      <p {...stylex.props(styles.copy, isCjk && styles.copyCjk)}>{resolvedDescription}</p>
      <div {...stylex.props(styles.ctaWrap)}>
        <Button
          type="button"
          variant="primary"
          size="mini"
          xstyle={styles.ctaButton}
          data-testid="chat-landing-star-card-cta"
          onClick={onStarClick}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            {...stylex.props(styles.starGlyph)}
          >
            <path d="m12 3 2.8 5.9 6.5.9-4.7 4.6 1.1 6.5-5.7-3-5.7 3 1.1-6.5-4.7-4.6 6.5-.9z" />
          </svg>
          <span>{resolvedCta}</span>
        </Button>
      </div>
    </aside>
  );
}

function readStoredStarCardState(): GitHubStarCardState {
  if (typeof window === 'undefined') return createGitHubStarCardState();
  try {
    const raw = window.localStorage.getItem(GITHUB_STAR_CARD_STORAGE_KEY);
    return raw ? normalizeGitHubStarCardState(JSON.parse(raw)) : createGitHubStarCardState();
  } catch {
    return createGitHubStarCardState();
  }
}

function writeStoredStarCardState(state: GitHubStarCardState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(GITHUB_STAR_CARD_STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* Storage may be unavailable in restricted contexts; in-memory atom state still holds. */
  }
}

const starCardStateAtom = atom<GitHubStarCardState | null>(null);

function useGitHubStarCardState() {
  const [atomState, setAtomState] = useAtom(starCardStateAtom);
  const state = atomState ?? readStoredStarCardState();

  useEffect(() => {
    if (atomState === null) {
      setAtomState(readStoredStarCardState());
    }
  }, [atomState, setAtomState]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onStorage = (event: StorageEvent) => {
      if (event.key === GITHUB_STAR_CARD_STORAGE_KEY) {
        setAtomState(readStoredStarCardState());
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [setAtomState]);

  const updateState = useCallback(
    (updater: (current: GitHubStarCardState) => GitHubStarCardState) => {
      setAtomState((previous) => {
        const current = previous ?? readStoredStarCardState();
        const next = updater(current);
        if (next === current) return current;
        writeStoredStarCardState(next);
        return next;
      });
    },
    [setAtomState]
  );

  return [state, updateState] as const;
}

const createMyRootSessionCountAtom = (userId: string | null) => {
  const listAtom = createSessionListAtom(
    (session) => !session.parentSessionId && isSessionInMyScope(session, userId),
    (roomId) => roomId,
    Object.is,
    { includePending: false }
  );
  return atom((get) => (userId && get(docMetaCacheReadyAtom) ? get(listAtom).length : 0));
};

/**
 * Stateful host for the Chat Landing GitHub Star card.
 *
 * Evaluates device-local engagement and calm-context gates once metadata is
 * ready, freezes initial draft emptiness so typing never flickers the card,
 * and counts a passive impression only after 2s of visible, non-colliding display.
 */
export function GitHubStarCardHost({
  tone,
  hasLandingHint,
  hasComposerNotice,
  hasActiveDraft,
}: {
  tone: ChatLandingTone;
  hasLandingHint: boolean;
  hasComposerNotice: boolean;
  hasActiveDraft: boolean;
}) {
  const postHog = usePostHog();
  const currentUserId = useWorkspaceLocalAccountId();
  const metaReady = useAtomValue(docMetaCacheReadyAtom);
  const hasSidebarPromo = useAtomValue(sidebarPromoBannerVisibleAtom);

  const weekAtom = useMemo(() => createHomeWeekInputAtom(currentUserId), [currentUserId]);
  const nowAtom = useMemo(() => createHomeNowInputAtom(currentUserId), [currentUserId]);
  const sessionCountAtom = useMemo(
    () => createMyRootSessionCountAtom(currentUserId),
    [currentUserId]
  );

  const weekInput = useAtomValue(weekAtom);
  const nowInput = useAtomValue(nowAtom);
  const totalSessions = useAtomValue(sessionCountAtom);
  const [state, updateState] = useGitHubStarCardState();

  // Freeze whether the landing already held a draft on mount so typing a first
  // character does not yank a shown card out of peripheral vision.
  const [hadDraftOnEntry] = useState(hasActiveDraft);
  // Once passive-ignore auto-snoozes on the 3rd visit's dwell timer, keep this
  // visit's card calm rather than vanishing 2s after it appeared.
  const [latchedForVisit, setLatchedForVisit] = useState(false);

  const engagement = useMemo<GitHubStarEngagementSignals>(() => {
    let linesChanged = 0;
    let mergedPrs = 0;
    for (const row of weekInput.rows) {
      linesChanged += row.add + row.del;
      mergedPrs += row.mergedPrs;
    }
    return {
      activeDays: weekInput.activeDays.length,
      totalSessions,
      linesChanged,
      mergedPrs,
    };
  }, [totalSessions, weekInput]);

  const needsYouCount = useMemo(
    () => buildHomeNow(nowInput, Date.now()).attention.total,
    [nowInput]
  );

  const blockReason = metaReady
    ? resolveGitHubStarCardBlockReason({
        state,
        nowMs: Date.now(),
        engagement,
        hasLandingHint,
        hasComposerNotice,
        hasSidebarPromo,
        hasActiveDraft: hadDraftOnEntry,
        needsYouCount,
      })
    : 'insufficient_value_delivered';

  const canShow =
    state.starredAtMs == null &&
    !state.permanentlyDismissed &&
    !hasLandingHint &&
    !hasComposerNotice &&
    !hasSidebarPromo &&
    (blockReason === null || latchedForVisit);

  useEffect(() => {
    if (blockReason === null && !latchedForVisit) {
      setLatchedForVisit(true);
    }
  }, [blockReason, latchedForVisit]);

  const cardMountRef = useRef<HTMLDivElement>(null);
  const impressionRecordedRef = useRef(false);

  useEffect(() => {
    if (!canShow || impressionRecordedRef.current) return undefined;
    const timer = window.setTimeout(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const el = cardMountRef.current;
      // If `WebChatLandingScreen` hid the slot due to tight stage geometry, its client rects are empty.
      if (!el || el.getClientRects().length === 0) return;

      impressionRecordedRef.current = true;
      const nowMs = Date.now();
      updateState((current) => recordGitHubStarCardImpression(current, nowMs));
      capturePostHogEvent(postHog, 'growth/github_star_card_shown', {
        active_days: engagement.activeDays,
        total_sessions: engagement.totalSessions,
        snooze_cycle_count: state.snoozeCycleCount,
      });
    }, GITHUB_STAR_IMPRESSION_DWELL_MS);

    return () => window.clearTimeout(timer);
  }, [
    canShow,
    engagement.activeDays,
    engagement.totalSessions,
    postHog,
    state.snoozeCycleCount,
    updateState,
  ]);

  const handleStarClick = useCallback(() => {
    const nowMs = Date.now();
    setLatchedForVisit(false);
    updateState((current) => markGitHubStarCardClicked(current, nowMs));
    capturePostHogEvent(postHog, 'growth/github_star_card_clicked', {
      active_days: engagement.activeDays,
      total_sessions: engagement.totalSessions,
      snooze_cycle_count: state.snoozeCycleCount,
    });
    void openExternalUrl(LODY_GITHUB_URL);
  }, [
    engagement.activeDays,
    engagement.totalSessions,
    postHog,
    state.snoozeCycleCount,
    updateState,
  ]);

  const handleDismiss = useCallback(() => {
    const nowMs = Date.now();
    setLatchedForVisit(false);
    updateState((current) => markGitHubStarCardDismissed(current, nowMs));
    capturePostHogEvent(postHog, 'growth/github_star_card_dismissed', {
      active_days: engagement.activeDays,
      total_sessions: engagement.totalSessions,
      snooze_cycle_count: state.snoozeCycleCount + 1,
    });
  }, [
    engagement.activeDays,
    engagement.totalSessions,
    postHog,
    state.snoozeCycleCount,
    updateState,
  ]);

  if (!canShow) return null;

  return (
    <div ref={cardMountRef}>
      <GitHubStarCard tone={tone} onStarClick={handleStarClick} onDismiss={handleDismiss} />
    </div>
  );
}
