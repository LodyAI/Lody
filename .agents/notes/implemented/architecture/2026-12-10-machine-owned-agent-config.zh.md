# 由机器保管的 Agent 配置

Status: implemented
Translation: current

[English](2026-12-10-machine-owned-agent-config.md)

## 摘要

在加密工作区里，机器的所有者无法从另一台设备给它添加 Agent：Agent 配置存放在每个成员
都能写入的文档中，因此无法说明是谁决定了机器运行什么。现在机器把配置保存在仅所有者可读
的文件里，只接受其所有者已授权设备的修改，并发布一份自己从不读回的显示副本。添加 Agent
需要机器在线。加密工作区中大多数已有 Agent 需要确认一次。普通工作区使用相同的存储和请求，
因此添加 Agent 只有一种方式；其已有 Agent 会直接接管，无需确认。

## 决策

`MachineAgentStore` 保存 `MACHINE_AGENT_ROW_FAMILIES` 中的条目。它提供与 Machine Flock
相同的条目接口，因此安装、能力和查找代码可用于任一来源，由 `openMachineAgentRows` 选择。
`applyMachineAgentLaunch` 是进程启动前的最后一步，用存储的值替换所有启动字段，使这项保证
不依赖请求或其元数据是如何拼出来的。

`machine/agent-config` 是 `machine` 范围的写方法。加密通道的帧使用工作区 epoch 密钥，
每个成员都持有它，所以操作通过用一次性密钥加密的 `prepare`/`execute` 交换传输。明文操作
只接受来自同一台电脑的 IPC。只有存在 store 时才声明 `machineAgentConfig` v1。

普通工作区通过现有的机器 RPC 通道发送同样的交换。该通道不带请求者身份，因此信封绑定空的
设备，机器在那里不检查所有权；这次改动不改变谁能使用该通道。文件位于数据目录的
`agent-configs/` 下。`importsSharedAgents` 使共享文档在导入之前仍是来源。OSS 迁移读取这个
文件，并通过目标机器创建 Agent，而不是上传它们。

行为与保证见 [Spec](../../../../specs/machine-owned-agent-config.zh.md)。

## 备选方案

- **给共享文档中的条目签名。** 机器可以验证作者，但 key 仍会复制给每个成员，重放和删除
  也需要各自的保护。
- **只加密文档中的机密值。** 命令或 base URL 决定 key 发往哪里，只保护 key 不够。
- **升级时一次性信任已有条目。** 条目不带作者信息，因此在加密工作区中否决。对没有附加内容、机器又能
  自行检测到的 Agent，要求确认只是打扰，所以自动保留。
- **普通工作区也要求确认。** 上一个版本本来就在运行每个条目，要求确认会让可用的 Agent
  停下来，却没有消除此前已承担的风险。
- **为离线机器排队修改。** 在共享文档里排队会带回正要消除的问题。

## 影响

- 能力缓存归 store 所有，因为它的来源版本参与启动决策。发布的副本不含命令行和覆盖路径。
- store 文件损坏时会阻止启动，且绝不会被覆盖；由所有者恢复或移除。
- 在加密工作区，无法同步时升级的机器，在第一次确认同步之前不能运行任何 Agent，因为它还不知道有哪些
  条目。
- 没有 Agent ID 的旧会话使用机器上该类型唯一的 Agent。Agent 已删除的会话不再用默认配置
  启动，而是说明 Agent 不存在。
- 先发布 CLI 和桌面端，再发布 Web：新应用无法修改旧版 CLI 上的 Agent，旧应用的修改会被
  新版 CLI 撤销。
- 加密工作区的 store 文件按设备身份区分；用新身份重新配对后从空白开始。

## 验证

[Store](../../../../apps/cli/src/lib/machine-agent-store.test.ts) 覆盖版本、重试、迁移和发布；
[条目](../../../../apps/cli/src/lib/machine-agent-rows.test.ts)覆盖启动；
[通道](../../../../apps/cli/tests/machine-agent-config-rpc.test.ts)覆盖谁会被接受以及哪些内容
以明文传输。未实际验证 Windows 上的文件保护。
