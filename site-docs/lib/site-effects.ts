// Check before importing a renderer or requesting a GPU context.
function canAnimateWebGL() {
  const { deviceMemory, connection } = navigator as Navigator & {
    deviceMemory?: number;
    connection?: { saveData?: boolean; effectiveType?: string };
  };
  return Boolean(
    window.WebGL2RenderingContext &&
    !matchMedia('(prefers-reduced-motion: reduce)').matches &&
    !connection?.saveData &&
    !connection?.effectiveType?.includes('2g') &&
    (!deviceMemory || deviceMemory > 4)
  );
}

export function canUseRichEffects() {
  return (
    canAnimateWebGL() &&
    (!navigator.hardwareConcurrency || navigator.hardwareConcurrency > 4) &&
    matchMedia('(hover: hover) and (pointer: fine)').matches &&
    !matchMedia('(any-pointer: coarse)').matches
  );
}

export function jellyfishQuality() {
  if (!canAnimateWebGL()) return null;
  if (matchMedia('(any-pointer: coarse), (hover: none), (max-width: 768px)').matches) {
    // Reported CPU concurrency can be capped on phones.
    return 'compact';
  }
  return navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4 ? null : 'full';
}
