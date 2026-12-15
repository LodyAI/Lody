// Use the prerendered artwork on phones and constrained desktops. Check
// before importing either renderer or asking the browser for a GPU context.
export function canUseRichEffects() {
  const { deviceMemory, connection } = navigator as Navigator & {
    deviceMemory?: number;
    connection?: { saveData?: boolean; effectiveType?: string };
  };
  return Boolean(
    window.WebGL2RenderingContext &&
    matchMedia('(hover: hover) and (pointer: fine)').matches &&
    !matchMedia('(any-pointer: coarse), (prefers-reduced-motion: reduce)').matches &&
    !connection?.saveData &&
    !connection?.effectiveType?.includes('2g') &&
    (!navigator.hardwareConcurrency || navigator.hardwareConcurrency > 4) &&
    (!deviceMemory || deviceMemory > 4)
  );
}
