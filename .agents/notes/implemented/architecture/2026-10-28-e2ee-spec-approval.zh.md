# E2EE Spec 批准范围

Status: implemented
Translation: current

[English](2026-10-28-e2ee-spec-approval.md)

## 摘要

Owner Zixuan Chen（zxch3n）于 2026-10-28 批准所列 E2EE Spec 修订，并于 2026-10-29 批准下述 client custody Spec 确切修订。权限账本仅批准已确认或已实现部分；账本 v1 冻结前，未定格式细节须单独审查。桌面保管在产品启用前须完成真机验收。Client custody 批准确立意图，不代表平台验收。2026-10-31 owner 批准了下述恢复保险库 Spec 修订，2026-11-01 批准了账号级个人设备配对增量，2026-11-02 批准了机器共享 Spec。[2026-12-03 提案](2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)拟改变下文若干已批准的决定：快照加入、保留 `possess/v2` 与恢复包格式、client custody 的纯 JavaScript 私钥、iroh EndpointId 规则和六位数自动配对；修订后的 Spec 获批前，这些批准仍然有效。

## 决定

Owner 批准了[原子移除](../../../../specs/e2ee/atomic-removal.zh.md)、[发布者密钥可恢复性](../../../../specs/e2ee/publisher-key-recoverability.zh.md)、[快照加入](../../../../specs/e2ee/snapshot-join.zh.md)及[桌面保管](../../../../specs/e2ee/desktop-custody.zh.md)。产品启用前须在真机验收中验证打包 Electron 与 macOS、Windows 的真实系统钥匙串。

[权限账本](../../../../specs/e2ee/permission-ledger.zh.md)仅批准已确认或已实现部分。第 9 节及标为待确认、待审或待定的字段与参数不在批准范围；账本 v1 冻结前须单独进行格式审查。[恢复库](../../../../specs/e2ee/recovery-vault.zh.md)保持 draft，不在 MVP 范围内。批准不代表产品已启用或真机验收已完成。

2026-10-28，owner Zixuan Chen（zxch3n）通过 E2EE 总调度进一步批准现有实现的 tag 9 能力声明、capability 1 和 tag 10 移除，包括现有 1–16 个严格递增非零 u32 能力码、现有长度上限，以及遇到不支持的声明时以 `upgrade-required` 停止。此决定来自[冻结前审查](https://github.com/LodyAI/Lody/pull/2026)；恢复格式问题及第 9 节仍不在此次批准范围。

2026-10-28，owner Zixuan Chen（zxch3n）通过 E2EE 总调度批准恢复设备 tag 4 与 `possess/v2` 字节不变、不修改 genesis；恢复 generation 和可信账本材料保存在加密恢复包中，可信锚由外部独立确认。owner 同时批准恢复包 `formatVersion: 1` 与验收条件：独立确认可信锚、导入恢复密钥、实际解密当前代信封并核对承诺。这些是格式边界，不代表整个[恢复保险库 Spec](../../../../specs/e2ee/recovery-vault.zh.md)获批；保险库仍为 draft，且不在 MVP 内。[格式审查](https://github.com/LodyAI/Lody/pull/2026)记录字节形状和依据。2026-10-31，owner 经 E2EE 总调度另行接受：两个恢复私钥必须分别是 Ed25519 与 X25519 的 48 字节 RFC 8410 PKCS#8 精确编码（[#2124](https://github.com/LodyAI/Lody/pull/2124)），其他编码一律拒绝。这只是包格式边界，保险库 Spec 仍为 draft。

## Web 与移动端保管授权

2026-10-29，owner Zixuan Chen（zxch3n）通过 E2EE 总调度在实现任务中转达批准：Web 信任服务端下发代码并在界面/文档如实说明；持久不可导出 AES-GCM KEK 包装纯 JS Ed25519/X25519 密钥；手机使用设备绑定、首次解锁后可用的保护；存储丢失、重装或安装状态不明时须桌面重新审批。必须有持久保护，无明文回退或自动替换身份，账本 v1 及其字节保持不变。

未选择仅靠原生曲线保管，因为浏览器/原生曲线支持不能提高 iOS/iPadOS 16.4 下限。不可导出不隔离应用代码、恶意服务端、XSS 或浏览器入侵。本记录仅含获准公开的决定范围，不含私有任务或部署记录。Client custody 的确切修订批准见下文；实现、平台验收、部署和恢复库批准分别处理，桌面真实钥匙串验收仍是前置条件。

## Client custody 修订批准

2026-10-29，owner Zixuan Chen（zxch3n）明确批准 revision `e1e3b5a10f65d94655d097cd262f008a35c2688e` 的 client custody Spec，由 E2EE 总调度针对 [PR #2038](https://github.com/LodyAI/Lody/pull/2038)转达。[获批英文文本](https://github.com/LodyAI/Lody/blob/e1e3b5a10f65d94655d097cd262f008a35c2688e/specs/e2ee/client-custody.md)的 Git blob 为 `d2a817abf5ccf10d72496e6fa3b453ca74e37de2`；[获批中文文本](https://github.com/LodyAI/Lody/blob/e1e3b5a10f65d94655d097cd262f008a35c2688e/specs/e2ee/client-custody.zh.md)的 Git blob 为 `af4b5d9842b96101f1fa38d2cf0909780e552517`。Owner 确认以下五点范围：

1. 网页应用代码可以解包并使用私钥。接受并如实披露服务端下发代码的信任边界；不可导出 KEK 不隔离这些代码。
2. 手机保护在首次解锁后可用，不要求逐次生物识别。Android 不承诺 TEE 或 StrongBox。
3. 仅当保留证据确认同一次中断安装时，才允许原地恢复；否则必须桌面重新审批并原子替换身份，保留旧回执和未决原件。
4. 普通 logout 和清缓存保留身份及未决原件。
5. 账本 v1 及其字节保持不变。Spec 批准不是实现、部署或真机验收，也不批准恢复库。

该 revision 之后新增的批准元数据及链接不改变其技术正文。[当前 Spec](../../../../specs/e2ee/client-custody.zh.md)记录此批准；实际原生 Keychain/Keystore、首次解锁、最低 OS 与真机验收仍须分别提供证据。

2026-10-29，Owner Zixuan Chen 经 E2EE 总调度批准以 480 秒 E2EE 内容 token 作为上线缓解：480 秒有效期 + 60 秒 JWT 宽限 + 一段 300 秒 SSE，常规预算为 840 秒。其余 60 秒仅为余量，不保证覆盖缓冲、上游等待/重试、时钟误差或存储提交。严格 gateway 期限执行列为后续项，不阻塞上线。本文记录决定，不证明私有后端已部署或真实 gateway 已验收；独立移除与稍后手动换钥维持已批准的 tag 10 语义。

## 设备撤销保留例外

2026-10-31，owner Zixuan Chen（zxch3n）经 E2EE 协调者批准，把普通密钥保留规则的例外扩展到凭据确认的本设备撤销，对应修订 `145c7a5e61e71b04f8b89e7801b01bb0fcccd9fc`。批准的文本为 [desktop custody](https://github.com/LodyAI/Lody/blob/145c7a5e61e71b04f8b89e7801b01bb0fcccd9fc/specs/e2ee/desktop-custody.zh.md)（英文 blob `cbfc986784d7fe89a162bf0fd29f16b76124574a`，中文 `7cecb36a44e25ba814110fc68240ff3c80ec4c61`）、[client custody](https://github.com/LodyAI/Lody/blob/145c7a5e61e71b04f8b89e7801b01bb0fcccd9fc/specs/e2ee/client-custody.zh.md)（英文 `d19dd471113d3f61ef5451a414761e21b1552898`，中文 `1ea279bfd0abd707a78c053c46cc5f416611364c`）以及[白皮书](https://github.com/LodyAI/Lody/blob/145c7a5e61e71b04f8b89e7801b01bb0fcccd9fc/specs/e2ee/whitepaper.zh.md)中关于本人设备撤销与删除的段落（英文 `dd0aab07ada8c2220cd0fae4beb80d2b894b49b8`，中文 `fcb311aa398f0f9fb6a883d311039ac2e8266ddc`）。范围：只有精确的类型化撤销结果才算数；清理只删除本设备在该工作区的身份、内容和密钥，保留成员资格和该成员的其他设备，并允许用新身份重新配对。普通失败仍不得触发删除。这是诚实客户端清理，不是对此前副本的安全擦除。理由见[桌面设备撤销](2026-10-30-e2ee-desktop-device-revocation.zh.md)。

## 恢复保险库桌面接入

2026-10-31，owner Zixuan Chen（zxch3n）经 E2EE 总调度转达，明确批准 revision `cd752bbfff7a8cb11f11570ed6b76853075d9565` 的恢复保险库 Spec（[PR #2123](https://github.com/LodyAI/Lody/pull/2123)）。[获批英文文本](https://github.com/LodyAI/Lody/blob/cd752bbfff7a8cb11f11570ed6b76853075d9565/specs/e2ee/recovery-vault.md)的 Git blob 为 `b380514af1a0b43f9d26f93cbe0419717596a2f6`；[获批中文文本](https://github.com/LodyAI/Lody/blob/cd752bbfff7a8cb11f11570ed6b76853075d9565/specs/e2ee/recovery-vault.zh.md)的 Git blob 为 `23a1cd28ea6451858844859c31405bad66b95bb0`。批准的 revision 为 `cd752bbf`，之后 Spec 仅有编辑性修改（批准元数据与"已批准"的表述）。批准范围是六项桌面接入决定：

1. 每个账号一个保险库、一个恢复文件。
2. V 只能在每次使用都须用户在场的保护下保存在桌面（macOS 钥匙串用户在场访问控制；Windows Hello 或凭据提示）。这仅是针对 V 的例外；平台不支持时由用户提供恢复文件，绝不无感保存 V。
3. R 的访问凭据为对 R 的 32 字节 Ed25519 种子做 HKDF-SHA256，salt 为 genesis 哈希，info 为 `lody-e2ee/recovery-credential/v1\0` 后接 R 的签名公钥；通过现有 `credentialHash` 登记该凭据的 SHA-256。恢复包格式不变。
4. Passkey PRF 使用 macOS 15+ 原生 AuthenticationServices 模块，需要 Lody 的 `webcredentials:` 关联域、AASA 与内嵌 provisioning profile，并先审查原生依赖。真实 ceremony 必须报告 PRF enabled 且 `results.first` 为 32 字节；没有降级。
5. 恢复包私钥采用 48 字节 RFC 8410 PKCS#8 精确编码。
6. 恢复成功后通知该账号所有在用设备与账号邮箱；不强制更换 R，不加 owner 审批，不设冷却期。

批准只确立意图，不代表已实现、已部署或真机验收。私有后端缺口仍在：没有 `e2eeRecoveryVault` 存储、Recovery 凭据登记、以 R 身份认证的邮箱访问，也没有恢复通知。恢复保险库仍不在 MVP 内。

## Whitepaper 2026-10-31 修订

2026-10-31，owner Zixuan Chen（zxch3n）经 E2EE 总调度转达，批准 [PR #2145](https://github.com/LodyAI/Lody/pull/2145) 中 commit `7efe3f2c05253a98bb5f8c3034c26b48f7a165a0` 的[白皮书](../../../../specs/e2ee/whitepaper.zh.md)修订。[获批英文文本](https://github.com/LodyAI/Lody/blob/7efe3f2c05253a98bb5f8c3034c26b48f7a165a0/specs/e2ee/whitepaper.md)的 Git blob 为 `4421440f723aa15171a2c6a71ee10be9b6829ccd`；[获批中文文本](https://github.com/LodyAI/Lody/blob/7efe3f2c05253a98bb5f8c3034c26b48f7a165a0/specs/e2ee/whitepaper.zh.md)的 Git blob 为 `a324c87d687adfa5a11617064eada76005f4633c`。

批准范围是三路只读审计（审计 `c990a689` 加 #2143）后与 `main` 对齐的修订，以及描述当前行为的新表述：

- 按已批准 client custody Spec 的 Web 个人设备保管；恢复保险库（2026-10-31 批准）与桌面保管的批准及其实现限制。
- Streams epoch 钥 provider、快照加入与安全码 UI 现状、历史解密与执行权限分离（#2143），以及计费与禁用的旧接口。
- 一项优先可用性与后端成本的换代 owner 决定：当前钥已安装时，新内容使用已验证的当前 epoch；新 epoch 发布后，尚未收到当前钥的设备最多 15 分钟内可继续用最新已保留的已发布 epoch 封装，超时后新写入失败并可重试。后端不强制检查内容 epoch。被移除或撤销的设备在这段时间内可能读到用旧 epoch 封装的新内容。

机器共享方案 A 不在本次修订范围内。批准记录意图，不代表已实现、已部署或真机验收；15 分钟宽限另行实现。

## 账号级个人设备配对

2026-11-01，owner Zixuan Chen（zxch3n）经 E2EE 总调度转达，明确批准 [PR #2182](https://github.com/LodyAI/Lody/pull/2182) 中 revision `65db7d694a6979a0dc8e380815ca033eeddb958c` 的账号级个人设备配对增量。

| 文件                                                                                                                                                | 获批 Git blob                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [`specs/e2ee-foundations.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee-foundations.md)               | `e43047a7ff7c05de6b256f7fb3a5b43318bfbdde` |
| [`specs/e2ee-foundations.zh.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee-foundations.zh.md)         | `01f22d4d70465eb6604452b397eed51f97e6a2d9` |
| [`specs/e2ee/desktop-custody.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee/desktop-custody.md)       | `2c37197221c7cdb962592c84f8e107b6f8a26840` |
| [`specs/e2ee/desktop-custody.zh.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee/desktop-custody.zh.md) | `c4b74bd01d78df7b1f01a43e114c7435d20c358d` |
| [`specs/e2ee/client-custody.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee/client-custody.md)         | `422a7ffd3b25e4ecc4c04849c1746526d77257d8` |
| [`specs/e2ee/client-custody.zh.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee/client-custody.zh.md)   | `7f0ce06045376377a086d821f70bfcc8625ca03b` |
| [`specs/e2ee/whitepaper.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee/whitepaper.md)                 | `3b15f26057a3b4616d22ca172853faba1e80ece8` |
| [`specs/e2ee/whitepaper.zh.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee/whitepaper.zh.md)           | `dddb0b50c023d3b9474d88afccbef4f94e84a83e` |

获批 revision 为 `65db7d69`。之后的提交在这些文件中只改了批准元数据：增量标题和状态行、白皮书的已批准修订行、批准链接，以及随标题改名而变化的章节锚点。它们没有改变已批准的要求。

批准范围包括以下几点：

- **发起请求。** 桌面端和移动端打开没有身份的加密工作区时自动发起请求；网页端需要用户选择"请求访问"。
- **配对字符串。** 一次性的 128 bit 秘密以二维码和 28 字符 Crockford base32 字符串的形式显示。由它派生的请求 HMAC 和批准 HMAC 能发现服务端替换的任何公钥。
- **批准方。** 同一用户的任意活跃个人设备都可以批准；机器和恢复设备不可以。
- **签名之前。**
  - 批准方显示固定警告。
  - 确认步骤指明目标设备，并列出要加入的工作区，每个都可以取消勾选。
  - 设备名称标注为由请求方提供，位置标注为服务器估算的大致位置。
- **批准之后。** 用户的各台设备和账号邮箱都会收到"新设备已加入"通知，并附带撤销入口。
- **幽灵配对的局限。** 威胁模型写明：持有该秘密的一方无法分辨用户被诱导批准的攻击者设备与用户自己的设备。
- **期限与一次性。**
  - 各客户端检查受 MAC 覆盖的请求期限（最长 10 分钟），并持久保存自己已知的终态和用过的秘密。
  - 请求按账号限频。
  - 一次性只在本地状态加上该期限的范围内得到保证。
- **一次批准覆盖整个账号。** 批准即签署各工作区现有的个人设备 `AdmitDevice` 记录；批次写日志、可续传，从不重新签名，不做跨工作区原子操作。
- **手动配对**使用同一个字符串。
- **客户端保管。** 移动端可以自动发起，网页端需要显式确认；任意个人设备都可以批准。

批准只记录意图，不代表已实现、已部署或真机验收。撤销和移除的语义不变。

## 恢复保险库 passkey 解锁与可信锚

2026-11-06，owner Zixuan Chen（zxch3n）通过 E2EE 总调度转达，批准了 [PR #2343](https://github.com/LodyAI/Lody/pull/2343)，head 为 `dec61678ac7b63ebf7768a6986c1844b5f278ce9`，原话是"批准 2343"。获批文件如下：

| 文件                                                                                                                                                    | Git blob                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [`specs/e2ee/recovery-vault.md`](https://github.com/LodyAI/Lody/blob/dec61678ac7b63ebf7768a6986c1844b5f278ce9/specs/e2ee/recovery-vault.md)             | `adc4a96b31fc9eef0f0935d9f7a4001ec01145fb` |
| [`specs/e2ee/recovery-vault.zh.md`](https://github.com/LodyAI/Lody/blob/dec61678ac7b63ebf7768a6986c1844b5f278ce9/specs/e2ee/recovery-vault.zh.md)       | `7709935680e641a5537168b5b3c326cdf7fd0af0` |
| [`specs/e2ee/permission-ledger.zh.md`](https://github.com/LodyAI/Lody/blob/dec61678ac7b63ebf7768a6986c1844b5f278ce9/specs/e2ee/permission-ledger.zh.md) | `211f81d09c67da2dd8e78586aab0e7ce2c273948` |
| [`specs/e2ee/whitepaper.md`](https://github.com/LodyAI/Lody/blob/dec61678ac7b63ebf7768a6986c1844b5f278ce9/specs/e2ee/whitepaper.md)                     | `b7834f7922281ca5901cd98740294126fc346647` |
| [`specs/e2ee/whitepaper.zh.md`](https://github.com/LodyAI/Lody/blob/dec61678ac7b63ebf7768a6986c1844b5f278ce9/specs/e2ee/whitepaper.zh.md)               | `83fca1fe454e4c9bc8ef0c6bdd86be302b79ecae` |

之后的提交只改这些文件的批准元数据，并让白皮书的 passkey 表述和 client custody 状态说明与获批的恢复保险库文本一致。

批准范围包括：

- **Passkey 解锁**覆盖 macOS、iPhone 和 Web。RP 主机是 `vault.lody.ai`；Web 是隔离的只解锁界面，晚于 macOS 和 iPhone，也接受恢复文件；该功能要求 iOS 18.4。
- **认证器。** 标准 WebAuthn 加 PRF，不设白名单。注册时没有报告 PRF 就明确拒绝，并引导用户使用恢复文件。Lody 只承诺并测试 iCloud 钥匙串。
- **可信锚。** 通过认证的恢复包里的 genesis 就是锚，用户不用另存任何东西。这取代了独立确认。账本校验和当前代钥承诺校验保留。
- **接受的残余风险。** 恶意运营方或接管 Lody 账号的人，同时骗用户使用攻击者制作的文件或 passkey，可以展示假工作区，但拿不到真实密钥。
- **时机。** 恢复和 passkey 工作并行推进，全部默认关闭。

账本记录和 `formatVersion: 1` 不变。批准只记录意图，不代表已实现、已部署或已通过真机验收。

## 账本用户编号即账户 ID

2026-11-06T19:47:07Z，owner（Lody 账号 `js7cxcb4nzj3dpht6gc9vq8n517xznbm`，消息 `ac3cc04f-be5d-4497-b9e6-e144bc7171f5`）经 E2EE 协调会话（`b12f1597`）转达，批准了 [PR #2365](https://github.com/LodyAI/Lody/pull/2365) 的 head `0d35850c1b4dd1d9ed50ed39f51222ad740c60cb`。原话是“批准 #2365，#2374 用别的办法”。本记录只覆盖 #2365 这部分。批准的文件如下：

| 文件                                                                                                                                                    | Git blob                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [`specs/e2ee/permission-ledger.zh.md`](https://github.com/LodyAI/Lody/blob/0d35850c1b4dd1d9ed50ed39f51222ad740c60cb/specs/e2ee/permission-ledger.zh.md) | `30b77b2ccedfdb6ef8a744e4c9565e962f082c68` |
| [`specs/e2ee/whitepaper.md`](https://github.com/LodyAI/Lody/blob/0d35850c1b4dd1d9ed50ed39f51222ad740c60cb/specs/e2ee/whitepaper.md)                     | `ca583dec691023aa7d8aa0a8226335b7422e83b6` |
| [`specs/e2ee/whitepaper.zh.md`](https://github.com/LodyAI/Lody/blob/0d35850c1b4dd1d9ed50ed39f51222ad740c60cb/specs/e2ee/whitepaper.zh.md)               | `ddd77ddccf0b83f6f89f927124cd101fe743a5c1` |

后续提交对这些文件只改批准元数据。

范围是白皮书和 `permission-ledger` 中关于账本用户编号的段落，以及[决定](2026-11-06-e2ee-ledger-user-id.zh.md)里的编码规则：

- **含义。** 账本中稳定的用户编号编码账户 ID。它只指明账户，不证明谁持有签名密钥。
- **编码。** 32 字节：首字节为字符数，其后是小写 Crockford base32 字符，每个 5 位、高位在前，其余位为 0。生产首次开放加密工作区创建时永久冻结。

账本记录及其格式不变。批准只记录意图，不代表实现、部署或真机验收。

## 恢复保险库整库换新

2026-11-06，owner Zixuan Chen（zxch3n）在本人会话 `b12f1597-06ba-4a6e-944c-0395a7d58542`（账号 `js7cxcb4nzj3dpht6gc9vq8n517xznbm`，消息 `01a255e1-459c-4d10-947c-0210f3bcc9b1`）中，于 2026-11-06T18:22:22.775Z 批准了 [PR #2374](https://github.com/LodyAI/Lody/pull/2374)，head 为 `5484218fd5157af1fd1d637865934db852e1cd96`，原话是"批准，16 份"。获批文件如下：

| 文件                                                                                                                                                    | Git blob                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [`specs/e2ee/recovery-vault.md`](https://github.com/LodyAI/Lody/blob/5484218fd5157af1fd1d637865934db852e1cd96/specs/e2ee/recovery-vault.md)             | `86953c0ea01020a5db93071e0dc1cf77eb0cb07b` |
| [`specs/e2ee/recovery-vault.zh.md`](https://github.com/LodyAI/Lody/blob/5484218fd5157af1fd1d637865934db852e1cd96/specs/e2ee/recovery-vault.zh.md)       | `3793c3de37195c93c4dcc294e1f89b608e40f758` |
| [`specs/e2ee/whitepaper.md`](https://github.com/LodyAI/Lody/blob/5484218fd5157af1fd1d637865934db852e1cd96/specs/e2ee/whitepaper.md)                     | `e00735bcb501e5de1d95c440baa57b0e0b5c4a09` |
| [`specs/e2ee/whitepaper.zh.md`](https://github.com/LodyAI/Lody/blob/5484218fd5157af1fd1d637865934db852e1cd96/specs/e2ee/whitepaper.zh.md)               | `a6362be095169d3840d81bac7f4f832b364ad5e7` |

收尾提交只改这些文件的批准元数据，并让白皮书同步同一套已批准的整库换新含义，不改变已批准的要求。

批准范围包括：

- **整库换新。** 丢失恢复文件或怀疑文件泄露的用户，从一台仍可用的个人设备整库换新。设备创建并重新打开新文件，对这台设备能处理的每个工作区接纳新 R 并做真实信封测试，通过账本撤销旧 R，然后退役旧保险库并把新保险库设为当前。常规替换仍然需要 V。
- **状态与 16 份上限。** 保险库状态为 `current`、`replacing` 或 `retired`；一个账号最多一个 `current` 和一个 `replacing`。已退役保险库单独计数，上限为 16 份，即 owner 批准的数字；超过后拒绝换新，直到有清理功能。已退役密文仍可读，不移除任何条目。
- **权限。** 退役只需要已登录的 owner 和新保险库已有索引。被盗登录可以预留、放弃和切换，但不能撤销 R、读保险库、伪造恢复包，也不能阻止旧文件打开。恢复不看产品状态，由账本判定。
- **旧文件还能做什么。** 对已换新的工作区，旧文件不能再接纳设备或收到新密钥，但持有旧文件和账号的人在换钥发布前仍能打开其中已有的密钥。换新不会抹掉副本。passkey 需要重新登记。
- **限制。** 流程需要一台能用的个人设备；仍可用的 passkey 可以先恢复一台设备。设备处理不了的工作区会被列出，其旧 R 可能继续有效。账本格式和 `formatVersion: 1` 不变，流程默认关闭，恢复保险库仍不在 MVP 内。批准只记录意图，不代表已实现、已部署或真机验收。

## 后端故障期间的执行新鲜度

2026-11-07，owner Zixuan Chen（zxch3n）在其本人会话 `b12f1597-06ba-4a6e-944c-0395a7d58542` 的消息 `d1041859-25c8-47de-9dbc-96a8bd4e81f1` 中，回答了 [PR #2381](https://github.com/LodyAI/Lody/pull/2381) head `eb0bb74d66905b59be7745ccf2386ce00bc49cfd` 的开放问题。收尾提交把这些答复写入 [`specs/e2ee/execution-freshness-outage.zh.md`](../../../../specs/e2ee/execution-freshness-outage.zh.md)（英文版在该 head 的 blob 为 `4d74fbbdf51b89def934b1f052870f4b68ee4c32`），新增中文版并设置状态。

批准范围如下：

- **窗口。** 读取最新账本没有答复时，机器继续用本地已验证账本判定：所属成员的读取 24 小时，所属成员的执行 4 小时。其他成员的请求保持 15 分钟。
- **故障与拒绝。** 无回复、超时、5xx、429、没有业务错误码的服务端错误算故障。已移除、已撤销、未授权立刻结束窗口。看不懂的回复按拒绝处理。
- **登录过期。** owner 于 2026-11-07 在同一会话修订（消息 `042a6021-a85e-4ce1-973b-a32cf3a92e78`，04:29:38 UTC）：与未授权一样结束窗口，因为服务端把两者报成同一种结果。此前的答复是算故障。
- **可见性。** 窗口使用期间用户能看到提示。
- **后果。** 更长的上限替换同成员读取和执行的 15 分钟最坏情况，如 Spec"上限的变化"一节所述。实现时按本批准把白皮书和基础边界里的 15 分钟段落更新为同一含义。

这里不实现改动，也不批准实现。

## 机器共享

2026-11-02，owner Zixuan Chen（zxch3n）通过合入 [PR #2228](https://github.com/LodyAI/Lody/pull/2228)（merge commit `9b24c65eed8ff5a6459827e0df88acfbd38692d0`）批准[机器共享 Spec](../../../../specs/e2ee/machine-sharing.zh.md)。获批[英文文本](https://github.com/LodyAI/Lody/blob/9b24c65eed8ff5a6459827e0df88acfbd38692d0/specs/e2ee/machine-sharing.md)的 Git blob 为 `37ce21f8e5a3db433b38ac0d2701fcacf6408080`；获批[中文文本](https://github.com/LodyAI/Lody/blob/9b24c65eed8ff5a6459827e0df88acfbd38692d0/specs/e2ee/machine-sharing.zh.md)的 Git blob 为 `c6377547e8dd34c2bc9fbc1d64117cf568aa6d56`。之后仅记录本次批准的修改属于编辑性修改。范围包括 owner 的决定：撤回后不能启动新任务、不能做需要授权的后续动作，但不强制终止已在运行的命令；以及 2026-10-28 接受的风险：服务端持续扣住更新策略时，撤回生效没有严格上限。批准只记录意图，不代表部署或双成员产品验收。

## 网页自助解锁

2026-11-09，owner Zixuan Chen（zxch3n）在来源会话 `7feb7ec5-71fe-459f-a102-8f179831f131`、人类消息 `3ebc9d48-2c78-4265-a60e-a1581194216e` 批准 [#2489](https://github.com/LodyAI/Lody/pull/2489) 推荐项，确切 head 为 `07e231ceb86e20c8c849458e187639b0fbca16b6`。通过 Lody history 核对了人类作者及前文指向该 PR 的推荐表。批准包括 passkey PRF＋恢复文件、复用恢复库、隔离 C→普通网页 B、并存的设备批准入口及推荐限制；密码＋安全码未获选。首次登录可以创建空保险库，工作区恢复仍需已授权设备登记 R 与实际解密测试；这不授予网页创建工作区能力。批准不代表实现、部署或真机验收。

## 同源网页恢复

2026-11-10，owner Zixuan Chen（zxch3n）在[来源会话](lody://session/7feb7ec5-71fe-459f-a102-8f179831f131?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm)批准 [#2489](https://github.com/LodyAI/Lody/pull/2489) 的 RP／同源修订，对应确切 head `47a15a00e313085e43aac1d4668016dbf8319b44`。通过 Lody history 核实人类消息 `82150e0c-a3d6-4680-9193-75088329657b`，时间为 `2026-11-10T04:58:51.568Z`，完整原话为“批准”。前一条问题明确要求批准 #2489 从 `vault.lody.ai` 改为 `lody.ai`、在网页客户端内恢复，以及写明的信任代价。

本次仅取代此前专用 RP／隔离网页方向：Mac／iOS／Web 使用 RP `lody.ai`；用 passkey 或恢复文件打开、首次创建文件、添加 passkey 均在网页客户端内完成，不再设置隔离页或跨页交接。接受的代价是主域、子域、官网及统计脚本可请求父 RP 的仪式，仍须系统确认与用户验证；未来登录 passkey 须使用不同 RP 及匹配 origin。不同登录 RP 不能阻止被入侵子域请求父 RP。原生关联仍仅限 webcredentials，不恢复 App Links。

修订保留自己的电脑确认、空保险库与工作区备份的区别、不支持浏览器作为第一台设备创建加密工作区，以及上线前只认最新格式的限制。本提交仅更新批准元数据；功能默认关闭，其他 PR head／状态不变。本记录不批准实现验收、部署或真机验收。

## iroh 首选通道

2026-11-10，owner Zixuan Chen（zxch3n）在[来源会话](lody://session/f30b51f2-390b-43b6-852d-76f4305015a4?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm)批准 [PR #2517](https://github.com/LodyAI/Lody/pull/2517) 在确切 head `4d7b46d41165e062f8b0ed942a7e5c2fa088d4b9` 的 iroh 修订。Lody 历史确认人类消息 `9dad904b-6ef4-4e56-bd63-63e1f896cee8`（`2026-11-10T14:25:58.868Z`），全文为“批准 spec 修订”；此前会话已说明该修订内容以及 `specs/e2ee-foundations.md` 处于 draft。该 head 上获批的 blob：`specs/e2ee-foundations.md` `bc7fb0d4644296e1b43f4d08e97bc5581415803c`、`specs/e2ee-foundations.zh.md` `52a657f085c0bcf3c50c08f7ad9d0418df5dbbb0`、`specs/e2ee/whitepaper.md` `b16c90a918f2c642a9eb9446a42b336e3a90fc2d`、`specs/e2ee/whitepaper.zh.md` `c8ca5e5062e112f30597f716671bf4302badb819`。

范围：路径顺序 iroh → 加密 Streams RPC → 持久派发，沿用相同原件、授权和实际启动 claim；EndpointId 等于工作区账本设备密钥，只交给原生宿主，只签 TLS 与中继握手；拨号时写入全部已配置中继、不发布地址、Convex 不变；过渡期使用 n0 公共中继，接受 n0 能看到设备公钥、IP 地址和通信关系、有限流且无可用性保证；在所有支持的平台迁移前保留 Streams RPC，浏览器版 iroh 不在范围内。本提交只改批准元数据；实现验收、中继部署和下线 Streams 均不由本记录批准。

## 移动端种子交接

2026-11-10，owner Zixuan Chen（zxch3n）在[来源会话](lody://session/f30b51f2-390b-43b6-852d-76f4305015a4?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm)批准 [PR #2528](https://github.com/LodyAI/Lody/pull/2528) 在确切 head `122dfeaf1e88d7c2bb872d4206213e91e0bb6ae1` 的移动端修订，时间约为 `2026-11-10T16:52Z`。答复经该会话的提问对话框给出，不作为单独的 Lody 历史消息保存：owner 选择了“批准 (Recommended)”；问题写明了原先“种子不进 WebView”的表述、方案 B 的交接方式及其代价。该 head 上获批的 blob：`specs/e2ee-foundations.md` `5aa7066c4ae3fe8c1b2161a506664c693d5985ae`、`specs/e2ee-foundations.zh.md` `4e9f09ef3cb4c9c70395ac41a5c19cf049980cfa`。

范围：移动端由 WebView 中的 portable host 每个会话把设备种子交给一个用途受限的原生插件一次（打开、连接状态、发送、接收），插件从不回传种子，bridge 日志关闭；接受的代价是一份无法擦除的 JavaScript 种子字符串，直到被垃圾回收；移动端只拨号、关闭端口映射。本提交只改批准元数据；原生插件、模拟器和真机验收均不由本记录批准。

## 恢复文件服务定位符

2026-11-23，owner Zixuan Chen（zxch3n）在[来源会话](lody://session/49b4cef2-3589-4485-97ca-a906de23fba4?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm)为决定 D6 选择方案 A。Lody 历史核实了人类消息 `a8a43efa-dfa1-4a18-8bdb-8a1862afb9d9`，时间 `2026-11-23T08:45:42.976Z`，全文为“A”。此前的提问说明桌面端把 Convex 部署 URL、移动端/Web 把账号 ID 写入 `serviceLocator`，core 也不比较它，并推荐方案 A：各端统一写入稳定的产品站点 origin（`https://lody.ai`，自托管为 `SITE_URL` 的 origin），`openRecoveryVault` 遇到不一致即拒绝。

获批的[恢复 vault](../../../../specs/e2ee/recovery-vault.zh.md#恢复材料与密文) 修订规定了该规范 origin、在读取任何 vault 之前精确比较、没有可用站点 origin 时拒绝，以及不迁移、直接拒绝早期开发文件（提问指出这些文件没有生产用户）。文件格式、账本和 `formatVersion: 1` 不变。功能开关、部署和真机验收均不由本记录批准。

## GA 控制面可用性、故障窗口与邮件邀请显式审批

2026-11-24，owner Zixuan Chen（zxch3n）在[来源会话](lody://session/49b4cef2-3589-4485-97ca-a906de23fba4?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm)批准 GA 规范收尾第 1–3 项。Lody 历史核实了账号 `js7cxcb4nzj3dpht6gc9vq8n517xznbm` 的人类消息 `6d05abc4-cf74-4244-9093-10868393ed30`（时间 `2026-11-23T16:35:46.389Z`），其确认选项为 `1 按推荐 / 2 A / 3 A`（及 `6 A` 保留生产总锁），对应前序提问 `assistant:3e48bb40-9e9f-4e46-9eed-fa78cbe60fe4` 及 owner 先前于 `2026-11-23T16:19:44.895Z` 的消息 `4d3a0d78-0d63-4bcc-8990-20d924d8ecd0`（明确 v1 向后兼容向前升级措辞及邮件邀请显式审批要求）。

批准范围包括：

1. **邮件邀请显式审批与 `invitation-trust` 延后。** 所有客户端与原生/便携宿主均关闭邮件邀请无人值守自动接纳（`approveMemberJoin` 仅接受 `'explicit'`，传入 `'automatic'` 一律以 `invalid-input` 拒绝）；邮件与链接邀请统一需要 Owner/Admin 显式批准。[邀请信任来源](../../../../specs/e2ee/invitation-trust.zh.md)中的“未核对”状态标牌与 128 位 fragment 秘密自投递链接自动放行保留 `draft` 并延后至 Post-GA，且不改变账本 v1 格式。
2. **控制面可用性、基础规范增量与 v1 向后兼容基线。** 批准[控制面可用性](../../../../specs/e2ee/control-plane-availability.zh.md)（Capability 2 tag 11 `abandonEpoch`、宿主每小时 10 / 每天 30 自助限流、账本 32 活跃 / 128 累计设备配额，以及低阶/非规范 X25519 公钥拒绝）与[`specs/e2ee-foundations.zh.md`](../../../../specs/e2ee-foundations.zh.md)及其文中增量（机器共享、派生工作、六位数字当前工作区自动配对、扫码即加入）。开放生产创建加密工作区时锁定 v1 向后兼容基线（此后既有 v1 记录的字节编码、哈希和验签语义永久保持向后兼容），协议演进仍通过单调递增的 tag 9 能力声明或 ReInit 新账本链接严格向前升级。
3. **后端故障期间的执行新鲜度。** 按当前已实现范围批准[后端故障期间的执行新鲜度](../../../../specs/e2ee/execution-freshness-outage.zh.md)纳入 GA：CLI `lody daemon status` 展示断联窗口警告，桌面端与移动端 UI 断联提示条明确延后至 Post-GA。

生产功能总锁（`developerMode`、`activation: 'control-only'`）与真机验收仍单独把关。

## 后量子签名与带检查点账本（白皮书 0.21）

2026-12-04，owner Zixuan Chen（zxch3n）在[来源会话](lody://session/d02d493a-0eb2-460e-847c-3505e6fed35e?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm)批准了 [PR #3782](https://github.com/LodyAI/Lody/pull/3782) 中的白皮书 0.21 修订及其配套 Spec 修订。Lody 历史核实了人类消息 `9a2d485a-371b-43c7-b8da-0cf07f9f44c3`，时间 `2026-12-04T07:15:33.244Z`，开头为“都批准了”，回复的是请求批准白皮书 0.21 与配套 Spec 的问题。同一会话更早的消息接受了原生引擎只拿派生出的设备 P-384 私钥（`f405e021-a25d-4eed-83e4-7ac0776e16e2`，`2026-12-04T06:45:16.461Z`），并对“新工作区创建时声明能力 2”和“允许 Guest 登记自己的恢复设备 R”选择了推荐方案（`e67c91bd-64a3-4484-8b8e-c244098376b8`，`2026-12-04T07:01:55.319Z`，“都按推荐”）。

批准范围包括：

1. **白皮书 0.21**（[白皮书](../../../../specs/e2ee/whitepaper.zh.md)，接续 0.20 的 X-Wing 修订）及[后量子提案](2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)中的决定：ML-DSA-65 + ECDSA-P384 复合控制签名、独立的 ECDSA-P384 设备签名、deviceId 指纹、持有证据移出账本、位置为 129 倍数的检查点与按加入路径的锚点、自动配对只用配对码、执行意图携带分叉声明、私钥运算不再有 JavaScript 回退、原生引擎只拿派生出的设备 P-384 私钥，以及新工作区声明能力 2、在其下 Guest 可准入自己的恢复设备 R 但不能准入机器。
2. **配套 Spec 修订**：[基础边界](../../../../specs/e2ee-foundations.zh.md)、[检查点加入](../../../../specs/e2ee/snapshot-join.zh.md)、[邀请信任](../../../../specs/e2ee/invitation-trust.zh.md)（仍延后至 Post-GA）、[恢复保险库](../../../../specs/e2ee/recovery-vault.zh.md)、[客户端保管](../../../../specs/e2ee/client-custody.zh.md)、[桌面密钥保管](../../../../specs/e2ee/desktop-custody.zh.md)、[机器共享](../../../../specs/e2ee/machine-sharing.zh.md)、[原子移除](../../../../specs/e2ee/atomic-removal.zh.md)、[控制面可用性](../../../../specs/e2ee/control-plane-availability.zh.md)、[权限账本](../../../../specs/e2ee/permission-ledger.zh.md)、[原生引擎](../../../../specs/native-engine-cloud-e2ee.zh.md)、[Roost 流格式](../../../../specs/roost-streams-format.zh.md)和[主机身份密钥](../../../../specs/host-identity-keys.zh.md)。

同一条消息要求本计划后续步骤不再请求审批，除非出现新的、未决定的重大决策。第 1 阶段的精确字节布局另行起草。批准只记录意图，不代表已实现、已部署、已完成外部审计或真机验收。

## 加密工作区不进系统备份（已于 2026-12-06 取代）

> 已于 2026-12-06 由下方[加密工作区保留在系统备份中](#加密工作区保留在系统备份中)取代。

2026-12-05，owner Zixuan Chen（zxch3n）在[协调会话](lody://session/b7a0d88b-afb5-4367-b00a-b44d020ef809?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm)中批准了 [PR #3885](https://github.com/LodyAI/Lody/pull/3885) 对原生引擎 Spec 第 6 节的修订。Lody 历史核实：人类消息 `00d6f423-6c07-4882-9840-148538ac90dd`，时间 `2026-12-05T10:34:35.554Z`，内容为"都按推荐"。它回复的是助手消息 `assistant:47c16774-6336-4704-8e14-2787b7771f31`，其中第 3 项决策建议批准 #3885，并写明了相应代价。

原批准范围：

1. **[原生引擎 Spec](../../../../specs/native-engine-cloud-e2ee.zh.md) 第 6 节。**"本地明文"包括 SQLite 预写日志和系统备份。macOS 上，加密工作区的本地存储排除出系统备份。本地工作区一律不排除。
2. **接受的代价。**加密工作区里尚未上传到服务器的编辑不再进入任何系统备份，上传前硬盘损坏会丢失这部分内容。

普通云工作区按建议继续备份。PR #3885 原先记录的后续目录拆分项随 2026-12-06 的决定一并取消。

## 原生引擎 Prompt Shortcuts、Code Collab 与 Today

2026-12-06，owner Zixuan Chen（zxch3n）在[接手协调会话](lody://session/887b3ffa-0af5-4c5f-9c07-21a476caa773?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm)中批准了[原生引擎 Spec](../../../../specs/native-engine-cloud-e2ee.zh.md) 第 9 节，对应修订 `b866c7b857607469164425d6def351a6e6860f25`（英文 blob `20daa87a419b493cf0ca6fac329371d9710230f2`，中文 blob `88d18a9831cc1d0925b4b61dc05dac4c3b470f3e`）。Lody 历史核实：人类消息 `adad1feb-c193-4085-83c0-d2be77f52234`，时间 `2026-12-06T05:10:09.661Z`，内容为“都批准”，回复的是助手消息 `assistant:inbox:completion:2855`。

批准范围覆盖原生引擎 Spec 第 9 节：在同一默认关闭开关下接入 Prompt Shortcuts、Code Collab 文件索引和 Today 每日页；保持既有 stream ID 与线格式不变以维持 Web/移动端互通；在主进程执行既有读写权限校验；设备本地 Shortcut 房间不配置远端且关闭开关时通过 handoff 文件回写；文件索引房间设置 180 天本地过期；Today 每日页通过固定尾段路由规则映射。批准只记录意图；任何面向用户的启用入口与默认开启仍单独把关。

## 加密工作区保留在系统备份中

2026-12-06，owner Zixuan Chen（zxch3n）在[接手协调会话](lody://session/887b3ffa-0af5-4c5f-9c07-21a476caa773?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm)中撤销了 2026-12-05 的系统备份排除要求。Lody 历史核实：人类消息 `7ef14b3f-c4f2-4544-b8af-6b949d1d7701`，时间 `2026-12-06T14:22:16.107Z`，明确说明 E2EE 的主要目标是抵御云端被入侵或中间人劫持，不包含用户自有设备被入侵后的防护；本地数据的可用性与备份可恢复性优先，加密工作区的本地存储应保留在系统备份中。

决定范围：

1. **[原生引擎 Spec](../../../../specs/native-engine-cloud-e2ee.zh.md) 第 6 节**与**[对话内容搜索 Spec](../../../../specs/conversation-search.zh.md)**：本地存储与搜索索引（含加密工作区）均保留在 Time Machine 等系统备份中，不做排除。
2. **代码与路线图清理**：移除 PR #3885 中新增的 macOS Time Machine 排除机制（保留 PR #3885 中独立的 `session/file-send-local` 明文传递拦截），并取消为备份排除设立的目录拆分后续项（`loro-dev/loro-repo` 的 `M6.20` 及定时任务/自动化目录拆分）。

## 2026-12-23 的已实现状态

2026-12-23，owner（以 zxch3n 身份）在[来源会话](lody://session/25c32936-7ad5-4bf6-971e-1aadd8078b05)批准了当前已实现的 E2EE 设计。在被问及仍待确认的记录时，owner 答复：“就按照最新的吧，反正现在实现的就都是审批了”。对话分享是另外问的，owner 答复已经上线。

批准范围是 `main` 在 `1fa79d4bd2679963dc2ec848bd9abde352534dfa` 已经实现、并由当时的 Spec 描述的内容：

1. **[白皮书](../../../../specs/e2ee/whitepaper.zh.md)**：此前仍待确认的 2026-11-11、2026-12-03 和 2026-12-22 三次修订。
2. **[格式规范](../../../../specs/e2ee/formats-v1.zh.md)**：字节布局，包括云机器（账本 tag 14–16，§4.8）。
3. **[检查点加入](../../../../specs/e2ee/snapshot-join.zh.md)**、**[设备备注](../../../../specs/e2ee/device-notes.zh.md)**和**[对话分享](../../../../specs/session-sharing.zh.md)**。
4. **[恢复保险库](../../../../specs/e2ee/recovery-vault.zh.md)**：密钥派生和换新流程按代码更正后，2026-10-31 的批准继续有效。
5. **[一行安装机器](../../../../specs/e2ee/one-line-machine-install.zh.md)**和**[原生引擎 Spec](../../../../specs/native-engine-cloud-e2ee.zh.md)**：仅限已实现的部分。两篇还描述了未完成的工作，所以仍是草案。

| Spec | 英文 blob | 中文 blob |
| --- | --- | --- |
| `specs/e2ee/formats-v1.md` | `2b4ddbae` | `c2939df0` |
| `specs/e2ee/snapshot-join.md` | `852847e2` | `3478d76d` |
| `specs/e2ee/device-notes.md` | `97439b2b` | `e45816e3` |
| `specs/e2ee/recovery-vault.md` | `edd714ba` | `7bf9178b` |
| `specs/e2ee/one-line-machine-install.md` | `03718458` | `d534f74a` |
| `specs/native-engine-cloud-e2ee.md` | `4a672000` | `f49417ba` |
| `specs/session-sharing.md` | `b253fb58` | `bf524455` |

不包括：未实现的步骤、未决问题，以及 Spec 中标为已知缺口的内容。已知缺口仍是不符合 Spec 的缺陷，不会因此成为已批准的行为。[控制面可用性](../../../../specs/e2ee/control-plane-availability.zh.md)中“这项保证涵盖 Member 和 Guest，不涵盖 Admin”这句话也不包括在内：它是 2026-12-22 为描述代码加上的，是否限制 Admin 的记录仍未决定。本次批准不代表做过内部安全评审、外部审计或真机验收。

## 取消内容明文大小上限

2026-12-25，owner 在[来源会话](lody://session/1f509d43-e0be-4f73-ab67-058fc156d897)中要求直接取消 16 MiB 的内容明文上限，而不是提高它：“我觉得不用限制，限制反而容易出问题，直接放开就好了”。

批准范围是[字节格式](../../../../specs/e2ee/formats-v1.zh.md) §11 中关于明文大小的那句话（英文 blob `715d328e`，中文 blob `0fec1a57`）及对应的检查。帧字节不变。此改动之前发布的客户端仍会拒绝超过 16 MiB 的内容。理由见[内容加密](2026-10-11-e2ee-content-crypto.zh.md)。

## 取消加密 RPC 的大小上限

2026-12-25，一次检查列出了只会让应用出错的大小限制，随后 owner 在[来源会话](lody://session/1f509d43-e0be-4f73-ab67-058fc156d897)中要求去掉：“都直接去掉吧，看起来似乎都是没用的乱加的限制”。

这里记录的范围是[字节格式](../../../../specs/e2ee/formats-v1.zh.md) §19.2 的 `sealed` 长度规则（英文 blob `9a2d5d7c`，中文 blob `7bb277d0`）及对应的检查。默认上限按密码和令牌的大小设定，却也用于加密的 Agent 检查结果，因此超过约 12 KB 的结果无法返回。信封字节不变。此改动之前发布的版本仍会拒绝超过其自带上限的信封。

## 取消设备累计、密码更换次数和共享名单上限

2026-12-25，在[来源会话](lody://session/1f509d43-e0be-4f73-ab67-058fc156d897)中，owner 看到了写进 Spec 的三处上限，以及“保留设备累计上限”的建议，答复是：“都直接去掉吧，看起来似乎都是没用的乱加的限制”。因此没有采纳那条建议。

| 取消的上限 | 为什么不需要 |
| --- | --- |
| 每个成员实例累计 128 次设备准入、每个工作区累计 512 次云机器准入（含已移除的） | 活跃上限（32、64 和 4,096）已限制成员能占用的名额，宿主按字节计的配额限制账本增长。经常更换机器密钥的成员会用完累计名额。 |
| 每个保险库最多 8 个恢复密码 | 它只是固定了解锁设备要读取的槽位数，现在改由索引 revision 限定查找范围。 |
| 每份机器共享策略最多 4,096 个项目、4,096 个会话和 256 KiB | 宿主会限制它保存的帧。 |

批准范围是[字节格式](../../../../specs/e2ee/formats-v1.zh.md) §1.1、§4.5、§4.8、§7.1 和 §18.2、[控制面可用性](../../../../specs/e2ee/control-plane-availability.zh.md)、[恢复保险库](../../../../specs/e2ee/recovery-vault.zh.md)和[白皮书](../../../../specs/e2ee/whitepaper.zh.md)中的对应语句。活跃上限和记录字节不变。

此改动之前发布的版本会拒绝超出旧上限的数据：出现第 129 次或第 513 次准入后的整个账本、设置第 9 个密码后的保险库，以及更长的共享策略。账本由托管后端把关：只要后端还用旧校验器构建，就会在提交前拒绝这类记录，因此要等受支持的客户端都更新后，后端才换用新校验器。保险库和共享名单没有这样的关口。
