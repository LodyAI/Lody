# Code Collab v3 为何按编码后的消息限制大小

Status: proposed
Translation: current

[English](2026-12-14-code-collab-v3.md)

## 摘要

严格分离清单和正文会让很小的 Turn Diff 多等两轮，固定按 64 KiB 原始块逐次请求还可能放大流量。[Code Collab v3](../../../../specs/code-collab-v3.zh.md) 建议由 Rust daemon 统一提供，默认只列元数据，指定目标可以内联，独立压缩后在同一 256 KiB 预算里合并多块。TS daemon 继续服务旧客户端。离线样本支持保留压缩，实际网络延迟和移动端开销仍待测量。

## 为什么需要独立契约

- 保留[分页 Diff v1](../../implemented/architecture/2026-10-31-remote-diff-transport.zh.md)。旧端仍依赖其 512 KiB 远程预算、严格 schema 和完整 blob 校验。只调小常量覆盖不了上传、冲突响应和实际的[预览入口](../../../../packages/components/src/lib/code-collab-session-file-provider.ts)。[Flock 预算](../../implemented/bug-fix/2026-11-05-code-collab-file-index-budget.zh.md)独立限制共享提示，缺行不能证明磁盘文件不存在。
- 保留[外部预览限制](../../implemented/feature/2026-11-29-remote-file-preview-sensitive-path-denylist.zh.md)。机器所有者与获准查看会话 Diff 的用户权限不同。让同一方法按客户端声明的来源选择较弱策略，会破坏封闭的方法权限表。分开入口，内部共用字节读取实现。
- 传输以原始字节寻址。整文件 gzip 妨碍随机访问，独立压缩块保留定位能力，代价是重建压缩上下文。首版读端支持 raw 和 gzip，zstd 可选。写端仍分块上传原始内容并整体替换，保持确定的重试语义。禁止按调用者提供的任意哈希跨会话去重。

## 谁可以读取

普通工作区以会话为共享边界。Guest 读文件和实时 Diff 一律检查该会话读授权，允许看到共享目录里的未提交修改，保留根与敏感路径限制。无需开通机器级读取。[会话历史读取](../../../../apps/cli/src/lib/message-handler.ts)已有凭据验证流程，但历史凭据不能直接充当文件访问凭据。需验证用途和撤权，并把授权请求计入成本。普通工作区的写授权独立验证。

E2EE 复用 [RPC 帧签名者](../../../../packages/loro-streams-rpc/src/e2ee-client.ts)和[已验证的设备身份](../../../../packages/loro-streams-rpc/src/e2ee-feature-client.ts)，不增加业务签名字段。签名用于确认设备，[方法授权](../../../../packages/shared/src/e2ee-rpc.ts)和当前会话授权决定可读范围。

## FI 退役顺序

在 `ff2f401f366ec56d51ad4779bb6e2eb125b3e626`，[TS 文件提供器](../../../../packages/components/src/hooks/use-code-collab-session-file-provider.ts)直接读取 FI 行和不透明代次。单独的 FIS 版本号不含路径数据。停发后，每次原本成功的信号发布少两次显式同步和一次落盘调用。这里统计的是仓库接口调用，实际网络请求量仍待测。打开具名 Flock 句柄本身不会加入实时房间。

旧端和只读用户仍需 FI。[Rust 能力声明](../../../../apps/cli-rs/crates/engine/src/data_plane.rs)包含 codeCollabDiffBlobs，尚未声明 codeCollabOnDemandQueries。本地快照无法替代远端 FI 订阅。切换到不提供 FI 的 Host 前，需要一起验证文件树、Changes、统计、刷新与授权。过渡期间沿用的 v1 读取不计入 v3 线缆上限覆盖。

## 大小推导

用合成的 32 位十六进制 id，[Streams 信封](../../../../packages/loro-streams-rpc/src/e2ee-streams.ts)的紧凑 JSON 在 frame 为空时占 52 个 UTF-8 字节。每个帧字节增加两个十六进制字符，最多容纳 131,046 字节密封帧。成功页仅计带填充的 Base64 数据，下界为
`52 + 2 × (58 + 8 + 4 × ceil(raw / 3))`，还没计入结果 JSON 结构、密封和签名。58 和 8 分别来自[正文编码](../../../../packages/loro-streams-rpc/src/e2ee-wire.ts)和[分页编码](../../../../packages/loro-streams-rpc/src/e2ee-feature-parts.ts)。

| 原始字节 | Base64 字符 | 字节下界 |
| -------- | ----------- | -------- |
| 65,536   | 87,384      | 174,952  |
| 98,304   | 131,072     | 262,328  |

因此未经压缩的 96 KiB 已超限。64 KiB 给有界元数据留出了空间，仍以实际测量为准。替换 10 MiB 文件需要 160 个块请求，另加开始和提交。每次写操作还有执行登记和保留原始密文的成本。上线前要限制并发，并在移动端测量这些成本。

## Turn Diff 的读取成本

**迁移。** [#4430](https://github.com/LodyAI/Lody/pull/4430) 已接入十个本地旧方法，包含 v1 清单和 blob。[#4454](https://github.com/LodyAI/Lody/pull/4454) 有 E2EE 分发代码。单独定义 Turn Diff v2 会再次处理授权、预算、失效和客户端协商。建议把 Turn 作为 v3 的一个来源，仅实现 Rust Host。TS daemon 冻结旧协议，TS 客户端与共享传输仍适配 v3。以 1.0 为发布目标，按能力逐项启用。

**先减少磁盘工作。** [Rust v1](https://github.com/LodyAI/Lody/blob/64cfbc1186c98c00ec63b4180ecf6a850e7867c7/apps/cli-rs/crates/runtime/src/code_collab_rpc/diff.rs#L390-L444) 清单逐项调用 describe_file，Turn 路径读取新旧文本。[读取 blob](https://github.com/LodyAI/Lody/blob/64cfbc1186c98c00ec63b4180ecf6a850e7867c7/apps/cli-rs/crates/runtime/src/code_collab_rpc/diff.rs#L483-L531) 使用 gzip 和 Base64，以固定 256 字节估算外围开销。v3 列表只读记录及元数据，只为明确请求的路径准备内容。保留 [LTD1 schema 2](https://github.com/LodyAI/Lody/blob/64cfbc1186c98c00ec63b4180ecf6a850e7867c7/apps/cli-rs/crates/worktree/src/turn_diff.rs#L24-L35) 及 FastCDC 的 8/32/128 KiB 存储分块。范围读根据清单定位相交存储块，计入实际解压预算，校验存储块后切出所需范围。跨网络仍按最多 64 KiB 独立编码。不能将任意存储块直接当成可授权的网络引用。保留完整重建的 SHA-256 校验及每次访问的保留期检查。

**减少往返。** 已知 Turn 和路径时，先列清单、再查详情、最后读段需要三个串行调用。显式首包内联命中可只用一次。焦点以外的文件保持延后。对已有比较中的十个小文件，若引用和正文分别装得下一页，一次 paths 和一次 reads 即可。若已有引用，只需后者。提早合并请求可能让一个慢文件拖延其他文件，故优先可见项，限时限量，预算用完返回进度。已缓存的键只用于抑制重复正文，不能跳过授权。

**推迟跨 Turn 增量。** 对重复修改的 200 KiB 文件，先测完整压缩、命中缓存、只取补丁三种路径。只有经常需要展开两侧且仍重复传输大量内容，才值得为 deltaFrom 引入双重授权、两份证据过期及客户端重建成本。Local 可选二进制省去 Base64 转换，但不保证零拷贝。先测 Electron 到 Rust 全链路，禁止通过资源 URL 绕过句柄。

### 256 KiB 离线对照

2026-12-15，Node 26.15.0。按顺序拼接基准提交的 `apps/cli/src/lib/code-collab/code-collab-v2-service.ts` 和 `packages/loro-streams-rpc/src/rpc.ts` 原始字节，取前 262,144 字节。用 Node zlib 的 gzip 级别 6 和 zstd 级别 3，分别压缩、解压并核对还原字节。每块单独带填充 Base64。下界按上文公式计算，尚未计入块字段、完整 JSON 和密封开销。整段 gzip 仅作对照。

| 输入与编码      | Base64 前字节 | Base64 字符 | 假设单个 E2EE 响应的字节下界 |
| --------------- | ------------: | ----------: | ---------------------------: |
| 源码，整段 gzip |        53,840 |      71,788 |                      143,760 |
| 源码，四块 raw  |       262,144 |     349,536 |                      699,256 |
| 源码，四块 gzip |        57,022 |      76,032 |                      152,248 |
| 源码，四块 zstd |        62,492 |      83,328 |                      166,840 |

分块 gzip 比整段 gzip 多 3,182 字节，换来独立范围读取。两个压缩样本都有机会合包。另将 0 至 8191 的十进制 ASCII 字符串分别取 SHA-256，顺序拼接原始摘要作为高熵对照。四块 gzip 和 zstd 分别为 262,304 与 262,184 字节，均应回退 raw 并分次返回。样本不代表实际 v1 流量、压缩器普遍排名或命中率。比较 v1 与 v3 需用同一来源、缓存状态、客户端及传输，分别记录实际线缆字节、往返、首段可见延迟、Host 重建和内存。

## 五个设计问题与一手证据

以下 42 条资料按问题排列。日期是版本、发表、更新或报告时间，未确认发布日期的条目注明查阅日期。项目实测只代表文中条件，用户报告只能证明有人观察到该现象。每条后半部分是对本提案的判断。

| 设计问题                       | 建议与主要代价                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------- |
| 单包达标是否足够               | 还要限制解码内存、在途总量和重试，拥塞时延迟普通读取，保留提交能力。                            |
| 翻页结束是否等于结果完整       | 分开表达结束、遗漏和快照。活目录不能保证跨页一致，消失项需重新核验。                            |
| 能否直接按行跳转、展示差异片段 | 增加可续扫的行定位及单文件差异段分页，冷定位仍要扫描。                                          |
| 是否值得所有保存都分三步       | 单块合规时用 single，多块用位图续传。共用同一条件写与回执语义，保留原子替换和回执间的未知状态。 |
| 能否用旧能力或回执证明仍有权限 | 能力与权限分别核验。未知能力暂停协商，失权隐藏旧内容，离线副本不可保证回收。                    |

**三个规模推算。** 十万项按每页 64 项至少 1,563 页，十分钟绝对寿命只允许平均每页约 384 ms，包含阅读停顿，因此建议改用闲置到期。10 MiB 按 64 KiB 上传需要 160 个 put，两路并发、每轮 100 ms 往返时，仅等待就约 8 秒，尚未计入带宽和落盘。若每次读块都重建全部 10 MiB，将累计重建 1,600 MiB。以上均为算例。

[现有 TS 服务](../../../../apps/cli/src/lib/code-collab/code-collab-v2-service.ts)在非磁盘缓存未命中时先读取整个 Git 对象或 Turn 快照再取范围，已有缓存可以减少重复重建。同一文件的临时写入和重命名也不构成文件与回执的联合事务。[Feature 客户端](../../../../packages/loro-streams-rpc/src/e2ee-feature-client.ts)写请求的签名期限为 15 分钟加 10 分钟时钟余量，并可取回保留响应。拟议暂存闲置期只有 10 分钟，因此旧成功回执不能证明块还存在。

### 1. 消息大小和并发

- [MQTT 5.0](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html) · 2019-03-07 — 上下行分别约定可收整包大小，错误说明也要让位于包长。沿用整包限制，首版固定上限，避免多一次协商。
- [gRPC-Web](https://github.com/grpc/grpc/blob/master/doc/PROTOCOL-WEB.md) · 查阅于 2026-12-14 — 文本模式的 Base64 填充可能出现在流中间。不能把网络批次视为完整消息，也不能按解析后对象猜原始长度。
- [QUIC RFC 9000 §4](https://www.rfc-editor.org/rfc/rfc9000.html#section-4) · 2021-05 — 同时限制单流与连接总量。多个视图叠加能耗尽 Host，需总量限制和提交专用余量，代价是高峰时排队。
- [gRPC C++ GHSA-hf3w-6hpw-qp67](https://github.com/grpc/grpc/security/advisories/GHSA-hf3w-6hpw-qp67) · 2026-08-28 — 官方修复公告记录了解压和片段跟踪引起的内存耗尽。入口限制须在分配前和解码时都生效，单靠包长不足。
- [Kubernetes API streaming](https://kubernetes.io/blog/2024/12/17/kube-apiserver-api-streaming/) · 2024-12-17 — 团队合成实验中，16 个并行监听客户端列举 400 个各 1 MB 的 Secret 使测试服务器内存耗尽。流式初始化可降低峰值。v3 选择有界拉取，避免为单次浏览长期持有推送连接。

### 2. 目录、索引与搜索

- [NFSv4.1 READDIR](https://www.rfc-editor.org/rfc/rfc8881.html#section-18.23) · 2020-08 — cookie 配校验值，maxcount 包含 XDR 开销，单条超限明确失败。v3 使用可失效游标，单项过大用占位继续，牺牲完整性并明确标记。
- [Google AIP-158](https://google.aip.dev/158) · 2019-02-18 — 允许非末空页，续页令牌无授权能力。事后给旧全量方法加分页会破坏旧客户端，因此新增方法。为可重放，v3 比该指南更严格，续页不改 limit。
- [DynamoDB Query](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_Query.html) · 查阅于 2026-12-14 — 先限扫描再过滤，空页也可能有后继。冷搜索要预算扫描成本，连续空页不能让界面自动扫完整库。
- [Google Drive files.list](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list) · 2026-07-07 — 下一页令牌与搜索不完整分开报告。跨根有遗漏时，即使最后一个游标为空，也不能替换完整视图。
- [Kubernetes API concepts](https://kubernetes.io/docs/reference/using-api/api-concepts/#retrieving-large-results-sets-in-chunks) · 2026-07-03 — 分块沿用固定资源版本，过期可返回 410。快照稳定但有保留成本。目录实时扫描只能提供较弱保证。
- [Elastic search_after](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/paginate-search-results) · 查阅于 2026-12-14 — 固定时间点并使用唯一打平键，减少刷新和副本差异导致的漏重。跨根还需统一评分版本，冷扫显示候选。
- [Elastic Discuss #286554](https://discuss.elastic.co/t/inconsistent-results-when-search-after-is-used-for-pagination-sorted-by-score-and-id/286554) · 2021-10-12 — 用户报告分数加唯一 ID 仍有漏重，回复建议固定时间点。不能将该报告当作统一根因，也不应无限保留快照。
- [Microsoft Graph paging](https://learn.microsoft.com/en-us/graph/paging) · 2025-04-03 — 文档记录使用重试返回的令牌可能导致下一页失败。为简化客户端，保留有限重放页及确定的后继游标，淘汰后显式重开。
- [GitLab #536395](https://gitlab.com/gitlab-org/gitlab/-/issues/536395) · 2025-04-16 — 报告中接口仍按页返回，却遗漏分页头。v3 将缺少 nextCursor 视为错误，只有显式 null 才能结束。

### 3. 文件定位、校验与 Diff

- [VS Code text buffer](https://code.visualstudio.com/blogs/2018/03/23/text-buffer-reimplementation) · 2018-03-23 — 团队分析了 35 MB、1,370 万行文件的内存耗尽，逐行对象约占 600 MB。用分段缓冲与换行计数树改进。只读预览先采用稀疏定位表，接受首次跳行扫描成本。
- [GitLab 18.4](https://docs.gitlab.com/api/merge_requests/#list-merge-request-diffs) · 查阅于 2026-12-14 — collapsed 可另取，too_large 无法取回该差异。延迟、超限和无变化必须区分，避免空内容误导。
- [Gerrit DiffContent](https://gerrit-review.googlesource.com/Documentation/rest-api-changes.html#diff-content) · 查阅于 2026-12-14 — 通过 skip 表示略过的公共行，行内编辑独立表示。v3 给差异段编号并标明两侧坐标，省掉上下文，客户端需处理续接。
- [GitHub Files changed](https://github.blog/engineering/architecture-optimization/the-uphill-climb-of-making-diff-lines-performant/) · 2026-04-03 — 渐进加载和虚拟渲染共同控制交互成本。首屏按可见内容取段，过大时停用高亮，避免网络节省被渲染抵消。
- [Git 2.49 backfill](https://github.blog/open-source/git/highlights-from-git-2-49/) · 2025-03-14 — 部分克隆逐个取历史 blob 会产生许多往返和小包。Git 提供批量回填。这里仅合并同版本并发读取，避免后台抓完整历史。
- [HTTP RFC 9110 §15.3.7.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.3.7.3) · 2022-06 — 拼接范围依赖同一强校验标识。文件大小和修改时间只供快速失效，不能证明相同内容。
- [RFC 9530 B.3](https://www.rfc-editor.org/rfc/rfc9530.html#appendix-B.3) · 2024-02 — 部分响应摘要与整个表示摘要不同。块摘要用于传输校验，编辑和整文件缓存另验完整摘要。
- [Iroh Bao](https://www.iroh.computer/blog/blob-store-design-challenges) · 2025-03-12 — BLAKE3 树可验证局部范围，代价是证明与存储格式。首版沿用 Git 和 SHA-256，独立补丁段由授权描述符绑定，不把块摘要当归属证明。

### 4. 保存、冲突与崩溃恢复

- [tus 1.0](https://tus.io/protocols/resumable-upload) · 2016-03-25 — 用 HEAD 查连续偏移，错位返回 409，并行需额外拼接扩展。顺序流更简单，v3 选有界位图以支持乱序补块。
- [Amazon S3 multipart](https://aws.amazon.com/blogs/aws/amazon-s3-multipart-upload/) · 2010-11-10 — 并发传部分数据后再完成，降低高延迟影响和失败重传量，但小文件多出往返。单块可用同一提交逻辑快捷保存。
- [S3 CompleteMultipartUpload](https://docs.aws.amazon.com/AmazonS3/latest/API/API_CompleteMultipartUpload.html) · 查阅于 2026-12-14 — 官方说明 HTTP 200 仍可能含完成错误。只有验证最终回执才显示保存成功，传输确认不够。
- [Cloud Storage preconditions](https://docs.cloud.google.com/storage/docs/request-preconditions) · 2026-12-03 — 按对象代次条件执行，条件失配拒绝写入。v3 同时核对编辑时的身份和原始摘要。本地文件系统没有统一的原子条件替换保证。
- [RIFL, SOSP](https://web.stanford.edu/~ouster/cgi-bin/papers/rifl.pdf) · 2015-10 — 完成记录与变更需原子持久化才能稳定重放成功结果。文件与回执跨存储，崩溃后只观察到字节一致时返回 content_matches，不能归功于本次写入。
- [PostgreSQL 11.2](https://www.postgresql.org/docs/11/release-11-2.html) · 2019-02-14 — 发布说明记录 fsync 失败后再同步可能成功但部分数据已失。替换后的同步失败进入待核对状态。
- [Rebello et al., USENIX ATC](https://www.usenix.org/conference/atc20/presentation/rebello) · 2020-07 — 对三种文件系统和五个应用的故障研究显示恢复策略存在数据丢失风险。验收分别注入临时文件同步、目录同步、回执写入失败。
- [LBFS, SOSP](https://pdos.csail.mit.edu/~benjie/papers/lbfs%3Asosp01.pdf) · 2001-10 — 按内容切分并复用相同片段以减少网络传输。可作为重复小改动时的替代，需额外索引和内容访问隔离。
- [FastCDC, USENIX ATC](https://www.usenix.org/conference/atc16/technical-sessions/presentation/xia) · 2016-06 — 通过跳过最小块内的切点检查和调整分布平衡计算与去重率。可用于存储，网络仍需另行硬切块。暂不引入跨会话查重。

### 5. 能力协商、重放与撤权

- [Git protocol v2, 2.35.0](https://git-scm.com/docs/protocol-v2/2.35.0) · 2022-01-24 — 先声明能力，忽略未知键。便于增量扩展，但旧快照不能说明新 Host 支持哪些操作。
- [MCP versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) · 2026-07-28 — 新修订逐请求声明版本，旧修订依赖握手。v3 每次核对实例和代次，保留旧握手，增加少量路由字段。
- [MCP Python SDK #2618](https://github.com/modelcontextprotocol/python-sdk/issues/2618) · 2026-05-16 — 用户报告请求头和正文版本冲突仍被接受。作为互通反例，v3 对重复且矛盾的路由声明拒绝执行。
- [NFSv4.1 false retry](https://www.rfc-editor.org/rfc/rfc8881.html#section-2.10.6.1.3.1) · 2020-08 — 相同序号若参数、操作或主体不同，可能是假重试。保留意图与主体绑定会增加存储，但防止错误复用结果。
- [gRPC retry](https://grpc.io/docs/guides/retry/) · 2025-11-26 — 透明重试依赖调用是否到达应用，收到响应头后停止自动重试。落盘有独立结果，写入未知时先核对。
- [Zanzibar, USENIX ATC](https://www.usenix.org/system/files/atc19-pang.pdf) · 2019-07 — 让内容版本约束授权检查的新鲜度，避免旧权限放行新内容。借鉴代次绑定，不假设本地拥有全局因果时钟。
- [Microsoft Graph driveItemVersion](https://learn.microsoft.com/en-us/graph/api/resources/driveitemversion?view=graph-rest-1.0) · 2025-10-22 — 预授权 URL 读取便捷，但撤权后可能继续有效。句柄只定位，每块重验，接受额外授权成本。
- [Google Drive changes](https://developers.google.com/workspace/drive/api/reference/rest/v3/changes) · 2025-04-18 — removed 同时可能表示删除和失权。失权时隐藏内容，禁止将其转成删除或写回。
- [Dropbox Remote Wipe](https://help.dropbox.com/delete-restore/delete-dropbox-device) · 2025-04-17 — 远程清理依赖联网与运行中的客户端，可能等待或失败。Host 停止发布与客户端清理分开验收，不能保证收回已交付字节。
- [Matrix 1.11](https://matrix.org/blog/2024/06/20/matrix-v1.11-release/) · 2024-06-20 — 新媒体入口要求认证，旧链接按冻结时点兼容，旧入口访问新资源可能返回 404。保留旧契约并避免从 404 推断降级。
- [Element Web #28011](https://github.com/element-hq/element-web/issues/28011) · 2024-09-04 — 用户报告服务端宣告支持仍观察到旧入口，讨论涉及服务工作线程重写。根因不作推定。验收须检查最终到达 Host 的方法。

## 验证

以上依据是离线编解码、算术核对和 `64cfbc1186c98c00ec63b4180ecf6a850e7867c7` 的源码。草案的验收用例应扩展现有[传输](../../../../packages/loro-streams-rpc/tests/machine-rpc-server.test.ts)、[签名 RPC](../../../../packages/loro-streams-rpc/tests/e2ee-native.test.ts)、[服务](../../../../apps/cli/src/lib/code-collab/code-collab-v2-service.test.ts)、[客户端](../../../../packages/components/tests/code-collab-session-file-provider-v2.test.ts)和 [Rust IPC](../../../../apps/cli-rs/crates/entry/tests/assumptions.rs) 测试。这些测试目前不能证明 v3 互通、崩溃安全或设备性能。
