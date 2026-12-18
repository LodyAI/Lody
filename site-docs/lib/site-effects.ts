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
    (!navigator.hardwareConcurrency || navigator.hardwareConcurrency > 4) &&
    (!deviceMemory || deviceMemory > 4)
  );
}

export function canUseRichEffects() {
  return (
    canAnimateWebGL() &&
    matchMedia('(hover: hover) and (pointer: fine)').matches &&
    !matchMedia('(any-pointer: coarse)').matches
  );
}

export function jellyfishQuality() {
  if (!canAnimateWebGL()) return null;
  if (matchMedia('(any-pointer: coarse), (hover: none), (max-width: 768px)').matches) {
    return navigator.hardwareConcurrency > 4 ? 'compact' : null;
  }
  return 'full';
}
