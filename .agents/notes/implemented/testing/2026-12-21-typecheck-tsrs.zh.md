# 使用 tsrs --fast 做类型检查；components 仍由各个使用方各自检查

Status: implemented
Translation: current
Supersedes: [2026-11-23-ci-typecheck-tsgo.md](../../archived/testing/2026-11-23-ci-typecheck-tsgo.md)

[English](2026-12-21-typecheck-tsrs.md) | 中文

## 摘要

所有 Lody 自有的类型检查脚本现在都从根目录的 `tsrs@7.1.0` 开发依赖运行 `tsrs --noEmit --fast`，取代 `@typescript/native-preview`（tsgo `7.0.0-dev.20251217.1`）。tsrs 移植的是 TypeScript 7.1.2，它的 fast 预设会按机器调整 checker 数量并启用额外缓存。在 14 核 macOS arm64 主机上，并发 2 的整个工作区类型检查从 27.7 秒降到 7.0 秒，最大进程内存从 7.4 GB 降到 2.2 GB；仅 `packages/components` 就从 6.2 秒降到 0.9 秒。工作区并发保持 2，因为并发 4 实测没有更快。TypeScript 7.1 的 DOM 库把 `Crypto.getRandomValues` 收窄到 `ArrayBufferView<ArrayBuffer>`，因此 e2ee-client 测试里的方法覆盖改用这个约束。

## 证据

本地测量，2026-12-21，14 核 Apple Silicon（arm64），36 GB，macOS，Node 26.13.1，每行一次运行。峰值内存取 `/usr/bin/time -l` 报告的最大单个子进程，不是进程总和。

| 程序 | 检查器 | 墙钟 | 峰值内存 |
| --- | --- | --- | --- |
| 整个工作区，并发 2 | tsgo `7.0.0-dev.20251217.1` | 27.68 秒 | 7.37 GB |
| 整个工作区，并发 2 | tsrs 7.1.0 `--fast` | 6.99 秒 | 2.19 GB |
| `packages/components` | tsgo `7.0.0-dev.20251217.1` | 6.24 秒 | 7.00 GB |
| `packages/components` | tsrs 7.1.0，默认 | 1.28 秒 | 1.50 GB |
| `packages/components` | tsrs 7.1.0 `--fast` | 0.86 秒 | 2.17 GB |

工作区一行运行的是
`pnpm -r --no-sort --filter "!{**/acp-extension-*}" --workspace-concurrency=2 run typecheck`，
不含 `prepare:acp-adapters`；包含 adapter 准备的完整 `pnpm typecheck` 用时 7.8 秒。components 一行两次都运行该包的类型检查。并发 4 跑同一批工作区包用时 6.91 秒，并发 2 为 6.99 秒，所以设置保持 2。

除去内置库文件的路径差异，e2e 程序在 tsrs 和 tsgo 下列出的文件同为 264 个。

TypeScript 7.1 的 `lib.dom.d.ts` 把 `getRandomValues` 的类型约束写成
`ArrayBufferView<ArrayBuffer>`，而不是 `ArrayBufferView`。e2ee-client 的浏览器测试覆盖以及 `packages/shared/src/today-rich-node.ts` 里 `createTodayAssetId` 的随机回调，只有使用更窄的泛型约束才能通过编译。

pnpm 的七天 `minimumReleaseAge`（10080 分钟）拒绝了 2026-12-18 发布的 tsrs 7.1.0。`pnpm-workspace.yaml` 已在 `minimumReleaseAgeExclude` 中列出 `tsrs@7.1.0` 及其八个平台包；2026-12-25 窗口结束后可以删除这些例外。

## 决定

所有 Lody 自有的类型检查脚本都运行 `tsrs --noEmit --fast`，和其他工作区工具一样从根目录的 `tsrs` 开发依赖解析；多 tsconfig 并行 helper 是 `scripts/run-tsrs-parallel.mjs`。ACP adapter 子模块保留各自的 `tsc` 构建：它们要产出构建产物，并且独立维护。根目录 `typecheck` 脚本、`.github/scripts/run-ci-typecheck.mjs` 和 `scripts/run-local-check.mjs` 保持 `--workspace-concurrency=2`。

## 被否决的方案

- **继续使用 tsgo，或升级到最新的 `@typescript/native-preview`。** tsgo 没有 fast 预设，并且是 7.0 的开发版本；tsrs 7.1.0 对应 TypeScript 7.1.2，在这个工作区实测耗时和内存都只有前者的一小部分。运行更新的 tsgo 只是为了区分 TypeScript 7.1 库行为与 tsrs 自身行为。
- **使用方检查 components 的类型声明而不是它的源码。** 为 components 生成声明需要 20 秒，并报告 13 个错误：stories、`src/ui/drawer.tsx` 以及 components 引用的 electron 主进程模块中存在无法命名的推断类型。把 mobile 原型程序指向这些声明后，CPU 从 68 秒降到 37 秒，但出现 207 个错误，来源是生成失败导致类型退化，以及仍然解析到源码的模块。在 4 vCPU runner 上大约只省 15 秒墙钟时间。代价是引入构建顺序（使用方要等声明生成完）并丢失覆盖：mobile 对 `@/components/settings/account-setting` 的覆盖，以及各使用方更严格的选项（`noUnusedLocals`、lib 和 JSX 设置），之所以能在 components 的调用处得到检查，正是因为使用方检查了这些源码。只有当 components 不再引用 electron 主进程模块、并且使用方不再覆盖 components 模块时，才值得重新评估。
- **把工作区并发提高到 4。** 同一主机上实测不比并发 2 更快，却会同时运行更多 checker 进程。

## 验证

- 根目录 `pnpm typecheck` 覆盖除 ACP adapter 子模块外的所有工作区包；在 `@loro-dev/ignore` 中注入的类型错误由 `tsrs --noEmit --fast` 报告。
- `e2e/tsconfig.json` 用 tsrs 检查，除去内置库路径后与 tsgo 列出的文件同为 264 个。
- `@lody/e2ee-client` 在 tsrs 7.1.0 和 tsgo `7.0.0-dev.20260707.2` 下都接受收窄后的覆盖；已退役的 tsgo `7.0.0-dev.20251217.1` 拒绝它，因为该版本仍内置较早的 DOM 库。
- 未验证：4 vCPU CI runner 上的墙钟时间和内存，以及完整测试套件。