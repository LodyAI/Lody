# 通过本地项目控制接口编辑 Worktree 脚本

Status: implemented
Translation: current

PR: [#4460](https://github.com/LodyAI/Lody/pull/4460)

[English](2026-12-15-local-worktree-script-cli.md)

## 摘要

以前给多个项目配置同一份清理脚本，必须在设置里逐个打开项目。
现在可以在 shell 循环中运行 `lody project worktree`，通过本机守护进程给指定项目写入同一份脚本。
脚本属于本机的本地项目。多个工作区注册同一项目时共用这份脚本。

## 决策

守护进程在读写各阶段配置前检查机器、工作区运行状态和项目根目录的注册信息。
直接写配置文件会跳过这些检查。CLI 读取所选阶段的配置，只修改其中一个 shell 的脚本。
现有接口会替换整个阶段的配置，没有版本检查。并发修改同一阶段时，后写入的内容可能覆盖先前的修改。

GitHub 仓库目录支持用 CLI 令牌读取。`packages/cloud-api/src/index.ts` 中设置页面使用的写入接口没有对应的 CLI 令牌协议。
如果把工作区默认脚本放入同步数据，共享文本就会成为本地项目的执行输入。
这需要明确继承、停用和[机器所有者审批](../../../../specs/machine-owner-execution-approval.md)规则。
修改本机配置不会批准共享脚本。

## 验证

[命令测试](../../../../apps/cli/src/commands/project.test.ts)模拟守护进程通信，使用真实命令解析器和配置存储。
测试覆盖多个工作区匹配时的行为，以及对另一种 shell 和另一阶段配置的保留。
在 Linux 上用本机守护进程向两个测试项目写入同一份脚本，清除一个项目的 Bash 脚本后，
该项目的 PowerShell 脚本和另一个项目的 Bash 脚本均保留。未验证并发写入和远程执行。
