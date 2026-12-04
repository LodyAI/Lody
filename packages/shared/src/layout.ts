export const MOBILE_LAYOUT_BREAKPOINT = 600;

/**
 * Minimum viewport height for non-desktop devices to enter the two-pane
 * desktop layout. Unfolded foldables and tablets are tall in both orientations
 * (>= 680dp), whereas a slab phone rotated to landscape is wide (~800–930dp)
 * but short (~360–430dp) and stays on the mobile renderer.
 */
export const MOBILE_LAYOUT_MIN_HEIGHT = 480;

/**
 * Narrowest width a desktop window may be resized to. The layout family is
 * chosen by shell/device identity, never by width alone: a desktop window
 * below MOBILE_LAYOUT_BREAKPOINT keeps the desktop renderer in its compact
 * presentation (overlay sidebars) instead of switching to the mobile
 * renderer. This floor protects window chrome — header rows, traffic
 * lights, caption buttons — not the layout contract.
 */
export const DESKTOP_WINDOW_MIN_WIDTH = 400;
