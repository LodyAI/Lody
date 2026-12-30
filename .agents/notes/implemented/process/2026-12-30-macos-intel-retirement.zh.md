# 停止支持 macOS Intel

Status: implemented
Translation: current

[English](2026-12-30-macos-intel-retirement.md) | 中文

## 摘要

Lody 不再为 Intel Mac 构建或发布任何产物：桌面安装包、Node daemon 和 Rust daemon 都只提供 Apple 芯片版本。发布流程不再写入 Intel 更新对象，但保留已发布的对象，因此已安装的 Intel 客户端会停在最后一个版本，也不会收到 arm64 版本。主要的局限是：这些客户端不会看到“更新已终止”的说明。

## 决定

- 正式版、next、Nightly 和手动发布都没有 `darwin-x64` 目标。`package-electron.mjs` 拒绝 Intel 和 universal 的 macOS 目标，手动命令也无法构建。
- `x64/appcast.xml`、`channels/darwin-x64/*.json` 和带版本号的 Intel 文件保持发布且不再变化。`packages/shared/src/daemon-release.ts` 的 daemon 发布 schema 仍接受 `darwin-x64`，因为已有 manifest 必须可读。
- `nightly-publication.mjs` 在恢复时仍接受事务 journal 中的 `x64/appcast.xml`。否则，旧发布器中断的一次运行会挡住之后所有 Nightly。新事务不再包含这个键。
- `install.sh` 在下载前拒绝 Intel Mac，但仍允许 `--uninstall`。Apple 芯片上的 Rosetta shell 会报告 `x86_64`，所以安装脚本检查 `sysctl.proc_translated`，并在这种情况下安装 arm64。
- 设置页根据旧 daemon 本来就会在 `machine/acp-binary-status` 中返回的 `platformArch` 识别 Intel daemon，不再向它提供更新。已安装的 Intel daemon 收不到新代码，只能使用它们已有的信号。
- 下载页仍能解析列有 Intel DMG 的 Nightly manifest，但不再给出链接。

## 备选方案

- **删除 Intel 更新源，或让它指向 arm64。** 删除会让 Intel 客户端每次检查更新都报错；指向 arm64 则会提供无法在该机器上运行的软件。
- **再发布一个宣布终止支持的 Intel 版本。** 这是在应用内通知已安装桌面客户端的唯一办法。owner 已决定不做。
- **对所有架构未知的 Mac 隐藏更新，或在机器元数据中增加架构字段。** 前者会挡住仍在使用旧 daemon 的 Apple 芯片用户；后者永远到不了真正需要它的 Intel daemon。
- **同时从 schema 中删除 `darwin-x64`。** 这会让已发布的 manifest 无法读取，却不会减少任何构建。

## 影响

- 旧的 electron-updater 更新源（`latest-mac.yml`、`nightly-mac.yml`）只列出 arm64。electron-updater 在 Intel Mac 上会过滤掉 arm64 文件，因此该后备路径会报告找不到更新文件，不会安装任何东西。
- 旧版网页或桌面客户端仍可能向 Intel 机器提供 daemon 更新。由于缺少对应版本的 manifest，请求会在替换正在运行的 daemon 之前失败。
- Mac 回答平台查询之前不显示更新，因此连接不上的 Mac 不会显示更新。
- 必须先部署带有新 manifest 解析器的网站，再发布第一个不含 Intel DMG 的 Nightly；旧解析器会拒绝这样的 manifest。
- `lody` npm 包是 JavaScript，第三方托管运行时各有自己的平台列表；两者都不是 Lody 的 Intel 构建，不在本决定范围内。

## 验证

`apps/electron/nightly-release.test.mjs` 固定了冻结的更新源、journal 恢复和目标矩阵；`apps/cli/install.test.mjs` 固定了 Intel 拒绝、卸载和 Rosetta 的情况；`site-docs/lib/nightly-downloads.test.ts` 固定了 manifest 解析器；`packages/components/tests/use-intel-mac-machines.test.tsx` 和 `machine-batch-update-dialog.test.tsx` 固定了不提供更新的行为。尚未用这套矩阵运行过发布，也没有在真实 Intel Mac 上测试。
