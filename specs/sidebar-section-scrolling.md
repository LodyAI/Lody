# Sidebar section scrolling

Status: draft
Translation: current

[中文](sidebar-section-scrolling.zh.md)

When a long sidebar scrolls, the header of the section that owns the topmost
visible row stays pinned at the top of the sidebar. When the next section reaches
the top, its header pushes the previous one out, so earlier sections' headers are
no longer shown. This applies to machine, GitHub Worktrees and Chats sections and
to the Updated, Status and Pinned groups. A pinned header is opaque and never lets
rows show through it. Nested sections pin as well: a machine's project folder, a
GitHub repository or a project group stays directly below its section's header
until its own rows end. Existing collapse controls, typography and spacing remain intact.

## Evidence

- Implementation: `SIDEBAR_STICKY_SECTION_HEADER_CLASS` in
  `packages/components/src/components/sidebar-row-shared.tsx`, used by
  `loro-app-sidebar.tsx`, `loro-sidebar.tsx`, `session-list.tsx` and
  `sidebar-updated-session-list.tsx`.
- Manual fixture: `StickySectionHeaders` in
  `packages/components/src/stories/LoroSidebar.stories.tsx`.
- [Decision and validation limits](../.agents/notes/implemented/feature/2026-12-02-sticky-sidebar-section-headers.md).
