/**
 * Document-safe card geometry shared by the boot shell and the React workspace.
 *
 * The card has no border. Its edge reads as depth instead: a tight drop shadow
 * falls onto the shell ground within the gutter, and a thin rim light overlays
 * the card's outermost pixels — the card is lit from above, so the top edge
 * catches more light than the sides. The rim is an overlay because content
 * reaches the card edge; inset shadows on the card itself would paint under it.
 */
export const WORKSPACE_FRAME_CSS = `
.lody-workspace-card, .lody-boot-shell { --lody-frame-gutter: 5px; }
.lody-workspace-card {
  box-sizing: border-box;
  position: relative;
  margin: var(--lody-frame-gutter) var(--lody-frame-gutter) var(--lody-frame-gutter) var(--lody-frame-left, 0px);
  border-radius: var(--lody-frame-radius, 14px);
  background: var(--lody-frame-canvas, hsl(var(--background)));
  box-shadow: var(--lody-frame-shadow,
    0 0.5px 1.5px hsl(0 0% 0% / 0.05),
    0 2px 5px hsl(0 0% 0% / 0.05)
  );
}
.lody-workspace-card::after {
  content: '';
  position: absolute;
  inset: 0;
  /* Keep the rim above the docked session panel and its tab bar (z-index: 20). */
  z-index: 21;
  border-radius: inherit;
  pointer-events: none;
  opacity: var(--lody-frame-rim, 1);
  box-shadow: var(--lody-frame-rim-light,
    inset 0 0 0 1px hsl(0 0% 0% / 0.08),
    inset 0 1px 0 0 hsl(0 0% 100% / 0.35)
  );
}
.dark .lody-workspace-card {
  box-shadow: var(--lody-frame-shadow,
    0 0.5px 1.5px hsl(0 0% 0% / 0.45),
    0 2px 6px hsl(0 0% 0% / 0.35)
  );
}
.dark .lody-workspace-card::after {
  box-shadow: var(--lody-frame-rim-light,
    inset 0 0 0 1px hsl(0 0% 100% / 0.08),
    inset 0 1px 0 0 hsl(0 0% 100% / 0.06)
  );
}
.lody-workspace-card[data-anchored="false"] {
  margin-left: var(--lody-frame-gutter);
}
/* The rail groups all panes in one rounded clip. Their fills define the edges. */
[data-workspace-columns] {
  --lody-frame-shadow: none;
  --lody-pane-divider-width: 0px;
  --lody-today-sash-right: -4px;
}
[data-workspace-columns] .lody-workspace-card {
  margin: 0;
  border-radius: 0;
  box-shadow: none;
}
[data-workspace-columns]::after,
[data-workspace-columns] .lody-workspace-card::after {
  content: none;
}
`;
