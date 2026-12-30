import * as stylex from '@stylexjs/stylex';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import {
  claimBotBubbleAvatarPlayback,
  inferBotBubbleMood,
  type BotAvatarMood,
  type BotBubbleMoodSource,
} from './bot-avatar-mood';
import { mountBotLottieOnce, type BotLottieData } from './bot-lottie-player';

const AVATAR_SIZE_PX = 32;

const lottieCache = new Map<BotAvatarMood, BotLottieData>();

export async function loadBotAvatarMoodData(mood: BotAvatarMood): Promise<BotLottieData> {
  const cached = lottieCache.get(mood);
  if (cached) {
    return cached;
  }
  let loaded: unknown;
  switch (mood) {
    case 'thinking':
      loaded = await import('../../assets/bot-avatar/thinking.json');
      break;
    case 'happy':
      loaded = await import('../../assets/bot-avatar/happy.json');
      break;
    case 'confused':
      loaded = await import('../../assets/bot-avatar/confused.json');
      break;
    case 'sad':
      loaded = await import('../../assets/bot-avatar/sad.json');
      break;
    case 'angry':
      loaded = await import('../../assets/bot-avatar/angry.json');
      break;
  }
  const resolved =
    loaded && typeof loaded === 'object' && 'default' in loaded && loaded.default
      ? loaded.default
      : loaded;
  const data = resolved as BotLottieData;
  lottieCache.set(mood, data);
  return data;
}

const prefersReducedMotion = (): boolean => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
};

const alwaysClaim = (): boolean => true;

/**
 * Plays a one-shot Bot Lottie animation for `playbackKey`, preserving playback
 * across React StrictMode's double-effect mount via `lastPlaybackKeyRef` and
 * hiding the SVG overlay immediately if `size` changes or the effect cleans up.
 */
export function useOneShotBotLottie({
  mood,
  size,
  playbackKey,
  claim = alwaysClaim,
}: {
  mood: BotAvatarMood;
  size: number;
  playbackKey: string | null;
  claim?: () => boolean;
}): {
  hostRef: RefObject<HTMLDivElement | null>;
  shouldAnimate: boolean;
  svgVisible: boolean;
} {
  const [shouldAnimate, setShouldAnimate] = useState(false);
  const [svgVisible, setSvgVisible] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const lastPlaybackKeyRef = useRef<string | null>(playbackKey);

  useEffect(() => {
    if (lastPlaybackKeyRef.current !== playbackKey) {
      lastPlaybackKeyRef.current = playbackKey;
      setShouldAnimate(false);
    }
    if (!playbackKey || prefersReducedMotion()) {
      return;
    }
    if (claim()) {
      setShouldAnimate(true);
    }
  }, [claim, playbackKey]);

  useEffect(() => {
    if (!playbackKey || !shouldAnimate) {
      setSvgVisible(false);
      return undefined;
    }
    let cancelled = false;
    let teardownPlayer: (() => void) | undefined;

    void loadBotAvatarMoodData(mood)
      .then((data) => {
        if (cancelled || !hostRef.current) {
          return;
        }
        teardownPlayer = mountBotLottieOnce({
          container: hostRef.current,
          data,
          size,
          onComplete: () => {
            if (!cancelled) {
              setSvgVisible(false);
              setShouldAnimate(false);
            }
          },
        });
        setSvgVisible(true);
      })
      .catch(() => {
        if (!cancelled) {
          setSvgVisible(false);
          setShouldAnimate(false);
        }
      });

    return () => {
      cancelled = true;
      teardownPlayer?.();
      setSvgVisible(false);
    };
  }, [mood, playbackKey, shouldAnimate, size]);

  return { hostRef, shouldAnimate, svgVisible };
}

export interface BotBubbleAvatarProps {
  readonly scopeKey: string;
  readonly bubbleKey: string;
  readonly entry: BotBubbleMoodSource;
  readonly createdAt?: number;
  readonly avatarUrl?: string | null;
}

/**
 * 32 × 32 Bot bubble avatar.
 *
 * When the user uploaded a custom avatar, renders it in a crisp circular frame.
 * Otherwise displays the jellyfish avatar, playing the content-selected Lottie
 * once on a genuinely new message event before settling back onto `idle.png`.
 */
export const BotBubbleAvatar = memo(function BotBubbleAvatar({
  scopeKey,
  bubbleKey,
  entry,
  createdAt,
  avatarUrl,
}: BotBubbleAvatarProps) {
  const customAvatarUrl = avatarUrl?.trim() || null;
  const mood = useMemo(() => inferBotBubbleMood(entry), [entry]);
  const playbackKey = customAvatarUrl ? null : `${scopeKey}\0${bubbleKey}`;
  const claimPlayback = useCallback(
    () => claimBotBubbleAvatarPlayback(scopeKey, bubbleKey, createdAt),
    [bubbleKey, createdAt, scopeKey]
  );
  const {
    hostRef: lottieHostRef,
    shouldAnimate,
    svgVisible,
  } = useOneShotBotLottie({
    mood,
    size: AVATAR_SIZE_PX,
    playbackKey,
    claim: claimPlayback,
  });

  if (customAvatarUrl) {
    return (
      <div
        {...stylex.props(styles.root)}
        data-bot-bubble-avatar=""
        data-avatar-custom="true"
        aria-hidden="true"
      >
        <img
          src={customAvatarUrl}
          alt=""
          width={AVATAR_SIZE_PX}
          height={AVATAR_SIZE_PX}
          draggable={false}
          decoding="sync"
          {...stylex.props(styles.customImage)}
        />
      </div>
    );
  }

  return (
    <div
      {...stylex.props(styles.root)}
      data-bot-bubble-avatar=""
      data-avatar-mood={mood}
      data-avatar-state={svgVisible ? 'playing' : 'idle'}
      aria-hidden="true"
    >
      <img
        src={coordinatorIdleAvatarUrl}
        alt=""
        width={AVATAR_SIZE_PX}
        height={AVATAR_SIZE_PX}
        draggable={false}
        decoding="sync"
        {...stylex.props(styles.idleImage, svgVisible && styles.hidden)}
      />
      {shouldAnimate ? (
        <div
          ref={lottieHostRef}
          {...stylex.props(styles.lottieOverlay, !svgVisible && styles.hidden)}
        />
      ) : null}
    </div>
  );
});

const styles = stylex.create({
  root: {
    position: 'relative',
    width: AVATAR_SIZE_PX,
    height: AVATAR_SIZE_PX,
    flexShrink: 0,
    marginTop: 2,
    userSelect: 'none',
    pointerEvents: 'none',
  },
  idleImage: {
    display: 'block',
    width: AVATAR_SIZE_PX,
    height: AVATAR_SIZE_PX,
    objectFit: 'contain',
    userSelect: 'none',
  },
  customImage: {
    display: 'block',
    width: AVATAR_SIZE_PX,
    height: AVATAR_SIZE_PX,
    borderRadius: 9999,
    objectFit: 'cover',
    userSelect: 'none',
  },
  hidden: {
    opacity: 0,
  },
  lottieOverlay: {
    position: 'absolute',
    inset: 0,
    width: AVATAR_SIZE_PX,
    height: AVATAR_SIZE_PX,
  },
});
