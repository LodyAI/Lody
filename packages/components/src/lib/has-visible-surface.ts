/** Whether anything that matches is on screen. A surface that is closing, or kept mounted
 * behind another one, is not. */
export const hasVisibleSurface = (selector: string) =>
  Array.from(document.querySelectorAll(selector)).some(
    (surface) => !surface.closest('[hidden], [inert], [data-closed], [data-ending-style]')
  );
