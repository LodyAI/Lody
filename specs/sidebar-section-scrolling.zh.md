# 侧栏分组标题滚动

Status: draft
Translation: current

[English](sidebar-section-scrolling.md)

长侧栏滚动时，当前最靠上的可见行所属分组的标题固定在侧栏顶部。下一个分组到达
顶部时，它的标题把上一个顶出去，更早分组的标题不再显示。这适用于机器、GitHub
Worktrees 和 Chats 分组，以及 Updated、Status 和 Pinned 分组。固定的标题不透明，
不会让行透出。嵌套分组同样吸顶：机器下的项目文件夹、GitHub 仓库或项目组固定在所属分组标题正下方，直到它自己的行结束。保留现有折叠控件、字号和间距。

## 依据

- 实现：`packages/components/src/components/sidebar-row-shared.tsx` 中的
  `SIDEBAR_STICKY_SECTION_HEADER_CLASS`，由 `loro-app-sidebar.tsx`、
  `loro-sidebar.tsx`、`session-list.tsx` 与 `sidebar-updated-session-list.tsx` 使用。
- 手动场景：`packages/components/src/stories/LoroSidebar.stories.tsx` 中的
  `StickySectionHeaders`。
- [决策与验证限制](../.agents/notes/implemented/feature/2026-12-02-sticky-sidebar-section-headers.zh.md)。
