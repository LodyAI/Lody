# 密码学接线前的宿主身份生命周期

Status: proposed
Translation: current
PR: https://github.com/LodyAI/Lody/pull/1403

[English](2026-10-10-host-identity-keys.md)

## 摘要

系统凭据存储不能证明设备授权或硬件执行。本次提出只允许新增的宿主身份创建、公钥核对和保守
错误结果。真实隔离的 macOS 实验通过接口验证 Security 保存和 CryptoKit 软件运算。
产品适配与协议操作尚未接线，不能据此宣称全平台完成。

## 决定

复用 platform 与 Effect 4.0.2 的独立子路径。可信宿主固定个人或机器用途。创建结果不明时只
读取公钥核对，不授予设备权限。不提供私钥导出、任意签名、删除或裸文件降级；失败保留已有
材料。参见[契约草案](../../../../specs/host-identity-keys.zh.md)与
[契约和复跑说明](../../../../packages/platform/README.md)。

```text
可信宿主 -> 固定用途的存储
  create -> 仅新增 -> 重新读取 -> 核对两份公钥
  inspect -> 已有公钥（核对结果不明的写入）
  read(expected) -> 已有公钥 -> 拒绝不匹配
失败 / 关闭 / 清缓存 -> 不删除
```

考虑过直接接 safeStorage/keyring，但协议、签名/ACL 和无人值守行为需要先验证，因此 Swift
只是测试实现，没有产品打包。Apple 对 Curve25519 建议通用密码项保存，不能为 Secure Enclave
的 P-256 改掉 Ed25519/X25519。按 [2026-12-03 提案](../../implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)，
设备密钥将是 X-Wing 加密密钥、ECDSA-P384 设备签名密钥、ML-DSA-65 + ECDSA-P384 控制密钥和
Ed25519 传输密钥，而不是这一对密钥。清零缓冲区只是尽力而为，不证明所有私密副本已消失。

## 证据和限制

基线 `249661be340af5a20b8d0b7334d2e923fe5b5a99`；pnpm 10.20.0；Effect 4.0.2。
macOS 27.0.1 arm64 / Swift 6.4 的真实隔离生命周期通过：身份分离、新进程读回、拒绝重复创建、
锁定读取、损坏保留、另一身份不受影响，以及精确删除和缺失验证。
只使用随机 UUID 的合成密钥，默认钥匙串和搜索列表未变。

初次沙箱 setup 返回 -50，清理核验失败；宿主复查返回 -25294（无此钥匙串），目录检查也确认
未创建，宿主重跑通过。早期仓库检查因子模块仍在初始化而缺源码；一个不参与根工作区的运行时
克隆失败，随后单独完成了根工作区所需子模块的检出。

协议签名/密钥包解密、Scope 持钥句柄与取消、系统锁屏、用户手点拒绝、签名桌面/CLI 安装包、
升级、重启和无人值守策略仍未验收。Windows/Linux、Web/iOS/Android 需要独立适配和真机。
正文与缓存的本机加密不在本次范围。

最终定向验证：platform 类型检查和 26 项测试通过（其中新增生命周期 12 项），真实 macOS 套件
另行通过。`pnpm check:quick`、`pnpm format` 和 `pnpm format:check` 通过。`pnpm check`
通过类型检查/lint 后，在未改动的 CLI Git 传输测试停止：CLI 3707 项通过，1 项因
`context_unreadable` 失败。只在测试子进程移除会话 Git 代理环境后，同一文件 6 项全过，
证明环境干扰；不等于全仓绿灯，检查链后续测试未完成。
