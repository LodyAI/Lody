# 按用途区分的实时内容加密原语

Status: implemented
Translation: current

[English](2026-10-26-e2ee-realtime-content-primitives.md)

## 摘要

实时流量需要分别加密 presence、请求、响应和通知，同时保持文档签名权限的边界。`@lody/e2ee-core` 将 content-v1 格式组合成八个处理不透明字节的用途专用 API。它们管理临时明文和派生密钥，在解密前核对独立可信的签名者，并保持文档工作流不变。产品中的加密 RPC 和通知使用它们；presence 这一对没有产品调用方。body 编码、目标机器权限和权限新鲜度由调用方负责。

## 职责与取舍

`@lody/e2ee-core/protocol` 为用途 7（presence）、8（请求）、9（响应）和 11（通知）分别暴露 seal/open API。它们复用 `deriveContentKey`、content-v1 AEAD、P-384 设备签名和内容大小限制。调用方提供可信 genesis、epoch、resource，已安装的不透明 epoch key，以及签名器或独立预期的签名者：其 deviceId 与登记的 P-384 公钥。这里不选择 resource 前缀约定、body 编码、请求身份、期限或房间 TTL。最初版本使用 content-v0 与 Ed25519，两者已由[后量子改动](2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md#5-设备签名)取代。

复用 `sealDocument` 会扩大受账本授权的文档操作范围；公开通用签名/加密 API 也会暴露多余能力。因此每个公开函数固定一个用途，只在私有实现中共享逻辑。成功 open 只证明给定 scope 和签名者下的密码学真实性，不授予权限或执行权。

模块边界由[服务架构](2026-10-16-e2ee-core-service-architecture.md)负责。这些原语之上的语义由[实时契约](2026-10-26-e2ee-realtime-contract.zh.md)、[body codec](2026-10-28-e2ee-realtime-body-codecs.zh.md) 和[执行 journal](2026-10-26-e2ee-realtime-journal.zh.md) 负责。原语不修改成员/设备管理，不导出私钥，也不启用任何通道。

## 所有权与失败行为

seal 的 Effect 执行前不产生操作。它在异步签名前捕获可变输入，借用 epoch key 和签名器，并在成功、失败或中断时擦除自有明文副本和派生内容密钥。既有不可中断的原生签名边界完成后才释放这些缓冲区。open 在派生/解密前检查 scope 和严格签名者身份，认证失败时释放派生密钥，将解密所得明文交由调用方擦除。局部失败后，借用的 epoch key 仍可使用。

调用方必须保留返回的原始帧用于重试，独立建立当前 epoch/rotation 门禁，并为响应提供原目标的已验证签名者。持有同一 epoch key 的其他设备不能满足该签名者要求。请求关联以及 progress/最终结果/错误分类由 body codec 负责。

## 证据与限制

[`content-v1-vector.json`](../../../../packages/e2ee-core/test/content-v1-vector.json) 中的完整帧固定向量覆盖 presence 帧有/无 additional-data 绑定两种情况，以及请求和响应帧。[独立 Python 生成器](../../../../packages/e2ee-core/test/generate-content-v1-vector.py)不使用 TypeScript 或 Rust 产品代码。重新生成属于评审操作。

[行为测试](../../../../packages/e2ee-core/test/realtime-content.test.ts)覆盖 scope/用途/epoch/目标/签名者替换，签名有效但 AEAD 上下文错误，复制前大小限制，可变输入捕获，签名/随机数失败，清理、恢复及原生签名中断。它们不覆盖产品 RPC、iroh、打包平台或延迟。
