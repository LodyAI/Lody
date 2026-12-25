# E2EE v1 线缆与持久化字节格式（后量子修订）

Status: approved · 白皮书 0.21 第 1 阶段字节级格式规范（[提案](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)、[白皮书](whitepaper.zh.md)） · [批准记录](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.zh.md#2026-12-23-的已实现状态)
Translation: current

[English](formats-v1.md)

本规范将 Lody E2EE v1 冻结前后量子修订用到的全部格式精确到字节级，写明每个字段的类型、长度、顺序、规范编码、域分隔字符串与结构校验规则。后续实现与独立测试向量生成器均以本文为准。本文不改变[白皮书 0.21](whitepaper.zh.md)或[基础边界](../e2ee-foundations.zh.md)的安全属性与威胁模型。

**范围。** A 部分（第 1–10 节）覆盖通用约定、签名与密钥派生、密钥组、账本记录 v2（含云机器登记表）、检查点、规范授权状态摘要、快照 v7、本地保留状态、恢复包 v2 与托管格式。B 部分（第 11–19 节）覆盖内容帧 v1、RPC 帧、纪元信封 v3、执行意图 v2、其他设备签名对象、远程机器配对命令与同机交接、账号配对、成员邀请 offer、机器共享策略帧，以及 X-Wing sealed box 格式（`rpc-secret` v2 与会话分享投递 v2）。

---

## 1. 通用约定

### 1.1 规范 CBOR 子集

所有 CBOR 编码均采用确定性 CBOR（RFC 8949 §4.2 / DAG-CBOR）。解码器必须拒绝非最短整数/长度头、不定长项、尾部多余字节、空输入与不支持的主类型。在允许 map 的配置文件（DAG-CBOR）中，map 键必须按**编码后的键字节**无符号字典序排列——对于 UTF-8 `tstr` 键，即短键在前、等长键按字节序字典排列（RFC 8949 §4.2.1）；例如 `"a"`（`61 61`）< `"b"`（`61 62`）< `"aa"`（`62 61 61`），`"trust"`（5 B，`65 ...`）排在 `"genesis"`（7 B，`67 ...`）之前。

| 配置文件 | 允许的 CBOR 类型 | `MAX_BYTES` | `MAX_DEPTH` | `MAX_ARRAY_LENGTH` | `MAX_BSTR_BYTES` |
| --- | --- | --- | --- | --- | --- |
| **账本记录** | `uint`（`0..2^53-1`）、`bstr`、定长 `array`、`false`、`true`、`null`（不含 map、文本、浮点、tag、负整数） | `8,192` | `8` | `32` | `4,096` |
| **持有证据** | 同账本记录 | `16,384` | `8` | `32` | `4,096` |
| **状态摘要输入** | 同账本记录 | `8,192` | `8` | `32` | `4,096` |
| **快照 v7 / 本地保留状态 v7** | 同账本记录 | 无格式上限；受调用方预算约束（快照：下载预算，§7.2；保留状态：本地预算，§8.1）；分块 ≤ `2,097,152` | `8` | `32` | 仅受快照/保留状态总预算约束 |
| **机器共享外层明文（§18.2）** | 同账本记录 | `269,312`（`256 KiB + 7,168 B`） | `8` | `32` | `262,144` |
| **机器共享内层策略（§18.2）** | 同账本记录 | `262,144`（`256 KiB`） | `8` | `4,096` | `256` |
| **恢复保险库 / 客户端托管 AAD** | 完整 DAG-CBOR（增加 UTF-8 `tstr` 与按键规范排序的 `map`） | `262,144`（保险库）/ 由 AAD 字段限定（托管） | `8`（Rust 保险库解码器） | — | — |

### 1.2 域字符串、整数与标识符

- **域字符串**为以单个 NUL 字节（`0x00`）结尾的 ASCII 字节序列：`lody-e2ee/<名称>/v<n>\0`。内容层域使用 `lody-content-<名称>/v1\0` 与 `lody-document-key/v1\0`（见 B 部分）。
- **CBOR 之外的定宽整数**采用无符号大端序：`u8`（1 B）、`u16be`（2 B）、`u32be`（4 B）、`u64be`（8 B，限定于 `0..2^53-1`）。
- **标准字节串标识符**：
  - `genesis`、`recordHash`、`stateDigest`、`possessionDigest`、`epochCommitment`、`userId`、`deviceId`、`cloudDeviceId`：`bstr(32)`。
  - `membershipId`、`requestId`、`deliveryId`：`bstr(16)`。
  - `epoch`：`0..0xffff_ffff` 范围内的 `uint`（`u32`）。
  - `machineId`：`bstr(1..256)`，严格 UTF-8 字节，不做 Unicode 规范化，保留前导 BOM，拒绝非法 UTF-8 或孤立 UTF-16 代理项。
- **字节序排序**（用于 Merkle 树与快照表）采用无符号字典序逐字节比较（`0x00 < 0x01 < ... < 0xff`），长度不同时短前缀在前。
- **哈希与 KDF 原语**：SHA-256、SHA-512、HKDF-SHA-256（RFC 5869）与 HKDF-SHA-512（RFC 5869）。省略 salt 时使用 RFC 5869 默认的全零 `HashLen` 字节（HKDF-SHA-512 为 64 字节全零）。
- **位置（position）**：账本位置从 `0` 开始计数（`0` 为创世记录）。应用位置 `p` 的记录后，账本长度 `length = p + 1`。

### 1.3 命名：“v1 基线”与记录版本字段

- **“账本 v1 基线”**指生产环境首次开放创建加密工作区时锁定的首个生产向后兼容基线。由于尚无任何 v0/v1 账本进入生产，本次冻结前修订直接重新定义 v1 基线。
- 创世记录正文中的记录版本字段为 `recordVersion = 2`（与“记录 v2”、`lody-e2ee/sig/v2\0` 及 `lody-e2ee/rec/v2\0` 一致），`suiteId = 1`。任何旧开发记录（`recordVersion = 1`）将直接因 `unknown-version` 被拒绝。

---

## 2. 密钥派生与签名编码

### 2.1 从种子派生设备密钥

每个设备在每个工作区持有三个独立的 32 字节随机种子：
1. `signatureSeed`（`32 B`）：派生控制密钥对与设备签名密钥对。
2. `encryptionSeed`（`32 B`）：X-Wing（`0x647A`，ML-KEM-768 + X25519）种子，按 draft-connolly-cfrg-xwing-kem 经 `SHAKE256(encryptionSeed, 96)` 展开得到 `encryptionPublicKey`（`1,216 B` = ML-KEM-768 `1,184 B` || X25519 `32 B`）。
3. `transportSeed`（`32 B`）：Ed25519 种子（RFC 8032），生成 `transportPublicKey`（`32 B`），仅作 iroh EndpointId 使用。

从 `signatureSeed` 出发，使用无 salt（即 64 字节全零）的 HKDF-SHA-512 派生三把签名私钥：

| 派生秘密 | HKDF-SHA-512 `info`（ASCII + NUL） | 输出长度 | 密钥生成 | 公钥 |
| --- | --- | --- | --- | --- |
| `controlMlDsaSeed`（$\xi$） | `lody-e2ee/key/control-ml-dsa-65/v1\0` | 32 B | FIPS 204 ML-DSA-65 `KeyGen_internal(ξ)` | `mlDsa65PublicKey`（`1,952 B`） |
| `controlP384Raw`（$c$） | `lody-e2ee/key/control-p384/v1\0` | 56 B | 大端整数 $c \mapsto d = (c \bmod (n - 1)) + 1$（FIPS 186-5） | `controlP384PublicKey`（`97 B`，SEC1 非压缩） |
| `deviceP384Raw`（$c$） | `lody-e2ee/key/device-p384/v1\0` | 56 B | 大端整数 $c \mapsto d = (c \bmod (n - 1)) + 1$（FIPS 186-5） | `signingPublicKey`（`97 B`，SEC1 非压缩） |

**P-384 私钥的 PKCS#8 编码（`185 B`，RFC 5915 / OpenSSL DER）：**
WebAssembly 模块输出派生后的 P-384 私钥供 WebCrypto `importKey('pkcs8', ...)` 导入时，采用与 OpenSSL 输出一致的精确 185 字节 DER `PrivateKeyInfo`：
- 外层 `AlgorithmIdentifier` 携带 `id-ecPublicKey`（`1.2.840.10045.2.1`）与 `secp384r1`（`1.3.132.0.34`）。
- 内层 RFC 5915 `ECPrivateKey` **不带** `[0] parameters`（外层 `AlgorithmIdentifier` 已指定曲线），但**必须带上** `[1] publicKey`（97 字节 SEC1 非压缩公钥，否则 WebKit 拒绝导入）：
  ```text
  P384Pkcs8 (185 B) =
    30 81 b6                                                 // PrivateKeyInfo SEQUENCE (182 B)
    02 01 00                                                 // version = 0
    30 10 06 07 2a 86 48 ce 3d 02 01 06 05 2b 81 04 00 22    // AlgorithmIdentifier (id-ecPublicKey, secp384r1)
    04 81 9e                                                 // privateKey OCTET STRING (158 B)
      30 81 9b                                               // ECPrivateKey SEQUENCE (155 B)
        02 01 01                                             // version = 1
        04 30 <标量 d，48 B 大端>                             // privateKey
        a1 64 03 62 00 <公钥，97 B SEC1 非压缩>                // [1] publicKey BIT STRING
  ```

### 2.2 NIST P-384 参数与严格前置校验

验证器在调用任何密码库之前必须执行严格输入校验，确保 WebCrypto、WebAssembly 与 JavaScript 接受完全一致的输入集合：

- 域素数 $p$：`0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffff`
- 曲线系数 $a = p - 3$；系数 $b$：`0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aef`
- 群阶 $n$：`0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973`
- 半阶 $(n - 1) / 2$：`0x7fffffffffffffffffffffffffffffffffffffffffffffffe3b1a6c0fa1b96efac0d06d9245853bd76760cb5666294b9`

**严格 P-384 公钥校验（`97 B`）：**
1. 长度必须恰好 97 字节，首字节必须为 `0x04`（SEC1 非压缩）。
2. 令 $x$ = 字节 `1..48` 的大端整数，$y$ = 字节 `49..96` 的大端整数。
3. 要求 $0 \le x < p$、$0 \le y < p$，且 $y^2 \equiv x^3 - 3x + b \pmod p$。

**严格 P-384 签名校验（`96 B`）：**
1. 长度必须恰好 96 字节：`r` = 字节 `0..47`（大端），`s` = 字节 `48..95`（大端）。
2. 要求 $1 \le r < n$ 且 $1 \le s \le (n - 1) / 2$（low-S）。

**签名侧 low-S 规范化：** 若原始 ECDSA 输出满足 $s > (n - 1) / 2$，则在编码为 48 字节大端前将 $s$ 替换为 $n - s$。

### 2.3 复合控制签名（`3,405 B`）

按 RFC 10073 `id-MLDSA65-ECDSA-P384-SHA512` 构造：

- `Prefix` = `"CompositeAlgorithmSignatures2025"`（32 字节 ASCII，无 NUL）。
- `Label` = `"COMPSIG-MLDSA65-ECDSA-P384-SHA512"`（33 字节 ASCII，无 NUL）。
- `ctx` = 对象的 Lody 域字符串（含末尾 `\0`），满足 `0 <= len(ctx) <= 255`。按 RFC 10073，`len(ctx)` 编码为单字节（`u8`），`ctx` 最长 255 字节；超长时签名方与验证方均必须拒绝，绝不可截断。
- `M` = 被签名对象的裸规范编码（不前置 `ctx`）。
- 消息代表值：
  ```text
  M' = Prefix(32) || Label(33) || u8(len(ctx)) || ctx || SHA-512(M)(64)
  ```
- **分量 1（ML-DSA-65）**：FIPS 204 纯 ML-DSA-65 对 `M'` 签名/验签，ML-DSA 上下文字符串为 `Label`（33 字节）。输出 `mldsaSignature`（`3,309 B`）。
- **分量 2（ECDSA-P384）**：ECDSA-P384 + SHA-384 对 `M'` 签名/验签，规范化为 low-S，编码为定长 `r(48 B) || s(48 B)`。输出 `ecdsaSignature`（`96 B`）。
- **确定性**：生产环境允许 ML-DSA 使用 hedged（带随机数）模式、ECDSA 使用随机签名，仅要求 ECDSA 分量为 low-S；验证方必须接受任意有效的 low-S 复合签名。独立测试向量固定使用确定性签名（ML-DSA 确定性模式 + RFC 6979 确定性 ECDSA）以保证可复现。
- **线缆编码（`3,405 B`）**：
  ```text
  controlSignature = mldsaSignature(3,309 B) || ecdsaSignature(96 B)
  ```
- **验证**：检查精确长度（`controlPublicKey` = 2,049 B，`controlSignature` = 3,405 B）及 `len(ctx) <= 255`，执行严格 P-384 公钥与 low-S 签名前置校验，再对 `M'` 同时验证 ML-DSA-65 与 ECDSA-P384。两个分量均通过方为有效。
- *（注：RFC 10073 对 ECDSA 分量使用 ASN.1 DER 编码；Lody 刻意采用定长 96 字节 `r||s`，对照 RFC 10073 标准测试向量时在 DER 与 `r||s` 之间转换。）*

### 2.4 设备签名（`96 B`）

- 算法：ECDSA-P384 + SHA-384。
- 签名输入：`domain || encoding`（`domain` 含末尾 `\0`）。
- 线缆编码：定长 96 字节 `r(48 B 大端) || s(48 B 大端)`，规范化为 low-S。
- 确定性：生产环境允许随机 ECDSA（例如 WebCrypto），仅要求输出规范化为 low-S；验证方必须接受任意有效的 low-S 签名。独立测试向量固定使用 RFC 6979 确定性 ECDSA 以保证可复现。
- 验证：执行严格 P-384 公钥与 low-S 签名前置校验，再对 `domain || encoding` 验证 ECDSA-P384-SHA384。

---

## 3. 密钥组、`deviceId` 与密钥唯一性

### 3.1 密钥组（`KeyBundle`）

规范 CBOR 4 元组数组：

```text
KeyBundle = [
  controlPublicKey,     // bstr(2049) = mlDsa65PublicKey(1952) || controlP384PublicKey(97)
  signingPublicKey,     // bstr(97)   = deviceP384PublicKey（SEC1 非压缩）
  encryptionPublicKey,  // bstr(1216) = mlKem768PublicKey(1184) || x25519PublicKey(32)
  transportPublicKey,   // bstr(32)   = ed25519PublicKey
]
```

原始公钥总字节数：`2,049 + 97 + 1,216 + 32 = 3,394 B`。

**`KeyBundle` 校验规则：**
1. 四个字节串长度必须精确匹配（`2049`、`97`、`1216`、`32`）。
2. `controlP384PublicKey`（`controlPublicKey[1952..2049]`）与 `signingPublicKey` 均须通过严格 P-384 公钥校验（§2.2）。
3. **密钥隔离**：`controlP384PublicKey != signingPublicKey`（RFC 10073 禁止将复合签名分量密钥独立复用）。
4. `encryptionPublicKey` 须通过规范 X-Wing 校验：字节 `0..1151` 中的全部 768 个 12 位 ML-KEM-768 系数均严格小于 `3329`，且字节 `1184..1215` 的 32 字节小端 X25519 坐标严格小于 $2^{255} - 19$ 且不属于五个规范低阶点（`00..00`、`0100..00`、`e0eb7a7c...800`、`5f9c95bc...157`、`ecff..ff7f`）。
5. `transportPublicKey` 必须通过严格的 Ed25519 公钥校验：恰好 32 字节，编码规范且能解码为曲线点，不是小阶点，且无挠（位于素数阶子群）。账本与信封、iroh 使用同一校验，因此被准入的传输公钥在这些路径上一定可用。

### 3.2 `deviceId`（`32 B`）

```text
deviceId = SHA-256(
  "lody-e2ee/device-id/v1\0"
  || controlPublicKey(2049)
  || signingPublicKey(97)
  || encryptionPublicKey(1216)
  || transportPublicKey(32)
)
```

输入为四个定长公钥字节串的直接拼接，不含 CBOR 包装。

### 3.3 分量公钥摘要与唯一性

对每个准入设备和每台准入云机器（§4.8），用裸 SHA-256 计算五个 32 字节分量摘要（沿用现有 `encryptionKeyDigest` 约定）：

| 分量 | 摘要公式 |
| --- | --- |
| ML-DSA-65 | `mlDsaKeyDigest = SHA-256(controlPublicKey[0..1952])` |
| 控制 P-384 | `controlP384KeyDigest = SHA-256(controlPublicKey[1952..2049])` |
| 设备 P-384 | `signingP384KeyDigest = SHA-256(signingPublicKey)` |
| X-Wing 加密 | `encryptionKeyDigest = SHA-256(encryptionPublicKey)` |
| Ed25519 传输 | `transportKeyDigest = SHA-256(transportPublicKey)` |

云机器生成标准 `KeyBundle`（§3.1），其 `cloudDeviceId` 与 `deviceId` 一样按 §3.2 从该密钥组派生。下列唯一性规则把 **`devices ∪ cloudMachines`**（含活跃与已退役）视为同一个身份与密钥空间。

**准入唯一性规则（创世、tag 1、tag 4、tag 14）：**
- 新的 `deviceId` 或 `cloudDeviceId` 不得已存在于 `deviceHistory` 或 `cloudMachines`（含活跃与已退役）中。
- 五个分量摘要均不得与历史上任何已准入设备或云机器的对应分量摘要重复。
- 此外，`controlP384KeyDigest` 与 `signingP384KeyDigest` 彼此不得相等，且不得与历史上任何已准入设备或云机器的任一 P-384 密钥（控制或设备）重复。
- 在活跃设备与活跃云机器中，每个 `transportKeyDigest` 至多属于其中一个（由历史唯一性自动保证）。
- 违反以上任一规则以 `replay` 失败。唯一例外：密钥组自身的 `controlP384PublicKey` 等于 `signingPublicKey` 时，会先按 §3.1 规则 3 以 `invalid-key` 失败。

---

## 4. 账本记录 v2

### 4.1 记录信封、签名与哈希

每条账本记录为 2 元素规范 CBOR 数组（≤ `8,192 B`）：

```text
Record = [body, controlSignature]
```

- `bodyBytes = encodeCbor(body)`
- `controlSignature`（`bstr(3405)`）：复合控制签名（§2.3），`ctx = "lody-e2ee/sig/v2\0"`，`M = bodyBytes`。
- **记录哈希（`32 B`）** 仅覆盖 `bodyBytes`（不包含 `controlSignature`）：
  ```text
  recordHash = SHA-256("lody-e2ee/rec/v2\0" || bodyBytes)
  ```
- 普通记录中的 `previousHash` 链接前一条记录的 `recordHash`。

### 4.2 创世正文（位置 `0`）

6 元素规范 CBOR 数组：

```text
GenesisBody = [
  2,                // uint: recordVersion = 2
  1,                // uint: suiteId = 1
  creatorKeyBundle, // KeyBundle（4 元组，§3.1）
  userId,           // bstr(32)
  membershipId,     // bstr(16)
  epochCommitment,  // bstr(32): SHA-256("lody-e2ee/epoch-key/v1\0" || K_0)
]
```

- 创世签名者的 `deviceId` 由 `creatorKeyBundle` 派生（§3.2），`controlSignature` 以 `creatorKeyBundle[0]` 验签。
- 创世初始化 `capabilities = []`、`epoch = 0`、`rotationRequired = false`，创建者为唯一活跃 `owner` 且拥有一台活跃 `personal` 设备。
- `genesis`（工作区锚点）= 位置 0 的 `recordHash`。

### 4.3 普通记录正文（位置 `>= 1`）

3 元素规范 CBOR 数组：

```text
OrdinaryBody = [
  previousHash,   // bstr(32): 位置 p - 1 的 recordHash
  signerDeviceId, // bstr(32): 签名活跃设备的 deviceId
  operation,      // 带 tag 前缀的操作数组（§4.4）
]
```

创世正文与普通正文通过数组长度（`6` vs `3`）及首元素类型（`uint` vs `bstr(32)`）无歧义区分。

`signerDeviceId` 只在活跃 `devices` 中查找。云机器（§4.8）不是设备，永远不能签署任何账本记录（包括 tag 13）；`signerDeviceId` 不是活跃设备的记录以 `unauthorized` 失败。

### 4.4 操作表（v1 基础集与能力门控 tag）

| Tag | 名称 | 精确 CBOR 数组布局 | 门控 |
| --- | --- | --- | --- |
| `1` | `admitMember` | `[1, membershipId(16), [requestId(16), userId(32), keyBundle, expiresAt(uint \| null), possessionDigest(32)]]` | 基础 |
| `2` | *（已退役）* | 拒绝（`unknown-operation`） | — |
| `3` | `setRole` | `[3, membershipId(16), role(1\|2\|3)]`（`1=admin`、`2=member`、`3=guest`） | 基础 |
| `4` | `admitDevice`（个人 / 恢复） | `[4, kind(0\|2), keyBundle, possessionDigest(32)]`（`0=personal`、`2=recovery`） | 基础 |
| `4` | `admitDevice`（机器） | `[4, 1, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(deviceId(32) \| null)]` | 基础 |
| `5` | `revokeDevice` | `[5, targetDeviceId(32)]` | 基础 |
| `6` | `transferOwner` | `[6, successorMembershipId(16)]` | 基础 |
| `7` | `publishEpoch` | `[7, epoch(u32 >= 1), commitment(32), historyPacket(72)]` | 基础 |
| `8` | `removeMemberAndPublishEpoch` | `[8, membershipId(16), epoch(u32 >= 1), commitment(32), historyPacket(72)]` | 基础 |
| `9` | `declareCapabilities` | `[9, [cap_1, ..., cap_m]]`（`1 <= m <= 16`，严格递增非零 `u32`） | 基础 |
| `10` | `removeMember` | `[10, membershipId(16)]` | 能力 1 |
| `11` | `abandonEpoch` | `[11, nextEpoch(u32 >= 1), commitment(32), baseEpoch(u32 < currentEpoch), baseKeyPacket(72)]` | 能力 2 |
| `12` | `revokeDeviceAndPublishEpoch` | `[12, targetDeviceId(32), epoch(u32 >= 1), commitment(32), historyPacket(72)]` | 基础 |
| `13` | `checkpoint` | `[13, parentPosition(uint), stateDigest(32)]` | 基础 |
| `14` | `admitCloudMachine` | `[14, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(cloudDeviceId(32) \| null)]` | 基础 |
| `15` | `revokeCloudMachine` | `[15, targetCloudDeviceId(32)]` | 基础 |
| `16` | `revokeCloudMachineAndPublishEpoch` | `[16, targetCloudDeviceId(32), epoch(u32 >= 1), commitment(32), historyPacket(72)]` | 基础 |

tag 14 的 `machineId` 与 tag 4 一样遵循严格 UTF-8 `bstr(1..256)` 规则（§1.2）。tag 14–16 的规则见 §4.8。`kind = 1` 且 `replaces == null` 的 tag 4 另需检查：若 `machineId` 当前在 `cloudMachines` 中处于活跃状态，以 `invalid-operation` 失败。这样，活跃 `machineId` 在活跃的 `kind = 1` 设备与活跃云机器之间双向唯一。

**纪元承诺与历史包（tag 7、8、11、12、16）。** 对密钥为 `K_e` 的纪元 `e >= 1`：

```text
commitment = SHA-256("lody-e2ee/epoch-key/v1\0" || genesis(32) || u32be(e) || K_e(32))
packet(72) = nonce(24) || XChaCha20-Poly1305(key = K_e, nonce, aad, plaintext = K_prev(32))   // 密文(32) || tag(16)
```

- `historyPacket`：`K_prev = K_{e-1}`，`aad = "lody-e2ee/epoch-history/v1\0" || genesis(32) || u32be(e)`。
- `baseKeyPacket`（tag 11）：`K_prev = K_{baseEpoch}`，`aad = "lody-e2ee/epoch-abandon-history/v1\0" || genesis(32) || u32be(e) || u32be(baseEpoch)`。
- 纪元 `0` 使用 §4.2 中较短的承诺，且没有历史包。
- 账本重放只检查包长度，以及 `commitment` 此前从未使用过（否则 `replay`）；只有持有 `K_e` 的一方才能核对承诺并打开历史包。

若 `baseEpoch` 本身已被更早的 tag 11 放弃，tag 11 另以 `invalid-operation` 失败。

### 4.5 能力声明与设备上限

- **位置 1 强制能力声明（v2 账本验证器规则）**：
  - 任意 v2 账本的位置 `1` 必须是 `tag 9`（`declareCapabilities`），且声明的能力集合必须同时包含 `1` 和 `2`（例如 `[9, [1, 2]]`）；位置 `1` 若不是 `tag 9` 或缺少 `1` 或 `2`，必须以 `invalid-operation` 拒绝。
  - **全路径强制验证**：全量重放、快照与检查点加入（任意 `position >= 1` 的快照/检查点其 `capabilities` 必须同时包含 `1` 和 `2`，从 `position == 1` 开始的尾段重放必须满足位置 `1` 规则；不满足均以 `invalid-operation` 拒绝）以及托管端，都必须按此规则验证。
  - **写入方行为**：写入方向 v2 账本写入前若处于位置 `1`，须先在位置 `1` 自动补写 `[9, [1, 2]]`，再签署后续操作（如在位置 `2+` 签署成员准入）。
- **能力 2 规则（0.21 修订）**：
  - 启用 tag 11（`abandonEpoch`）。
  - 单成员实例上限：最多 **32 台活跃设备**、累计最多 **128 次设备准入**（含创世/加入设备及全部设备类型）。原子机器密钥替换（`tag 4`，`kind = 1`，`replaces != null`）消耗 1 个累计名额、不增加活跃名额，并置 `rotationRequired = true`。超限准入以 `device-quota-exceeded` 失败。
  - **Guest 修订**：在能力 2 下，`guest` 成员可准入个人设备（`0`）与自己的恢复设备 R（`2`），但绝不可准入机器（`1`）。
- **工作区级活跃设备上限（v1 基础规则）**：任意操作应用后，工作区总活跃设备数必须 `<= 4,096`。原子机器替换不改变活跃数，因此在上限处仍可成功；其他准入在达到 4,096 时以 `device-quota-exceeded` 失败。
- **工作区级云机器上限（v1 基础规则）**：任意操作应用后，`cloudMachines` 的活跃行数必须 `<= 64`，总行数（含活跃与已退役，即累计准入次数）必须 `<= 512`。原地换钥（tag 14，`replaces != null`）消耗 `0` 个活跃名额和 `1` 个累计名额，因此在 64 台活跃时仍可成功。超限的 tag 14 准入以 `device-quota-exceeded` 失败。这两个上限独立于 4,096 台活跃设备上限，也独立于能力 2 的单成员 `32` / `128` 上限：云机器不属于任何成员实例，不计入上述任何一项。
- **组织密钥收件集合**：纪元密钥暂存与补发的收件人为**所有持钥的活跃设备**；在 v1（基础集及能力 `1`、`2`）下，所有已定义设备种类（`0 = personal`、`1 = machine`、`2 = recovery`）均持钥，语义不变。云机器不是设备：它们永远拿不到组织密钥 `K_e` 或任何 `historyPacket`，也不进入任何暂存收件集合（§15）或补发队列。
- **云机器登记表的 GA 前切换**：tag 14–16、`cloudMachines`、`cloudMachinesRoot`（§6.3）与 23 元素 `SnapshotV7`（§7.1）直接并入 v1 基础集，版本号不变（`recordVersion = 2`、`stateDigestVersion = 1`、`snapshotVersion = 7`，不新增能力码）。切换前的构建（已发布的 v5 构建，含 `v0.119.0` 与 `nightly.3`；以及截至 `8fe41cf1a`、使用 18 元素 `SnapshotV7` 的开发构建）在相同版本号下会算出不同的摘要与快照，而切换不依赖这些旧版本在本地持久保存停止状态。切换依靠本仓库之外的两个运维步骤：(1) 重建所有切换前的 E2EE 工作区并赋予新的 `genesis`，使旧客户端缓存的只是永不再推进的已退役工作区；(2) 由托管服务设置最低客户端版本门槛，拒绝切换前构建的所有在线请求。本仓库无法证明这两步是否已经执行。
- **冻结后扩展与失败即停规则**：
  - **失败即停**：未知的设备 `kind`（`>= 3`）、未知操作 tag 和未知能力码一律立即失败并停止处理。遇到未知能力码必须返回 `upgrade-required`，且在计算声明位置及其后任何位置的派生状态、授权状态摘要或密钥收件集合**之前**即停下。验证器不得跳过未知记录，也不得把未知设备 `kind` 当成任意已知 `kind` 处理。
    - *两种实现的错误码不同（都会拒绝该输入）。* TypeScript 对未知 tag 报 `unknown-operation`，对记录中的未知 `kind` 报 `invalid-operation`，对快照中的未知 `kind` 报 `canonical`。Rust 对这三种情况都报 `upgrade-required`。对已退役的 tag 2，两者都报 `unknown-operation`。
  - **`upgrade-required` 后停止授权与外发**：个人设备或机器上的宿主一旦对某个工作区遇到 `upgrade-required`，必须跨重启持久保存这一状态，直到升级后的客户端重新验证账本。处于该状态时，宿主必须做到：
    - 不得授权执行意图或定时任务（§14），不得提供机器 RPC 服务（§12），不得接受新的内容帧（§11），也不得投递任何密钥（含纪元密钥信封，§13）；
    - 不得加密或发布新的内容帧与快照（§11，草稿只留在本地），不得签发执行意图（§14），不得发送 RPC 请求（§12）、`rpc-secret` 信封（§19.2）与会话分享投递（§19.3）；
    - 立即停下正在进行的轮次。
    可以继续展示此前已验证并保存的内容，并应提示用户升级。理由：停在该不支持声明之前的旧视图看不见声明之后的“撤销 + 换代”，继续加密或授权会让已撤销设备读到新内容。
  - **按位置生效的能力扩展面**：后续声明的能力仅对声明记录之后的位置生效，验证器按各位置已生效的能力集合选择规则。后续能力可以新增以下内容：
    - 新的设备 `kind` 及其独立的 Merkle 叶子编码与绑定表项；
    - 新的状态表或新的 `stateDigestVersion`；
    - 新的快照版本；
    - “不持有组织密钥”的设备种类：这类设备不进入换代暂存的收件集合，也不进入纪元密钥补发队列。

### 4.6 Tag 12（`revokeDeviceAndPublishEpoch`）

```text
[12, targetDeviceId(32), epoch(u32 >= 1), commitment(32), historyPacket(72)]
```

- 当且仅当 tag 5（`[5, targetDeviceId]`）与随后的 tag 7（`[7, epoch, commitment, historyPacket]`）在此位置按序均有效时有效：
  - 签名者必须是 `owner` 或 `admin` 的活跃个人设备。
  - `targetDeviceId` 必须是签名者同一成员实例的另一台活跃设备（`targetDeviceId != signerDeviceId`）。
  - `epoch == currentEpoch + 1`（不溢出 `u32`），`commitment` 未曾使用，`historyPacket` 精确 72 字节。
- 状态迁移：撤销 `targetDeviceId`（若是机器则移除其活跃 `machineDevices` 映射），纪元推进至 `epoch`，记录 `(commitment, historyPacket)`，并将 `rotationRequired` 置为 `false`。
- 新纪元暂存信封的接收者集合为撤销 `targetDeviceId` *之后* 的所有持钥活跃设备（v1 下所有活跃设备种类均持钥）。

### 4.7 Tag 13（`checkpoint`）

```text
[13, parentPosition(uint), stateDigest(32)]
```

- **固定位置**：仅在从零计的位置 `pos = 129 * k`（整数 `k >= 1`，即 `129, 258, 387, ...`）有效。所有验证器必须在其他位置拒绝 tag 13，并在 `129 * k`（`k >= 1`）位置拒绝除 tag 13 外的任何操作（报错 `invalid-operation`）。
- `parentPosition` 必须等于 `pos - 1`。
- `stateDigest` 必须等于 `parentPosition` 记录应用完毕后的规范授权状态摘要（§6）。
- **权限**：任意当前活跃设备（含 `guest`、机器与恢复设备 R）均可签名 tag 13。云机器不是设备，永远不能签署 tag 13（§4.3）。
- **状态迁移**：不修改任何授权状态，仅将检查点记录的 `recordHash` 追加至哈希链。

### 4.8 Tag 14–16（云机器登记表）

平台托管的云机器记录在独立于 `devices` 的 `cloudMachines` 表中。每台历史上准入过的云机器保留一行，包含 `cloudDeviceId`、`active`、`generationId`、`machineId`、五个分量摘要（§3.3）与 97 字节 `signingPublicKey`；完整 `KeyBundle` 只在该行活跃期间保留（§6.2 `CloudMachineLeaf`、§7.1 `[18..22]`）。行永不删除。云机器没有角色，不属于任何成员实例；它们永远不签署账本记录（§4.3），永远拿不到 `K_e`（§4.5），也不计入设备上限。

- **权限（tag 14、15、16）**：签名者必须是 `owner` 或 `admin` 成员实例的活跃 `personal`（`kind = 0`）设备，否则记录以 `unauthorized` 失败。
- **Tag 14（`admitCloudMachine`）** `[14, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(cloudDeviceId(32) | null)]`：
  - `keyBundle` 按 §3.1 校验，并按 §3.2 由其派生 `cloudDeviceId`。身份与密钥唯一性按 §3.3 在 `devices ∪ cloudMachines` 范围内检查（重复以 `replay` 失败）。`possessionDigest` 绑定 §5.4 的证据。
  - **首次准入（`replaces == null`）**：`machineId` 不得在活跃的 `kind = 1` 设备中，也不得在活跃云机器中（否则 `invalid-operation`）；准入必须满足 `activeCloudMachines + 1 <= 64` 且 `lifetimeCloudMachines + 1 <= 512`（否则 `device-quota-exceeded`）。插入一条活跃行，`generationId = cloudDeviceId`。
  - **原地换钥（`replaces == oldCloudDeviceId`）**：`oldCloudDeviceId` 必须是 `cloudMachines` 中已存在的活跃行，且其 `machineId` 等于本记录的 `machineId`（否则 `invalid-operation`）；并且必须满足 `lifetimeCloudMachines + 1 <= 512`（否则 `device-quota-exceeded`）。记录原子地把 `oldCloudDeviceId` 标为非活跃，并以 `generationId = old.generationId` 插入活跃的 `cloudDeviceId`；消耗 `0` 个活跃名额和 `1` 个累计名额。tag 14 不改变 `epoch` 与 `rotationRequired`。
  - `lifetimeCloudMachines` 是 `cloudMachines` 的总行数（含活跃与已退役）；`activeCloudMachines` 是其中的活跃行数。
- **Tag 15（`revokeCloudMachine`）** `[15, targetCloudDeviceId(32)]`：`targetCloudDeviceId` 必须是 `cloudMachines` 中已存在的活跃行；目标不存在或已非活跃时以 `invalid-operation` 失败。记录把该行标为非活跃，并置 `rotationRequired = true`（与 tag 5 一致）。
- **Tag 16（`revokeCloudMachineAndPublishEpoch`）** `[16, targetCloudDeviceId(32), epoch(u32 >= 1), commitment(32), historyPacket(72)]`：当且仅当 tag 15（`[15, targetCloudDeviceId]`）与随后的 tag 7（`[7, epoch, commitment, historyPacket]`）在此位置按序均有效时有效。因此目标不存在或已非活跃时以 `invalid-operation` 失败，其余情况按 tag 7 的规则失败（`epoch == currentEpoch + 1` 且不溢出 `u32`，`commitment` 未曾使用，`historyPacket` 精确 72 字节）。状态迁移：原子地把 `targetCloudDeviceId` 标为非活跃，纪元推进至 `epoch`，记录 `(commitment, historyPacket)`，并将 `rotationRequired` 置为 `false`。新纪元的暂存收件人为持钥的活跃设备，云机器永远不是收件人。

---

## 5. 链下持有证据

准入记录（tag 1、tag 4 与 tag 14）仅携带 `possessionDigest(32)`。批准设备与托管后端在准入前各自验证完整持有证据字节，后端在工作区整个生命周期内不可变地保留原始证据字节。

### 5.1 证据信封与摘要

三种持有证据共用同一个 3 元素规范 CBOR 信封（≤ `16,384 B`，账本 CBOR 子集）：

```text
Evidence = [evidenceBody, deviceSignature(96), controlSignature(3405)]
```

令 `bodyBytes = encodeCbor(evidenceBody)`，`domain` 为对应证据类型的域字符串：
- `deviceSignature`（`bstr(96)`）：对 `domain || bodyBytes` 的 ECDSA-P384 设备签名（§2.4），以 `keyBundle[1]`（`signingPublicKey`）验签。
- `controlSignature`（`bstr(3405)`）：复合控制签名（§2.3），`ctx = domain`，`M = bodyBytes`，以 `keyBundle[0]`（`controlPublicKey`）验签。
- **证据摘要（`32 B`）**（存入 tag 1、tag 4 与 tag 14）：
  ```text
  possessionDigest = SHA-256("lody-e2ee/possess-evidence/v1\0" || encodeCbor(Evidence))
  ```

### 5.2 成员准入证据（用于 Tag 1）

- 域：`lody-e2ee/join-evidence/v1\0`
- `evidenceBody`（5 元素）：
  ```text
  [
    genesis,    // bstr(32)
    requestId,  // bstr(16)
    userId,     // bstr(32)
    keyBundle,  // KeyBundle（§3.1）
    expiresAt,  // uint（Unix UTC 毫秒）| null
  ]
  ```
- 验证器逐字段比对证据与 tag 1 记录中的 `genesis`、`requestId`、`userId`、`keyBundle`、`expiresAt` 及 `possessionDigest`。

### 5.3 设备准入证据（用于 Tag 4）

- 域：`lody-e2ee/possess/v3\0`
- `evidenceBody`：
  - `kind = 0`（个人）或 `kind = 2`（恢复）时（4 元素）：
    ```text
    [
      genesis,            // bstr(32)
      targetMembershipId, // bstr(16)
      kind,               // uint（0 | 2）
      keyBundle,          // KeyBundle（§3.1）
    ]
    ```
  - `kind = 1`（机器）时（5 元素）：
    ```text
    [
      genesis,            // bstr(32)
      targetMembershipId, // bstr(16)
      1,                  // uint（1 = machine）
      keyBundle,          // KeyBundle（§3.1）
      machineId,          // bstr(1..256)，严格 UTF-8
    ]
    ```
- 验证器逐字段比对证据与 tag 4 记录中的 `genesis`、签名者所属 `membershipId == targetMembershipId`、`kind`、`keyBundle`、`kind == 1` 时的 `machineId` 及 `possessionDigest`。

### 5.4 云机器准入证据（用于 Tag 14）

- 域：`lody-e2ee/possess-cloud/v1\0`
- `evidenceBody`（3 元素）：
  ```text
  [
    genesis,    // bstr(32)
    keyBundle,  // 云机器的 KeyBundle（§3.1）
    machineId,  // bstr(1..256)，严格 UTF-8
  ]
  ```
- 云机器用自己的密钥生成 §5.1 信封中的两个签名（`deviceSignature` 以 `keyBundle[1]` 验签，`controlSignature` 以 `keyBundle[0]` 验签），`possessionDigest` 按 §5.1 计算。
- 批准方 `owner` / `admin` 的个人设备与托管后端都要验证两个签名，并逐字节比对：`genesis` 等于工作区创世哈希，`keyBundle` 与 `machineId` 等于 tag 14 记录中的值，计算出的 `possessionDigest` 等于 tag 14 的 `possessionDigest`。托管后端在工作区整个生命周期内不可变地保留原始证据字节。

---

## 6. 规范授权状态摘要

授权状态摘要由 tag 13 检查点承诺并绑定到安全码中。它独立于快照传输格式进行版本化（`stateDigestVersion = 1`），随账本 v1 基线一同冻结。

### 6.1 RFC 9162 Merkle 树哈希（`MTH`）

对于有序字节串条目列表 $D[n] = [d_0, d_1, \dots, d_{n-1}]$，`MTH(D[n])`（32 字节）采用 RFC 9162 §2.1 与 SHA-256：

- $n = 0$：`SHA-256("")`（`e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`）
- $n = 1$：`SHA-256(0x00 || d_0)`
- $n > 1$：取严格小于 $n$ 的最大 2 的幂 $k$（$k < n \le 2k$）：
  ```text
  MTH(D[0:n]) = SHA-256(0x01 || MTH(D[0:k]) || MTH(D[k:n]))
  ```

### 6.2 各表叶子编码与排序键

每个叶子条目完全自包含（不含跨表位置下标），使未来的 Merkle 表快照传输无需修改检查点格式。

1. **`membershipsRoot`** — 历史上每个已准入成员一条，按 `membershipId`（`16 B`）无符号字节序升序排列：
   ```text
   MembershipLeaf (49 B) =
     membershipId(16) || userId(32) || roleByte(1)
   ```
   `roleByte`：`0 = removed`、`1 = owner`、`2 = admin`、`3 = member`、`4 = guest`。

2. **`devicesRoot`** — 历史上每台已准入设备一条，按 `deviceId`（`32 B`）无符号字节序升序排列：
   ```text
   DeviceLeafBase (210 B) =
     deviceId(32)
     || membershipId(16)
     || kind(1)                    // 0 = personal, 1 = machine, 2 = recovery
     || active(1)                  // 0 = retired/revoked, 1 = active
     || mlDsaKeyDigest(32)
     || controlP384KeyDigest(32)
     || signingP384KeyDigest(32)
     || encryptionKeyDigest(32)
     || transportKeyDigest(32)
   ```
   - `kind = 0` 或 `2`：`DeviceLeaf = DeviceLeafBase`（`210 B`）。
   - `kind = 1`（机器）：
     ```text
     DeviceLeaf (244 + len B) =
       DeviceLeafBase(210)
       || generationId(32)         // 当前连续原子替换链最初准入设备的 deviceId
       || u16be(len(machineId))    // 1..256
       || machineId(1..256)        // 精确 UTF-8 字节
     ```
   - `generationId` 规则：首次机器准入（`replaces == null`）时 `generationId = deviceId`；原子替换（`replaces == oldDeviceId`）时 `generationId = oldDevice.generationId`；撤销/移除后重新准入（`replaces == null`）时开启新代数 `generationId = newDeviceId`。

3. **`closedJoinsRoot`** — 每条已关闭的成员加入（tag 1）一条，按 `deviceId(32) || requestId(16)`（`48 B`）无符号字节序升序排列：
   ```text
   ClosedJoinLeaf (48 B) =
     deviceId(32) || requestId(16)
   ```

4. **`epochsRoot`** — 每个纪元 `0..currentEpoch` 一条，按 `epoch` 升序排列（`0, 1, ..., currentEpoch`）：
   - 纪元 `0`（`36 B`）：`u32be(0) || commitment(32)`
   - 普通纪元 `e >= 1`（tag 7、8、12、16，`108 B`）：`u32be(e) || commitment(32) || historyPacket(72)`
   - 放弃链接纪元 `e >= 1`（tag 11，`112 B`）：`u32be(e) || commitment(32) || baseKeyPacket(72) || u32be(baseEpoch)`

5. **`cloudMachinesRoot`** — 历史上每台已准入云机器（tag 14，含活跃与已退役）一条，按 `cloudDeviceId`（`32 B`）无符号字节序严格升序排列：
   ```text
   CloudMachineLeaf (227 + len B) =
     cloudDeviceId(32)
     || active(1)                  // 0 = retired/revoked, 1 = active
     || generationId(32)           // 当前原地换钥链最初准入时的 cloudDeviceId
     || u16be(len(machineId))      // 1..256
     || machineId(1..256)          // 精确 UTF-8 字节
     || mlDsaKeyDigest(32)
     || controlP384KeyDigest(32)
     || signingP384KeyDigest(32)
     || encryptionKeyDigest(32)
     || transportKeyDigest(32)
   ```
   - `generationId` 规则：首次准入（`replaces == null`）时 `generationId = cloudDeviceId`；原地换钥（`replaces == oldCloudDeviceId`）时 `generationId = old.generationId`；撤销后重新准入（`replaces == null`）时开启新的 `generationId`。
   - 空表的 `MTH = SHA-256("")`（§6.1）。

### 6.3 顶层摘要

```text
stateDigestInput = encodeCbor([
  1,                 // uint: stateDigestVersion = 1
  genesis,           // bstr(32)
  1,                 // uint: suiteId = 1
  position,          // uint: 状态对应的从零计位置（创世为 0；检查点 129k 为 129k-1）
  head,              // bstr(32): `position` 处的 recordHash
  rotationRequired,  // bool
  capabilities,      // 严格递增非零 u32 数组
  membershipsRoot,   // bstr(32): MembershipLeaf 的 MTH
  devicesRoot,       // bstr(32): DeviceLeaf 的 MTH
  closedJoinsRoot,   // bstr(32): ClosedJoinLeaf 的 MTH
  epochsRoot,        // bstr(32): EpochLeaf 的 MTH
  cloudMachinesRoot, // bstr(32): CloudMachineLeaf 的 MTH
])

stateDigest = SHA-256("lody-e2ee/state-digest/v1\0" || stateDigestInput)
```

`stateDigestInput` 为 12 元素数组，`cloudMachinesRoot` 位于下标 `[11]`，`stateDigestVersion` 仍为 `1`（见 §4.5 的 GA 前切换）。

---

## 7. 快照格式 v7 与分块

快照格式 v7 是检查点快照的首个传输编码，无格式大小上限，并复现规范 `stateDigest`（§6）。

### 7.1 逻辑快照编码（`SnapshotV7`）

23 元素规范 CBOR 数组（账本 CBOR 子集，表字节串仅受快照/下载总预算限制）：

```text
SnapshotV7 = [
  7,                    // [0]  uint: snapshotVersion = 7
  genesis,              // [1]  bstr(32)
  1,                    // [2]  uint: suiteId = 1
  position,             // [3]  uint: 从零计父位置（length = position + 1）
  head,                 // [4]  bstr(32): `position` 处的 recordHash
  rotationRequired,     // [5]  bool
  capabilities,         // [6]  严格递增非零 u32 数组
  membershipsTable,     // [7]  bstr: N_m * 49 B（MembershipLeaf，按 membershipId 严格升序）
  devicesTable,         // [8]  bstr: N_d * 210 B（DeviceLeafBase，按 deviceId 严格升序）
  machineBindingsTable, // [9]  bstr: 拼接 (u32be deviceIndex || generationId(32) || u16be len || machineId)，
                        //      包含全部历史机器设备（kind == 1，含已撤销/退役），每台恰好一条，非机器设备零条，按 deviceIndex 严格升序
  deviceSigningKeys,    // [10] bstr: N_d * 97 B（全部历史准入设备的 P-384 signingPublicKey，
                        //      按 devicesTable 位置对齐；公钥字节值本身不排序）
  activeControlKeys,    // [11] bstr: N_a * 2049 B（仅活跃设备的 controlPublicKey，
                        //      按 devicesTable 活跃行位置对齐；公钥字节值本身不排序）
  activeEncryptionKeys, // [12] bstr: N_a * 1216 B（仅活跃设备的 encryptionPublicKey，
                        //      按 devicesTable 活跃行位置对齐；公钥字节值本身不排序）
  activeTransportKeys,  // [13] bstr: N_a * 32 B（仅活跃设备的 transportPublicKey，
                        //      按 devicesTable 活跃行位置对齐；公钥字节值本身不排序）
  closedJoinsTable,     // [14] bstr: N_j * 48 B（ClosedJoinLeaf，按 deviceId || requestId 严格升序）
  epochCommitments,     // [15] bstr: (E + 1) * 32 B（按纪元 0..E 位置索引；承诺值本身不排序）
  epochHistoryPackets,  // [16] bstr: E * 72 B（按纪元 1..E 占第 e - 1 个槽位；tag 11 的 baseKeyPacket
                        //      同样占第 e - 1 个槽位，并与 [17] 一起还原 §6.2 的 EpochLeaf）
  abandonmentLinks,     // [17] bstr: N_ab * 8 B（u32be epoch || u32be baseEpoch，按 epoch 严格升序）
  cloudMachinesTable,   // [18] bstr: 拼接全部历史云机器（含活跃与已退役）的 CloudMachineLeaf 行（§6.2，每行 227 + len B），
                        //      按 cloudDeviceId 严格升序
  cloudMachineSigningKeys,   // [19] bstr: N_c * 97 B（[18] 每一行的 P-384 signingPublicKey，
                             //      按 cloudMachinesTable 位置对齐）
  activeCloudControlKeys,    // [20] bstr: N_ca * 2049 B（仅活跃云机器的 controlPublicKey，
                             //      按 cloudMachinesTable 活跃行位置对齐）
  activeCloudEncryptionKeys, // [21] bstr: N_ca * 1216 B（仅活跃云机器的 encryptionPublicKey，
                             //      按 cloudMachinesTable 活跃行位置对齐）
  activeCloudTransportKeys,  // [22] bstr: N_ca * 32 B（仅活跃云机器的 transportPublicKey，
                             //      按 cloudMachinesTable 活跃行位置对齐）
]
```

**解码校验规则：**
1. **版本与能力检查（与全量重放一致）**：若 `snapshotVersion > 7`，必须立即返回 `upgrade-required`（不得报 `unknown-version`）并进入 §4.5 的停止状态；`snapshotVersion < 7` 仍报 `unknown-version`。对于 `snapshotVersion == 7`，校验 `capabilities` 为严格递增非零 `u32`（至多 16 项）；遇到本客户端不支持的任何能力码，必须立即返回 `upgrade-required` 并进入 §4.5 的停止状态。随后，`suiteId != 1` 报 `unknown-version`；`position >= 1` 但未同时包含能力 `1` 和 `2` 时报 `invalid-operation`（§4.5）。
2. **表排序与位置对齐**：
   - 按键排序的表（`[7] membershipsTable` 按 `membershipId`、`[8] devicesTable` 按 `deviceId`、`[9] machineBindingsTable` 按 `deviceIndex`、`[14] closedJoinsTable` 按 `deviceId || requestId`、`[17] abandonmentLinks` 按 `epoch`、`[18] cloudMachinesTable` 按 `cloudDeviceId`）必须严格升序且无重复。
   - 按位置对齐的列（`[10]`–`[13]`、`[15]`、`[16]`、`[19]`–`[22]`）**绝不**要求值本身递增，仅核对精确行数（`N_d`、`N_a`、`E + 1`、`E`、`N_c`、`N_ca`，其中 `N_c` 为 `[18]` 的行数，`N_ca` 为其中活跃行数）、对应关系与下文摘要。`N_c == 0` 时 `[18]`–`[22]` 均为空 `bstr`。*（需包含此类测试向量：两台设备的 `deviceId` 升序，但原始公钥字节降序。）*
   - `[9] machineBindingsTable` 必须对 `devicesTable` 中每一行 `kind == 1` 的设备（含已撤销）恰好有一条记录，对其余设备零条记录。
   - `[16] epochHistoryPackets` 第 `e - 1` 个槽位存放纪元 `e` 的 72 字节历史包（无论来自 tag 7、8、11、12 或 16）；当 `[17] abandonmentLinks` 存在 `(e, baseEpoch)` 时，纪元 `e` 的 §6.2 `EpochLeaf` 还原为 112 字节形式 `u32be(e) || commitment || packet || u32be(baseEpoch)`。
3. **结构不变量**：`N_a <= 4,096`、`N_ca <= 64`、`N_c <= 512`、`N_m >= 1`、唯一 `owner` 且至少有一台活跃个人或恢复设备、活跃 `userId` 唯一、活跃 `machineId` 在活跃 `kind = 1` 设备与 `[18]` 活跃行合并范围内唯一、`epochCommitments` 唯一、`abandonmentLinks` 合法（非空时须已声明能力 2；每条须满足 `baseEpoch < epoch - 1`，且 `baseEpoch` 未被更早的链接放弃），且 `N_j == N_m - 1`。每台设备的 `membershipId` 必须存在于 `[7]`，活跃设备不得属于 `removed` 成员实例，每条已关闭加入的 `deviceId` 必须存在于 `[8]`。*（`N_j == N_m - 1` 的前提：创世记录创建恰好一个无 tag 1 加入记录的成员实例，此后每个新成员实例均由 tag 1 创建并记录恰好一条已关闭加入，且成员实例与已关闭加入记录均永不删除。）*
4. 对全部 `N_d` 台设备：按 §2.2 严格校验 `deviceSigningKeys[i]`，并验证 `SHA-256(deviceSigningKeys[i]) == signingP384KeyDigest`。对全部 `N_c` 台云机器同样处理：按 §2.2 严格校验 `cloudMachineSigningKeys[i]`，并验证 `SHA-256(cloudMachineSigningKeys[i])` 等于 `[18]` 第 `i` 行的 `signingP384KeyDigest`。
5. 对全部 `N_a` 台活跃设备：按 §3.1 校验 `activeControlKeys[a]`、`activeEncryptionKeys[a]` 与 `activeTransportKeys[a]`（含 `controlP384 != signingP384`），验证其余四个分量摘要匹配 `devicesTable`，并验证按 §3.2 重算的 `deviceId` 匹配 `devicesTable`。对全部 `N_ca` 台活跃云机器同样处理：按 §3.1 校验由 `[19]`–`[22]` 组成的完整 `KeyBundle`，验证其余四个分量摘要匹配其 `[18]` 行，并验证按 §3.2 重算的 `cloudDeviceId` 匹配该行。
6. 验证 `devicesTable` 全部 `N_d` 行与 `cloudMachinesTable` 全部 `N_c` 行合在一起满足全局身份与分量密钥唯一性（§3.3）。
7. 从解码后的表（含 `cloudMachinesRoot`）重算 `stateDigest`（§6），验证其等于目标检查点的 `stateDigest`。

失败码：除规则 1 已写明的错误码外，规则 2–3 为 `canonical`，规则 4–5 为 `invalid-key`，规则 6 为 `replay`，规则 7 为 `state-digest-mismatch`。`SnapshotManifestV7`（§7.2）与 `RetainedStateV7`（§8.1，内嵌 23 元素 `SnapshotV7`）的结构不变。

### 7.2 分块（`<= 2 MiB`）

- `MAX_SNAPSHOT_CHUNK_BYTES = 2,097,152`（2 MiB）。
- 将 `snapshotBytes = encodeCbor(SnapshotV7)` 切分为 `totalChunks = ceil(snapshotBytes.length / 2,097,152)` 个连续切片：块 `0 .. totalChunks - 2` 恰好 `2,097,152` 字节，末块为 `1 .. 2,097,152` 字节。
- **分块清单**（规范 CBOR，在拉取分块前获取，使客户端在流式下载前即可检查下载预算）：
  ```text
  SnapshotManifestV7 = [
    7,            // uint: snapshotVersion = 7
    stateDigest,  // bstr(32)
    totalBytes,   // uint (> 0)
    chunkSize,    // uint (== 2,097,152)
    chunkDigests, // bstr: totalChunks * 32 B
  ]
  ```
  索引 `i`（`0 <= i < totalChunks`）处的 32 字节摘要为：
  ```text
  chunkDigest[i] = SHA-256("lody-e2ee/snapshot-chunk/v1\0" || u32be(i) || chunkBytes[i])
  ```
- **下载预算执行（同时覆盖传输接收、清单本身与分块）**：
  1. 令 `B` 为客户端本地下载预算：
     - **已认证检查点位置 `p`** —— 所有入口统一定义为 `p = parentPosition + 1 = checkpointPosition`（机器配对、链接邀请与邮件补锚直接取 `p = checkpointPosition`；账号配对先用批准 MAC 固定的 `admissionRecordHash` 核对准入原件，再沿 `previousHash` 严格回溯到最近的 `tag 13` 检查点或创世记录，取 `p = parentPosition + 1 = checkpointPosition`）：统一按 **`B = (p + 1) * 4,096 B`** 计算。
     - **未认证邮件邀请首次使用**（发生在 `tag 1` 提交**之后**，仅因缺少带外认证锚点）：`B = EMAIL_FIRST_USE_SNAPSHOT_BUDGET_BYTES = 33,554,432`（**32 MiB**，`maxChunks = 16`，清单字节上限 `64 + 16 * 32 = 576 B`），且最新检查点之后的未认证尾段下载上限为 **`<= 128` 条记录且 `<= 8 MiB`**（一个热段）。若客户端追上链头之前出现了更新的检查点，可以从该检查点重新开始，至多两次，每次使用全新预算。若服务端通告的快照超过 `B`，必须以 `snapshot-budget-exceeded` 闭门失败（绝不按服务端响应头抬高 `B`）。因 `tag 1` 已经提交（重新走一份新链接邀请会被账本当作 `replay` 拒绝），恢复路径为**由管理员在带外提供原准入（`tag 1`）之前最近的检查点锚点** `(genesisHash, checkpointPosition, checkpointHash)`（若此前无检查点则为创世 `0`）：客户端保留原有密钥材料、请求、设备与 membership，按 `p = checkpointPosition` 解锁 `B = (p + 1) * 4,096 B`，从该检查点开始重放并核对原请求、成员实例和本设备公钥，再追到当前链头，`tag 1` 只提交一次。
     - *预算取舍（邮件首次使用）：* **16 MiB**（`8` 块）虽与规划预算一致，但满载 4,096 台活跃设备（约 14 MiB）的工作区在正常轮换约 4 年后即会误拒；**64 MiB**（`32` 块）会使移动端的未认证内存 DoS 风险翻倍（CBOR 解码峰值约为传输体积的 2–3 倍）。**32 MiB（推荐）** 可覆盖满载 4,096 台活跃设备外加 10 年以上的历史设备与纪元增长（约 18 MiB 余量），同时将移动端首次未认证下载控制在安全上限内。
     - 由此推出 `maxChunks = ceil(B / 2,097,152)`，对**清单响应本身**单独限长为 `64 + maxChunks * 32` 原始字节（32 MiB 邮件预算下 **`<= 576 B`**），在读体前与流式读取过程中执行（清单字节不计入分块预算 `B`）。流式 HTTP 快照路由（`manifest` / `chunks`）与 `history`（`fromIndex`）契约见[检查点加入](snapshot-join.zh.md#快照读取接口cloud-api)。
  2. 解码清单后，若 `snapshotVersion > 7`，必须立即返回 `upgrade-required`（不得报 `unknown-version`）并进入 §4.5 的停止状态（`snapshotVersion < 7` 仍报 `unknown-version`）；否则要求 `0 < totalBytes <= B`、`chunkSize == 2,097,152`、`totalChunks = ceil(totalBytes / 2,097,152)`，且 `chunkDigests.length == totalChunks * 32`。
  3. 预算 `B` 限制的是**快照大小**（`totalBytes <= B`）；已保留的分块字节数绝不超过 `totalBytes`。每块 `i` 从 HTTP 分块路由流式读取时，一旦超过该块的预期长度立即中止；要求精确字节长度（`i < totalChunks - 1` 时为 `2,097,152`；末块为 `totalBytes - (totalChunks - 1) * 2,097,152`），并校验 `chunkDigest[i]` 后再保留该分块。
     - **传输上限（独立于 `B`）**：共享客户端下载器（`packages/e2ee-client`）把单次下载从网络收到的分块字节数（含重试，不含清单字节）限制在 `min(3 * B, max(3 * totalBytes, 4 MiB))` 以内，超出则以 `oversize` 失败。它在字节到达时立即计入，被拒绝或中止的分块也不退还；剩余额度不足以覆盖下一块时不发请求。每块至多尝试 3 次；已验证的分块会保留给后续下载使用，后续下载使用全新的传输上限。
     - **响应头**：读取清单或分块响应体之前，共享客户端下载器会拒绝非 `identity` 的 `Content-Encoding`，以及缺失、非法或超限的 `Content-Length`。
     - *适用范围*：以上传输上限与响应头规则只描述共享客户端下载器，不对其他快照读取器作任何说明。
     - *Rust 客户端*：`apps/cli-rs` 中的宿主（含移动端库）目前不下载快照，而是从创世记录开始重放账本，因此步骤 1–4 不在其中运行。
  4. 收齐全部 `totalChunks` 块（保留字节数 `== totalBytes`）后，拼接 `snapshotBytes`、解码 `SnapshotV7`，仅在重算的 `stateDigest` 匹配后原子替换本地快照与锚点。

---

## 8. 本地保留状态 v7

本地保留状态仅限单方本地持久化，不跨方交换。

### 8.1 编码（`RetainedStateV7`）

7 元素规范 CBOR 数组（同一账本 CBOR 子集，无格式大小上限）。调用方可设置本地字节预算；解码默认为 `max(64 MiB, (position + 2) * 4,096 B + 16 MiB)`，编码默认为 `max(64 MiB, (position + 2) * 4,096 B + 32 * K + len(epochPublications) + 4,096 B)`：

```text
RetainedStateV7 = [
  7,                  // [0] uint: retainedVersion = 7
  snapshotV7,         // [1] SnapshotV7 数组（§7.1）
  verificationSource, // [2] uint: 0 = full-history, 1 = checkpoint-join
  joinAnchor,         // [3] null（verificationSource == 0 时）
                      //     或 [anchorPosition(uint), anchorHead(32), anchorStateDigest(32)]（为 1 时）
  hashesOffset,       // [4] uint: hashes[0] 对应的从零计位置
  hashes,             // [5] bstr: K * 32 B 已验证连续记录哈希（K >= 1，hashesOffset + K - 1 == position）
  epochPublications,  // [6] bstr: 拼接 (u32be epoch || u16be recordLen || recordBytes)，按 epoch 升序
]
```

### 8.2 完整性校验决定：沿用规范 `stateDigest`

- **决定**：`exportVerifiedState(view, budget?)` 返回 `{ bytes, genesis, head, length, stateDigest }`，其中 `stateDigest` 为规范摘要（§6）；`restoreVerifiedState({ bytes, genesis, head, length, stateDigest?, budget? })`（`position = length - 1`）遇到更高的 `retainedVersion > 7` 或内嵌快照 `snapshotVersion > 7` 时必须立即返回 `upgrade-required`（不得报 `unknown-version`）并进入 §4.5 的停止状态，执行与全量重放相同的能力检查（遇到不支持的能力返回 `upgrade-required` 并停止），并在调用方传入 `stateDigest` 时从解码后的 `snapshotV7` 表重算同一规范 `stateDigest`，不一致则返回 `state-digest-mismatch`。由于这些字节是本设备自己写入的，恢复时会执行 §7.1 的结构、摘要与唯一性规则，但不重复状态首次验证时已做过的严格曲线点、X-Wing 与 Ed25519 公钥校验（§2.2、§3.1）。
- **理由与历史 `hashes` 完整性**：检查点、安全码与本地保留状态恢复三处统一使用唯一 `stateDigest` 定义，避免引入第二套摘要约定；启动时重算 Merkle 树的开销与行数成线性关系（一次 Node.js 实测中，TypeScript SHA-256 处理 4,096 行设备约需 35–80 ms）。由于 `stateDigest` 仅覆盖 `position` 处的 `head` 而未覆盖历史位置的 `hashes[i]`（`i < position`），机器在依据恢复状态中的历史 `hashes[i]` 对某条分叉声明触发暂停之前，必须采用以下两种做法之一：（a）在恢复时从固定加入锚点（或创世）与已保存的后续记录重建 `hashes`；或（b）在触发暂停前，先沿已保存记录的 `previousHash` 链从 `head` 反向复核至位置 `i`。本地元信息（`verificationSource`、`joinAnchor`、`hashes`、`epochPublications`）在解码时亦执行结构不变量检查（`hashes.at(-1) == head`、`hashesOffset + K - 1 == position`、`epochPublications` 哈希包含于 `hashes`）。

---

## 9. 恢复包 formatVersion 2

恢复保险库外层文件（`["vault-v1", 1, vaultId, serviceLocator, U]`）、条目/索引加密以及 `lody-e2ee/recovery-credential/v2\0` HKDF 保持不变。仅解密后的工作区恢复包明文（规范 DAG-CBOR map，≤ `262,144 B`）升至 `formatVersion: 2`。核心库仅接受 `formatVersion: 2`（无 v1 读取器）。

| Map 键 | CBOR 类型 | 长度 / 约束 | 含义 |
| --- | --- | --- | --- |
| `formatVersion` | `uint` | 字面量 `2` | 恢复包模式版本 |
| `genesis` | `tstr` | 64 位小写 hex | 工作区创世哈希（`32 B`） |
| `membershipId` | `tstr` | 32 位小写 hex | 用户成员实例 ID（`16 B`） |
| `deviceId` | `tstr` | 64 位小写 hex | R 的 `deviceId`（`32 B`），导入时交叉校验 |
| `signatureSeed` | `bstr` | 精确 `32 B` | R 的随机签名种子（§2.1） |
| `transportPublic` | `bstr` | 精确 `32 B` | R 的 Ed25519 **传输**公钥（由 v1 `signingPublic` 改名） |
| `transportPrivate` | `bstr` | 精确 `48 B` | 精确 48 字节 RFC 8410 PKCS#8 v1 Ed25519 私钥（`30 2e 02 01 00 30 05 06 03 2b 65 70 04 22 04 20 \|\| transportSeed(32)`），R 的**传输**密钥（由 v1 `signingPrivate` 改名） |
| `encryptionPublic` | `bstr` | 精确 `1,216 B` | R 的 X-Wing 公钥 |
| `encryptionPrivate` | `bstr` | 精确 `32 B` | R 的 X-Wing 种子 |
| `credentialSecret` | `bstr` | 精确 `32 B` | 用于 `lody-e2ee/recovery-credential/v2\0` 的独立 32 字节秘密 |
| `generation` | `uint` | `>= 0` | 恢复设备代数计数器 |
| `trust` | `map` | `{ source: tstr(1..2048), genesisRecord: bstr(<= 8192), head: tstr(64 hex), length: uint(>= 1) }` | 已认证账本信任锚（`genesisRecord` 为 v2 创世记录）。`source` 的长度上限在 Rust 中按 UTF-8 字节计，在 TypeScript 中按 UTF-16 码元计 |

**导入校验**：从 `signatureSeed` 派生 `controlPublicKey` 与 `signingPublicKey`；从 `transportPrivate` 派生 Ed25519 公钥并校验等于 `transportPublic`；从 `encryptionPrivate` 派生 X-Wing 公钥并校验等于 `encryptionPublic`；按 §3.2 重算 `deviceId` 并校验等于 `deviceId`。使用后擦除 `signatureSeed`、`transportPrivate`、`encryptionPrivate` 与 `credentialSecret`。

---

## 10. 托管用途与 Node 托管正文

### 10.1 客户端托管（Web、iOS、Android）

本地包装 v1 线缆格式（`0x01 || nonce[12] || ciphertext || tag[16]`）与 AAD 元组保持不变，仅 `device` 改为 `deviceId(32)`：

```text
ClientCustodyAad = encodeDagCbor([
  "lody-e2ee/client-custody/v1\0",
  1,
  accountId,      // tstr
  workspaceId,    // tstr
  genesis,        // bstr(32)
  deviceId,       // bstr(32)
  installationId, // tstr（64 位小写 hex）
  purpose,        // tstr（下表 6 个封闭用途之一）
])
```

这是 Web 客户端和下文所列 Capacitor 移动端插件的包装格式。原生 iOS 与 Android 应用用各自的格式保护本地密钥，本节不定义这些格式（各运行时用哪种见[客户端保管](client-custody.zh.md)，标签见 §20）。

**关于 `signing-private-key` 是否改名的决定**：**改名为 `transport-private-key`**，同时新增 `signature-seed`。

**理由**：
1. 当前无任何生产加密工作区；新增 `signature-seed` 本就必须修改 `CLIENT_KEY_PURPOSES`、共享测试向量（`client-custody-vector.json`）以及 iOS/Android 两个原生钥匙串插件（`LodyKekCustody.swift`、`LodyKekCustody.java`）。
2. 若将今后仅存放 Ed25519 传输种子（绝不可用于 E2EE 签名）的用途继续命名为 `signing-private-key`，并与 `signature-seed` 并存，会给后续维护与外部安全审计制造永久性误导风险。

**封闭的 6 个用途集合：**

| 用途字符串 | 分类 | 包装载荷 |
| --- | --- | --- |
| `signature-seed` | 身份原件 | `32 B` 随机签名种子（§2.1） |
| `transport-private-key` | 身份原件 | `32 B` Ed25519 传输种子（替代原 `signing-private-key`） |
| `encryption-private-key` | 身份原件 | `32 B` X-Wing 种子 |
| `device-credential` | 身份原件 | 设备访问凭据字节 |
| `installed-epoch-key` | 纪元密钥 | `161 B` 绑定载荷（见下） |
| `rotation-candidate` | 轮换 | `271 + len(record)` B 绑定载荷（见下） |

**纪元类用途的内层绑定明文布局**（客户端托管与 Node 托管共用同一内层布局，`device` 改为 `deviceId(32)`）：
- **`installed-epoch-key`（固定 `161 B`；存储的受保护数据块至多 `MAX_PROTECTED_EPOCH_BYTES = 8,192`）**：
  ```text
  InstalledEpochKeyBody (161 B) =
    "lody-e2ee/local-epoch-key/v1\0" (29 B)
    || genesis(32)
    || deviceId(32)
    || epoch(u32be)
    || commitment(32)
    || epochKey(32)
  ```
  解包时，core 核对精确长度、用途前缀、`genesis`、`deviceId`、`epoch` 与已验证账本中的 `commitment`，并必须用末尾的 `epochKey` 重新计算承诺 `commitEpochKey(genesis, epoch, epochKey)`（`epoch == 0` 时按 §4.2 为 `SHA-256("lody-e2ee/epoch-key/v1\0" || epochKey(32))`；`epoch > 0` 时为 `SHA-256("lody-e2ee/epoch-key/v1\0" || genesis(32) || epoch(u32be) || epochKey(32))`，与 `packages/e2ee-core/src/internal/keys/history.ts` 一致），要求与 `commitment` 逐字节相等后方返回 `epochKey`。
- **`rotation-candidate`（`271 + len(record)` B；存储的受保护数据块至多 `MAX_BLOB = 24,576`）**：
  ```text
  RotationCandidateBody (271 + len(record) B) =
    "lody-e2ee/local-epoch-candidate/v1\0" (35 B)
    || genesis(32)
    || deviceId(32)
    || parentHash(32)
    || commitment(32)
    || recordHash(32)
    || SHA-256(envelopesCbor)(32)
    || parentCount(u32be)
    || epoch(u32be)
    || recordLen(u32be)
    || record(recordLen B，tag 7、8、11、12 或 16)
    || epochKey(32)
  ```
  其中 `envelopesCbor` 是将按原始收件人 `recipientDeviceId` 严格升序排列的 `[[recipientDeviceId(32), frameBytes], ...]` 编成的规范 CBOR（与 `packages/e2ee-core/src/internal/keys/publisher.ts` 的 `encodeCandidateEnvelopesCbor` 一致，`MAX_BYTES = 8 MiB`、`MAX_ARRAY_LENGTH = 4,096`；元素均为原始 32 字节 `bstr` 与原始信封 `bstr`，而非 §15 暂存请求里的十六进制字符串）。解包时，core 核对精确长度以及整个 `239 + recordLen` B 头部与记录前缀与持久化候选行逐字节一致，并必须用末尾的 `epochKey` 重新计算承诺 `commitEpochKey(genesis, epoch, epochKey)`，要求与 `commitment` 逐字节相等后方返回/使用 `epochKey`。

### 10.1.1 设备本地绑定槽位

所有设备本地绑定都用 `deviceId(32)`（§3.2）标识设备，绝不使用 Ed25519 传输公钥或其他任何公钥。范围包括 `ClientCustodyAad` 的设备槽位、`InstalledEpochKeyBody` 与 `RotationCandidateBody` 的设备槽位，以及绑定到单一工作区与设备的各个 Node SQLite 存储的设备列（`installed_key_meta.recipient`、`epoch_rotation_meta.publisher`，以及分发、接收与修复日志的 `sender` / `recipient`），以小写 hex 存储。客户端与 CLI 不迁移、也不读取按更早绑定写入的本地数据（共享 Rust 库中有转换函数 `import_legacy_custody`，但没有任何 Lody 宿主调用）：工作区匹配而设备槽位不同的存储按本地密钥数据不兼容失败，绝不当作账本结论。共享字节由 `device-local-binding-vector.json` 固定，其中 `deviceId` 与同一 KeyBundle 的传输公钥不同，因此两者互换会改变字节。

### 10.2 Node 托管（桌面端与 CLI）

- **密封数据块**（所有 Node 托管数据块共用，总长至多 `32,768 B`）：
  ```text
  NodeCustodyBlob = Header || XChaCha20-Poly1305(KEK, nonce, AAD = Header).ciphertext || tag(16)
  Header          = "lody-e2ee/desktop-custody/v1\0" || u16be(len(context)) || context || nonce(24)
  ```
  `context` 对设备正文为下文的 `NodeDeviceAad`；对 §10.1 的两种纪元正文为去掉末尾 32 字节密钥后的正文；对 `32 B` 设备访问凭据为 `"lody-e2ee/local-device-credential/v1\0" || genesis(32) || deviceId(32)`。Rust 客户端与 Rust CLI 使用同样的封装。

- **设备正文（`112 B`，由 `80 B` 扩展）**：
  ```text
  NodeDeviceBody (112 B) =
    transportEd25519Pkcs8(48)   // RFC 8410 PKCS#8 v1 Ed25519 私钥（16 B 前缀 || 32 B 传输种子）
    || encryptionXWingSeed(32)  // X-Wing 32 字节种子
    || signatureSeed(32)        // 签名 32 字节种子
  ```
- **设备 AAD 上下文**（因设备标识从 Ed25519 公钥改为 `deviceId` 且正文增至 112 B，域升至 `v2`）：
  ```text
  NodeDeviceAad =
    "lody-e2ee/local-device/v2\0"
    || genesis(32)
    || deviceId(32)
    || encryptionPublicKey(1216)
    || kindByte(1)              // 0 = personal, 1 = machine
  ```
  TypeScript 的 Node 托管仅在 KEK 受 `os-keystore` 保护时接受 `personal` 类型；`machine` 类型还接受 `file` 保护。

---

## 11. 内容帧 v1

内容帧 v1 取代内容帧 v0，Lody 客户端与 CLI 不保留 v0 读取器。共享 Rust 库仍含供其他协议配置使用的 v0 编解码；Lody 配置选用 v1。

### 11.1 线缆布局

- **非快照用途（`1, 3, 5, 6, 7, 8, 9, 10, 11`）**：
  ```text
  HeaderPrefix (39 B) =
    version(u8 = 1)
    || orgEpoch(u32be)
    || docEpoch(u16be = 0)
    || signerDeviceId(32)

  ContentFrameV1 =
    HeaderPrefix(39)
    || nonce(24)
    || ciphertext
    || tag(16)
    || deviceSignature(96)
  ```
  固定开销：`39 + 24 + 16 + 96 = 175 B`（原 `143 B`）。最大明文：`MAX_CONTENT_BYTES = 16,777,216 B`（16 MiB）。

- **快照用途（`2 = doc-snapshot`、`4 = flock-snapshot`）**：
  ```text
  SnapshotHeaderPrefix (39 + 2 + len B) =
    version(u8 = 1)
    || orgEpoch(u32be)
    || docEpoch(u16be = 0)
    || signerDeviceId(32)
    || u16be(len(continuationOffset))
    || continuationOffset(1..65535 字节，0x21..0x7e 可打印非空白 ASCII，排除 "now" 与 "-1")
  ```
  总开销：`175 + 2 + len(continuationOffset)` 字节。在 SDK 的 4,096 字节密封开销上限下，`continuationOffset` 最大长度为 `3,918 B`（原 `3,950 B`）：`4,096 - 175 - 2 - 1`，最后 1 字节是 Streams 绑定自身的头部标记。

### 11.2 上下文、密钥派生、AAD 与签名（`/v1` 域）

- 规范文档上下文：
  ```text
  D = genesis(32) || orgEpoch(u32be) || docEpoch(u16be = 0) || u16be(len(resource)) || resource(1..1024 字节，0x21..0x7e)
  ```
- 完整认证上下文：
  ```text
  C = D || purposeCode(u8)
  ```
  用途码：`1=doc-update`、`2=doc-snapshot`、`3=flock-update`、`4=flock-snapshot`、`5=blob`、`6=epoch-history`、`7=presence`*（保留，MVP 不用）*、`8=rpc-request`、`9=rpc-response`、`10=roost-update`、`11=notification`。
- **密钥派生**（HKDF-SHA-256，32 字节 XChaCha20-Poly1305 密钥）：
  - Salt：`lody-content-hkdf/v1\0`
  - 文档用途（`1, 2, 3, 4, 10`）：`info = "lody-document-key/v1\0" || D`
  - 其他用途（`5, 6, 7, 8, 9, 11`）：`info = "lody-content-key/v1\0" || C`
- **AEAD AAD**（`additionalData` 为可选外部绑定，`0..1024 B`）：
  - 空或无 `additionalData`：`lody-content-aad/v1\0 || C || headerPrefix`
  - 非空 `additionalData`：`lody-content-aad-bound/v1\0 || C || u16be(len(additionalData)) || additionalData || headerPrefix`
- **设备签名（`96 B`，ECDSA-P384/SHA-384 low-S，§2.4）**：
  令 `unsignedFrame = headerPrefix || nonce(24) || ciphertext || tag(16)`。
  - 空或无 `additionalData`：签名 `lody-content-signature/v1\0 || C || unsignedFrame`
  - 非空 `additionalData`：签名 `lody-content-signature-bound/v1\0 || C || u16be(len(additionalData)) || additionalData || unsignedFrame`
- 读取方在已验证账本 `deviceHistory` 中按 `signerDeviceId` 查找注册的 97 字节 `signingPublicKey`，先执行严格 P-384 前置校验（§2.2）与验签，再执行 AEAD 解密。唯一例外是只持有子密钥的通知接收方（§12.1）。

---

## 12. 实时 RPC 帧

- 传输信封：内容帧 v1（§11），`docEpoch = 0`，无 `additionalData`，用途 `8`（`rpc-request`）或 `9`（`rpc-response`），资源为 `rpc:<unpadded-base64url(machineIdUtf8)>`（`rpc:` 后 `2..342` 字节 ASCII，总长至多 `346` 字节）。
- 整帧上限：`<= 1,048,576 B`（1 MiB，不变）。
- 最大明文 RPC 正文：`1,048,576 - 175 = 1,048,401 B`（原 `1,048,433 B`）。
- **明文正文布局**（不变；无符号大端，`u64 <= 2^53-1`）：
  - **请求（用途 `8`）**：`version(u8 = 0) || requestId(16) || expiresAt(u64be) || u16be(len(method)) || method(1..128 字节，0x21..0x7e) || u32be(len(params)) || params`（长度 `31 + len(method) + len(params) <= 1,048,401`）。
  - **响应（用途 `9`）**：`version(u8 = 0) || requestId(16) || requestDigest(32) || kind(u8: 0=progress, 1=success, 2=error) || sequence(u32be) || u32be(len(payload)) || payload`（长度 `58 + len(payload) <= 1,048,401`），其中 `requestDigest = SHA-256(完整已签名 ContentFrameV1 请求)`。
  - **错误载荷（`kind == 2`）**：`u16be(len(code)) || code(1..64 字节，[A-Za-z0-9_-]) || u32be(len(detail)) || detail`（长度 `6 + len(code) + len(detail) <= 1,048,343`）。

---

### 12.1 通知帧（用途 `11`）

加密工作区的推送通知携带一个 Content Frame v1，推送中继和平台推送服务只能看到密文与通用兜底文案。帧与其他实时用途一样由设备签名；只持有下述通知子密钥的接收方可仅用 AEAD 打开。

- 范围：`docEpoch = 0`，资源 `notification`，用途 `11`，`genesis` 与 `epoch` 取封装所用的工作区纪元。密钥为普通非文档叶子密钥，`info = "lody-content-key/v1\0" || C`。这 32 字节即**通知子密钥**；客户端（如通知扩展）可只保存它而不保存纪元密钥，它无法打开其他用途或其他纪元的内容。
- `additionalData`（必选绑定）：`"lody-notification/v1\0" || u16be(len) || recipientUserId || u16be(len) || eventId`，UTF-8，每个 id `1..256 B`。`eventId` 与中继随帧下发的值相同。
- 明文：UTF-8 JSON `{"v":1,"title":string,"body":string}`；`title <= 240 B`、`body <= 600 B`（UTF-8）。固定 JSON 为 `28 B`，因此不含 JSON 转义的文本得到的帧至多 `175 + 28 + 240 + 600 = 1,043 B`，即 1,391 个 base64url 字符，可放入 4,096 B 的 APNs 或 FCM 载荷。*已知缺口：* 上限针对转义前的文本，编码器不限制转义后的 JSON 长度。充满控制字符的文本（每个转义为 6 字节）可能产生约 5.2 KB 的帧，放不进该载荷。接收方拒绝其他版本或超长文本。
- 信任：仅 AEAD 只能证明持有纪元（或子密钥）者生成了文本，不能证明是哪台设备；宿主能验证时应对照账本签名者验签。通知文本仅用于展示，不授予任何权限。
- 实现状态：编解码器与 iOS、Android 接收端已存在，但本仓库尚无任何宿主封装通知帧。
- 参考向量：`packages/e2ee-core/test/notification-v1-vector.json`，由独立 Python 实现生成。

## 13. 纪元密钥信封（`epoch-env/v3`）

- **规范 CBOR AAD**（账本 CBOR 子集，4 元素数组）：
  ```text
  EpochEnvAad = encodeCbor([
    genesis,           // bstr(32)
    epoch,             // uint (u32)
    senderDeviceId,    // bstr(32)
    recipientDeviceId, // bstr(32)
  ])
  ```
- **HPKE Base 模式**（不变）：X-Wing（`0x647A`）/ HKDF-SHA-256 / ChaCha20Poly1305，`info = "lody-e2ee/hpke-epoch/v2\0"`，`aad = EpochEnvAad`，向接收方 1,216 字节 `encryptionPublicKey` 密封 32 字节纪元密钥，输出 `enc(1,120 B)` 与 `ct(48 B)`。
- **线缆帧**（`<= 2,048 B`）：
  ```text
  EpochEnvelopeV3 = EpochEnvAad || enc(1120) || ct(48) || deviceSignature(96)
  ```
  - `EpochEnvAad` 之后固定开销：`1,120 + 48 + 96 = 1,264 B`（原 `1,232 B`）。
  - `deviceSignature`（`96 B`，ECDSA-P384/SHA-384 low-S，§2.4）：发送方用 `signingPublicKey` 对 `"lody-e2ee/epoch-env/v3\0" || EpochEnvAad || enc(1120) || ct(48)` 签名。

---

## 14. 执行意图 v2 与定时任务声明

执行意图覆盖成员输入（`kind = 1`）、机器输入（`kind = 2`）、定时任务声明（`kind = 3`）和加密 Roost 权限批复（`kind = 4`）。每条 v2 意图均携带 40 字节账本声明（`ledgerPosition(8) || ledgerHead(32)`）；定时任务声明携带签名当时的账本声明。

### 14.1 签名输入

```text
ExecutionIntentV2SigningBytes =
  "lody-e2ee/execution-intent/v2\0"
  || kind(u8: 1 | 2 | 3 | 4)
  || genesis(32)
  || u16be(len(workspaceId))     || workspaceId(utf8, 0..1024)
  || u16be(len(targetMachineId)) || targetMachineId(utf8, 0..1024)
  || u16be(len(scope))           || scope(utf8, 0..1024)
  || u16be(len(messageId))       || messageId(utf8, 0..1024)
  || contentDigest(32)           // 规范内容的 SHA-256
  || ledgerPosition(u64be)       // 从零计的已验证账本位置（0..2^53-1）
  || ledgerHead(32)              // ledgerPosition 处的已验证 recordHash
```

由设备 `signingPublicKey` 签名（ECDSA-P384/SHA-384 low-S，`96 B`，§2.4）。

**范围边界（密码学层 vs 产品层规范化）：**
本规范仅定义**密码学部分**：如何将**已规范化对象**序列化为规范 JSON、求取 `contentDigest` 摘要，并构造 `ExecutionIntentV2SigningBytes`。规范化本身（输入投影、旧格式转换、签发资格判定与计划任务定义解析校验）属于非密码学的版本化产品逻辑，归 `packages/shared` 中对应函数负责（`packages/shared/src/e2ee-execution-intent.ts` 的 `turnExecutionContent` / `isMemberSignableInput`、`packages/shared/src/session-input.ts` 的 `queuedInputEvidence`，以及 `packages/shared/src/schedule-registry.ts` 的 `scheduleDeclarationSubject` / `scheduleDefinitionFingerprint`），由 TypeScript 单元测试覆盖。Rust CLI 带有输入规范化的移植版（`apps/cli-rs/crates/lody-core/src/e2ee/execution_intent_normalize.rs`），用由 TypeScript 代码生成的夹具测试。

**规范 JSON 与数字序列化：**
对已规范化的 JSON 对象，规范 JSON（`canonicalIntentJson` / `canonicalScheduleJson`）递归省略 `undefined` 属性并将非有限数转为 `null`（前者经一次 JSON 往返，后者直接处理，对普通 JSON 数据结果相同），按排序键经 `Object.fromEntries` 重建对象并调用紧凑 UTF-8 `JSON.stringify`（无多余空白），再计算 `contentDigest = SHA-256(utf8(canonicalJson(obj)))`：
1. **键顺序（ECMAScript `OrdinaryOwnPropertyKeys`）：**
   - 数组索引键——`0` 到 `2^32 - 2`（`"0"` 到 `"4294967294"`，除 `"0"` 外无前导零）的规范十进制字符串——排在前面，按**数值升序**；
   - 其余所有键按 **UTF-16 码元升序**（`a < b`）。
2. **数字编码规则（ECMAScript `Number::toString` / IEEE-754 binary64）：** 所有 JSON 数字均按 IEEE-754 双精度浮点数（`Number`）表示，再按 ECMAScript `Number::toString`（RFC 8785 / ES `JSON.stringify`）格式化；特别地，超过 `2^53 - 1` 的整数会先舍入到最近的 binary64 值再输出——例如 `1000000000000000128` 必须输出为 **`1000000000000000100`**——`-0` 输出为 `0`。

**按意图类型区分的签名主体字段与 `contentDigest`（`32 B`）输入形状：**
- **`kind = 1`（`memberInput`）与 `kind = 2`（`machineInput`）：**
  - **签名主体字段：** `targetMachineId` = 目标机器 `machineId`（非空）；`scope` = `sessionId`；`messageId` = turn ID。
  - **`contentDigest`：** `SHA-256(utf8(canonicalJson({ v: 1, input: <已规范化的轮次输入>, derivedFrom?: <非 undefined 时包含>, scheduleRun?: <非 undefined 时包含> })))`。
- **RPC 请求上的 `kind = 1`（仅用于 Rust 客户端与 Rust CLI 之间）：**
  - **签名主体字段：** `scope` = 请求的会话 ID、本地项目 ID，或对整机方法取机器 ID；`messageId` = 请求 ID。
  - **`contentDigest`：** `SHA-256(utf8(canonicalJson({ v: 1, method, params })))`，其中 `params` 去掉 `e2eeIntent`。Rust CLI 对 `sorbet/*` 方法以及加密功能集之外的写方法要求该意图。轮次派发使用上面的轮次形状。
- **`kind = 3`（`scheduleDeclaration`）：**
  - **签名主体字段：** `targetMachineId = definition.machineId`；`scope = definition.scheduleId`；`messageId = manualRunKey ? "manual:" + manualRunKey : "definition"`。
  - **`contentDigest`：** `SHA-256(utf8(canonicalJson({ definition: <已规范化的执行定义>, prompt: <字符串>, message?: <存在时包含> })))`。
- **`kind = 4`（`permissionResponse`）：**
  - **签名主体字段：** `targetMachineId` 为目标机器的 `machineId`（非空），`scope` 为 `sessionId`，`messageId` 为待审批的请求 ID。
  - **`contentDigest`：** `SHA-256(utf8(canonicalJson({ v: 1, outcome, prompt })))`。`permissionResponseContent` 负责规范化，绑定工具提示与选项，并从批复中移除内嵌签名。

*（测试向量要求：独立跨实现向量从**已规范化**的意图对象出发，验证规范 JSON 序列化、`contentDigest` 与 ECDSA-P384 签名，并覆盖键序边界 `"2"` 在 `"10"` 前、`"01"` 在数组索引后、`"4294967294"` 与 `"4294967295"`，以及 ECMAScript 数字舍入 `1000000000000000128` → `1000000000000000100`。）*

### 14.2 持久化意图记录（`170 B` / 227 字符 Base64url）

```text
ExecutionIntentRecordV2 (170 B) =
  version(u8 = 2)
  || kind(u8: 1 | 2 | 3 | 4)
  || signerDeviceId(32)
  || ledgerPosition(u64be)
  || ledgerHead(32)
  || deviceSignature(96)
```

在文档中存储为无填充规范 RFC 4648 §5 base64url：精确 `227` 字符（`^[A-Za-z0-9_-]{227}$`），解码时须通过重编码一致性检查。

---

## 15. 其他设备签名对象

以下对象全部使用 ECDSA-P384/SHA-384 low-S（`96 B`，hex 编码为 `192` 位小写十六进制，§2.4），以 `deviceId(32)` 标识设备并升级域版本：

| 对象 | 域（`ASCII + \0`） | 域之后精确签名编码 | 说明 |
| --- | --- | --- | --- |
| **纪元暂存请求** | `lody-e2ee/epoch-staging-request/v2\0` | UTF-8 `JSON.stringify(tuple)`：`["stage", workspaceId, genesisHex, epoch, commitmentHex, recordHashHex, recordHex, [[recipientDeviceIdHex, frameHex], ...]]`（1..4,096 行，按 `recipientDeviceIdHex` 升序；`recordHex` 接受 tag 7、8、11、12 或 **16**；收件行只能是活跃 `devices`，永远不含云机器），或 `["delete", workspaceId, genesisHex, epoch, commitmentHex, recordHashHex, occupiedEpoch, occupiedCommitmentHex]` | 替代 `v1` |
| **安装回执** | `lody-e2ee/key-installed/v2\0` | `bodyBytes = encodeCbor([2, genesis(32), epoch(u32), recipientDeviceId(32), commitment(32), source, revision(uint)])`，其中 `source` 为 `[0, senderDeviceId(32), frameDigest(32)]` 或 `[1, recordHash(32)]`。信封为 `encodeCbor([bodyBytes, deviceSignature(96)])` | 替代 `v1`；正文版本 `1 -> 2`；外层信封把 `bodyBytes` 作为 CBOR `bstr` 封装（不同于 §4.1 账本记录中内联的 `body` CBOR 数组） |
| **设备凭据绑定** | `lody-e2ee/device-credential-binding/v2\0` | `genesis(32) || pairingSessionId(16) || deviceId(32) || credentialHash(32)`（固定 `112 B`） | 替代 `v1`；成员加入密钥包（§18.1）中 `pairingSessionId` 取 `join-evidence/v1` 的 `requestId` |
| **机器 offer** | `lody-e2ee/machine-offer/v2\0` | UTF-8 `JSON.stringify([accountId, workspaceId, genesisHash, membershipId, approverDeviceId, approverSigningPublicKey, checkpointPosition, checkpointHash, pairingSessionId, deploymentUrl, ingressUrl, expiresAt, token])` | 见 §16.1；在 `JSON.stringify(...)` 前拼接以原始 `0x00` 字节结尾的域串 |
| **机器 bootstrap 记录** | `lody-e2ee/machine-bootstrap/v2\0` | UTF-8 `JSON.stringify([accountId, workspaceId, genesisHash, deviceId, machineId, deploymentUrl, ...(ingressUrl !== undefined ? [ingressUrl] : [])])` | 替代 `lody-e2ee-machine-bootstrap-v1`；由**机器自己的 P-384 设备密钥**（`deviceId`）签名；在 `JSON.stringify(...)` 前拼接以原始 `0x00` 字节结尾的域串 |
| **分叉声明解决** | `lody-e2ee/fork-resolution/v1\0` | `bodyBytes = encodeCbor([1, workspaceIdUtf8(bstr 1..128), genesis(32), targetMachineDeviceId(32), resolverDeviceId(32), conflictSignerDeviceId(32), conflictPosition(uint), localHead(32), claimedHead(32), requestId(16)])`。信封为 `encodeCbor([bodyBytes, deviceSignature(96)])` | 见 §15.1；由机主成员实例的活跃 `kind = 0` 个人设备签名；外层信封把 `bodyBytes` 作为 CBOR `bstr` 封装 |

*不签名项（不在上表中）*：`browser-custody/writer.ts` 中的 `lody-e2ee/client-writer/v1` 仅为 Web Locks 互斥锁名（不签名），`lody-e2ee/machine-summary/v2\0`（§16.1）仅为双端展示用的 SHA-256 确认指纹（不签名），与提案修订（`1cb0fe609`）一致。

### 15.1 分叉声明的解决

按[提案 §9](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md#9-分叉检测)，来自机主自身成员实例设备的冲突账本声明会暂停该机器在该工作区启动新输入，直到机主解决冲突。

- **认证与投递：** 机主确认机器链路无误（例如比对安全码）后，由机主成员实例的一台活跃 `personal`（`kind = 0`）设备使用 **ECDSA-P384 设备签名**（`96 B`，§2.4）签署 `ForkClaimResolutionV1`（`lody-e2ee/fork-resolution/v1\0`，见 §15 表），并以加密的机器 RPC `machine/resolve-fork-claim` 经 Streams 或 iroh 投递。机主用 `machine/list-fork-conflicts` 列出待处理冲突。*理由：* 分叉声明解决属于叶子级运行期设备消息，与“控制面用复合签名、叶子用 P-384”的既定决定一致；解除本机停机是实时动作，不存在先收集、以后再伪造的风险，同时支持远程/无头机器与本机，且托管后端无法伪造。
- **机器验签、冲突匹配与持久化（防重放）：** 机器在暂停普通输入期间仍允许接收这一类经机主认证的控制消息，校验账本新鲜度、核对 `workspaceId`、`genesis` 与 `targetMachineDeviceId` 匹配本机工作区与设备、对照已验证账本确认 `resolverDeviceId` 为自身 `ownerMembershipId` 的活跃 `kind = 0` 个人设备并验证 ECDSA-P384 签名。机器必须用本机的 `workspaceId`、`genesis` 与完整冲突元组 `(conflictSignerDeviceId, conflictPosition, localHead, claimedHead)` 去匹配**当前待处理**的机主成员冲突，且**只清除精确匹配上的那一条冲突**：
  - 若该冲突此前已解决，重复投递有效签名时按幂等处理（仅返回原来的结果），绝不得清除其他待处理冲突或恢复执行。
  - 仅当该工作区**所有待处理的机主成员冲突全部清零**后，机器才恢复普通输入。
  - 每条已解决冲突按 `(workspaceId, genesis, conflictSignerDeviceId, conflictPosition, localHead, claimedHead)` 持久化，使同一冲突永不再触发暂停（即便定时任务下次运行再次核验），而携带该冲突声明的输入仍保持永久拒绝。（若比对安全码发现处于错误分叉上的是*机器本身*，机主应重置/重新配对机器，而非签发解决。）
- **适用范围：** TypeScript CLI 已实现本节。本节尚未描述可选的 Rust 守护进程。

---

## 16. 远程机器配对命令与同机交接

### 16.1 远程机器配对命令（`RemoteMachineOffer`，`version: 2`）

移除 `genesisRecordHex`（v2 创世约 6.9 KB）；携带创世哈希、批准个人设备的 `deviceId` 与 97 字节 P-384 `signingPublicKey`（使机器在任何网络步骤前即可验证命令签名），以及批准设备最新验证过的检查点位置与哈希：

| 字段 | 类型 / 格式 | 含义 |
| --- | --- | --- |
| `version` | 字面量 `2` | Offer 模式版本 |
| `accountId` | `tstr`（`^[A-Za-z0-9_-]{1,128}$`） | 账号路由 ID |
| `workspaceId` | `tstr`（`^[A-Za-z0-9_-]{1,128}$`） | 工作区路由 ID |
| `genesisHash` | 64 位小写 hex（`32 B`） | 固定的工作区创世哈希 |
| `membershipId` | 32 位小写 hex（`16 B`） | 批准用户的成员实例 ID |
| `approverDeviceId` | 64 位小写 hex（`32 B`） | 批准个人设备的 `deviceId` |
| `approverSigningPublicKey` | 194 位小写 hex（`97 B`） | 批准个人设备的 SEC1 非压缩 P-384 公钥 |
| `checkpointPosition` | `uint`（`0` 或 `129 * k`，`k >= 1`） | 最新已验证检查点位置 |
| `checkpointHash` | 64 位小写 hex（`32 B`） | `checkpointPosition` 处的 `recordHash`（`0` 时等于 `genesisHash`） |
| `pairingSessionId` | 32 位小写 hex（`16 B`） | 一次性配对会话 ID |
| `deploymentUrl` | 规范 HTTPS origin | 服务部署 URL |
| `ingressUrl` | 规范 HTTPS origin | Streams 入口 URL |
| `expiresAt` | `uint`（`> 0`，安全整数） | 命令过期时间（Unix UTC 毫秒） |
| `token` | 64 位小写 hex（`32 B`） | 一次性配对认证令牌 |
| `signature` | 192 位小写 hex（`96 B`） | `lody-e2ee/machine-offer/v2\0` 下的 ECDSA-P384 设备签名（§15） |

**机器配对确认摘要（`v2`）**（SHA-256 指纹，显示为 8 组 8 位小写 hex，不签名；双方各自按 §5.1 从证据原始字节算出 64 位小写 hex 摘要 `hex(SHA-256("lody-e2ee/possess-evidence/v1\0" || fromHex(material.possessionEvidenceHex)))`）：
```text
SHA-256(utf8(JSON.stringify([
  "lody-e2ee/machine-summary/v2\0",
  offer.accountId,
  offer.workspaceId,
  offer.genesisHash,
  offer.membershipId,
  offer.approverDeviceId,
  offer.pairingSessionId,
  material.machineId,
  material.deviceId,
  hex(SHA-256("lody-e2ee/possess-evidence/v1\0" || fromHex(material.possessionEvidenceHex))),
  material.credentialHash,
  material.bindingSignature,
  material.protection,
])))
```
- **NUL 字节序列化差异：** 因 `"lody-e2ee/machine-summary/v2\0"` 位于 `JSON.stringify([...])` **内部**（第 0 项），`JSON.stringify` 会将 `\0` 序列化为 6 字符 ASCII JSON 转义 `\u0000`（字节 `5c 75 30 30 30 30`），而非原始 `0x00` 字节；相比之下，`machine-offer/v2` 与 `machine-bootstrap/v2`（§15）是在 `utf8(JSON.stringify([...]))` **之前**拼接以原始 `0x00` 字节结尾的域串。两处既有字节布局均为规范行为，必须原样保留。

- **粘贴的命令与认领 MAC：** 粘贴的命令是 offer JSON 对象的无填充 base64url。该对象还携带 `claimSecret`（64 位小写 hex，`32 B` 随机值），它不在签名范围内，也绝不发送给中继。机器随材料返回 `claimMac`：
  ```text
  materialDigestHex = hex(SHA-256(utf8(JSON.stringify([
    material.version, material.pairingSessionId, material.machineId, material.deviceId,
    material.possessionEvidenceHex, material.credentialHash, material.bindingSignature, material.protection,
  ]))))
  claimMac = hex(HMAC-SHA256(claimSecret,
    "lody-e2ee/remote-machine-claim-mac/v1\0" || pairingSessionId || 0x00 || genesisHash || 0x00 || materialDigestHex))
  ```
  除作为密钥的原始 `claimSecret` 外，各值均为 UTF-8 文本。批准设备仅在该 MAC 验证通过后才显示摘要并签署首个准入；否则以 `pairing_mac_invalid` 失败。已经签署过的准入请求可在没有 MAC 时继续。

### 16.2 同机交接（`/e2ee/pairing` 本地套接字，`version: 2`）

经由同用户本地控制套接字传递（不经过服务器）：
- **`prepare` 请求**：`{ version: 2, type: "prepare", machineId, accountId, workspaceId, genesisHash(64 hex), approverDeviceId(64 hex), approverSigningPublicKey(194 hex), checkpointPosition(uint), checkpointHash(64 hex), membershipId(32 hex), pairingSessionId(32 hex) }`。不再携带 `genesisRecordHex`。
- **`prepare` 响应**（亦作为 `RemoteMachineStatus` 的 `material`）：`{ ok: true, version: 2, type: "prepare", machineId, pairingSessionId(32 hex), deviceId(64 hex), possessionEvidenceHex(<= 32768 hex chars), credentialHash(64 hex), bindingSignature(192 hex), protection: "os-keystore" | "file" }`。批准设备从 `possessionEvidenceHex` 解出 `KeyBundle`，验证双签名与 `deviceId`，并计算 `possessionDigest`。
- **其他应答**：`prepare` 可能返回 `{ ok: true, type: "prepare-superseded", machineId, pairingSessionId(32 hex) }`；`activate` 返回 `{ ok: true, type: "activate" }`；失败为 `{ ok: false, error }`。
- **`activate` 请求**：`{ version: 2, type: "activate", machineId, accountId, workspaceId, genesisHash(64 hex), approverDeviceId(64 hex), approverSigningPublicKey(194 hex), checkpointPosition(uint), checkpointHash(64 hex), pairingSessionId(32 hex), machineDeviceId(64 hex) }`。
- **`activate` 的检查点字段规则及与远程机器配对（§16.1）的关系：**
  - *两条独立传输路径：* 同机配对（§16.2）走本地套接字（`prepare` → `activate`）；远程机器配对（§16.1）走粘贴的 `RemoteMachineOffer` 命令，从不发送本地 `activate` 请求。
  - *`activate` 中 `(checkpointPosition, checkpointHash)` 的取舍：* **（1）原样回显 `prepare` 的锚点并校验相等（推荐）** vs **（2）携带桌面端最新检查点作为参考提示、CLI 予以忽略**。方案（2）容易诱发实现失误：若 `prepare` 与 `activate` 之间恰好产生新检查点，CLI 误跳到新检查点会跳过自身的 `tag 4` 准入记录。
  - *规范规则：* `prepare` 为该 `pairingSessionId` 固定 CLI 的加入锚点 `(checkpointPosition, checkpointHash)`（必然不晚于 `tag 4` 准入记录）。`activate` 必须原样回显 `prepare` 的 `(checkpointPosition, checkpointHash)`（与其回显 `genesisHash`、`approverDeviceId`、`approverSigningPublicKey`、`pairingSessionId` 一致）。CLI 必须校验 `activate.checkpointPosition == prepared.checkpointPosition` 且 `activate.checkpointHash == prepared.checkpointHash`（不一致即拒绝），并始终从该 `prepare` 锚点重放至自身 `tag 4` 准入记录。
  - *与 §16.1 的统一不变量：* 无论同机配对（§16.2）还是远程机器配对（§16.1），机器始终保留配对初始步骤的锚点（同机为 `prepare`，远程为第一条 `RemoteMachineOffer` 命令——即便配对中断后由同一成员的另一台个人设备用更新的命令完成），在核验自身 `tag 4` 准入记录前绝不把加入锚点推进到准入之后。

---

## 17. 账号配对（请求行与批准 MAC）

16 字节配对秘密 `S`、28 字符 Crockford base32 配对串（`lody-e2ee/pair-check/v1\0`）与 HKDF-SHA-256 密钥派生（`salt = "lody-e2ee/pair/v1\0"`，标签 `"lookup"` 16 B、`"request-mac"` 32 B、`"approval-mac"` 32 B）均保持不变。自动 P-256 比对交换（`lody-e2ee/automatic-pairing/v1`）已退役。

### 17.1 请求（`lody-e2ee/pair-request/v2`）

规范 DAG-CBOR 7 元组（最大编码字节上限由 `1 MiB` 升至 `2 MiB` = `2,097,152 B`，以容纳最多 `64` 个工作区 × 单行最多 `16 KiB` 持有证据）：

```text
PairingRequestV2 = [
  "lody-e2ee/pair-request/v2",
  account,    // tstr (1..256；长度单位见下)
  lookupId,   // bstr(16)
  direction,  // tstr ("requester-shows" | "approver-shows")
  deviceName, // tstr (1..128)
  expiresAt,  // uint (Unix UTC ms)
  rows,       // array(1..64)，按 genesis(32) 严格升序
]

PairingRequestRowV2 = [
  genesis,            // bstr(32)
  possessionEvidence, // bstr(1..16384): 规范 CBOR Evidence（§5.3，possess/v3）
  credentialHash,     // bstr(32)
]
```

- 请求行去掉 `signingPublicKey` 与 `encryptionPublicKey`，因 `possessionEvidence` 已包含 `KeyBundle` 与 `targetMembershipId`（准入验证前视为未确认）。
- **`account` 与 `deviceName` 的长度单位：** TypeScript 编解码器按 UTF-16 码元计数，Rust 编解码器按 UTF-8 字节计数。*已知缺口：* 超过 128 个 UTF-8 字节的非 ASCII `deviceName` 可能通过前者而被后者拒绝。
- `requestTag`（`32 B`）= `HMAC-SHA256(requestKey, encodeDagCbor(PairingRequestV2))`。
- `requestDigest`（`32 B`）= `SHA-256(encodeDagCbor(PairingRequestV2))`。

### 17.2 批准（`lody-e2ee/pair-approval/v2`）

规范 DAG-CBOR 4 元组（去掉 `invitationDigest`；快照邀请已退役）：

```text
PairingApprovalV2 = [
  "lody-e2ee/pair-approval/v2",
  requestDigest,    // bstr(32)
  approverDeviceId, // bstr(32)
  rows,             // array(1..64)，按 genesis(32) 严格升序
]

PairingApprovalRowV2 = [
  genesis,             // bstr(32)
  admissionRecordHash, // bstr(32): 批准设备追加的 tag 4 准入记录的 recordHash
]
```

- **多工作区 `approverDeviceId` 取值规则**：由于批准物理设备在每个工作区各持有一套独立密钥（因而各有一个不同的 `deviceId`），`PairingApprovalV2` 中的 `approverDeviceId` 取按 `genesis(32)` 严格升序排列后的**第一条交付行**对应的批准设备 `deviceId`（沿用现有多工作区配对实现）。每一行各自的批准设备由该行 `admissionRecordHash` 在对应工作区已验证账本中独立绑定。*（需包含此类测试向量：包含两个工作区且两者的 `approverDeviceId` 不同的批准向量。）*
- **从 `admissionRecordHash` 推导锚点：** 因 `PairingApprovalV2` 仅认证 `(genesis, admissionRecordHash)`、不带检查点字段，加入设备仅把服务端给出的定位提示当作不可信索引，取回准入记录及其之前直到最近的 `tag 13` 检查点（或位置 `0` 的创世记录）的各条记录，核对 `recordHash == admissionRecordHash`，沿 `previousHash` 严格回溯至该 `tag 13`（或创世），采用其 `stateDigest`（`p == 0` 时从创世重放），并统一按 `p = parentPosition + 1 = checkpointPosition` 以 `B = (p + 1) * 4,096 B` 计算 §7.2 快照下载预算。
- `approvalTag`（`32 B`）= `HMAC-SHA256(approvalKey, encodeDagCbor(PairingApprovalV2))`。

---

## 18. 成员邀请 Offer 与机器共享策略帧

### 18.1 成员邀请 Offer（`version: 2`）与加入密钥包（`version: 2`）

- **Offer 正文**（账本 CBOR 子集，8 元素）：
  ```text
  MemberOfferBodyV2 = [
    genesisHash,        // bstr(32)
    workspaceIdUtf8,    // bstr(1..128)
    endorserDeviceId,   // bstr(32)
    token,              // bstr(32)
    mode,               // uint (1 = email, 2 = link)
    expiresAt,          // uint (Unix UTC ms)
    checkpointPosition, // uint (0 或 129 * k)
    checkpointHash,     // bstr(32)（checkpointPosition == 0 时等于 genesisHash）
  ]
  ```
- **复合签名**：`controlSignature`（`3,405 B`，`6,810` 位小写 hex，§2.3），`ctx = "lody-e2ee/member-offer/v2\0"`，`M = encodeCbor(MemberOfferBodyV2)`。
- **不随链接传输**：分享邀请链接仅携带不含 `signature` 与 `genesisRecordHex` 的 offer 字段（保持链接紧凑）；带复合签名的完整 offer 保留在链接之外，供批准设备检查（自动准入仍延后至 GA 之后）。
- **成员加入密钥包（`version: 2`）** — 去掉外层 hex 包装（单层 UTF-8 JSON 对象，`<= 40,960 B`）：
  ```json
  {
    "version": 2,
    "evidenceHex": "<规范 CBOR join-evidence/v1 Evidence 的小写 hex，<= 32768 字符>",
    "credentialHash": "<64 位小写 hex>",
    "bindingSignature": "<192 位小写 hex（96 B ECDSA-P384）>"
  }
  ```
  - **`bindingSignature` 输入：** 使用加入设备的 P-384 设备密钥按 `lody-e2ee/device-credential-binding/v2\0`（§15）计算，其中 `pairingSessionId(16)` 取 `join-evidence/v1`（§5.2）中的 16 字节 `requestId`（即 `genesis(32) || requestId(16) || deviceId(32) || credentialHash(32)`）。

### 18.2 机器共享策略帧（`v4`）

- **外层帧**：内容帧 v1（§11），`purpose = 'doc-update'`，`docEpoch = 0`，`additionalData = "lody-e2ee/machine-sharing/v4\0"`，资源为：
  ```text
  machine-access:<unpadded-base64url(machineIdUtf8)>:<ownerMembershipIdHex>:<generationDeviceIdHex>
  ```
  - 外层设备签名（`96 B` ECDSA-P384）由托管后端在不解密的情况下验签。
  - 整帧最大长度：`269,487 B`（`256 KiB` 策略 + `7,168 B` 密钥组/签名/CBOR 余量 + `175 B` 内容帧 v1 开销）。
- **密封明文**（独立外层 CBOR 配置文件见 §1.1：`MAX_BYTES = 269,312`、`MAX_DEPTH = 8`、`MAX_ARRAY_LENGTH = 32`、`MAX_BSTR_BYTES = 262,144`——绝不放宽账本 CBOR 限额）：
  ```text
  MachineSharingPlaintextV4 = [
    policyBytes,        // bstr(<= 262,144): 规范 CBOR 编码的 MachineSharingPolicyV4
    signerKeyBundle,    // KeyBundle（4 元组，§3.1）
    compositeSignature, // bstr(3405): 复合控制签名（§2.3）
  ]
  ```
  - `compositeSignature` 以 `signerKeyBundle[0]` 对 `M = policyBytes` 签名，`ctx = "lody-e2ee/machine-sharing/v4\0"`。
  - `policyBytes` 使用独立内层机器共享 CBOR 配置文件（§1.1：`MAX_BYTES = 262,144`、`MAX_DEPTH = 8`、`MAX_ARRAY_LENGTH = 4,096`、`MAX_BSTR_BYTES = 256`），沿用 v3 的 15 元素规范 CBOR 元组，将 `policyVersion` 升至 `4`，`signer` 改为 `signerDeviceId(32)`，`generation` 改为 `generationDeviceId(32)`：
    ```text
    MachineSharingPolicyV4 = [
      4,                  // [0]  policyVersion = 4
      1,                  // [1]  policyPurpose = 1
      workspaceIdUtf8,    // [2]  bstr(1..256)
      genesis,            // [3]  bstr(32)
      machineIdUtf8,      // [4]  bstr(1..256)
      ownerMembershipId,  // [5]  bstr(16)
      revision,           // [6]  uint (>= 1)
      previousDigest,     // [7]  null（revision == 1）| bstr(32)（上一完整帧 SHA-256）
      sharedWithTeam,     // [8]  bool
      projects,           // [9]  array(0..4096) of bstr(1..256)，按字节序严格升序
      signerDeviceId,     // [10] bstr(32)
      issuedAt,           // [11] uint（Unix UTC 毫秒，仅描述用）
      requestId,          // [12] bstr(16)
      generationDeviceId, // [13] bstr(32)
      sessions,           // [14] array(0..4096) of [sessionIdUtf8, audience, 1]
    ]
    ```
    - **`projects`（`[9]`）排序与判重规则**：每项为 `bstr(1..256)` UTF-8 项目 ID，按**原始无符号字节字典序严格升序**排列，不允许重复。
    - **`sessions`（`[14]`）排序与判重规则**（`packages/e2ee-core/src/internal/machine-sharing.ts` `sessionSet`）：每条为 `[sessionIdUtf8(bstr 1..256), audience, 1]`，其中 `audience` 为 `0`（`team`）或 `userIdUtf8`（`bstr 1..256`）。按完整复合 ASCII hex 排序键 `hex(sessionIdUtf8) + ":" + (audience === 0 ? "0" : "1" + hex(userIdUtf8))` 的 ASCII 码元顺序（`a < b`）严格升序排列，存在重复复合键即拒绝。例如在 `team`（`0`）下，会话 ID `"aa"`（`"6161:0"`）排在 `"a"`（`"61:0"`）**之前**，因为 `'6' (0x36) < ':' (0x3a)`。*（注意：`projects` 按原始字节序排序，而 `sessions` 按上述复合 ASCII hex 键排序。）*
- **接收端验证顺序**（所有绑定、内外签名者一致与版本号/摘要检查必须写在复合签名验证**之前**，保留 `readPolicyFrame` / `openMachineSharingPolicy` 的全部不变量，防止旧代次有效授权被用于重新配对后的新代次）：
  1. 对照当前已验证账本核验 `machineGeneration`（`requireMachineSharingGeneration`：活跃机器绑定必须匹配 `binding.machineId`、`binding.ownerMembershipId` 与 `binding.generation`）。
  2. 计算 `digest = SHA-256(frame)`，要求 `digest == expectedHead.digest`。
  3. 按 `machineSharingContentScope(binding, epoch)` 与 `additionalData = "lody-e2ee/machine-sharing/v4\0"` 解开内容帧 v1（验证外层设备签名与 AEAD 标签）。
  4. 解码外层 `MachineSharingPlaintextV4` 与内层 `MachineSharingPolicyV4`。
  5. **绑定、签名者与版本检查**：
     - `sameBinding(policy, binding)`：策略中的 `workspaceId`、`genesisHash`、`machineId`、`ownerMembershipId`、`generation` 必须全部等于接收端从已验证账本得到的值。
     - `policy.signerDeviceId == opened.header.signerDeviceId`（内层签名者必须与外层帧签名者为同一台设备），且 `opened.author.memberInstance == policy.ownerMembershipId`。
     - `policy.revision == expectedHead.revision`；若本地已有高水位 `previous`，要求 `policy.revision >= previous.revision`，且当 `policy.revision == previous.revision` 时 `digest == previous.digest`。
  6. **复合信任根验证**：校验 `signerKeyBundle`（§3.1）→ 重算 `signerDeviceId = deviceId(signerKeyBundle)`（§3.2）→ 检查 `signerDeviceId == policy.signerDeviceId` → 在已验证 `deviceHistory` 中核实 `signerDeviceId` 为 `ownerMembershipId` 历史上准入的 `personal` 设备（撤销后仍有效）且 `owner` 活跃且非 `guest` → 用 `ctx = "lody-e2ee/machine-sharing/v4\0"` 对 `policyBytes` 验签 `compositeSignature`。
- **适用范围：** TypeScript 代码遵循此验证顺序。该顺序尚未描述可选的 Rust 守护进程。

---

## 19. X-Wing Sealed Box、`rpc-secret` v2 与会话分享投递 v2（S1）

本节格式（实现于 LodyAI/Lody#3795）将 `rpc-secret` 与会话分享投递从 P-256 ECDH / RSA-2048 OAEP 迁至后量子混合 X-Wing HPKE，`rpc-secret` 的 P-256 v1 格式已移除，线上标签仍保留 `v2`。

### 19.1 X-Wing Sealed Box（`@lody/e2ee-core/protocol`）

用于任意长度明文的单次匿名发送密封盒。一次性 32 字节内容密钥 `K` 的 X-Wing HPKE 封装/解封在 WebAssembly 中运行，载荷 ChaCha20-Poly1305 在 JavaScript 中运行（`@noble/ciphers/chacha.js`）；但当可用的 WebAssembly 不可用时，整个 v2 密封盒按 `unavailable` 闭门失败（X-Wing 无纯 JavaScript 回退）。以上针对 TypeScript 包；Rust 客户端与 Rust CLI 原生执行两层运算。
- 接收方密钥：随机 `32 B` `seed` → `1,216 B` X-Wing `publicKey`（ML-KEM-768 `1,184 B` || X25519 `32 B`）。
- 线缆布局（固定开销 `1,184 B`）：
  ```text
  XWingSealedBox =
    enc(1120)          // RFC 9180 HPKE Base 封装密钥（X-Wing 0x647A）
    || wrappedKey(48)  // HPKE 密封的一次性随机 32 字节内容密钥 K（32 B + 16 B 标签）
    || ciphertext      // ChaCha20-Poly1305(K, nonce=0x00*12, aad, plaintext)（len + 16 B 标签）
  ```
- HPKE 封装（X-Wing `0x647A` / HKDF-SHA-256 / ChaCha20Poly1305，使用 `info` 与 `aad`）与载荷 AEAD（单次使用的 `K`、12 字节全零 nonce 与同一 `aad`）共同绑定 `aad`。

### 19.2 `rpc-secret` v2

采用无填充 base64url 字符串（`^[A-Za-z0-9_-]+$`）的 JSON 对象：
- **公钥**：
  ```json
  {
    "type": "rpc-secret-public-key-v2",
    "algorithm": "XWING-HPKE-CHACHA20POLY1305",
    "keyId": "<1..128 位 base64url>",
    "publicKey": "<1622 位 base64url（1216 B X-Wing 公钥）>"
  }
  ```
- **信封**：
  ```json
  {
    "type": "rpc-secret-envelope-v2",
    "algorithm": "XWING-HPKE-CHACHA20POLY1305",
    "keyId": "<1..128 位 base64url>",
    "sealed": "<对 UTF-8 秘密的 XWingSealedBox 之 base64url，上限见下>"
  }
  ```
- **`sealed` 长度上限**（以 `LodyAI/Lody#3795` 提交 `818b51849` 为准；v2 的 `sealed` 不再受共享 16,384 字符 base64url 校验器上限约束）：
  - **默认上限（`packages/shared/src/rpc-secret.ts`）**：`1,579..17,984` 字符（`16,384 + 1,600`）。
  - **自动化加密响应专用上限（`packages/shared/src/automations/control.ts`）**：最高 `67,136` 字符（`65,536 + 1,600`）。
  - **Sorbet 控制结果（`packages/shared/src/local-machine-rpc.ts`）**：最高 `525,888`（`524,288 + 1,600`）。
  - **Git 托管控制（`packages/shared/src/git-host.ts`）**：请求最高 `132,672`（`131,072 + 1,600`），结果最高 `4,195,904`（`4,194,304 + 1,600`）。
  - **Agent 配置控制（`packages/shared/src/agent-config-control.ts`）**：最高 `8,388,608`（8 MiB，不另加开销）。
- **HPKE `info`**：`lody-machine-rpc-secret/v2\0`（UTF-8）。
- **AAD**（同时用于 HPKE 与载荷 AEAD）：UTF-8 `rpc-secret-envelope-v2\0<keyId>\0<context>`，绑定版本标签、`keyId` 与调用点的上下文字符串。
- **协商与方向规则**（提案 §12）：
  - 机器通过 `rpcSecretV2: 1` 宣告支持。客户端只对宣告该能力的机器、且在 X-Wing 实现可用时使用 `rpc-secret`。机器未宣告时以 `rpc_secret_peer_unsupported`（“请在该机器上更新 Lody”）失败；TypeScript 客户端没有 WebAssembly 时以 `e2ee_wasm_unavailable` 失败。两种情况都不发送任何内容。`machine/acp-authenticate/start` 与 `machine/sorbet-control/prepare` 必须发送 `rpcSecretVersion: 2`；机器收到缺该字段的请求时以 `rpc_secret_peer_unsupported` 拒绝。
  - 请求加密到机器签发的公钥；响应加密到调用方的 `responseKey`；业务请求永不换另一版本重试。
  - 加密工作区（`machine/acp-interaction`，`e2eeAcpInteraction: 2`）双方使用同一格式。

### 19.3 会话分享投递 v2

- **公钥**：`2,432` 位小写 hex（`1,216 B` X-Wing 公钥），是 TypeScript CLI 分享请求携带的唯一投递公钥。v1（RSA-2048 OAEP）已退役：请求缺少 X-Wing 公钥或审批端没有 WebAssembly 时直接拒绝，不回退；TypeScript CLI 也不再打开 v1 信封，因此服务器无法对其降级投递。审批端从不密封 v1。本段尚未描述可选的 Rust 守护进程。托管端签发的自动化和预览请求中的 `responseKey` 是 X-Wing 公钥。
- **信封**（JSON）：
  ```json
  {
    "version": 2,
    "origin": "<URL，<= 2048 字符>",
    "sealed": "<2496 位小写 hex（1248 B XWingSealedBox）>"
  }
  ```
  密封 64 位小写 hex 读者秘密（`1,184 B` 开销 + `64 B` UTF-8 秘密 = `1,248 B`）。
- **HPKE `info`**：`lody-share-delivery/v2\0`（UTF-8）。
- **AAD**（同时用于 HPKE 与载荷 AEAD）：UTF-8 `JSON.stringify(["lody-share-delivery-v2", shareRequestId, origin])`，其中 `shareRequestId` 是服务端确认记录的 ID（在确认界面对象里名为 `requestId`，CLI 解密时传入 `outcome.shareRequestId`），必须与调用方重试用的幂等键 `requestId` 区分开。*（需包含此类测试向量：`shareRequestId` 与调用方重试 `requestId` 取不同值。）*

---

## 20. 完整域字符串注册表（A & B 部分）

| 域字符串（除非注明均含末尾 `\0`） | 部分 | 用途 |
| --- | --- | --- |
| `lody-e2ee/key/control-ml-dsa-65/v1\0` | A | ML-DSA-65 种子 $\xi$（32 B）的 HKDF-SHA-512 info |
| `lody-e2ee/key/control-p384/v1\0` | A | 控制 P-384 标量字节（56 B）的 HKDF-SHA-512 info |
| `lody-e2ee/key/device-p384/v1\0` | A | 设备 P-384 标量字节（56 B）的 HKDF-SHA-512 info |
| `lody-e2ee/device-id/v1\0` | A | `deviceId` 的 SHA-256 前缀 |
| `lody-e2ee/sig/v2\0` | A | 账本记录正文复合签名的 `ctx` |
| `lody-e2ee/rec/v2\0` | A | 账本记录哈希（仅正文）的 SHA-256 前缀 |
| `lody-e2ee/join-evidence/v1\0` | A | tag 1 成员准入证据双签名域 |
| `lody-e2ee/possess/v3\0` | A | tag 4 设备准入证据双签名域 |
| `lody-e2ee/possess-cloud/v1\0` | A | tag 14 云机器准入证据双签名域 |
| `lody-e2ee/possess-evidence/v1\0` | A | `possessionDigest` 的 SHA-256 前缀 |
| `lody-e2ee/state-digest/v1\0` | A | 规范授权状态摘要的 SHA-256 前缀 |
| `lody-e2ee/snapshot-chunk/v1\0` | A | 快照 v7 分块摘要的 SHA-256 前缀 |
| `lody-e2ee/client-custody/v1\0` | A | 客户端托管 AAD 域（6 个封闭用途） |
| `lody-e2ee/local-device/v2\0` | A | Node 托管本地设备 AAD 域（112 B 正文） |
| `lody-e2ee/epoch-key/v1\0` | A | 纪元密钥承诺（不变） |
| `lody-e2ee/epoch-history/v1\0` | A | 纪元历史包 AAD（不变） |
| `lody-e2ee/epoch-abandon-history/v1\0` | A | tag 11 放弃历史包 AAD（不变） |
| `lody-e2ee/recovery-credential/v2\0` | A | 恢复设备 R 凭据 HKDF info（不变） |
| `lody-content-hkdf/v1\0` | B | 内容帧 v1 HKDF-SHA-256 salt |
| `lody-document-key/v1\0` | B | 文档用途（`1, 2, 3, 4, 10`）HKDF info 前缀 |
| `lody-content-key/v1\0` | B | 非文档用途（`5, 6, 7, 8, 9, 11`）HKDF info 前缀 |
| `lody-content-aad/v1\0` | B | 无外部绑定的内容帧 v1 AEAD AAD 前缀 |
| `lody-content-aad-bound/v1\0` | B | 带外部绑定的内容帧 v1 AEAD AAD 前缀 |
| `lody-content-signature/v1\0` | B | 无外部绑定的内容帧 v1 签名前缀 |
| `lody-content-signature-bound/v1\0` | B | 带外部绑定的内容帧 v1 签名前缀 |
| `lody-e2ee/hpke-epoch/v2\0` | B | 纪元密钥 HPKE info（不变） |
| `lody-e2ee/epoch-env/v3\0` | B | 纪元密钥信封外层设备签名前缀 |
| `lody-e2ee/execution-intent/v2\0` | B | 执行意图 v2 与定时任务声明签名前缀 |
| `lody-e2ee/epoch-staging-request/v2\0` | B | 纪元暂存请求签名前缀 |
| `lody-e2ee/key-installed/v2\0` | B | 安装回执签名前缀 |
| `lody-e2ee/device-credential-binding/v2\0` | B | 设备凭据绑定签名前缀 |
| `lody-e2ee/machine-offer/v2\0` | B | 远程机器配对 offer 签名前缀 |
| `lody-e2ee/machine-summary/v2\0` | B | 机器配对确认摘要 SHA-256 标签 |
| `lody-e2ee/machine-bootstrap/v2\0` | B | 机器 bootstrap 记录签名前缀 |
| `lody-e2ee/fork-resolution/v1\0` | B | 分叉声明解决设备签名前缀 |
| `lody-e2ee/pair-check/v1\0` | B | 配对串校验和 SHA-256 前缀（不变） |
| `lody-e2ee/pair/v1\0` | B | 账号配对 HKDF-SHA-256 salt（不变） |
| `lody-e2ee/pair-request/v2` *（CBOR `tstr`，无 NUL）* | B | 账号配对请求 v2 元组标签 |
| `lody-e2ee/pair-approval/v2` *（CBOR `tstr`，无 NUL）* | B | 账号配对批准 v2 元组标签 |
| `lody-e2ee/member-offer/v2\0` | B | 成员邀请 offer 复合签名 `ctx` |
| `lody-e2ee/machine-sharing/v4\0` | B | 机器共享策略帧 `additionalData` 与复合签名 `ctx` |
| `lody-e2ee/local-epoch-key/v1\0` | A | `installed-epoch-key` 托管内层绑定明文前缀 |
| `lody-e2ee/local-epoch-candidate/v1\0` | A | `rotation-candidate` 托管内层绑定明文前缀 |
| `lody-machine-rpc-secret/v2\0` | B | `rpc-secret` v2 X-Wing sealed box HPKE `info` |
| `lody-share-delivery/v2\0` | B | 会话分享投递 v2 X-Wing sealed box HPKE `info` |
| `lody-notification/v1\0` | B | 通知帧 `additionalData` 前缀（§12.1） |
| `lody-e2ee/remote-machine-claim-mac/v1\0` | B | 远程机器配对认领 MAC 消息前缀（§16.1） |
| `lody-e2ee/member-join-request-mac/v1\0` | B | 将成员密钥包绑定到邀请链接 `#fragment` 秘密的 HMAC-SHA-256 消息前缀 |
| `lody-e2ee/member-join-request/v1\0` | B | 派生链接邀请 `requestId` 的 SHA-256 前缀 |
| `lody-e2ee/member-join-request/email/v1\0` | B | 派生邮件邀请 `requestId` 的 SHA-256 前缀 |
| `lody-e2ee/safety-number/v1\0` | B | 展示用安全码的 SHA-256 前缀 |
| `lody-e2ee/desktop-custody/v1\0` | A | Node 托管密封数据块头部（§10.2） |
| `lody-e2ee/local-device-credential/v1\0` | A | Node 托管设备凭据上下文（§10.2） |
| `lody-e2ee/vault-v1/<purpose>\0` | A | 恢复保险库密钥派生标签（[恢复保险库](recovery-vault.zh.md)） |
| `lody-e2ee/vault-v1/prf-input\0` | A | 恢复保险库 passkey PRF 输入 |
| `loro-streams-crdt-payload-protection/v2\0` | B | Streams SDK 载荷保护绑定（由 SDK 定义，内容编解码器校验） |

上表列出交换与持久化格式的域。代码中还有以下标签：

- **标识符派生**（SHA-256 前缀，仅由派生方计算与比较）：`lody-e2ee/local-epoch-delivery/v0`、`lody-e2ee/local-distribution-task/v0:`、`lody-e2ee/account-pairing-session/v1\0`、`lody-e2ee/member-submit-receipt/v1\0`、`lody-e2ee/creation-installation/v1\0`、`lody-e2ee/recovery-personal-join/v1\0`，以及 Rust 客户端中的 `lody-e2ee/member-mailbox-id/v1\0` 与 `lody-e2ee/machine-mailbox-id/v1\0`。
- **平台密钥包装与自检：** `lody-e2ee/client-custody/key-probe/v1`、`lody-e2ee/client-custody/probe/v1\0`、`lody-e2ee/keystore-probe/v1\0`、`lody-e2ee/mobile-kek/v1\0`、`lody-mobile-custody/v1\0`、`lody-kek-scope/v1`、`lody/desktop-host/kek/v1`、`lody/desktop-host/daemon-cli-key/v1`、`lody-client/host-kek-wrap/v1\0`、`lody-e2ee/machine-subkek/v1\0`、`lody-e2ee/machine-kek-wrap/v1\0`、`lody-e2ee/custody-state/<name>/v1` 与 `lody/namespace-at-rest-key/v1\0`。
- **JSON 上下文标签**（AAD、上下文或哈希输入数组的首个元素）：`lody-encrypted-attachment-v1`、`lody-share-delivery-v2`、`lody-e2ee-acp-input-v1`、`lody-e2ee-acp-response-v1`、`lody-e2ee-agent-config-operation-v1`、`lody-e2ee-agent-config-outcome-v1`、`lody-e2ee-sorbet-secret-v2`（仅 Rust CLI）、`lody-e2ee/client-credential-pin/v1\0`，以及 iOS 应用与 Rust 客户端的密码加密恢复文件所用的 `lody-e2ee-recovery-file/v2` 与 `lody-e2ee-recovery-bundle-v1`；以及会话分享读者秘密的哈希前缀 `lody-session-share-access-v1:`。
- **已退役：** v0 内容域仅保留在共享 Rust 库中（§11），`lody-e2ee-machine-offer-v1` 仅保留在读取旧远程配对行的模式中。此列表不包含每个已退役的标签。

原生 iOS 与 Android 应用还用各自的本地标签密封本地缓存与通知子密钥，本注册表不列出这些标签。

---

## 21. 已定格式决策（A & B 部分）

以下 14 项字节布局细节均已在 owner 授权下定稿，作为 v1 冻结前的格式基线（与 §2.1、§2.3、§2.4 中的三项向量澄清一致：185 字节 RFC 5915 P-384 PKCS#8、`len(ctx) <= 255` 接受而 `> 255` 拒绝不截断、生产允许 hedged/随机 low-S 签名而测试向量固定确定性签名）：

1. **创世 `recordVersion = 2`（§1.3、§4.2）**：固定为 `recordVersion = 2`，与记录 v2、`sig/v2`、`rec/v2` 一致，旧开发记录直接报 `unknown-version`；生产冻结基线仍称“账本 v1 基线”。
2. **`KeyBundle` 中 `transportPublicKey` 校验（§3.1）**：严格的 Ed25519 校验（恰好 32 字节、规范且可解码的曲线点、非小阶、无挠），与信封和 iroh 使用同一校验，因此被准入的传输公钥在这些路径上不会不可用。
3. **分量公钥摘要（§3.3）**：五个分量均采用裸 `SHA-256(componentBytes)`（与现有 `encryptionKeyDigest` 一致），`controlP384` 与 `signingP384` 共用同一个 P-384 唯一性集合。
4. **创世 6 元组省略冗余 `deviceId`（§4.2）**：`[2, 1, creatorKeyBundle, userId, membershipId, epochCommitment]`，`deviceId` 由 `creatorKeyBundle` 确定性派生。
5. **持有证据字段顺序（§5.2、§5.3、§5.4）**：`join-evidence/v1` 为 `[genesis, requestId, userId, keyBundle, expiresAt]`；`possess/v3` 为 `[genesis, targetMembershipId, kind, keyBundle]`（机器在下标 4 追加 `machineId`）；`possess-cloud/v1` 为 `[genesis, keyBundle, machineId]`。
6. **快照 v7 分块清单（§7.2）**：采用 `SnapshotManifestV7` 及 `lody-e2ee/snapshot-chunk/v1\0` 逐块摘要。
7. **本地保留状态 v7 完整性校验（§8.2）**：沿用规范 `stateDigest`（§6）做恢复时的完整性校验。
8. **恢复包 `formatVersion: 2` 字段名（§9）**：将原 `signingPublic`/`signingPrivate` 改名为 `transportPublic`（32 B）/`transportPrivate`（48 B RFC 8410 PKCS#8），与客户端托管 `transport-private-key` 保持一致，并保留 `signatureSeed`（32 B）与导入交叉校验用的 `deviceId`（64 位 hex）。
9. **托管用途与 Node 托管 AAD（§10）**：客户端托管将 `signing-private-key` 改名为 `transport-private-key`（并新增 `signature-seed`）；Node 托管本地设备 AAD 升至 `lody-e2ee/local-device/v2\0`（112 字节正文与 `deviceId` 绑定）。
10. **执行意图 v2 签名输入中账本声明的位置（§14.1）**：`ledgerPosition(u64be) || ledgerHead(32)` 追加在 `contentDigest(32)` 之后。
11. **机器 offer/summary/bootstrap 域规范化（§15、§16.1）**：将 `lody-e2ee-machine-{offer,summary,bootstrap}-v1` 统一为 `lody-e2ee/machine-{offer,summary,bootstrap}/v2\0`。
12. **账号配对 v2 最大请求字节上限（§17.1）**：`MAX_ENCODED_BYTES` 由 `1 MiB` 升至 `2 MiB`，以容纳 64 个工作区 × 单行最多 16 KiB 证据。
13. **成员邀请 offer v2 检查点字段（§18.1）**：`email` 与 `link` 模式共用固定的 8 元素 `MemberOfferBodyV2`，含 `checkpointPosition` 与 `checkpointHash`（未固定时填 `0` 与 `genesisHash`）。
14. **机器共享策略帧 v4 上限与版本（§18.2）**：整帧上限 `269,487 B`，`policyVersion = 4`，域 `lody-e2ee/machine-sharing/v4\0`。

---

## 证据

- 提案：[E2EE 后量子签名与检查点账本](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)
- 云机器登记表（§4.8，受限云机器提案的 Track 1）：PR #3807
- 白皮书与配套 Spec：[白皮书 0.21](whitepaper.zh.md)、[基础边界](../e2ee-foundations.zh.md)、[控制面可用性](control-plane-availability.zh.md)、[恢复保险库](recovery-vault.zh.md)、[客户端托管](client-custody.zh.md)、[检查点加入](snapshot-join.zh.md)、[机器共享](machine-sharing.zh.md)、[Roost 流格式](../roost-streams-format.zh.md)
- 已检查的 v0 / 0.21 前实现：`packages/e2ee-core/src/internal/foundation/{cbor,bytes,content-format,execution-intent,device-credential-binding}.ts`、`packages/e2ee-core/src/internal/ledger/{records,policy,replay,snapshot-codec,machine-id}.ts`、`packages/e2ee-core/src/internal/keys/{envelope,staging,reports}.ts`、`packages/e2ee-core/src/internal/crypto/hpke.ts`、`packages/e2ee-core/src/internal/pairing/index.ts`、`packages/e2ee-core/src/internal/machine-sharing.ts`、`packages/e2ee-core/src/internal/recovery/{identity,vault,crypto}.ts`、`packages/e2ee-core/src/host/staging.ts`、`packages/e2ee-core/src/services/client-custody.ts`、`packages/e2ee-core/src/adapters/node-custody/index.ts`、`packages/e2ee-client/src/member.ts`、`packages/loro-streams-rpc/src/e2ee-wire.ts`、`packages/shared/src/{e2ee-execution-intent,e2ee-remote-pairing,e2ee-local-pairing}.ts`、`apps/cli/src/lib/e2ee/workspace-legacy.ts`
- 验证状态：草案规范；已在 `packages/e2ee-core` 实现，并对照 `packages/e2ee-core/test/` 中的独立测试向量验证。
