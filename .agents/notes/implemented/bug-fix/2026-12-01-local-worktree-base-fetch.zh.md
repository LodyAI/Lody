# 本地项目切 worktree 前先拉取所选分支

Status: implemented
Translation: current

[English](2026-12-01-local-worktree-base-fetch.md)

## 摘要

本地项目的 worktree 过去直接从用户仓库里已有的引用切出来。选了 `release`，就会漏掉用户上次拉取之后队友推的提交，用户只能自己 pull 后重来（[#3662](https://github.com/LodyAI/Lody/pull/3662)）。现在 `WorktreeManager.createWorktree` 在新切 worktree 前只拉取所选分支，并从本地分支和远端中包含对方的那一方切出。两边分叉时用本地分支；明确选了远端分支时按所选使用。任何 Git 失败都沿用原来的起点，刷新永远不会让启动失败；只要两边不一致或刷新失败，对话里都会提示。拉取会在每个仓库的 worktree 锁内增加最多 30 秒的网络等待。

## 决定

- 刷新放在 `createWorktree` 的新切分支里，和 GitHub 来源的拉取一样。单个 Session、重建的共享父 worktree、Project group 成员都经过这里。已有的 worktree、恢复的分支、fork 的精确起点、没选分支的 `HEAD` 起点都不会拉取。
- `refreshLocalProjectWorktreeBaseAtRootPath`（`packages/shared/src/node/local-project.ts`）负责拉取、比较和失败归类。它用 `--refmap=` 和 `--` 拉取 `+refs/heads/<b>:refs/remotes/<r>/<b>`，不拉 tag、不递归子模块、不自动 gc，所以只有那一个远端跟踪引用会动。
- 调用方把返回的起点记到 Session 或 Project 成员原本记录起点的地方，且只在起点变化时写入。重试的启动保留首次尝试记录的起点。
- 提示走 `SessionManager` 已有的 `onAgentWarning` 事件。它们的 `source` 取自共享的 `LOCAL_WORKTREE_BASE_WARNING_SOURCES`，界面文案用以它们为键的 `Record`。
- 提示还会带上实际起点引用 `branch`。对话把它显示为第一轮之前的一条虚分割线，与 fork 来源提示并列，而不是轮次之后的警告框。没有 `branch` 的旧提示回退到 `sessionMeta.baseBranch`。

## 备选方案

- **快进或 pull 用户分支。** 否决：Lody 不能移动用户自己仓库里的分支或工作目录，只能动远端跟踪引用。
- **在 Session 启动路径里刷新。** 这是第一版。Project group 成员不走这条路径；worktree 已存在时重试启动还会再次拉取，并可能记下一个并非实际切出起点的 base。
- **在拿仓库锁之前拉取。** 这样并发的新切不必互相等待拉取。暂缓：起点是在锁内解析的，而且 GitHub 来源已经在锁内拉取且没有时间上限。
- **把明确选的远端分支也像本地分支一样比较。** 产品负责人选择尊重用户的选择，只提示被落下的本地提交。

## 影响面

| 问题     | 回答                                                                                                                                                            |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 触发     | 机器离线、需要凭据输入、VPN 或强制门户、远端已删除、大仓库上 `rev-list` 很慢。都是预期会发生的事。                                                              |
| 扩散     | 所有有类型的 Git 失败都变成 `fetch-failed` 或 `no-upstream`，worktree 照常从所选起点切出。只有缺陷和中断（例如没释放掉的拉取进程）会继续抛出。                  |
| 恢复     | 不保留任何状态。下一次新切会重新拉取。                                                                                                                          |
| 原有行为 | 以前本地项目没有任何网络 I/O。新增的代价是每次新切最多 30 秒，发生在仓库锁内，而锁的获取超时是 120 秒。同一项目上多次新切遇到挂住的远端时，排在后面的可能超时。 |
| 隐患     | 超时时 `runCommand` 会结束拉取的进程树。释放失败是缺陷，恢复逻辑有意不吞掉它。                                                                                  |
| 依赖     | 拉取用的是用户自己的 Git 凭据，不经过 Lody 的凭据代理。                                                                                                         |
| 结果     | 结果是一条对话提示。它从不阻塞启动，提示丢了也不会丢数据。                                                                                                      |

## 验证

- `packages/shared/tests/local-project.test.ts` 用真实仓库和队友克隆，覆盖每种结果、映射到本地分支的 refspec、连不上的远端和已删除的远端。
- `apps/cli/tests/worktree-manager.create.test.ts` 覆盖从拉取后的远端新切，以及对已有 worktree 的重试既不拉取也不提示。
- `apps/cli/src/session/session-manager.test.ts` 覆盖记录的起点、提示、恢复时不拉取；`workspace-git-service-projects.test.ts` 覆盖 Project group 成员。
- 拉取超时，以及超时旁边的释放失败，没有自动化测试覆盖。
