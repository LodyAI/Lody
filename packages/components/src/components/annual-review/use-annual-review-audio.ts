import { useCallback, useEffect, useRef, useState } from 'react';

type WindowWithWebkitAudio = Window & { webkitAudioContext?: typeof AudioContext };

// Ported from the Lody Wrapped 2026 prototype (`design/lody-annual-wrapped`).
const PAD_CHORDS: readonly (readonly number[])[] = [
  [-9, -5, -2, 2, 5], // Cmaj9
  [-12, -9, -5, -2, 3], // Amin7
  [-16, -12, -9, -5, 0], // Fmaj7
  [-14, -9, -7, -2, 3], // Gsus4
];

const CHIME_INTERVALS: readonly number[] = [0, 2, 4, 7, 9, 12];
const BAR_INTERVAL_MS = 2800;
const FADE_IN_SECONDS = 0.4;
const FADE_OUT_SECONDS = 0.35;
const MUTE_FADE_SECONDS = 0.25;
const CLOSE_GRACE_MS = 100;

function hz(semitones: number): number {
  return 440 * 2 ** (semitones / 12);
}

export type AnnualReviewAudio = {
  readonly muted: boolean;
  readonly toggleMuted: () => void;
  readonly playChime: () => void;
};

export function useAnnualReviewAudio({ open }: { readonly open: boolean }): AnnualReviewAudio {
  const ctxRef = useRef<AudioContext | null>(null);
  const masterRef = useRef<GainNode | null>(null);
  const padTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const cleanupGestureRef = useRef<(() => void) | null>(null);
  const barIndexRef = useRef(0);
  const activeRef = useRef(false);
  const mutedRef = useRef(false);
  const [muted, setMuted] = useState(false);

  const removeGestureListeners = useCallback(() => {
    cleanupGestureRef.current?.();
    cleanupGestureRef.current = null;
  }, []);

  const cancelPendingClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const stopPadTimer = useCallback(() => {
    if (padTimerRef.current !== null) {
      window.clearInterval(padTimerRef.current);
      padTimerRef.current = null;
    }
  }, []);

  const ensureContext = useCallback((): AudioContext | null => {
    if (ctxRef.current) return ctxRef.current;
    if (typeof window === 'undefined') return null;
    const Ctor = window.AudioContext ?? (window as WindowWithWebkitAudio).webkitAudioContext;
    if (!Ctor) return null;
    try {
      const ctx = new Ctor();
      const master = ctx.createGain();
      master.gain.value = 0;
      master.connect(ctx.destination);
      ctxRef.current = ctx;
      masterRef.current = master;
      return ctx;
    } catch {
      return null;
    }
  }, []);

  const rampMaster = useCallback((target: number, durationSeconds: number) => {
    const ctx = ctxRef.current;
    const master = masterRef.current;
    if (!ctx || !master) return;
    const now = ctx.currentTime;
    master.gain.cancelScheduledValues(now);
    master.gain.setValueAtTime(master.gain.value, now);
    master.gain.linearRampToValueAtTime(target, now + durationSeconds);
  }, []);

  const playPadBar = useCallback(() => {
    const ctx = ctxRef.current;
    const master = masterRef.current;
    if (!ctx || !master || !activeRef.current || mutedRef.current || ctx.state !== 'running') {
      return;
    }
    const now = ctx.currentTime;
    const chord = PAD_CHORDS[barIndexRef.current % PAD_CHORDS.length]!;
    barIndexRef.current += 1;
    chord.slice(0, 4).forEach((semi, idx) => {
      const osc = ctx.createOscillator();
      const filter = ctx.createBiquadFilter();
      const gain = ctx.createGain();
      osc.type = idx === 0 ? 'sine' : 'triangle';
      osc.frequency.setValueAtTime(hz(semi - 12), now);
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(1100, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.018, now + 0.7);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 2.75);
      osc.connect(filter);
      filter.connect(gain);
      gain.connect(master);
      osc.onended = () => {
        osc.disconnect();
        filter.disconnect();
        gain.disconnect();
      };
      osc.start(now);
      osc.stop(now + 2.8);
    });
  }, []);

  const playTone = useCallback(
    (
      freq: number,
      duration = 0.16,
      type: OscillatorType = 'sine',
      volume = 0.09,
      delaySeconds = 0
    ) => {
      const ctx = ctxRef.current;
      const master = masterRef.current;
      if (!ctx || !master || !activeRef.current || mutedRef.current || ctx.state !== 'running') {
        return;
      }
      const startAt = ctx.currentTime + delaySeconds;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, startAt);
      gain.gain.setValueAtTime(volume, startAt);
      gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);
      osc.connect(gain);
      gain.connect(master);
      osc.onended = () => {
        osc.disconnect();
        gain.disconnect();
      };
      osc.start(startAt);
      osc.stop(startAt + duration + 0.02);
    },
    []
  );

  const playChime = useCallback(() => {
    CHIME_INTERVALS.forEach((semi, idx) => {
      playTone(hz(semi), 0.35, 'triangle', 0.065, idx * 0.055);
    });
  }, [playTone]);

  const startPlayback = useCallback(
    (withChime: boolean) => {
      if (!activeRef.current || mutedRef.current) return;
      cancelPendingClose();
      const ctx = ensureContext();
      if (!ctx) return;

      const begin = () => {
        if (!activeRef.current || mutedRef.current || ctxRef.current !== ctx) return;
        removeGestureListeners();
        rampMaster(1, FADE_IN_SECONDS);
        if (padTimerRef.current === null) {
          playPadBar();
          padTimerRef.current = window.setInterval(playPadBar, BAR_INTERVAL_MS);
        }
        if (withChime) playChime();
      };

      if (ctx.state === 'suspended') {
        if (!cleanupGestureRef.current) {
          const onGesture = () => {
            removeGestureListeners();
            void Promise.resolve(ctx.resume()).then(
              () => {
                if (ctx.state === 'running') begin();
              },
              () => undefined
            );
          };
          window.addEventListener('pointerdown', onGesture, { once: true });
          window.addEventListener('keydown', onGesture, { once: true });
          cleanupGestureRef.current = () => {
            window.removeEventListener('pointerdown', onGesture);
            window.removeEventListener('keydown', onGesture);
          };
        }
        void Promise.resolve(ctx.resume()).then(
          () => {
            if (ctx.state === 'running') begin();
          },
          () => undefined
        );
        return;
      }

      begin();
    },
    [cancelPendingClose, ensureContext, playChime, playPadBar, rampMaster, removeGestureListeners]
  );

  const stopPlayback = useCallback(
    (closeContext: boolean) => {
      removeGestureListeners();
      stopPadTimer();
      cancelPendingClose();
      const ctx = ctxRef.current;
      if (!ctx) return;
      rampMaster(0, FADE_OUT_SECONDS);
      if (!closeContext) return;
      closeTimerRef.current = window.setTimeout(
        () => {
          closeTimerRef.current = null;
          if (ctxRef.current !== ctx) return;
          ctxRef.current = null;
          masterRef.current = null;
          void Promise.resolve(ctx.close()).catch(() => undefined);
        },
        FADE_OUT_SECONDS * 1000 + CLOSE_GRACE_MS
      );
    },
    [cancelPendingClose, rampMaster, removeGestureListeners, stopPadTimer]
  );

  const toggleMuted = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    if (next) {
      removeGestureListeners();
      stopPadTimer();
      rampMaster(0, MUTE_FADE_SECONDS);
      return;
    }
    if (activeRef.current) startPlayback(true);
  }, [rampMaster, removeGestureListeners, startPlayback, stopPadTimer]);

  useEffect(() => {
    activeRef.current = open;
    if (open) {
      if (!mutedRef.current) startPlayback(false);
      return;
    }
    stopPlayback(true);
  }, [open, startPlayback, stopPlayback]);

  useEffect(() => {
    return () => {
      activeRef.current = false;
      removeGestureListeners();
      stopPadTimer();
      cancelPendingClose();
      const ctx = ctxRef.current;
      ctxRef.current = null;
      masterRef.current = null;
      if (ctx) void Promise.resolve(ctx.close()).catch(() => undefined);
    };
  }, [cancelPendingClose, removeGestureListeners, stopPadTimer]);

  return { muted, toggleMuted, playChime };
}
