// A reader may spend the entire clip on the cover before scrolling to the demo.
export function playGuideWhenVisible(video: HTMLVideoElement | null) {
  if (!video || !window.IntersectionObserver) return;
  const { connection } = navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string };
  };
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  if (motion.matches || connection?.saveData || connection?.effectiveType?.includes('2g')) return;

  let visible = false;
  let playOnEntry = video.currentTime === 0 && video.paused;
  const sync = () => {
    if (!visible || document.hidden || motion.matches) {
      // Only resume a video we paused ourselves. Respect the native pause button.
      if (!video.paused) {
        playOnEntry = true;
        video.pause();
      }
    } else if (playOnEntry && !video.ended) {
      playOnEntry = false;
      // If the browser blocks autoplay, the native controls still work.
      void video.play().catch(() => {});
    }
  };
  const observer = new IntersectionObserver(
    ([entry]) => {
      visible = entry.intersectionRatio >= 0.5;
      sync();
    },
    { threshold: 0.5 }
  );
  observer.observe(video);
  document.addEventListener('visibilitychange', sync);
  motion.addEventListener('change', sync);
  return () => {
    observer.disconnect();
    document.removeEventListener('visibilitychange', sync);
    motion.removeEventListener('change', sync);
    video.pause();
  };
}
