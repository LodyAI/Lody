# 实时正文编解码

Status: implemented
Translation: current

[English](2026-10-28-e2ee-realtime-body-codecs.md)

## 摘要

实时加密原语和宿主执行 journal 不定义产品请求、响应正文。RPC 包以纯编解码实现请求、
响应、错误及 presence 的二进制正文，带有界解码和独立 Python 向量。加密派发与功能 RPC
在每种传输上都使用请求、响应和错误 codec；presence codec 没有产品调用方。资源编码、
传输、授权和执行由各自的模块负责。

## 责任与决定

[原语决定](2026-10-26-e2ee-realtime-content-primitives.zh.md) 明确把产品正文留给接线层。
因此纯正文编解码归 RPC 包，不扩大 sealDocument，也不向 core 加入产品 DTO。
codec 没有生命周期或 I/O。普通工作区的封装与此无关。

字段顺序来自 [M5 帧草案](https://github.com/LodyAI/Lody/pull/1894)：版本零、固定
16 字节 ID、安全 u64 时间戳、text16 方法／错误码、bytes32 方法内容，以及响应的
摘要／类型／u32 序号。响应分为进度、最终成功、最终错误；错误内容还须通过嵌套
code/detail 编解码。参数、结果和错误 detail 是原样字节，归经授权的方法 codec
校验，不做 JSON 归一化。

1 MiB 限制的是**完整加密 RPC 帧**。content v1 增加 175 字节，因此正文最多 1,048,401
字节；content v0 曾预留 143 字节。这比草案表格中的“明文 1 MiB”更严格。Presence 保留草案的
64 KiB 正文上限和最多 60 秒的正 TTL。编码与解码都拒绝非法大小、版本、整数、
类型和文本。复制前按剩余有界视图检查声明长度；返回字节独立持有内存，包括输入是
带偏移的 Node Buffer 时。错误诊断不含输入值。

严格二进制解析保留签名字节，并在方法派发前拒绝歧义；宽松 JSON 外壳不适合
这个责任。若直接降低 core 通用内容上限，会误伤文档内容，因此只在这里限制实时帧。

## 接线边界与公开证据

```text
方法 DTO 字节 -> 正文 codec -> 用途 8/9 加密
             -> 经认证的派发与功能 RPC
```

codec 不实现授权或执行检查。传输由 [Streams 派发](2026-10-28-e2ee-streams-dispatch.zh.md)
和 [iroh 传输](2026-11-10-e2ee-iroh-transport.zh.md)负责，原件保留与新鲜度由
[journal](2026-10-26-e2ee-realtime-journal.zh.md) 负责，与 Meta/history 共用的唯一启动由
[执行 claim](2026-10-28-encrypted-agent-execution-claim.zh.md) 负责。

资源编码同样独立，位于
[`e2ee-resource.ts`](../../../../packages/loro-streams-rpc/src/e2ee-resource.ts)：`rpc:` 加上
账本 1–256 字节严格 UTF-8 machineId 的无填充 base64url。草案的 machineId 仅限 1–128 字节
可打印 ASCII，与账本冲突，因此没有采用。

## 证据与限制

`tests/fixtures/generate-e2ee-wire.py` 用独立的 Python struct/hashlib 生成合成固定
向量。[所属测试](../../../../packages/loro-streams-rpc/tests/e2ee-wire.test.ts)覆盖原字节、全部向量截断、多余字节、未知版本／类型、超长／伪造长度、
整数／文本／身份边界、完整帧大小、presence TTL 和内存所有权。

这些测试不覆盖真实网关、原生 iroh、打包平台或延迟。字节布局另见
[格式 v1 §12](../../../../specs/e2ee/formats-v1.zh.md)。
