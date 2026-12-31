# 权限账本中的机器身份绑定

Status: implemented
Translation: current
PR: [#1940](https://github.com/LodyAI/Lody/pull/1940)

[English](2026-10-27-e2ee-machine-ledger-binding.md)

## 摘要

实时授权需要通过已验证账本确定产品 machineId 与设备签名公钥的关系，机器目录不能提供这份信任。Owner 批准在账本冻结前扩展机器 AdmitDevice 记录，并在同一条记录里原子替换同一 machineId 的旧设备。替换保留历史身份，并保留 rotationRequired 以提示管理员更新密钥；它不得阻止新内容封装或工作区使用。机器持钥证明覆盖同一严格 UTF-8 ID，跨配对会话复用由凭证绑定证明拒绝。绑定与替换规则仍是当前规则；下文的记录布局已由[后量子改动](2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md#7-持有证据移出账本)取代：tag 4 现在携带设备的 key bundle 和账本外持有证据的摘要。

## 已批准的边界

批准设备的记录签名覆盖 machineId、新设备公钥和明确的被替换设备（以 deviceId 指定，最初版本用签名公钥）；首次登记则不指定旧钥。不新增操作、能力码或 tag9 声明。同一工作区的一个 machineId 同时至多属于一台有效设备。替换必须指向那台当前机器，machineId、成员实例都相同，沿用现有个人设备接纳与撤销权限。Owner/Admin 身份不能接管其他成员的机器。历史签名钥与加密钥仍永久不可复用。

同一次状态转换移除旧有效设备并登记新设备。全部校验必须在两项修改之前完成。历史保留旧身份；撤销或移除成员只释放有效 machineId 的占用。原子替换设置 rotationRequired，普通接纳不得清除已有提示。Owner 在 2026-10-27 的 MVP 决定让该标记仅作提示：管理员应完成密钥更新，发送继续。该规则由[手动换代](2026-10-27-e2ee-mvp-manual-rotation.zh.md)负责，固定代次交接由[换代接收](2026-10-27-e2ee-epoch-receive-barrier.zh.md)负责。

客户端只从真实的已验证账本视图取得 machineId 到公钥的映射。服务端投影仅反映验证结果。创建、追加、恢复继续在一个结算事务中提交投影、凭证和检查点。确定会失败的存储就绪检查也要放在预约/CAS 之前，不能让已成功追加的记录首次在结算时遇到无法完成的策略检查。

## 格式

这是 owner 明确批准的冻结前 tag4 格式修改。旧开发机器记录会被拒绝，需要重建工作区，没有旧格式读取或迁移。快照与保留状态（现为格式 v7，状态摘要 v1）保留已声明 capability。设备表保存历史种类和有效状态，机器表保存每份历史绑定；恢复时重建仅含有效设备的唯一索引。[独立账本向量](../../../../packages/e2ee-core/test/generate-ledger-v2-vector.py)覆盖机器接纳与原子替换。Owner 另批准机器使用自身签名私钥对包含 machineId 的持钥消息签名，CLI 准备阶段生成该证明。跨会话复用由 bindingSignature 校验。sessionId 是一次性配对上下文，不加入持钥消息或永久账本记录。回归边界是 possession 与 bindingSignature 的整套配对材料，跨会话复用必须失败；另行验证 machineId 篡改、持钥证明与接纳记录的 machineId 不一致，以及跨工作区复用均被拒绝。

Owner 批准采用严格 UTF-8 字节串，长度 1–256 字节，不做归一化。编码拒绝孤立 UTF-16 surrogate，不能替换后继续；解码拒绝非法或非规范 UTF-8，保留开头 BOM 作为身份数据。严格 UTF-8 是一一对应，合法字符串的精确比较等同字节比较。本地 socket 只修改机器字段的字节限制，不改变账号和工作区 ID 限制。机器记录为 `[4,1,keyBundle,持有证据摘要,machineId字节,被替换deviceId或null]`；保存在账本外的 `possess/v3` 证据覆盖同一 machineId 字节。最初版本为 `[4,1,签名公钥,加密公钥,持钥签名,machineId字节,被替换公钥或null]`，内嵌 possess/v2 签名。

采用不兼容 codec 时，需要处理尚未结算的原写入；不得跳过验证、删除未决 writer，或把旧机器静默视为未绑定的新设备。

[CLI E2EE 规则](../../../../apps/cli/src/lib/e2ee/AGENTS.md)保留绑定约束，部分解释放在本 Note。Fleet PR poller 有独立于工作区 cloud port 的托管 GitHub 端口，仅关闭后者不能阻止仓库和分支信息外泄。旧 catalog v1 schema 会丢弃 `contentMode`，缓存未知 mode 可能导致离线按明文重开。SQLite 原生恢复可在应用校验前修改物理文件，即使应用最终拒绝该格式。journal 的时钟下限按工作区存储，见[实时 journal](2026-10-26-e2ee-realtime-journal.zh.md#时钟下限和显式恢复)。

## 验证

替换回归确认 rotationRequired 仍为 true 时，新设备保留当前写入和 seal 权限，旧钥失去写权限；全量重放、快照和保留状态来源结果一致。

[core 回归](../../../../packages/e2ee-core/test/ledger/machine-bindings.test.ts)覆盖 UTF-8 边界、BOM、不归一化、证明替换、旧格式拒绝、同成员原子替换、分支隔离、历史钥不可复用、三种视图来源、损坏/重复快照绑定，以及异步签名等待期间的字段捕获。CLI 和 Electron 回归保留原字节、拒绝跨会话材料、保留中断后的 A→B 激活，并比较已验证的机器 ID。后端须在 CAS 前拒绝无效候选，并在结算后立即使旧凭证失效；后端不在本仓库内。

WorkspaceControl 在等待之前保管 machineId 和被替换设备；早先版本只复制旧字段。SDK/SQLite 消费链覆盖首次接纳、原子替换及 rotationRequired。这些测试不覆盖真实网关、钥匙串或安装包。
