# 官方 Effect 技能与版本一致的参考资料

Status: implemented
Translation: current
PR: https://github.com/LodyAI/Lody/pull/1410

[English](2026-10-11-effect-reference-skills.md)

## 摘要

Agent 需要与 Lody 依赖版本一致的 Effect 资料。仓库将两个官方技能整理成一个 Effect 工作流和一份供明确迁移 v3 时使用的参考文档，保留锁定版本与行为验收的要求。Effect 4.0.2 发布包已有指南、示例与实现源码，因此不建议仅为参考用途引入源码 subtree。本次没有加入 subtree；需要上游测试或迁移指南时，可按明确的发布 tag/commit 临时获取。

## 证据与职责

- `pnpm-workspace.yaml` 将 Effect 与测试辅助包锁定为 4.0.2。最初在临时目录检查了公开的 npm 发布包。
- 发布包包含 `AGENTS.md`、`ai-docs` 与 `src`；检查时源码约 20 MiB，示例约 356 KiB。指南链接覆盖服务、Layer、资源、测试和现有应用接入。
- 两份资料均改编自[官方仓库的固定提交](https://github.com/Effect-TS/skills/tree/155c50c911f9c99c294ef8a4461981c5bbe6453e)。上游初始化要求 latest，迁移将测试视为可选；本地规则保留 catalog，并要求相关行为测试。
- 根指令要求读取消费包实际依赖的指南。Claude 通过软链接使用同一份 [Effect 技能](../../../skills/effect-ts/SKILL.md)。[技能 README](../../../skills/README.md)记录来源与本地调整；[现有 Effect 指南](../../../docs/cli-effect-ts.md)解释 Lody 的行为要求。

## 方案与建议

Subtree 可在安装依赖前提供资料，也可包含 npm 包没有的上游测试和迁移数据。代价是增加第二份源码版本、第三方跟踪文件，以及手动更新和审核工作。固定 subtree 版本仍要求每次依赖升级同步更新；跟随 main 则容易参考当前依赖没有的 API。本次没有发现必须长期跟踪第二份源码的持续缺口。

日常工作优先使用已安装依赖。排查上游实现或迁移 v3 时，按需在临时、不受版本跟踪的 checkout 获取资料，固定目标发布 tag/commit，并对照实际依赖确认签名。如果后续反复需要上游测试或无需安装即可查阅的资料，且有人负责版本同步，再考虑 subtree。

## 后续引导修订

[纲领修订](../../proposed/architecture/2026-09-27-effect-lifecycle-migration-roadmap.zh.md#迁移引导与进度)将通用 effect-ts 入口调整为先明确合同的 Lody 生命周期工作流，替换相冲突的上游安装步骤，保留来源与 MIT 许可。将 [v3 迁移参考](../../../skills/effect-ts/references/v3-to-v4.md)放在该入口下，可以避免日常 Promise 到 Effect 的重构误触发版本升级。大型混合模块仍可按需拆分职责。

[#1452](https://github.com/LodyAI/Lody/pull/1452) 的后续调整先区分任务模式，再规划迁移；当前上下文中每个解析版本的指南完整阅读一次。Owning 指南定义五个按适用性回答的行为问题；纲领区分交付状态与验证证据，并记录合成引导评估场景。这样避免 review/debug 重复执行完整迁移流程，同时保留实现阶段的生命周期验收。

事实修正：v4.0.2 的 `src/internal/effect.ts` 通过 `causeSquash` 实现 `runPromise` rejection，单一类型化失败已经是原始错误，不是 `FiberFailure` 包装。需要在领域投影前检查完整 Cause 时，仍使用 `runPromiseExit`；普通 squash 可能丢失组合失败与恢复所有权。`Stream.runCollect`/`runDrain` 返回 Effect，是组合算子，不是 runtime 执行入口。

## 验证边界

检查 4.0.2 发布包确认了 Effect 随包提供的参考资料。临时实验在 Node 22.22.0 上通过显式信号观察单一失败投影、惰性 Promise 重试、调用者停止等待后的迟到写入、协作取消，以及 ManagedRuntime 共享与释放顺序。这些实验只覆盖上游语义。Lody 集成、生命周期行为与指引的实际效果需要单独验证。
