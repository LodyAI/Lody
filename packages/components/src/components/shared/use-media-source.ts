import { useEffect, useRef } from 'react';

/** The mounted player owns playback. Its caller owns the URL. Passing null
 * releases the decoder when a media error replaces the player with a notice. */
export function useMediaSource<T extends HTMLMediaElement>(src: string | null) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element || src === null) return;
    // Restore the source after StrictMode replays cleanup on the same element.
    element.setAttribute('src', src);
    const pauseWhenHidden = () => {
      if (document.hidden) element.pause();
    };
    document.addEventListener('visibilitychange', pauseWhenHidden);
    return () => {
      document.removeEventListener('visibilitychange', pauseWhenHidden);
      element.pause();
      element.removeAttribute('src');
      element.load();
    };
  }, [src]);
  return ref;
}
