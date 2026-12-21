# Rust daemon 通过现有安装器安装，仅限 nightly

Status: implemented
Translation: current

[English](2026-12-21-rust-daemon-installer.md)

## 摘要

内部测试者以前没法把 Rust `lody` daemon 装到远程机器上（包括配对到加密工作区的机器），只能自己编译。
现在 `install.sh --runtime rust` 会从独立的、仅 nightly 的发布流安装单文件二进制并启动它，
`lody pair --offer <token> --start` 则一条命令完成配对并启动 daemon。有两个选择带着风险：
`--start` 会在工作区密钥到达之前就启动 daemon；构建时内嵌云端地址，因为独立安装没有部署环境。
Windows 安装器、开机自启和任何 PATH 修改都不在这条发布流里。

## 决定

- **安装器。** `--runtime node|rust` 扩展现有的一行安装器，默认行为不变。Rust 读取
  `/api/install/daemon/<channel>/<platform>?runtime=rust`（发行名 `lody-rs-daemon`，文件 `lody.gz`），
  用同样的 SHA-256 与大小校验验证压缩包和内容，先对暂存文件运行 `lody --version`，再原子移动到
  `${LODY_DATA_DIR:-$HOME/.lody}/rust/bin/lody`。它不碰 PATH、shell 配置、服务或 Node daemon 的任何文件，
  所以拒绝 `--uninstall`、`--replace` 和 `--no-modify-path`。没有任何自启动，重启后需要运行
  `<binary> daemon start`。重新运行安装器时，新二进制校验通过后、替换旧文件之前，先用旧二进制执行 `daemon stop`：
  否则运行中的 daemon 仍用旧代码并占着存储租约，`daemon start` 发现它已在运行就什么也不做。没有 daemon
  在运行时 `daemon stop` 也成功；崩溃或断电只留下过期的 `run/daemon.json` 时同样成功：记录的进程已不存在，
  运行中的 daemon 持有的锁也都没被持有，于是删除该记录。进程仍存活、锁被持有或锁无法探测时保留记录；
  daemon 停不下来会使安装失败，并保持已安装的二进制不变。`--no-start` 不会停止任何进程。
- **`pair --start`。** 库路径会拒绝该参数，只有 `lody` 二进制处理它，并且先释放持有存储租约的一次性运行时，
  因为 daemon 需要这个租约。即使回执显示密钥尚未安装，它也会启动 daemon：已批准的机器记录已经存在，
  密钥由 daemon 周期性的加密工作区同步在桌面端投递时收到，停着的 daemon 永远不会就绪。如果配对成功但
  daemon 没启动，回执照常输出（JSON 中 `daemonStarted: false`），错误写到 stderr，退出码非零。
- **构建时内嵌云端配置。** 二进制在运行时根据 `LODY_PLATFORM` 与认证、服务地址选择本地或云端，所以
  `lody-env` 接受 `LODY_BUILD_PLATFORM`、`LODY_BUILD_AUTH_URL`、`LODY_BUILD_AUTH_SITE_URL`、
  `LODY_BUILD_SERVER_URL` 作为编译期默认值，只补环境里没设置的变量。普通构建和 Electron 构建不设置它们。
  `rust-daemon-release.mjs` 用与 SEA 构建相同的仓库变量设置它们。
- **发布流。** `rust-daemon-release.mjs build` 编译时拿不到任何签名凭据；`package` 在 macOS 上用
  从 `sea-signing.mjs` 共享出来的函数签名并公证，在 Linux 上检查 glibc 下限，并冻结严格的 manifest。
  `sea-publish.mjs --runtime rust` 复用同样的不可变上传和条件指针移动。`publish-daemon-rs.yml` 由 nightly
  流水线调用，没有任何任务等待它，所有任务都设置 `continue-on-error`，所以它不会拖住或搞坏发布。它没有手动触发：
  渠道指针只会前进，手敲错的版本号会让指针停在所有真实 nightly 之前。loro-dev 的 git token 只在拉取 Rust
  依赖的那一步写入 git 配置，之后的构建脚本读不到。
- **只改带凭据的命令。** 开发者模式开关只在安装命令带 `--auth` 或加密工作区 offer 时才改变它。Rust daemon
  不会交互式登录（不带凭据的 `daemon start` 运行时没有云端连接），所以承诺给出登录链接的首次引导命令，
  以及已有机器的重装命令，都保持使用标准 daemon。

## 备选方案

- **单独的安装脚本或渠道。** owner 选择扩展现有安装器。
- **密钥安装前拒绝 `--start`。** 否决：密钥只能通过运行中的 daemon 到达。
- **通过安装器环境传递云端地址。** 未采用：重启后还需要再给一次，而安装器并不知道这些地址。

## 后果

- manifest 的版本是 nightly 版本，二进制自报的仍是 Cargo 包版本。同一数据目录下已有 Rust daemon 运行时，
  `lody pair` 仍会因存储租约冲突失败。
- 已知局限：构建时内嵌的云端地址会在环境未设置对应变量时生效，包括同一台机器通过 `lody login --server`
  保存了自托管服务器的情况。这条发布流的测试者使用托管云，所以这种组合既不处理也没有验证。
- 验证局限：合入前没有运行真实的发布工作流、macOS 签名与公证、PowerShell 脚本，也没有对真实后端做过配对工作区的运行。
