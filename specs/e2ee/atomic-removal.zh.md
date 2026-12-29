# 移除成员与暂存换代发布

Status: approved · 白皮书 0.21 后量子账本修订：控制签名记录、检查点与 tag 12（[提案](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)） · [批准记录](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.zh.md#后量子签名与带检查点账本白皮书-021)
Previously approved revision: [批准记录](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.zh.md)
Translation: current

[English](atomic-removal.md)

## 账本转换

MVP 移除使用普通记录中的 tag10 `[10, targetMembershipId]`，控制签名域与记录 hash 域和其他所有记录相同，且前面必须已有获授权的 tag9 capability 1 声明。Owner 的有效个人设备可移除非 Owner 成员；Admin 的有效个人设备只能移除 Member/Guest，不能移除 Owner 或其他 Admin。Owner 不能被移除；只有 Owner 可通过 tag3 升降 Admin。

移除立即取消该成员及其全部个人设备、机器和恢复设备的当前资格，保留历史作者、成员实例、加入请求和退役公钥。保持 epoch 和 commitment，设置 `rotationRequired = true` 仅作提醒。其余成员继续用当前已发布代次工作；管理员在设置中明确完成密钥更新，换代失败仍可用旧代。被移除者若保留旧钥，仍能解密其取得的旧钥密文，因此服务端撤权必不可少。

快照、保留状态与检查点所承诺的授权状态摘要均为 current-only，保存单调增加的 capability 集合；快照使用 v7 格式（[提案 §10](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md#10-授权状态摘要与快照格式-v7)）。未知能力声明要求升级；拒绝旧状态格式，不提供迁移。账本 v1 尚未生产冻结。它的独立向量（`packages/e2ee-core/test` 下的 `ledger-v2-vector.json` 和 `cloud-machines-v1-vector.json`）声明 capability 1 和 2，并含 tag 12，但没有 tag 8、tag 10 记录，也没有未知能力；这些只由账本测试覆盖。继续拒绝 tag2。现有 tag8 `[8, targetMembershipId, nextEpoch, commitment, previousEpochKey]` 保持 Owner 个人设备原子移除并换代的语义，但不用于 MVP 移除界面。TypeScript Electron 上两个角色都用 tag 10。使用 Rust App Server 的 Electron、Web 和 Capacitor 在 Owner 移除成员时用 tag 8，Admin 移除时用 tag 10。Owner/Admin 可另行发布 tag7，也可用一条 tag 12 记录 `[12, targetDeviceId, epoch, commitment, history(72)]` 撤销自己成员身份下的另一台设备并发布下一代：只有 tag 5 加随后的 tag 7 在该位置都有效时，它才有效。tag 12 属于 v1 基础操作集，不需要能力声明；精确字节由 `ledger-v2-vector.json` 固定；分开的 tag 5 与 tag 7 记录仍然有效。代次溢出与重复承诺拒绝，发布成功清除换代提醒。

服务端接受移除时，在同一接纳事务中使该成员全部设备投影、凭据和续签权限失效。移除不等待换代或辅助清理。Owner 批准的 MVP 缓解将 E2EE 内容 token 的有效期缩短至最多 480 秒。加上固定 gateway 的 60 秒 JWT 宽限与 300 秒 SSE 寿命，常规读交付预算为 840 秒（14 分钟），向 15 分钟目标留出 60 秒余量。这不是全过程截止保证：请求体缓冲、上游等待/重试、时钟误差、响应排空与存储提交不受这段余量约束。上线前已签发的 900 秒 token 在过渡期保留原寿命；普通工作区 token 不变。SSE/长轮询按绝对期限结束、缓冲/重试后复查与存储提交侧期限列为上游后续项，不阻塞上线。MVP 不在移除时主动废止已发 JWT 或断开连接。诚实客户端下次打开得知移除后停止同步、远程执行并删除该加密工作区本地数据（各客户端删除哪些密钥，见[客户端保管](client-custody.zh.md#确认移除或撤销之后)）；这不能擦除恶意保留的副本。重新加入须新邀请、新成员实例和新设备密钥，不复活旧凭据。

## 先暂存，一次提交

1. 下一个账本位置若是检查点位置，先追加该检查点，或采用别的写入者已追加的
   那个（[提案 §8](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md#8-检查点加入与追赶)）。
   再生成候选 key、原始签名记录 R 和哈希 h，以及发给换代后**全部**活跃设备
   （包括 Recovery、Guest）的签名 HPKE 信封；tag 12 的接收者是撤销之后仍活跃
   的设备。发送前在本地持久保存全部原件；候选 key 经初始化的宿主 port 保护。
2. 按 `(genesis, nextEpoch, commitment, h, recipient)` 一次暂存整组。
   Convex 一次 mutation 全写或全不写。随后读回，核对数量和每个信封原字节。
   暂存或读回失败，不发 CAS。
3. 将同一 R 经既有 P09 CAS 提交。Streams 不检查内容。
4. 账本是唯一生效点。冲突后废弃本地受保护候选，不安装、不重签、不偷偷另造
   候选；结果未知按 P09 用 R 原字节对账，重启也沿用同一组暂存信封。记录从未交给提交流程的
   草稿，在账本已前进或草稿无法再打开时可以丢弃；之后的显式发布会新建候选，被丢弃草稿已暂存的
   信封组（若有）不会清理。

只有真实已验证账本包含该 tag 7、8、11、12 或 16 记录，且 epoch、commitment、签名者一致时，接收
端才打开暂存信封。未提交候选是惰性的。这里使用历史发布记录作为证明，与普通
mailbox 的当前发送资格分开：发布者后来撤权不能阻断仍获准的接收者。安装前后
仍核对接收设备当前资格、加密公钥以及实际 HPKE/commitment。后来加入的设备
继续使用现有 mailbox 和 repair。

暂存适配器必须证明调用方持有记录 R 的设备私钥，并使同一定位键下的整组原件不可更改。
在暂存时校验 R 及每个信封的固定签名和上下文，是参考宿主的可选层级；托管后端只做结构检查
（[后端指南](../../packages/e2ee-core/docs/backend-guide.zh.md)）。诚实的发布者逐字节回读整组，
接收端在安装前核验 R、每个信封的签名和密钥承诺。重试须每个字节都相同，否则拒绝，不能替换或缩减。
账号成员／管理权限本身不证明设备身份；云端凭据只有账号身份时，暂存及删除请求还须有
设备签名证明，绑定操作、工作区以及整组／删除请求的完整字段。

只有 R 的原签名设备可以删除自己的组，每页物理清理均重核该身份。Convex 必须在同一个 mutation 内核对原签名者并删除；组不存在时
直接成功，不再删除。其他成员、其他管理
设备即使给出真实 occupied 元组也必须拒绝。服务端验证设备身份，不读取 Streams，
也不把 occupied 声明当作账本证明。诚实客户端还须先独立确认：真实账本在同一个 epoch
已提交了**另一个 commitment**，才请求清理。
超时、年龄、服务器提示或缺少记录均不能授权删除。本地原件、结果仍须显式确认。

## 边界与已知限制

core 仅定义暂存、读回、按条件删除 port；DTO 归 cloud-api；Convex 实现归私有
仓库。Lab SQLite 用一个真实事务写整组。存储和账号角色都不代替签名账本权限；
调用方独立提供并核验真实 view，存储不能证明全局新鲜度。

有 bug 或恶意发布设备可绕过暂存直接提交合法记录，或违反客户端清理规则删除自己的组，
等同扣留新 key；账本换代后
其他设备可能无法继续。Lab 必须测量这个结果。本期不让 Streams 阻止此事，也
不引入跨库事务。暂存保护诚实发布者的崩溃窗口，不保证恶意方生成可解密信封或
永不删除数据。

## 审批与证据

用户批准了本 Spec 的 2026-10-28 修订，并于 2026-12-04 批准了上文的后量子改动（控制签名
记录、签名前先处理检查点、tag 12）。两个修订都不代表生产启用，也未决定 vault、原生保管、
严格 B、账号恢复或 MLS 替换。
参见[准入](../../packages/e2ee-core/src/internal/ledger/ADMISSION.md)、
[暂存 port](../../packages/e2ee-core/src/internal/keys/staging.ts)、
[换代流程](../../packages/e2ee-core/src/internal/keys/publisher.ts)和
[Lab](../../packages/e2ee-lab/README.zh.md)。
