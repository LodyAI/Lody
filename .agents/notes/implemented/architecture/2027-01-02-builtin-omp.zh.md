# Lody 随版本交付 Oh My Pi 适配器

Status: implemented
Translation: current

[English](2027-01-02-builtin-omp.md) · [Lody #5701](https://github.com/LodyAI/Lody/pull/5701) · [适配器固定版本](https://github.com/LodyAI/acp-extension-omp/tree/88e7557e0e42cb3b96b24e389b0c1125fbfcfa74)

## 摘要

Oh My Pi（OMP）通过 RPC 提供原生会话状态。Lody 的两种 CLI 发行包都内置固定修订的 ACP 适配器，执行机器提供 `omp` 可执行文件。适配器随 Lody 更新，用户自行管理 OMP 安装、凭据和模型。更换 OMP 版本后要通过实际会话确认兼容性。

## 决策

内置 Provider 通过 Node 启动适配器，由适配器独占 `omp --mode rpc` 子进程。直接运行 `omp acp` 会绕开适配器对回合身份、历史与引导确认的 Core 契约实现。单独下载适配器还需要独立的公开制品和发布校验流程。通过 Git 子模块固定源码可让代码与启动契约一起随 Lody 发布。

用户主动添加 Provider 后，执行机器在启动环境中检查可执行文件，再创建实际会话进行探测。没有安装 OMP 时，适配器也能响应 `initialize`，仅凭握手无法判断是否可用。缓存键标识适配器版本，用户更新 OMP 后可刷新能力。

## 历史兼容性

守护进程保留[工作区的 Zod 升级](2026-11-21-daemon-memory-footprint.zh.md)，OMP 适配器使用自身声明的 4.3.6。4.6.7 将 `z.unknown()` 字段视作必填，因而拒绝没有 `message` 的原生会话记录，包括非消息事件。使用这个覆盖版本时，首轮标题生成与从活跃源会话分叉均失败。恢复共享版本前，适配器需能解析这些记录，两种打包路径也需通过真实历史探测。

## 验证

[CLI 打包检查](../../../../apps/cli/scripts/check-published-bundle-imports.js)校验适配器的 Zod 版本和空 PATH 下的身份。[启动测试](../../../../apps/cli/src/agent/acp-runner.test.ts)覆盖 OMP 缺失和安装后重试。[适配器探针](https://github.com/LodyAI/acp-extension-omp/blob/88e7557e0e42cb3b96b24e389b0c1125fbfcfa74/TESTING.md)验证 CLI 发布包和解压后的 Rust 内嵌资源能否处理会话与历史。实测范围限于 macOS arm64 上的 OMP 19.9.0 至 19.9.2，其他平台、外部模型服务和后续 OMP 版本尚未验证。
