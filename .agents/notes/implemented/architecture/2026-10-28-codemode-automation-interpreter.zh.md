# 将 CodeMode 用作自动化条件解释器

Status: implemented
Translation: current

[English](2026-10-28-codemode-automation-interpreter.md)

## 摘要

持久化的 JavaScript 条件原先在受限的 QuickJS worker 中执行。现在由 OpenCode CodeMode 在 Host 进程内、求值的 Effect scope 中执行，QuickJS 已移除。当时功能尚未发布，因此 CodeMode 的 JavaScript 子集无需兼容此前的开发脚本。CodeMode 限制时间、工具次数和输出，但不限制解释器堆、栈或指令。条件与执行契约由[自动化协调方案](2026-10-25-session-automation-coordinator.zh.md)维护。

## 决策

- 条件直接使用 CodeMode 语言，没有兼容适配器或语言版本。范围授权、结果验证、读取限制与取消保持不变。
- CLI 固定使用 `@opencode/codemode` 2.2.0。该包依赖 Effect 4.0.1，而 Lody catalog 固定为 4.0.2，因此工作区覆盖将其 Effect 统一为 4.0.2。根据用户要求，仅豁免该版本的七天最短发布时间。
- [`programs/codemode.ts`](../../../../apps/cli/src/automations/programs/codemode.ts) 在注册时只解析函数表达式而不运行，并设置 30 秒超时、32 次工具调用、四个并发操作和 128 KiB 输出上限。

## 证据

- QuickJS 接收函数表达式和受限的 `ctx.read`；其 worker 客户端负责超时、读取预算、终止和等待资源所有者读取结束，并限制内存、栈和指令。CodeMode 没有等价的公开指令、栈或内存预算，输出限制也不能约束解释器堆。这层隔离随 QuickJS 及其 WASM 边界一起放弃。
- 仓库外的实验将 `ctx.read` 适配成 CodeMode 工具，成功运行简单条件和 README 中 CI 示例的 `flatMap`/`filter` 写法；无限循环返回 `TimeoutExceeded`。直接包装末尾带分号的函数文件会解析失败，因此注册时用解析器提取表达式；未等待的即时读取会返回成功，因此程序必须等待每个操作。实验范围有限，不能作为兼容性或安全认证。
- 安装两份 Effect 版本时，工具结果变为 undefined；统一使用 4.0.2 后，简单条件和 CI 条件实验恢复正常。

## 验证

`apps/cli/src/automations/automations.test.ts` 使用已安装的 CodeMode，覆盖条件、受限读取、注册不执行、中断和等待清理。解释器堆增长和桌面打包后的行为尚未验证。
