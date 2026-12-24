# Roost 写入者改为公开 ID，不再是签名密钥

Status: implemented
Type: architecture
Translation: current

[English](2026-12-22-roost-unsigned-writer-ids.md)

## 摘要

Roost 线上格式 v1 会给每条封存的 Turn 签名，并把流名算进封存哈希。因此历史无法换到另一个工作区 ID
下，每个宿主还要保管一份私有 seed，而 Lody 并没有任何逻辑依赖这个签名。现在 Lody 能读 v1 和 v2，只写
v2：封存只带不含流名的内容哈希，没有签名；写入者是一个公开的 32 字节 ID。已有宿主保留存储的 seed，只用来
推导出同一个 ID。旧版读不了 v2 的 Turn，所以要等读取端普遍升级后，才能把 Roost 设为默认。

## 决定

- **写入者 ID 就是 v1 从已存 seed 推导出的公钥。** 改动前写入的 Turn、回执和 `state:` 段仍属于同一个
  写入者，没写完的 v1 Turn 也能继续写并封存。
- **seed 的存放位置和格式都不变。** Node 身份数据库、桌面 seed 文件、浏览器存储和移动端 seed 文件保持原样，
  Node 与 Rust daemon 可以共用数据，旧版也仍能打开自己的身份。
- **绝不能把 seed 当作写入者 ID 传入。** 每一帧都会公开写入者 ID，而两者都是 32 字节。因此 TypeScript 接口
  接收 `{ ownerId }`，身份加载函数只返回推导后的 ID；Rust 字段命名为 `owner_b64`。
- **下载进度跟随线上格式记录版本。** 使用旧 SDK 的 TypeScript 宿主会丢弃 v2 帧，游标却继续前进。
  `ROOST_STREAM_PROGRESS_VERSION` 让升级后的宿主忽略这份进度，把每个流重新下载一次。
  [恢复过程](../../../../packages/shared/src/roost-download-state.ts)从头向后读：如果从末尾接入，被跳过的轮次会
  缺在已缓存的历史中间。进度逐页保存，崩溃后可以接着下载。旧游标能证明流存在过时，404 仍是错误。
  Rust daemon 在明文工作区使用自己的游标，改为
  [更换它的键](../../../../apps/cli-rs/crates/backend/src/roost_transport.rs)。

## 备选方案

- **迁移时重新签名。** Turn 哈希会变，引用它们的回执、编辑和分支都要重建。
- **只去掉流名，保留签名。** 任何写入者都会被接受（`allowedOwners: 'any'`），密钥也没有与成员或设备绑定，
  签名只能说明用过某把密钥。加密工作区已经用设备密钥为每次上传和每个执行意图签名。
- **用随机 ID 取代 seed。** 没写完的 Turn 会失去写入者，旧版也无法再打开这些数据。

## 影响

- 能写入某个流的参与者，可以用别人的写入者 ID 写入。安全边界仍是流的授权，以及加密工作区的设备签名。
- v1 封存的 Turn 哈希里含流名，不能换工作区 ID；v2 封存的可以。
- 使用旧 SDK 的客户端在升级前，看到的 v2 对话是不完整的。
- 两个副本不能共用同一个写入者 ID。身份跟着安装走，不随工作区目录复制。
- 首次上传前被改写到另一个本地代次的历史，现在会以共享流名
  [同步](../../../../apps/cli/src/session/roost-streams-sync.ts)。以下三种情况仍会暂停，但本地照常可用：
  更早的代次可能已到达远端（即使没有收到确认）；它含有 v1 封存，而 v1 封存绑定本地流名；
  远端含有 v1 消息，其封存无法在本地验证。

## 验证

- [身份测试](../../../../apps/cli/tests/roost-history-local-owner.test.ts)与
  [桌面写入者测试](../../../../packages/shared/tests/native-roost-session.test.ts)：加载结果是推导出的公钥，
  绝不是存储的 seed。
- [daemon 同步](../../../../apps/cli/src/session/roost-streams-sync.test.ts)、
  [远端读取](../../../../apps/cli/src/session/roost-remote-read-sync.test.ts)、
  [网页副本](../../../../packages/components/tests/roost-history-replica.test.ts)和
  [Rust daemon](../../../../apps/cli-rs/crates/backend/tests/assumptions/roost_transport/wire_v2_upgrade.rs)
  会重新下载被跳过的历史。
- [Rust daemon 测试](../../../../apps/cli-rs/crates/engine/tests/support/roost_tests.rs)：机器的写入者 ID 等于
  独立算出的 v1 公钥。

这些测试重建了旧版会留下的进度。另外在 Linux 上用已发布的旧包手动验证过：`roost-node` 0.4.0 写的数据
能读取、写完，并能再用 0.4.0 打开；新引擎能接管 `0.2.0-next.11` 的数据和正在运行的进程。未在已部署的
Streams 服务器和移动真机上验证。
