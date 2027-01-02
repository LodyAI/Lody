/** No scripted motion: the person asked for less of it, or a test DOM has none. */
export const prefersStillness = () =>
  !window.matchMedia ||
  !Element.prototype.animate ||
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;
