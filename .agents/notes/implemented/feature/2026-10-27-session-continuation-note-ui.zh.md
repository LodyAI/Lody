# 会话自动接续 UI：是一条便签，不是一个面板

日期：2026-10-27
Status: implemented
Translation: current

[English](2026-10-27-session-continuation-note-ui.md)

## 摘要

持久化的会话自动接续呈现为：对话末尾一条安静的便签、一个只放检查信息的小弹层，
以及会话菜单里的 per-session 小开关。早先的设计使用右侧面板、状态胶囊、设置页和
活动流，让一个小把戏看起来像控制台。UI 绝不把“送达未知”说成成功；只有被 Stop
挡住的接续才升级成一条直接提示。桌面端通过本机 IPC 管理自己机器上的等待；其他机器
和 Web 走经过授权的远程控制。

## 决定

- 一条便签，不是面板。不新增右侧 tab、不新增一级导航，也不引入功能级状态词。
  对话本身就是承载面。
- 支持的 Session 可直接使用便签和开关，无需开发者或 Beta 开关；
  既有 Session 授权和 Workspace 能力约束仍然生效。
- 便签只放 Agent 自己的那句话、一个倒计时和一个动作。检查次数、程序源码和证据
  留在弹层里，不做主界面。弹层使用统一间距 token，标题、说明和详情行共享图标与
  文本对齐网格。
- `settled`、`cancelled`、`expired` 直接离开便签。`matched` 不等于“完成”：
  排队、运行、被挡住、送达未知各有诚实的文案。
- 被 Stop 挡住的接续升级成一条提示，提供“恢复会话 / 取消等待”；UI 绝不自己清 Stop。
  权限、不可用和失败状态同样不伪装成成功。
- 这些行为是会话菜单里的 per-session 开关，不是设置页：额度恢复、合并后归档、
  空闲压缩和自动交付。当前 Provider 不支持时，Host 可以禁用某一项并给出原因。
  自动交付也可从信息栏开启；它在对话里只占一行进度，停下时在侧边栏的会话行上标出。见[自动交付笔记](2026-11-16-session-auto-delivery.zh.md)。
- 视图模型刻意很小：阶段、下次检查、上次检查、过期时间、送达状态和阻塞原因。
  原始程序、ledger receipt、binding 和 evidence 不进入 renderer。

## 证据与限制

- `packages/components/src/components/sessions/session-continuation.ts` 负责状态折叠；
  `session-continuation-note.tsx` 和 `session-continuation-tweaks.tsx` 是两个界面。
  Storybook 覆盖等待、排队、被 Stop 挡住、失败、离线、送达未知和手机形态。
- 额度恢复只在 Claude Code 和 Codex 订阅账号上验证过。Claude、Codex 和 Grok
  adapter 都声明 `rateLimits.query`；Grok 的恢复尚未验证。额度未知时等待后续观察，
  不派发。
  Claude 失败提示开启 Session 恢复，不再创建 Schedule；见[恢复决定](2026-10-30-restore-quota-continue-shortcut.zh.md)。
- `session-continuation-target.ts` 选择执行方。桌面端通过限定范围的 IPC 访问自己的
  机器；其他 Session（包括所有 Web Session）使用工作区 Machine RPC 和云端签发的证明，
  并要求机器支持远程自动化控制。桌面端自己机器上的 Session 在 CLI 不可达时不会改走
  远程控制。读取失败显示不可用，切换会话时丢弃迟到的结果。返回 renderer 前过滤
  Host 数据。针对 Stop 的显式恢复复用已有协作控制，见[可靠性修正](../bug-fix/2026-10-30-automation-pending-observations-and-stop.zh.md)。
- 便签、开关和状态折叠的测试套件固定了这些行为。视觉外观没有验证记录。
- 后端契约和策略仍由
  [automation coordinator 笔记](../architecture/2026-10-25-session-automation-coordinator.md)拥有。
