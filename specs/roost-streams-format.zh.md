# Roost 会话历史 Streams 线缆与加密格式

Status: approved · [批准记录](../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.zh.md#后量子签名与带检查点账本白皮书-021)
Translation: current

[English](roost-streams-format.md)

Roost 会话历史将从专用桶里的按机器发布流迁入工作区统一流，由 Web 浏览器、手机 WebView、CLI 守护进程通过 `@loro-dev/streams-crdt/effect`（`makeDurableStream`）同步，并供日后的 Rust 原生引擎（`loro-repo-engine` / `loro-repo-crypto`）共同遵守。本规范定稿各端共享的流命名、明文批次编解码、单批大小上限以及 `LSCE v2` + `content-v0` 加密契约；本规范本身不启用第二段加密 Roost 同步，也尚未修订 `specs/native-engine-cloud-e2ee.md` 第 7 节。

格式冻结前，[白皮书 0.21](e2ee/whitepaper.zh.md#42-内容更新) 用内容帧 v1 取代 `content-v0`：签名者字段改为 32 字节 deviceId，Ed25519 签名改为 96 字节 ECDSA-P384 签名，所有内容域从 `/v0` 升到 `/v1`（[提案第 5 节](../.agents/notes/proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md#5-设备签名)）。下文的 `content-v0` 字节、Ed25519 签名、`/v0` 域、开销数字和固定测试向量描述的是当前实现。v1 字节在该提案[实施计划](../.agents/notes/proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md#实施计划)的第 1 阶段定稿，测试向量随之重新生成。

## 流标识与桶

- **桶**：Roost 会话历史复用现有工作区桶——普通工作区用 `lody`，加密工作区用 `lody-ec`，不使用专用 Roost 桶。
- **规范流 ID**：`{workspaceId}:sh:{sessionId}`，由 [`loro-streams-routing.ts`](../packages/shared/src/loro-streams-routing.ts) 中的 `getLoroSessionHistoryStreamId` / `parseLoroSessionHistoryStreamId` 构造与校验：
  - `workspaceId` 遵守 [Loro Streams UserSpace](../.agents/docs/loro-streams-user-space.md) 的 `space_id` 语法（`^[A-Za-z0-9-][A-Za-z0-9_-]{0,127}$`，禁止前导 `_`、`:`、`/`、空白、NUL 或 `..`）。
  - `sessionId` 为非空可见 ASCII（`0x21..0x7e`），禁止 `:`、`/` 或 `..`。
  - 完整 `streamId` 的 UTF-8 字节长度不超过 512 字节，同时满足 Durable Streams 路径限制与 `content-v0` 资源长度限制。

## 明文线缆格式与单批大小上限

- **逻辑追加分帧**：每次 Durable Streams 追加作为单个逻辑消息落盘，内含 `N >= 1` 个非空 Roost 线缆项，按 `@loro-dev/streams-crdt` 的 `encodeItems` 格式编码：大端 `u32` 长度前缀加原始项字节顺序拼接（`u32be(len) || item`）。拒绝空批次与零字节项。
- **倒序读取**：读取端先通过 `readBackwardMessages()` 还原完整的逻辑消息边界，再执行 `decodeItems`（加密流先解密再 `decodeItems`），不再跨页拼接原始字节流。
- **大小上限**（定义于 [`roost-stream-format.ts`](../packages/shared/src/roost-stream-format.ts)）：
  - **协议读取上限**：`ROOST_STREAM_MAX_CONTENT_BYTES = 16 MiB`（`16,777,216` 字节），与 `@lody/e2ee-core` 的 `MAX_CONTENT_BYTES` 及 `@loro-dev/streams-crdt` 的 `DEFAULT_EXPLICIT_MAX_BATCH_PLAINTEXT_BYTES` 对齐。
  - **写入端单批预算**：`ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES = 16 MiB - 4 KiB`（`16,773,120` 字节），预留 `ROOST_STREAM_MAX_SEAL_OVERHEAD_BYTES = 4096` 字节，确保加密后的线缆批次（`+158 B`）与 Ed25519 签名输入（`<= +723 B`）始终满足 `admitStreamsUpdateBatch` 与 `node-custody` 的 16 MiB 上限。

## 加密线缆格式（`LSCE v2` + `content-v0`）

加密工作区通过 `makeStreamsUpdateBinding` / `streamsDocumentBinding`（`model: 'roost'`）保护 Roost 历史流，并由宿主通过 `admitStreamsUpdateBatch` / `admitStreamsUpdateBatchEffect`（`model: 'roost'`）执行上传准入：

- **内容用途**：`roost-update`，在 `ContentPurpose` 中对应用途码 `10`（`0x0a`，`PURPOSES` 下标 9；原有 `1..9` 保持不变）。
- **文档密钥叶子**：`isDocumentPurpose('roost-update')` 为 `true`，HKDF-SHA-256 使用 salt `lody-content-hkdf/v0\0` 与 info `lody-document-key/v0\0 || D`（`docEpoch = 0`）。认证上下文 `C = D || 0x0a` 将 AEAD AAD 与 Ed25519 签名同 `doc-update`（`1`）、`doc-snapshot`（`2`）、`flock-update`（`3`）、`flock-snapshot`（`4`）严格隔离。
- **逻辑资源身份**：`encryptedRoostRoom(workspaceId, { kind: 'roost', streamId })` 与 `encryptedRoostHistoryRoom(workspaceId, sessionId)` 绑定 `resource = "roost:{workspaceId}:sh:{sessionId}"` 与 `model = 'roost'`，对跨工作区或非法流 ID 一律 fail-closed 拒绝。`encryptedWorkspaceRoom` 在第二段正式启用加密 Roost IPC 之前仍仅开放 `meta`、`doc` 与 `flock`。
- **仅更新 / 无快照**：`makeDurableStream` 将 `clearBatch = encodeItems(items)` 封入单个 `LSCE v2` `update_batch` 信封，提供方头部固定为 `[3]`（`"LSCE" | 2 | 1 | u16be(1) | 0x0000 | 3 | content-v0`），外层再以 `encodeItems([envelope])` 包装（总开销 `+158 B`）。`makeStreamsUpdateBinding({ model: 'roost' })` 在加密与解密路径均拒绝快照上下文（`kind: 'snapshot'`）与头部 `[4]`；`admitStreamsSnapshot`、`admitStreamsSnapshotEffect` 与 `authenticateStreamsSnapshotEffect` 均拒绝 `model: 'roost'`。
- **信封 AAD**：Roost 绕过 `loro-repo` 直接将 `makeStreamsUpdateBinding` 传入 `makeDurableStream`，因此 `additionalData` 为 51 字节的 `streams-crdt` LSCE v2 信封 AAD（`"loro-streams-crdt-payload-protection/v2\0" || LSCE_PREFIX_11B`），不套用 `loro-repo/streams-room-aad` 包装层。genesis、纪元、工作区/会话资源与用途码 `10` 均已绑定在 `content-v0` 的 `C` 中，且与 `admitStreamsUpdateBatch` 逐字节一致。
- **原生引擎对齐（里程碑 8）**：`loro-repo-crypto` 放开 `RoomKind::RoostStream` 时，将 `(RoomKind::RoostStream, PayloadKind::UpdateBatch)` 映射为 `ContentPurpose::RoostUpdate = 10`（拒绝快照），资源名使用 `"roost:{workspaceId}:sh:{sessionId}"` 并直接使用 51 字节 `lsce::envelope_aad`，与下文固定测试向量逐字节一致。

## 范围与验证边界

- 本规范仅锁定线缆与密码学契约；启用第二段加密 Roost 同步、升级 `@loro-dev/roost` 至 `0.4.0`、改造守护进程/浏览器/手机端同步、清理 `lody-rh` 及修订 `specs/native-engine-cloud-e2ee.md` 第 7 节属于后续里程碑。
- 本次验证覆盖真实 `e2ee-core` 密码学实现、纯 Python 独立生成的合成测试向量，以及 `@loro-dev/streams-crdt/effect` `makeDurableStream` 的内存 HTTP 端到端测试；不含线上 Streams 服务端或 Rust `loro-repo-crypto` 的实机运行验证。

## 证据

- 核心协议与 Streams 绑定：[`content-format.ts`](../packages/e2ee-core/src/internal/foundation/content-format.ts)、[`streams.ts`](../packages/e2ee-core/src/internal/content/streams.ts)、[`document-binding.ts`](../packages/e2ee-core/src/adapters/loro-streams/document-binding.ts)
- 共享路由、房间域与编解码：[`loro-streams-routing.ts`](../packages/shared/src/loro-streams-routing.ts)、[`workspace-streams-content.ts`](../packages/shared/src/workspace-streams-content.ts)、[`roost-stream-format.ts`](../packages/shared/src/roost-stream-format.ts)
- 跨实现测试向量与测试：[`generate-roost-stream-vector.py`](../packages/e2ee-core/test/generate-roost-stream-vector.py)、[`roost-stream-vector.json`](../packages/e2ee-core/test/roost-stream-vector.json)、[`crypto.test.ts`](../packages/e2ee-core/test/crypto.test.ts)、[`foundation.test.ts`](../packages/e2ee-core/test/foundation.test.ts)、[`roost-stream-format.test.ts`](../packages/shared/tests/roost-stream-format.test.ts)、[`workspace-streams-content.test.ts`](../packages/shared/tests/workspace-streams-content.test.ts)
