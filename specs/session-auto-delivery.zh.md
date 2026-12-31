# 会话自动交付

Status: draft
Translation: current

[English](session-auto-delivery.md)

## 场景

用户和 agent 在对话中商定了修法。从这时起，用户希望剩下的例行步骤不再需要自己：开
PR、等 CI、修失败的检查、解决冲突，以及在用户选择时于 CI 通过后合入。没有自动交付时，每一步都要
点按钮或打字，步骤之间的等待都花在盯 CI 上。

## 决定

自动交付是每个会话的一项自动化设置，默认关闭。它在对话中途开启，从不在新建会话时开
启。三个入口共用同一个设置：信息栏最右侧“更多”菜单中的“自动交付”入口、会话菜单里的自
动化设置，以及用户在对话里提出要求时 agent 通过 `lody_automation configure` 自行开启。
开启时选择 Lody 可以请求哪些步骤：修 CI、解冲突、CI 通过后合入（三项默认均开启），并可选合入方式（仓
库默认、Squash、Merge、Rebase）。设置覆盖会话当前所有打开或草稿状态的 PR/MR（多 PR
时也可勾选子集），按顺序逐个推进并在全部合入后自动关闭。开启前已经合入或关闭的 PR 属
于之前的工作，Lody 会改为请求新建 PR。对话里的一行状态会一直显示，直到用户关闭自动交
付，或在合入后把它关掉；两种操作都会在所有设备上清除它。

信息栏不再常驻独立的“自动交付”开关，而是将其统一收纳在上下文区域最右侧的“更多”菜单中
（有主仓库操作按钮时复用其右侧下拉，暂无主按钮时显示紧凑的独立 `⋯` 按钮）。只要会话所
在仓库拥有 Lody 可观测 PR/MR 的托管远程（GitHub，或经同一契约接入的 GitLab），该入口就
始终可用——即便尚未创建 PR、工作区暂无改动或 agent 正在工作（交付请求会等会话空闲后发
出）。其他 Git 托管平台或纯本地仓库不显示自动交付入口。在尚未关联打开/草稿态 PR/MR 时打
开自动交付，弹窗会主动检测并给出中性提示：存在改动时引导“仅创建 PR/MR”或“创建并开始”，
尚无改动时说明需先产生改动或关联 PR/MR 后再开启。设置无法更改时（例如加密工作区或连不上
运行该会话的机器），菜单项保持禁用态并说明原因。创建 PR 不会顺带开启自动交付。

本机 Host 根据与平台无关的标准化 PR/MR 观测快照决定每一步（GitHub 由 PR 轮询器写入，
其他 Git 后端复用同一标准化观测契约）。它给 agent 发送与对应信息栏按钮相同的请求，前面
加一行来源说明，经由普通的自动化队列和会话准入。请求等目标会话及其包含的标签页空闲后
发出。PR 已经变化时，请求作废。包括合入在内的所有远端改动都由 agent 用自己的权限完成，
守护进程只观察。该设置绑定开启它的会话，包括子标签页：请求回到那个会话，只等它自己包含
的标签页。由于 PR 描述的是整组共享的工作区检出，子标签页通过其属主会话读取 PR 关联，
而开启状态、进度和交付目标始终是它自己。

## 保证

- 用户没有为这个会话开启自动交付时，不会发出任何请求；只有用户选择了合入才会请求合入。
- 每次开启内，草稿 PR 最多请求一次标记为可审阅，每类修复最多请求三次，每个 head 提交
  最多请求一次合入。次数用完、需要审查或需要更新分支、PR 被关闭、请求标记为可审阅后仍为
  草稿、请求后没有推送新提交、合入请求后仍未合入，都会停下，并在对话里显示原因、在侧边栏
  的会话行上标出。请求失败或被取消后，交付会一直停
  着，直到用户重新开启。由 PR 观察到的状态引起的停止，只有在之后的观察显示该状态已改
  变时才会结束，例如推送了新提交或获得了批准；上面的次数上限仍然适用。
- 没有报告任何检查的 head 不算 CI 通过。只有在首次看到该 head 至少一分钟（60 秒）后的
  一次轮询仍然没有检查时，Lody 才把仓库当作没有 CI，并在合入请求里如实说明未上报 CI。
- GitHub Merge Queue 与 GitLab Merge Train 的检查失败、超时和合入错误会触发修复（`fix_ci`
  或 `resolve_conflicts`），而不是停在 `merge_failed`，并按队列/列车失败提交独立去重，
  同时仍受三次修复上限约束。
- Lody 从不推送本地工作。会话工作区里的本地未提交或未推送改动不会卡住交付，因为这些
  改动可能来自 submodule 更新，或者关联的 PR 位于本地工作区以外的其他仓库位置。旧的因
  工作区被阻塞的合入请求仍会等待阻塞之后的 PR 观测。
- 关闭自动交付在正在进行的交付轮次结束后生效，被清除的状态行不会再次出现，尚未发出
  的请求也会撤回。
- 会话 Stop 按现有规则阻塞待发请求，只有用户能恢复。
- 多个仓库都有 PR 时，按顺序逐个交付。
- 不支持加密工作区（那里不运行 PR 轮询器）。加密
  工作区直接拒绝该设置，而不是接受一个无法执行的设置。

## 未决问题

- 加密工作区支持取决于在本机为其运行 PR 观察。
- 项目默认值和 PR 讲解选项留待以后。

## 证据

- 实现：`apps/cli/src/automations/policies/delivery.ts`、
  `apps/cli/src/automations/policies/session.ts`、自动化
  [README](../apps/cli/src/automations/README.md#built-in-session-behavior)。
- 界面：`packages/components/src/components/sessions/session-auto-delivery.tsx`、
  `session-info-chips.tsx` 与 `pr-merge-button.tsx`；右侧“更多”菜单的可见条件和禁用原
  因由 `session-info-action-state.ts` 里的 `resolveSessionInfoBarAutoDeliveryAction`
  决定，由 `packages/components/tests/session-info-action-state.test.ts` 与
  `packages/components/tests/session-info-context-actions.test.tsx` 覆盖。
- 理由：[决策笔记](../.agents/notes/implemented/feature/2026-11-16-session-auto-delivery.zh.md)。
- 验证：`apps/cli/src/automations/automations.test.ts` 中的合成账本测试覆盖请求顺序、
  次数上限、守卫和请求文字，另有一个属性测试在生成的观察与结果序列上检查次数上限、
  请求前提和停止规则。尚未在真实仓库或 GitHub 账号上运行。
