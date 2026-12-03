# Sticky sidebar section headers, bounded by their own section

Status: implemented
Translation: current
Supersedes: [scrolling section labels](../../archived/bug-fix/2026-09-26-sidebar-section-scrolling.md), [sticky header background](../../archived/bug-fix/2026-09-26-sticky-sidebar-group-header-background.md)

[中文](2026-12-02-sticky-sidebar-section-headers.zh.md)

## Abstract

While the sidebar scrolls, the header of the section that owns the topmost visible
row stays pinned at the top; when the next section reaches the top, its header
pushes the previous one out. This was requested by the product owner and reverses
the September decision that labels scroll away with their rows.

## Decision

Every top-level section header (machine, GitHub Worktrees, Chats, and Updated,
Status and Pinned buckets) is `position: sticky; top: 0` through
`SIDEBAR_STICKY_SECTION_HEADER_CLASS` in `sidebar-row-shared.tsx`, applied to the
header element that is a direct child of the section's own container. Sticky
positioning is bounded by that parent, so the "push out" needs no script: a
header can never outlive its rows.

The earlier sticky attempt failed on two points that this design keeps closed:

- A transparent header let rows paint through it. The surface must be the
  resolvable sidebar token (`themeColors.sidebar`); a plausible-looking token that
  does not resolve ships transparent. Row controls use z-index 20, so the header
  sits at 30.
- GitHub Worktrees could not stick because its repo list rendered outside the
  header's container. `SessionList` now takes `sectionHeader` and renders it first
  in its own root in every state (loaded, folded, loading); the
  `session-list-opened-by` suite pins that containment.

Second-level headers (a machine's project folders, GitHub repositories, project
groups) pin directly below through `SIDEBAR_STICKY_SUBSECTION_HEADER_CLASS`, at
`top: sidebar.sectionHeaderHeight` and one z-index lower, so a folder pushed out
slides beneath its machine header. That token (`sidebar.tokens.stylex.ts`) also
sets the section header rows' height, so the two cannot drift. Every pinned
section box must still be exactly the header's height: spacing around a pinned
header is margin, never padding. The viewport sets `scroll-padding-top` so keyboard focus scrolls a row
clear of both pinned headers.

## Verification and limits

`Sticky section headers` in `LoroSidebar.stories.tsx` holds two machines with
expanded projects, Chats and eight repositories. In headless Chromium, the
pinned header at the viewport top changed from Chats to Mac Studio, MacBook Pro,
then GitHub Worktrees as the list scrolled, each with its current folder or
repository pinned at 26px below it. Sticky positioning itself has no automated
browser assertion; a Windows or macOS desktop build was not run.
