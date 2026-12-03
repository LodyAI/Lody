# 侧栏分组标题吸顶，并以所属分组为边界

Status: implemented
Translation: current
Supersedes: [分组标题随列表滚动](../../archived/bug-fix/2026-09-26-sidebar-section-scrolling.zh.md)、[吸顶标题背景](../../archived/bug-fix/2026-09-26-sticky-sidebar-group-header-background.zh.md)

[English](2026-12-02-sticky-sidebar-section-headers.md)

## 摘要

侧栏滚动时，当前最靠上的可见行所属分组的标题固定在顶部；下一个分组到达顶部时，
它的标题把上一个顶出去。这是产品负责人的要求，推翻了九月“标题随行滚走”的决策。

## 决策

所有顶层分组标题（机器、GitHub Worktrees、Chats，以及 Updated、Status、Pinned
分组）通过 `sidebar-row-shared.tsx` 中的 `SIDEBAR_STICKY_SECTION_HEADER_CLASS`
设为 `position: sticky; top: 0`，并加在作为分组容器直接子元素的标题元素上。吸顶
以父容器为边界，所以“顶出”不需要脚本，标题也不会比自己的行停留更久。

早先的吸顶方案在两点上失败，本设计都已规避：

- 透明标题让行透出。背景必须是可解析的侧栏 token（`themeColors.sidebar`）；看似
  合理但无法解析的 token 会透明上线。行内控件使用 z-index 20，标题使用 30。
- GitHub Worktrees 的仓库列表渲染在标题容器之外，因此无法吸顶。`SessionList`
  现在接收 `sectionHeader`，在任何状态（已加载、折叠、加载中）下都把它作为自身
  根节点的第一个子元素渲染；`session-list-opened-by` 测试固定了这一包含关系。

第二层标题（机器下的项目文件夹、GitHub 仓库、项目组）通过
`SIDEBAR_STICKY_SUBSECTION_HEADER_CLASS` 固定在其正下方：`top` 为
`sidebar.sectionHeaderHeight`，z-index 低一级，所以被顶出的文件夹会滑到机器标题下面。
该 token（`sidebar.tokens.stylex.ts`）同时决定分组标题行的高度，两者不会漂移。每个
固定的分组标题盒子仍必须恰好等于标题高度：固定标题周围的间距用 margin，不能用 padding。视口
设置 `scroll-padding-top`，键盘焦点滚动时行不会被两层固定标题遮住。

## 验证与限制

`LoroSidebar.stories.tsx` 中的 `Sticky section headers` 包含两台机器的展开项目、
Chats 和八个仓库。在无头 Chromium 中滚动列表，顶部固定的标题依次从 Chats 变为
Mac Studio、MacBook Pro，再到 GitHub Worktrees，其下 26px 处固定着当前的文件夹或仓库。吸顶本身没有自动化
浏览器断言，也未运行 Windows 或 macOS 桌面构建。
