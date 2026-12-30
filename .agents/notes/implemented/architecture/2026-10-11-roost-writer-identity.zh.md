# 不依赖系统凭据存储的 Roost 写入身份

Status: implemented
Type: architecture
Translation: current
PR: [#1477](https://github.com/LodyAI/Lody/pull/1477)

[English](2026-10-11-roost-writer-identity.md)

## 摘要

原来的 Roost seed 获取路径让共享机器的会话创建依赖系统凭据存储。现在 Node 执行副本在应用数据中
保存稳定的签名身份，采用 Loro 现有的本地数据安全边界，沿用已有账号、Workspace 和机器授权。
签名密钥与人类归属、访问权限分开。旧 Nightly 钥匙串不迁移。独立同步历史的浏览器副本是后来加入的；
单个写入者的登记与撤销没有实现。

> 部分内容已被取代：自 [Roost 写入者不再签名](../../implemented/architecture/2026-12-22-roost-unsigned-writer-ids.zh.md)
> 起，存储的 seed 不再用于签名，只用来推导公开的写入者 ID。下文的存储规则仍然有效；关于签名的描述针对线上格式 v1。

## 已实现的执行副本存储

[身份服务](../../../../apps/cli/src/session/roost-writer-identity.ts)在
`<历史路径>.identity.sqlite3` 保存带版本的 seed/公钥对。SQLite immediate 事务让跨进程首次创建串行化；
`synchronous=FULL`、提交后的重新读取和公钥派生校验，确认交给 native Worker 的身份。
POSIX 文件在写入材料前设为 `0600`，Windows 依赖应用目录的账号 ACL。
这是正常存储路径，不探测钥匙串，也不读取 `LODY_ROOST_SEED_HEX`。

单独的数据库让私有身份元数据不进入 SDK 历史记录、复制或导出。两个数据库组成一个持久副本，
应在停止写入者后一起备份。记录缺失、版本错误、seed 损坏或密钥冲突时明确失败，不生成替代身份。
已有历史数据库没有配套身份时，在启动历史 Worker 前明确拒绝。正文和钥匙串条目保留，
不导入、不删除、不重新签名、不伪造完成，也不重放执行。
新的、未使用的 `LODY_ROOST_DB_PATH` 可用于 Nightly 测试；旧会话不会被接管。

Agent 输出以及经 RPC 交给所属机器的输入都经过执行副本。历史保留每条输入的 `userId` 和 `author`，
副本签名的 owner 不会变成人类发起者。客户端不复制机器的 seed，也不打开客户端本机的 Node 身份存储；
浏览器副本使用自己的设备身份签名。独立可写的本地机器有自己的身份。
已有访问检查继续负责授权，密钥不增加权限授予。OSS 继续使用自己的应用数据根目录，
不登记云端身份，也不发起认证的产品云请求。

这个有限持久化单元是原生 Effect 服务，通过 `acquireUseRelease` 拥有 SQLite 句柄。
唯一 Promise facade 是 `loadRoostOwnerLegacy`，在 owner pool 从 daemon runtime 接收服务后删除。
SQLite 锁等待最多五秒；事务和句柄关闭同步完成，没有脱离 owner 的后台工作。
更大的 Worker pool 和会话生命周期尚未迁移。

## 与 Loro 的安全边界比较

Loro 的 [PeerID](https://www.loro.dev/docs/concepts/peerid_management) 标识操作，不是秘密签名身份；
加载已有文档可以使用新的 PeerID。当前 CLI 的 [SQLite 组装](../../../../apps/cli/src/lib/loro/sqlite-repo-store.ts)
和共享界面的 [IndexedDB 组装](../../../../packages/components/src/providers/create-workspace-runtime.ts)
保存 CRDT 字节，没有通过系统凭据存储加密正文的层。本地保护依赖操作系统账户和浏览器 origin 边界。
远端访问使用已有 [Streams 授权回调](../../../../apps/cli/src/lib/loro/streams-transport.ts)；
可选的 transport 载荷保护不能证明本地数据库已加密。

已有历史 RPC envelope 通过 [Code Collab 的初始派生](../../../../packages/shared/src/code-collab.ts)
从会话 ID 派生内容密钥，与 Roost 签名 seed 分开。这不构成基于秘密设备密钥的 E2EE，
远端访问仍由已有授权边界控制。

Roost 明确采用这个本地数据边界。能够读取其私有应用数据的人可以取得 seed，伪造该底层写入者的封存签名；
seed 本身不授予 Workspace 访问权。Loro 操作 ID 不提供这项作者签名证明，其本地历史同样依赖宿主边界。
与强制钥匙串隔离的比较，不能理解成 Loro 已有这种隔离。签名不加密正文；工作区 E2EE 密钥及分发是单独的职责，
加密工作区在加密实例目录下保留独立的 Roost 作者密钥。

桌面[登录凭据](../../../../apps/electron/src/main/auth.ts)保留 safeStorage 保护。
正常退出登录和 renderer 缓存清理不删除 Node 身份。尚未接入的
[host-key 合同](../../../../specs/host-identity-keys.zh.md)不变：本模块只负责 Roost 签名元数据，
不实现个人管理密钥，也没有通过明文 fallback 接通该 API。
Roost 边界已记录在[历史 Spec](../../../../specs/session-history-writes.zh.md)和
[会话合同](../../../../apps/cli/src/session/README.md#roost-writer-identity)中。

## 独立副本

本改动交付时，未缓存的历史读取和新写入都需要所属机器。此后历史复制已与执行分开：

- Daemon 通过工作区 Streams 同步其副本（`roost-streams-sync.ts`），并通过部分副本读取其他机器所有的会话
  （`roost-remote-read-sync.ts`）。
- 远程浏览器在同一 stream 上使用 `RoostHistoryReplica`，并有自己的签名身份。新的授权设备无需执行机器即可
  读取已确认历史；直接写入先提交到 IndexedDB 再上传。
- 成员和设备之间不分享签名私钥。执行仍需要目标机器在线，只有已确认的数据才能从远端恢复。

没有实现的部分：

- 没有写入者登记或按写入者撤销。原生客户端接受任意 owner 公钥（`any-owner-v1`），因此有效签名只证明某条 Turn
  由哪个密钥写入，不证明该密钥已获授权；访问控制依赖 Streams 授权。
- 没有写入者恢复。浏览器站点数据丢失会同时丢失设备身份和未同步工作。分支 epoch 和 generation 激活仍要求
  执行写入者，本地 event cursor CAS 也不是分布式仲裁。
- 没有旧 Nightly 钥匙串迁移。

## 备选与依据

强制钥匙串会让无桌面宿主依赖额外系统服务；钥匙串失败后写文件保留两套生命周期。
Workspace 共用私钥会增加归属与撤销的复杂度。
把 seed 放进 SDK 历史数据库有随原始历史备份、导出一起泄露的风险，
配套的私有数据库提供明确的归属边界。SQLite 原子初始化也避免半写的密钥文件和相互竞争的首次发布。

已有 [local-owner 套件](../../../../apps/cli/tests/roost-history-local-owner.test.ts)
覆盖三个独立 Worker 竞争首次创建、副本隔离、重开封存/分支历史、人类归属、私有文件权限、
损坏/删除/冲突/不可用的身份状态，以及诊断排除 seed。
[生产 backend 套件](../../../../apps/cli/tests/roost-session-backend-contract.test.ts)使用默认自动身份路径，
其中 RPC fixture 验证成员 A 的两台设备和成员 B 的另一台设备共享读写，以及访问 gate 拒绝后的失败。
这些套件证明公开 adapter，不等于验证托管授权实现。

Node 行为在 macOS 上完成测试，包括模拟的系统凭据存储不可用环境；没有测试 Linux、Windows 主机或
托管多设备场景。参见[原生接入边界](2026-10-09-roost-native-runtime.zh.md)、
[消息发起者](../../../../specs/message-author-identity.zh.md)和
[通信职责](../../../../specs/communication-architecture.zh.md)。
