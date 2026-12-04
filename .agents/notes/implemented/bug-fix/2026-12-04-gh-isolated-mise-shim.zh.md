# 隔离的 `gh` 调用不经过版本管理器 shim

Status: implemented
Translation: current
PR: https://github.com/LodyAI/Lody/pull/3799

[English](2026-12-04-gh-isolated-mise-shim.md)

## 摘要

生成的 `gh` 包装脚本在 help、personal 和 App 调用中，把 `XDG_DATA_HOME`、
`XDG_STATE_HOME` 和 `XDG_CACHE_HOME` 指向一个临时目录。PATH 上的 `gh` 是 mise
shim 时，mise 读取同样的变量，把 `gh` 自动安装进这个临时目录，并通过继承来的
`MISE_SHIMS_DIR` 删除用户真实 shim 目录里的其他所有 shim。现在隔离调用会在用户
原始环境下运行 `mise which gh` 给出的二进制；解析失败就直接报错，不运行 shim。
XDG 隔离本身保持不变。

## 决定

- 解析到的 `gh` 经 realpath 后文件名为 `mise` 时，包装脚本每次调用最多运行一次
  `mise which gh`，使用未修改的环境和 cwd，项目固定的版本因此仍然生效。help、
  personal 和 App 调用在隔离环境下运行这个绝对路径。
- mise 没有给出可执行文件时，调用以 `gh_shim_unresolved` 失败，绝不退回到在隔离
  环境下运行 shim。
- 本机凭据调用继续使用 shim 和用户环境，mise 的 `[env]` 在不需要隔离的地方照常生效。

## 备选方案

- **只隔离 `GH_CONFIG_DIR`。** 不采用：空的数据目录还让 `gh` 在注入托管 token 时
  不加载 `$XDG_DATA_HOME/gh/extensions` 下的本地扩展。这是纵深防御：扩展命令本来
  就拿不到托管凭据。
- **固定 `MISE_DATA_DIR`、`MISE_CACHE_DIR`、`MISE_STATE_DIR` 和 `MISE_SHIMS_DIR`，
  并设置 `MISE_AUTO_INSTALL=0`。** 不采用：默认路径因平台而异（macOS 缓存在
  `~/Library/Caches`），而且 mise 仍会在隔离调用里应用它的 `[env]`。
- **事后运行 `mise reshim`。** 不采用：在被改写的环境里 reshim 正是删除 shim 的操作。
- **生成包装脚本时解析一次。** 不采用：版本取决于调用者的 cwd，并会随 `mise use` 改变。

## 证据与限制

生成脚本的测试覆盖 personal 和 help 调用使用解析出的二进制、本机路径不变，以及
解析失败时不启动 shim。原始事故发生在 macOS、mise 2026.12.1 上，当时
`detectAndAssociatePR` 通过 personal 路径运行了 `gh pr list`。

aqua 同样从 `XDG_DATA_HOME` 推导根目录，本次未处理。asdf 和 Homebrew 不读取这些
变量。Windows 上的 mise shim 不会被文件名检查识别。
