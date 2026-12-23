# Automation 由 Host 执行外部检查

Status: implemented
Translation: current

[English](2026-10-28-automation-external-checks.md)

## 摘要

Automation 条件原先依赖 Lody 提供的数据适配器，等待新的外部服务需要先实现产品代码。`ctx.fetch` 和 `ctx.exec` 是条件可以调用的两个通用操作，条件解释器、持久化轮询和原 Session 续接保持不变。Agent 编写一次有界检查，由 Host 执行、取消和重试。本机命令以本地 OS 用户权限运行，不是只读沙箱；检查可能重复执行。原设计中的注册时能力授权、网络目标限制和崩溃对账没有实现。

## 决策与边界

本文扩展 [automation coordinator](2026-10-25-session-automation-coordinator.zh.md)，与 [CodeMode 解释器选型](2026-10-28-codemode-automation-interpreter.zh.md) 相互独立。`ctx.read` 仍是内部观察及其权威证据的来源。两个通用 Host 操作使产品不必为每种部署服务提供专用适配器。返回值仍为 `false | { resumeText, payload? }`，调度器不变。

这有意调整了 coordinator 排除通用命令执行器的决定。解释器限制不能让任意命令变为只读，因此允许无人值守检查执行本机命令是这项决策中影响最大的部分。

- [`programs/codemode.ts`](../../../../apps/cli/src/automations/programs/codemode.ts) 提供 read、fetch、exec 三个工具，并构造 guest `ctx`。单次求值限制为 30 秒，三者共用 32 次工具调用和四个并发槽位；注册只检查函数语法，不执行。
- [`context/fetch.ts`](../../../../apps/cli/src/automations/context/fetch.ts) 和 [`context/exec.ts`](../../../../apps/cli/src/automations/context/exec.ts) 拥有这两个操作。
- [`runtime/engine.ts`](../../../../apps/cli/src/automations/runtime/engine.ts) 负责过期、轮询和连续五次错误后失败；[`storage/ledger.ts`](../../../../apps/cli/src/automations/storage/ledger.ts) 负责结果与续接的原子接纳及重启恢复。
- [`process.ts`](../../../../packages/shared/src/node/process.ts) 提供有作用域的进程执行。`runCommand` 在正常完成后有意保留后代进程，因此 exec 使用 `spawnProcess` 并显式终止。

## 调用契约

用户说“这个部署好了以后继续”或“运行项目现有的检查，通过后继续”。Agent 找到接口或脚本，编写一次检查并注册，然后即可退出。Lody 决定检查频率和执行预算，用户和 Agent 都不需要猜毫秒数。函数内不需要轮询循环、sleep、常驻进程、每轮模型调用或新的工作流 DSL。

用户可以补充“最多等半小时”，这描述整个等待任务的期限，对应现有注册过期时间，与运行时单次检查超时分开。明确要求“每五分钟看一次”时可以映射到现有 interval；否则使用产品默认值。正常交互只说明正在等什么、是否还在等待，以及如何取消，不要求用户配置并发数、字节限制、调用预算或单次操作超时。检查卡住应报告为检查失败，与“部署尚未就绪”区分；诊断帮助 Agent 检查或更换检查方式，而不是让用户猜一个更大的 timeout。

```js
async ({ ctx }) => {
  const response = await ctx.fetch('https://example.com/status');
  if (!response.ok) throw new Error('Deployment status request failed');
  const data = await response.json();
  return data.ready === true
    ? { resumeText: 'Deployment is ready. Continue checking.' }
    : false;
};
```

```js
async ({ ctx }) => {
  const result = await ctx.exec({
    command: 'pnpm',
    args: ['run', 'check:deployment'],
  });
  return result.exitCode === 0
    ? { resumeText: 'Deployment check passed. Continue.' }
    : false;
};
```

第二个示例假设脚本以非零退出码表示“尚未就绪”。如果脚本区分等待与失败，条件应检查具体退出码，并为真正的故障抛错；Agent 应读取现有脚本契约，不能仅凭名称推断。必要时在查询和比较中绑定 deployment、job 或 commit 标识，否则通用 `ready` 接口可能描述无关任务。

API：

```ts
ctx.fetch(url: string, options?: {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
}): Promise<{
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  url: string;
  text(): Promise<string>;
  json(): Promise<unknown>;
}>

ctx.exec(options: {
  command: string;
  args?: string[];
  cwd?: string; // Relative to the Session workdir; default ".".
}): Promise<{
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}>
```

`fetch` 返回精简的响应外观，不传递原生 `Response`。Host 先读取并限制解码后的响应体，再跨越工具边界；guest 包装器基于缓冲字符串实现 `text()` 和 `json()`。重复读取返回同一数据，非法 JSON 抛错。流、Cookie、浏览器会话、文件 URL 和原生对象都不进入 CodeMode。HTTP 错误状态正常返回响应；传输失败、非法请求、超时和输出超限抛错。重定向会失败，避免隐式更换目标或转发凭据。GET/HEAD 覆盖状态查询需求；查询型 POST 需要另行定义方法与请求体契约。

`exec` 接收可执行文件和参数数组，不隐式进行 shell 插值，不提供交互输入、PTY、后台选项或公开环境变量覆盖。非零退出码属于结果；启动失败、超时和输出超限属于错误；信号退出时 `exitCode: null`。Host 在检查运行时解析 Session 工作目录；它不在注册时冻结，注册也没有选择 Project 成员的字段。相对 `cwd` 解析符号链接后必须位于该目录内；这只约束启动位置，不是文件系统隔离。

## 权限与凭据

条件可以直接调用 `ctx.fetch` 和 `ctx.exec`，注册时不需要能力请求。原设计包含这样的请求（`capabilities.fetch.origins`、`capabilities.exec.context`），与本地策略求交集后随注册冻结。该请求、策略以及对 DNS、内网和回环目标的限制都没有实现：fetch 可以访问 Host 能访问的任何 HTTP 或 HTTPS 服务，包括本地服务。

fetch 拒绝 URL 内凭据，只接受 `accept` 和 `accept-language` 请求头，不发送 daemon Cookie、令牌或内部控制认证。不支持带认证的 HTTP；若要支持，应通过不透明引用由已有凭据所有者解析，而不是把密钥写入持久化程序。

exec 以普通 OS 用户权限运行：脚本可以读文件、启动其他命令、访问网络。cwd 检查和过滤后的环境变量都不是安全沙箱，Agent 提供商的沙箱也不适用于 daemon 执行。子进程环境只显式包含 `PATH`、主目录与临时目录变量，以及 Host 代理变量；daemon 环境的其余部分不会传入。代理 URL 本身可能带有凭据。

Node 的[进程 API](https://nodejs.org/api/child_process.html#child_processspawncommand-args-options) 默认继承 `process.env`，适配器有意覆盖这一行为。改用 [`node:vm`](https://nodejs.org/api/vm.html#vm-executing-javascript) 也不能提供安全边界。两个操作都不增加经过认证的 Lody 产品云访问。

## 执行、重复检查与恢复

```mermaid
flowchart LR
  A[持久化 wait] --> B[Host 调度一次求值]
  B --> C[CodeMode 条件]
  C --> D[Host 校验输入]
  D --> E[现有读取所有者 / HTTP / 进程所有者]
  E --> C
  C --> F{结果}
  F -->|false| A
  F -->|matched| G[原子写入结果与续接凭据]
  G --> H[现有 Session 接纳与队列]
```

- **触发：**注册和持久化轮询时间。解释器不负责调度。外部状态只描述观察时刻，不能保证 Agent 真正运行时仍然就绪。
- **所有者：**每次求值通过 Effect scope 持有全部操作。
- **取消：**超时、过期、取消和 Host 释放会中断求值，终止 HTTP（含响应体读取）和命令的进程组。程序必须等待每个操作。取消无法撤销远端已收到的请求或脚本已产生的写入。
- **移交：**结果、证据和续接身份原子写入。两个操作都不提供可信 CI、HEAD 或额度证据；混合程序中 `ctx.read` 的证据仍具有权威。通用结果只是在正常接纳规则下请求原 Session 的新输入。匹配是[最终结果](../bug-fix/2026-10-30-automation-match-is-final.md)，接纳时不会再次运行条件。
- **恢复：**条件可以执行多次，包括中断或 Host 重启之后。脚本必须用于观察或可安全重复，不能把部署、支付、commit 或破坏性操作放进检查；工具副作用没有 exactly-once 保证。连续五次求值错误使 wait 失败，成功的检查重置计数。违反固定 `ctx` 形状的输入，以及没有任何观察的检查所返回的结果，在第一次检查时就使 wait 失败。

执行限制由 Host 管理，不进入公开的 `ctx.fetch`/`ctx.exec` API：单次求值 30 秒，read/fetch/exec 共用 32 次调用和四个并发调用，响应体 64 KiB，命令输出 128 KiB。超限使检查失败，不会静默截断。操作共用本轮期限，没有由调用者选择的子预算。超出单次检查时长的工作使用独立的[托管运行](../feature/2026-11-16-managed-long-runs.md)，而不是调大隐藏的保护限制。

命令退出后，Host 先终止其进程组（两秒宽限、两秒 kill 等待），再返回结果，因此正常退出不会在该组内遗留后台任务。

exec 在 spawn 前不写接纳记录。原设计要求写入该记录，以便 Host 重启后先对账不确定的进程再重试；这种对账及其 `exec_recovery_unconfirmed` 失败没有实现。Host 崩溃可能遗留运行中的进程，重启后检查也可能再次执行。

## 诊断与 Agent 指引

`show` 保留最近错误、检查次数、下次检查时间和续接状态，不按 wait 记录能力摘要、操作类型、HTTP 状态或退出码、字节数。Agent 应选择少量安全结果作为 payload，因为 resumeText 和 payload 会进入 Session 历史。

随产品提供的 Automation skill 承载调用指引。没有 dry-run 工具、guest 持久化状态或业务条件名称。

## 验证

`apps/cli/src/automations/automations.test.ts` 覆盖解释器桥接、fetch 中断、非法 exec 输入和中断检查的重启恢复。`apps/cli/src/automations/context/exec.test.ts` 运行真实命令，覆盖参数原样传递、非零退出码、符号链接 `cwd` 逃逸、后代进程释放、输出超限和过滤后的环境。没有验证真实部署接口或跨平台崩溃清理。
