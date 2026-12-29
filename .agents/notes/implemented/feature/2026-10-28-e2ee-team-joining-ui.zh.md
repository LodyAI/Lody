# 团队邀请与加入界面

Status: implemented
Translation: current

[English](2026-10-28-e2ee-team-joining-ui.md)

## 摘要

个人设备配对和普通组织成员关系不足以组成完整的加密团队加入流程。成员通过定向邮箱邀请或共享链接加入，每个申请都由 Owner 或 Admin 显式批准。界面保留待处理进度，区分成员签入和密钥送达，并复用现有席位费用说明。单个申请或可选目录故障不影响其他成员和普通工作区。安装包与真实服务尚未验证。

## 决定与边界

- 邮箱邀请和可撤销共享链接默认 48 小时过期。原生主进程生成签名 KeyPackage，链接本身不授予成员身份。默认邀请 Member，仅 Owner 能升级为 Admin。邀请数量上限与席位政策仍由服务端复用普通机制。
- 邀请固定值跨登录、桌面深链和切换 token 保留。先恢复原生待处理原件，再处理来源过期。提交失败、断网、写入结果不明和发钥延迟显示可续做状态，不替换原申请。
- 没有后台签入。最初的设计会自动签入邮箱申请，该行为已于 2026-11-23 移除；邮箱和链接申请都等待显式批准（[白皮书 §4](../../../../specs/e2ee/whitepaper.zh.md#4-加密协作如何发生)）。每个成员失败相互隔离。
- 加密账号目录只提供导航和展示资料，不决定设备权限。可选目录故障不能卸载健康的普通工作区。返回已确认的普通路由时，即使故障中路由重新挂载，也会清理加密选择；未知加密目标保持拒绝访问。
- [原生团队运行时](2026-10-28-e2ee-team-joining-native.zh.md)签署并保留申请；旧主进程显示升级提示。
- 设置中提供邀请、逐项申请审批、撤销邀请和 Owner 升级成员。待处理申请复用设置提醒，按已验证管理设备、账号和工作区隔离；队列失败不能隐藏换代提醒。成员移除与换代由其他部分负责。
- 角色调整使用 `setMemberRole(workspaceId, membershipId, role)` 和原生管理日志。UI 不另声明角色端口或签名 owner，等待命令结果后才显示升权成功。加入传输 DTO 只有一个规范模块 `packages/cloud-api/src/e2ee-members.ts`。账本解码由 core 负责。

## 证据与限制

界面位于 `packages/components/src/components/settings/e2ee-team-settings.tsx` 和 `packages/components/src/components/pages/e2ee-member-join.tsx`。`packages/components/tests/e2ee-team-joining.test.tsx` 用合成数据覆盖进度保留、显式批准、失败隔离和恢复。

尚未验证真实邮件、Stripe 扣费、安装包深链、系统钥匙串、双账号端到端加入和跨平台行为。
