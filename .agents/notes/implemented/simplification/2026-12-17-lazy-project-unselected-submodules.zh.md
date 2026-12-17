# 未配置为成员的项目子模块改为由 Agent 按需初始化

Status: implemented
Type: simplification
Translation: current

[English](2026-12-17-lazy-project-unselected-submodules.md)

## 摘要

多仓库项目物化原先会在收尾阶段执行 `initializeMissingProjectSubmodules`，对所有未配置为
Member 的子模块递归运行 `git submodule update --init --recursive`。当仓库包含体积庞大、
可选或无权限访问的子模块时，即使当前任务根本用不到，会话启动也会被阻塞或直接失败。
现在物化阶段只在其各自凭据下非递归地初始化显式配置的子模块 Member，其余子模块保持
未初始化状态，交由 Agent 在需要时动态拉取。归档时按路径从深到浅对已物化的 Git 成员执行
deinit，以保证 Agent 动态初始化的嵌套洁净子模块可正常清理，同时未保存的提交仍阻止归档。

## 决定

- [`project-worktrees.ts`](../../../../apps/cli/src/session/worktree/project-worktrees.ts) 中的
  `materializeProjectGroup` 不再发送 `{ step: 'submodules' }` 进度，也不再调用
  `initializeMissingProjectSubmodules`。启动时仅物化显式配置的顶层 Member（`createWorktree`）、
  显式配置的子模块 Member（`materializeProjectSubmodule`，本身已是非递归检出）及非 Git 成员。
- 移除 [`worktree-manager.ts`](../../../../apps/cli/src/session/worktree/worktree-manager.ts) 中的
  `initializeMissingProjectSubmodules` 与 `initializeProjectSubmodulesLocked`，以及
  [`project-submodules.ts`](../../../../apps/cli/src/session/worktree/project-submodules.ts) 和
  [`git-execution-legacy.ts`](../../../../apps/cli/src/session/worktree/git-execution-legacy.ts)
  中的 `findProjectSubmoduleReference`。
- [`project-worktree-archive.ts`](../../../../apps/cli/src/session/worktree/project-worktree-archive.ts)
  中的 `archiveProjectGroup` 保留 `git submodule status --recursive` 未保存提交校验，并按路径
  从深到浅对所有已物化的 Git 成员执行 `git submodule deinit --all`，确保 Agent 在顶层成员或
  子模块 Member 内按需初始化的洁净子模块能在移除主 worktree 前顺利解除初始化。
- [`workspace-project.ts`](../../../../packages/shared/src/workspace-project.ts) 中的
  `ProjectPreparationProgress` 和 `ProjectPreparationProgressSchema`（及前端状态文案）保留
  `{ step: 'submodules' }`，以兼容旧版 daemon 的在线协议解析。

这一决定撤回了[项目子模块准备决定](../bug-fix/2026-10-26-project-submodule-preparation.zh.md)
和原[项目组决定](../../proposed/architecture/2026-10-16-multi-repo-projects.zh.md)中针对未选为
成员的子模块执行迫切递归初始化和对象复用（`findProjectSubmoduleReference`）的路径。针对已配置
子模块 Member 的部分克隆/浅克隆/linked worktree 引用检查（`canReferenceProjectRepository`）以及
未物化子模块的归档与恢复保证保持有效。

## 备选方案

- **保留启动期初始化但增加项目级开关或失败跳过**：未采用。多数任务不会用到未选子模块，
  Agent 已具备按需执行 `git submodule update --init` 的能力（GitHub 会话提示中也包含一次性
  HTTPS 重写指引），而在启动期静默忽略拉取失败又会掩盖已配置成员的真实错误。

## 权衡与后果

- 项目启动更快，不再受大型、可选或不可访问的非成员子模块以及残留 `.gitmodules` 条目阻断。
- 如果任务确实需要某个未选子模块，Agent 会在执行轮次中按需拉取；根成员或子模块 Member 的
  setup 脚本也不再能假定未选子模块已在启动前检出，除非脚本本身显式初始化所需路径。

## 验证

- [`workspace-git-service-access.test.ts`](../../../../apps/cli/src/session/workspace-git-service-access.test.ts)
  验证已选嵌套子模块 Member 仍按父先于子顺序物化，未选兄弟和嵌套叶子子模块保持未初始化，且不再发出
  `submodules` 进度步骤。
- [`workspace-git-service-archive.test.ts`](../../../../apps/cli/src/session/workspace-git-service-archive.test.ts)
  通过本地合成 Git 仓库验证了未初始化子模块及残留 `.gitmodules` 下的物化/归档/恢复、Agent 按需
  初始化、保留 Agent 动态初始化子模块中未保存提交，以及从深到浅解除嵌套未选子模块初始化的行为。
- 未验证：真实 GitHub 远端网络拉取与桌面端端到端界面流程。
