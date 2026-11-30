# 分开 Loro 的实时堆和线性内存上限，并据此回收或重启

Status: implemented
Translation: current

[English](2026-11-30-loro-wasm-budget-recovery.md)

## 摘要

升级到 loro-crdt 1.19.1 之后，daemon 给实时堆和 WebAssembly 线性内存设了同一个 512 MiB 上限。线性内存永不收缩，一次尖峰或碎片就把它推到 613 MiB，此后 Loro 一直以 `MemoryLimitExceeded:kind=global_budget` 拒绝操作。Lody 没有任何反应，daemon 坏了好几个小时（[#3570](https://github.com/LodyAI/Lody/issues/3570)）。现在线性内存有单独的 2 GiB 上限。任一指标出现压力、以及每次全局预算拒绝，都会立刻卸载空闲文档并回收。线性内存超过 2 GiB，或者回收后实时堆仍超过 512 MiB 时，daemon 在有限时间内排空 turn 后重启。Loro 自身的内存保留没有变化，所以单个非常大的工作集仍可能导致重启。

## 决定

`packages/shared/src/loro-wasm-budget.ts` 导出 `LORO_WASM_MAX_HEAP_BYTES`（512 MiB）和 `LORO_WASM_MAX_LINEAR_BYTES`（2 GiB）。软水位保持 200 和 160 MiB。每个调用方都只拿各指标和它自己的常量比较。渲染进程的 eager-sync worker 使用同一预算。

`readLoroWasmMemoryStats`（`apps/cli/src/lib/loro/wasm-runtime-health.ts`）读取 `globalMemoryStats()`。它取代了 daemon 对 `WebAssembly.Memory` 的读取，以及只在生产 bundle 里使用的 `loro-crdt/bundler/loro_wasm_bg.wasm` 导入和 `__LODY_BUNDLED_LORO_WASM__` 标志，因为 Loro 的这个导出在所有入口都可用。`[wasm-heap]` 日志同时记录两个指标，每个指标按自己的上限在每个阈值警告一次。

`lib/loro/wasm-memory-recovery.ts` 每个进程只有一个恢复实例，因为一个进程的所有工作区共用一个 Loro 实例。每个 `MachineRuntime` 注册自己的 `SessionGCManager.evictIdleForWasmPressure`。一次恢复先运行所有 evictor，再调用 `reclaimGlobalMemory(160 MiB)`。由拒绝触发的恢复，或回收后实时堆仍超过 512 MiB 的恢复，还会调用 `tryReclaimGlobalToBudget`。当实时堆达到 512 MiB 的 75%，或线性内存达到 2 GiB 的 75% 时，空闲清扫会转为一次恢复。打开文档（`getOrCreateSessionDoc`）、ACP 历史刷写和未处理的 rejection 通过 `reportIfLoroMemoryLimit` 报告全局预算错误。一次恢复最多等待 evictor 60 秒，所以卡住的清理不会阻塞重启判断。恢复同一时间只运行一次，一次恢复结束后 5 秒内的报告不会再启动新的恢复，所以一连串被拒绝的写入只付出一次恢复的代价。

每个进程只请求一次重启，触发条件有三个：恢复发现线性内存已越过上限、每 10 分钟一次的堆采样发现同样情况、或 `tryReclaimGlobalToBudget` 仍然抛错。`commands/start.ts` 记录 `loro_wasm_memory_restart` 运行时问题，调用 `drainMachineTurnsForRestart`，然后像处理 trap 一样调用 `shutdownController.shutdown`，退出码为 1。排空会关闭进程级 turn 准入闸门（`session/machine-turn-admission.ts`），新 turn 保持待处理，交给下一个进程；`resumeMachineTurns` 不能重新打开它。线性内存越过上限时最多等 5 分钟，因为能放进已保留页面的操作仍会成功；实时堆超限时最多等 30 秒，因为此时每次写入都会被拒绝。之后 shutdown 会停止仍在运行的工作。如果排空期间故障或信号已经开始关停，排空不会再次调用 shutdown，因为第二次调用会立即强制退出。

## 发现

- loro-crdt 1.19.1 抛出名为 `MemoryLimitExceededError` 的 `Error`，带 `code: 'MemoryLimitExceeded'` 和 `kind: 'GlobalBudget'`。它的消息包含 `MemoryLimitExceeded:kind=global_budget`，即使包装层只保留消息也能识别。拒绝发生在分配之前，所以文档仍然可用。`wasm-runtime-health.test.ts` 固定了这一点。
- `wasmLinearMemoryExceeded` 是 `globalMemoryStats()` 的字段，而不是单独的函数。它在实例的整个生命周期内保持为 true。
- 释放文档后，`allocatedHeapBytes` 并不总是按该文档的大小下降。在一次小预算的试验中，导入被拒绝后调用 `free()`，堆反而增大，`tryReclaimGlobalToBudget` 仍然抛错。因此恢复测试使用注入的 reclaimer，只有拒绝契约针对真实实例测试。

## 备选方案

- **只提高共用的 512 MiB 上限。** 否决：两个行为不同的指标仍共用一个常量，警告和 GC 压力仍会把永不收缩的线性内存和实时数据上限比较。
- **把 `MemoryLimitExceeded` 当作 trap 立即重启。** 否决：文档完好，一次清理通常就能恢复。立即重启还会中断本来能完成的 turn。
- **不排空直接重启。** 对线性内存越限的情况否决：能放进已保留页面的操作仍会成功，运行中的 turn 通常能在时限内完成。
- **继续读取 `WebAssembly.Memory`。** 否决：它只报告线性内存，看不出清理有没有效果。

## 验证

- `apps/cli/src/lib/loro/wasm-runtime-health.test.ts`：配置的预算、可恢复的全局预算拒绝及其分类、实时堆独立于线性内存收缩、分指标警告。
- `apps/cli/src/lib/loro/wasm-memory-recovery.test.ts`：回收前在所有工作区清理、evictor 之间的失败隔离、对卡住 evictor 的有界等待、实时堆仍超限时重启、线性内存越限时不清理直接重启、突发报告合并，以及 resume 无法重新打开的有界 turn 排空。
- `apps/cli/src/lib/session-gc-manager.test.ts`：任一指标都会触发 2 分钟的清理，处于压力下的清扫会交给进程级恢复。
- 未验证：真实的 2 GiB 线性内存越限，以及负载下完整的 daemon 排空和重启。
