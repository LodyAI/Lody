export function isDataSaverEnabled() {
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
  return connection?.saveData === true;
}

// Privacy browsers can vary hardware hints between visits on the same device.
// Respect explicit preferences and let the renderer test actual WebGL support.
export function canAnimateWebGL() {
  return Boolean(
    window.WebGL2RenderingContext &&
    !matchMedia('(prefers-reduced-motion: reduce)').matches &&
    !isDataSaverEnabled()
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
  return matchMedia('(any-pointer: coarse), (hover: none), (max-width: 768px)').matches
    ? 'compact'
    : 'full';
}
