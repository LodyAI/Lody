# Chat landing open-source GitHub Star card

Status: implemented
Translation: current

[中文](2026-12-03-chat-landing-star-card.zh.md)

## Abstract

Open-source desktop products often ask for a GitHub star either too early (on cold start before the user has shipped anything) or in the wrong place (an inline banner above the prompt or a sticky card that never leaves until dismissed). Lody adopts the `04 / Signal` point-cloud treatment on the desktop Chat Landing page (`WebChatLandingScreen`), placed in an out-of-flow bottom-right corner slot that yields whenever the viewport has no collision-free room, gated by local multi-day engagement, calm-context checks, and passive-ignore auto-snooze. Click-through conversion on real desktop traffic remains unmeasured until release.

## Decision

### Choosing `04 / Signal` over `01 / Dither`

Two candidate treatments from the star-card studio prototype were evaluated against Lody's token system (`packages/ui/src/tokens/RULES.md`) and `HomeDashboard`:

- **`01 / Dither` (rejected):** Relies on a fixed dark `#181918` card surface and a solid 1-bit Bayer stippled polygon. On Lody Light's zero-saturation white ground, an inverted dark card reads as an external pop-up patch (`RULES.md` explicitly forbids inverted chips on light surfaces) and competes for visual weight with the primary Send button and `ChatComposer`. Its retro 1-bit pixel texture also has no counterpart elsewhere in Lody.
- **`04 / Signal` (adopted):** Projects 620 deterministic LCG points inside a 3D star volume framed by four hairline registration crosshairs over a subtle dot-matrix fade. Because it sits on `colors.elevatedBackground` with `shadow.card`, it adapts natively to both Lody Light and Vesper Dark without inverting surfaces. At rest, the point cloud stays airy in peripheral vision and shares Lody's geometric dot vocabulary (`WorkingGrid` and the `WeekBento` activity wall); on pointer hover, 3D tilt and local radial particle repulsion reward curiosity.

Unlike the prototype's perpetual `requestAnimationFrame` loop, `GitHubStarCard` (`packages/components/src/components/chat/github-star-card.tsx`) draws a single DPR-scaled static frame at rest, starts `requestAnimationFrame` only on pointer interaction, and stops the loop once tilt and repulsion settle back to zero after `pointerleave`. Under `prefers-reduced-motion: reduce`, tilt and repulsion stay off.

### Fixed bottom-right corner placement

Placing the card inside `composerNotice` was rejected because that slot belongs to operational blockers (quota limits, E2EE recovery, MCP failures, Pi migration) and shrinks `useLandingRoom` height for `HomeDashboard`. Placing a tile inside `NowBoard` or `WeekBento` was rejected because both boards solve fixed column budgets for workspace telemetry and fold away by default (`lody:homeBoard`). Lifting the card dynamically above `ChatComposer` on narrower viewports was also rejected on visual review because floating above the right edge of the composer leaves an awkward gap below the card.

Instead, `WebChatLandingScreen` mounts `cornerAccessory` at a fixed `position: absolute; right: 16px; bottom: 16px` outside `FocusScope` (so `useChatLandingKeyboardNav` arrow keys never leave the composer controls). Full clearance for a `296px` card beside the centered `48rem` (`768px`) composer would need a `1420px` pane (`768 + 2 * (296 + 16 + 14)`). A pure width threshold at that value was the original rule, but the pane width is what remains after the sidebar, so on laptops the card essentially never appeared unless the user closed the sidebar — hiding it from exactly the audience a star card targets. Simply relaxing the threshold is not viable either: measured against the real composer geometry, any horizontal intrusion lands on the composer's footer controls (the send button is only ~30px from the composer's right edge), so partial overlap of the composer is unacceptable while overlap of the inert stage area is fine.

Instead, `useLandingCornerSlotPlacement` (`packages/components/src/components/chat/use-landing-corner-slot.ts`) measures the rendered composer box (`[data-lody-composer-box]`) and slot with a `ResizeObserver`. When the resting bottom-right position would overlap the composer horizontally, the card rides up into the empty vertical margin above the composer (`bottom = pane height - composer top + 16px`), floating beside the stage where no interactive content lives. Wide panes keep the flush bottom-right resting position; panes too short to hold the card above the composer fall back to hidden (the impression dwell check in `GitHubStarCardHost` already treats zero client rects as no impression). The CSS container query still yields the slot below `1024px` pane width, where even the lifted position crowds the composer column, and full-width conversation mode (`conversationWideModeAtom`) hides it as before.

### Non-intrusive trigger and retirement policy

State lives device-locally under `lody:github-star-card:v1` (`GitHubStarCardState`) with zero product-cloud dependencies, preserving the local-only desktop boundary (`sidebarPromoBannerVisibleAtom` prevents stacking beside an active commercial sidebar promo):

- **Earned value gate:** Shown only after local session metadata proves either multi-day habit (`>= 3` active calendar days and `>= 5` root sessions) or shipped work (`>= 2` active days and either `>= 1` merged PR or `>= 500` changed lines).
- **Calm context gate:** Suppressed whenever a setup hint (`no-machine`, `no-agent-config`), `composerNotice`, or `SidebarPromoBanner` is active, when `HomeNow` has `>= 3` `attention` sessions awaiting triage, or when the landing already holds an unsent draft on entry. Initial draft emptiness is latched on mount so typing a prompt never causes peripheral pop-out.
- **Passive-ignore auto-retreat:** An impression counts only after `2,000ms` of visible, non-hidden display and deduplicates across a `12h` window (opening multiple tabs in one workday counts once). Three unclicked visit impressions automatically snooze the card for `45` days without requiring the user to click `×`.
- **Two-cycle lifetime cap:** Clicking `Star on GitHub` opens `https://github.com/LodyAI/Lody` and retires the card permanently (`starredAtMs`). The first explicit `×` snoozes for `60` days; the second snooze cycle (explicit `×` or passive-ignore) sets `permanentlyDismissed: true`.

## Consequences and verification limits

Pure and jsdom tests (`packages/components/tests/github-star-card.test.tsx`) verify the value/context gates, 12-hour impression deduplication, 3-visit passive-ignore snooze, 2-cycle permanent retirement, `FocusScope` isolation, and typing latch. Storybook (`ChatLandingView.stories.tsx`) exercises light, dark, unfolded `Now`, and `zh_CN` states in headless Chromium. Real-world Star conversion rate and whether the 3-day / 5-session threshold should move earlier or later remain to be observed after release.
