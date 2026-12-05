# E2EE 代次密钥信封迁移至后量子混合 X-Wing HPKE

Date: 2026-12-03
Status: implemented
Translation: current
Supersedes: [2026-10-11-e2ee-hpke-primitive](../../archived/architecture/2026-10-11-e2ee-hpke-primitive.zh.md)

[English](2026-12-03-e2ee-xwing-hpke.md)

## 摘要

经典 X25519 代次密钥信封面临“现在截获、将来解密”风险：一旦未来某一世代次密钥被解开，攻击者即可沿账本中的历史密钥包回溯全部保留历史；且生产环境尚无已创建的 E2EE 工作区。Lody 在生产格式冻结前将固定 HPKE 套件切换为后量子混合 X-Wing（`0x647A`，ML-KEM-768 + X25519），主路径采用编译为 WebAssembly 的 Rust 模块（`hpke 0.15` + RustCrypto `x-wing`/`ml-kem`/`x25519-dalek`，启用 `XWingRejectNonContrib`），在 WebAssembly 不可用时回退至纯 JS 的 `@noble/post-quantum`，同时保持 Ed25519 签名不变。本次冻结前变更同步在创世记录中写入固定 `suiteId = 1`，将快照与本地保留状态升级到 v6 以仅对活跃设备保存原始 1,216 字节公钥，并将恢复设备 R 的服务访问凭据与 Ed25519 种子解耦。私有托管后端的尺寸上限位于公开仓之外、本次环境未运行 WebKit 浏览器验证，且新 Rust X-Wing crate 与纯 JS 回退路径仍须纳入未来的第三方外部密码学审计。

## 决定

Owner Zixuan Chen（zxch3n）批准在生产格式冻结前将 Lody 固定 HPKE KEM 从 `DHKEM(X25519)`（`0x0020`）切换为 X-Wing（`0x647A`，`ML-KEM-768` + `X25519`，对应 draft-connolly-cfrg-xwing-kem / draft-ietf-hpke-pq），每个创世仍固定单一密码套件，Ed25519 签名保持不变：

- **固定 HPKE 套件：** Base 模式 `(KEM 0x647A / HKDF-SHA256 0x0001 / ChaCha20Poly1305 0x0003)`，info 域为 `lody-e2ee/hpke-epoch/v2\0`，外层 Ed25519 签名域为 `lody-e2ee/epoch-env/v2\0`。不做运行时算法协商，也不允许经典算法降级。
- **Rust→WASM 主引擎：** `packages/e2ee-core/wasm/xwing-hpke` 通过 `rust-toolchain.toml` 固定稳定版 Rust `1.95.0`（含 `rust-src` 与 `wasm32-unknown-unknown`），将 `hpke 0.15.2`、`x-wing 0.1.1`（显式开启 `zeroize` 特性并传递启用 `ml-kem/zeroize`、`module-lattice/zeroize` 与 `x25519-dalek/zeroize`）、`ml-kem 0.3.4`、`x25519-dalek 3.0.0`、`chacha20poly1305 0.11.0` 和 `zeroize 1.9.2` 编译为 `wasm32-unknown-unknown`，不使用 `wasm-bindgen` 胶水代码，支持路径重映射的逐字节可复现校验（`build.mjs --check`），直接导出原始符号（`xwing_input`、`xwing_output_ptr`、`xwing_pk_ok`、`xwing_derive_pk`、`xwing_seal`、`xwing_open`、`xwing_wipe`）。选用 `hpke::kem::XWingRejectNonContrib`，确保双后端一致拒绝非贡献型 X25519 点。
- **无客户端纯 JS 回退（已按[2026-12-03 提案 §13](../../proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)更新）：** 原纯 JS `@noble/post-quantum` 回退（`xwing-hpke-js.ts`）已移除；客户端 X-Wing HPKE 私钥运算仅在 WebAssembly 中运行，WebAssembly 不可用时（例如 iOS 锁定模式）失败即停并给出指引。仅使用公开数据的验签在无 WebAssembly 环境下不受影响。
- **Cloudflare Workers 入口：** `@lody/e2ee-core/cloudflare` 与 `ed25519_strict.wasm` 一并静态导入 `wasm/xwing-hpke/xwing_hpke.wasm`，使 `workerd` 无需运行时 Wasm 编译即可运行双模块，并导出 `xwingHpkeWasmActive`。
- **依赖清理：** 移除 `@hpke/core`、`@hpke/dhkem-x25519`、`@hpke/chacha20poly1305` 及 `patches/@hpke__common@1.10.1.patch`；新增 `@noble/post-quantum` 与位于 `packages/e2ee-core/wasm/xwing-hpke/licenses/` 的编译期 Rust crate 许可证声明。

## 格式与存储变更

由于生产环境尚无已部署的 E2EE 工作区，全部格式均仅支持当前版本，不保留旧 X25519 读端或双解码器：

- **密钥与信封尺寸：** 加密公钥为 1,216 字节（`ML-KEM-768 ek` 1,184 B || `X25519 pk` 32 B）；私钥托管材料为 32 字节 X-Wing 种子（取代 Node 保管、浏览器/移动端保管与恢复包中的 48 字节 PKCS#8 X25519 私钥）。HPKE `enc` 为 1,120 字节（`ML-KEM-768 ct` 1,088 B || `X25519 epk` 32 B），`ct` 为 48 字节，信封布局为 `AAD || enc(1120) || ct(48) || signature(64)`（AAD 之外固定开销 1,232 字节），邮箱与暂存单帧上限提升至 2,048 字节（原 512 字节），规范账本 CBOR `MAX_BSTR_BYTES` 提升至 2,048 字节（原 256 字节）。
- **创世七元组：** 创世记录正文更新为 `[version=1, suiteId=1, signer(32B), userId(32B), membershipId(16B), encryptionPublicKey(1216B), epochCommitment(32B)]`，在第 0 条即认证固定密码套件。
- **快照与本地保留状态 v6：** `STATE_VERSION`、`RETAINED_VERSION` 与 `snapshot-digest` 从 v5 升至 v6。为避免已撤销历史设备的 1,216 字节公钥膨胀，`DEVICE_ROW` 保持 70 字节，对所有历史设备仅存 32 字节 `SHA-256(encryptionPublicKey)`（保留 `usedEncKeys` 防重放检查），而原始 1,216 字节 X-Wing 公钥仅按活跃设备存于第 10 张有序表 `activeEncryptionKeys` 中。
- **恢复设备 R 访问凭据解耦：** `RecoveryPrivatePackage` 携带 `encryptionPublic`（1,216 B）、`encryptionPrivate`（32 B X-Wing 种子）与独立随机的 32 字节 `credentialSecret`。`deriveRecoveryAccessCredential` 计算 `HKDF-SHA256(ikm=credentialSecret, salt=genesis, info="lody-e2ee/recovery-credential/v2\0" || membershipId)`，将 R 的服务凭据与 Ed25519 签名种子解耦，避免将来演进签名算法影响邮箱认证。
- **Node 保管密封设备体：** 80 字节（`48B Ed25519 PKCS#8 || 32B X-Wing 种子`，原 96 字节），打开时通过真实 X-Wing HPKE 往返探针校验，关闭时在等待活跃操作完成后释放句柄并清零密钥。

## 所有权与信任边界

本原语保留被替代记录确立的所有权边界：

- HPKE 原语不公开套件、info 或随机数覆盖，不生成身份、不导出私钥，不提供账本权限、投递流程或后台 fiber。
- 密码学成功返回值不携带“已授权信封”品牌；外层 Ed25519 验签、当前发送/接收资格、代次承诺核对、异步后复核与持久安装仍由调用方负责。
- 设备加密句柄保持不透明（JS/Node/浏览器保管由模块私有 `WeakMap` 持有，拒绝结构兼容的伪造对象）；临时明文、种子和 WASM 暂存区在 `Result.gen` 短路之外的 `try/finally` 中清零。
- 有限的原生/WASM 调用不可中断；作用域关闭拒绝新入队操作、等待已接纳操作结清后再关闭句柄并擦除己方秘密。针对被攻破的运行时或操作系统，JS/WASM 线性内存副本仍不能承诺绝对零化。

## 备选方案

- **基于 `@hpke/core` 使用 `@hpke/hybridkem-x-wing`：** 上游仍将 X-Wing 扩展标为实验性，并引入独立 JS 密码依赖树，不如统一到 `@lody/e2ee-core` 已采用的 RustCrypto + `@noble` 技术栈。
- **仅使用纯 JS `@noble/post-quantum`（不含 WASM）：** 可省去 Rust 构建，但热路径 KEM 停留在 JS 且偏离既有 `wasm/ed25519-strict` 的 Rust→WASM 模式。将 `@noble/post-quantum` 仅保留为无 WASM 时的回退，既兼顾受限 CSP/无 WASM 宿主的可移植性，又让主运行时使用带显式 `zeroize` 的常量时间 Rust 实现。
- **仅预留算法敏捷字段、暂不切换 X-Wing：** 可降低日后迁移成本，但无法保护早期生产环境已发出的 X25519 代次信封免受“先录后解”威胁。
- **同步将签名迁移至 ML-DSA：** v1 暂不采纳。量子伪造签名属于实时攻击而非先录后解风险，而 ML-DSA 公钥与签名（各约 2.4–3.3 KB）会显著放大每条账本记录、内容帧和 iroh/RPC 消息。先通过创世 `suiteId = 1` 与 R 的独立 `credentialSecret` 做好铺垫，待生态成熟后再平滑演进。后续[提案](../../proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)重新考虑这一点：账本记录等信任根对象使用 ML-DSA-65 + ECDSA-P384 复合签名，内容帧和其他设备签名改用 ECDSA-P384 取代 Ed25519。

## 验证与剩余限制

- **跨实现测试向量与 KAT：** `packages/e2ee-core/test/generate-hpke-vector.py`（独立 Python `kyber-py` + `cryptography`）、`packages/e2ee-core/test/hpke.test.ts` 与 `packages/e2ee-core/test/xwing-hpke-wasm.test.ts` 固定 draft-connolly-cfrg-xwing-kem / draft-ietf-hpke-pq X-Wing KAT、Rust WASM（`hpke 0.15.2`）与 JS 回退（`@noble/post-quantum`）逐字节一致、非法 ML-KEM 模数拒绝、非贡献型 X25519 拒绝以及内嵌 WASM SHA-256 完整性。
- **冻结前协议向量重生成：** `packages/e2ee-core/test/generate-ledger-v1-vector.py`、`generate-ledger-recovery-vector.py`、`generate-pairing-vector.py` 与 `generate-recovery-vault-vector.py` 已针对七元组创世、1,216 字节公钥、快照 v6 及恢复 `credentialSecret`/`v2` 凭据重生成全部入库 JSON 夹具。
- **全仓端到端覆盖：** `@lody/e2ee-core`（含 Chromium 无 WASM 回退打包测试 `test/browser-crypto.test.ts` 及浏览器保管 `test/custody.browser.test.ts`）、`@lody/shared`、`@lody/e2ee-client`、`@lody/client-e2ee`、`@lody/e2ee-machine-sharing`、`@lody/e2ee-lab`、`@lody/loro-streams-rpc`、`@lody/components`、`@lody/mobile-capacitor`、`lody`（CLI）与 `@lody/electron` 测试覆盖 X-Wing 密钥投递、快照压缩/重开、恢复库恢复与保管关闭排空。
- **剩余限制：**
  - **私有托管后端：** Convex / 网关的信封帧上限、加入申请上限与 1,216 字节公钥校验位于本公开仓之外，上线对接托管服务前须同步调升至 2,048 字节信封与 1,216 字节公钥上限。
  - **WebKit 浏览器套件：** 本次验证环境未安装 Playwright WebKit 二进制，已运行 Chromium 浏览器加密与保管测试，WebKit 需在已安装对应二进制的宿主机上复验。
  - **外部密码学审计：** 新增的 `wasm/xwing-hpke` crate 及纯 JS RFC 9180 + `@noble/post-quantum` 回退目前仅经过自动化差分与 KAT 验证，须纳入后续第三方外部密码学审计范围。
  - **六位码自动配对 ECDH：** 自动配对中的临时 P-256 ECDH 握手本次保持不变；它仅保护短时配对认证而非长期代次密钥。它已于 2026-12-04 移除，改用 128 位配对码（[仅配对码批准](../../proposed/architecture/2026-11-01-e2ee-account-personal-pairing.zh.md#仅配对码批准2026-12-04)）。
