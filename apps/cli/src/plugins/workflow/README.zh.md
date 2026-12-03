# 内部工作流贡献

[English](README.md)

daemon 只接受 [`internal/index.ts`](../internal/index.ts) 显式注册的定义。定义随 Lody 打包；catalog 文件只保存启用状态、配置和授权，不授予加载代码的权限。系统不再包含第三方编译器、包安装器、动态 machine 入口或扩展 worker。内置扩展默认禁用。

[`plugin-registry.ts`](plugin-registry.ts) 以 `plugin:<plugin-id>:<contribution-id>` 发布已启用的 Role、Skill 和托管 ACP provider 引用。Role prompt 与 Skill Markdown 来自注册定义，而非 manifest 文件路径。禁用扩展会移除贡献并关闭所属工作流子进程；配置和业务存储在禁用、重新启用之间保留。

[`plugin-host.ts`](plugin-host.ts) 管理内部函数的直接调用、取消和事件投递。[`internal-machine-runtime.ts`](../internal-machine-runtime.ts) 注册处理器、构造上下文，不模拟子进程消息。Host 调用仍经过原有 machine-host dispatcher 和授权检查。业务存储与重放游标仍由扩展状态存储管理。

[`plugin-workflow-harness.ts`](plugin-workflow-harness.ts) 独立负责 MCP 和 ACP 进程隔离，复用未变化的贡献代次并关闭被替换的子进程。内部 MCP 注册必须显式指定打包入口，不允许加载调用方提供的代码。当前 Sorbet 定义提供托管 Pi provider 引用、Role 和 Skill，不包含 MCP memory server。

## 有界清理

禁用、移除和 host disposal 会立即撤销代次的权限，最多等待两秒让既有工作和清理完成。超时会报告关闭未完成，而非声称资源已释放；其他代次仍继续清理。未结束代次的实际完成 Promise 由进程级记录持有，按 workspace、machine、extension 和 data directory 阻止重叠替换，新建 host 也不能绕过。实际完成后解除限制；清理失败时，由原 host 显式重试，或等待 daemon 进程退出。超时不代表已取消执行中的 repository 写入。

## Owner 授权

打包、启用或收到事件均不会签发加密工作区工作流授权。后台写入必须同时声明 `workflow.autonomous` 和对应操作权限（`sessions.write` 或 `sessions.approve`）。daemon 通过现有 authorizer 核验 owner 签名授权、当前安装身份和实际 project/role 目标。完成的 turn 只提供来源，不授权新输入。禁用会清除授权。

Sorbet 按 `agentRoleId` 筛选 `session.turn.completed`，并使用 `resumeFromCursor` 订阅。重放保留 verifier request ID、business key、parent Session 和提供的 origin turn。创建完成后，扩展存储保存 verifier 状态。它不需要 raw-state 权限或启动时历史扫描。用户明确启用前，内置定义保持禁用；加密工作区自主执行还需要 owner 授权。
