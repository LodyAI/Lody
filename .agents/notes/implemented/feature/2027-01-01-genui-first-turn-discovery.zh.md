# GenUI 首轮发现与去业务样板的行为契约

Status: implemented
Translation: current

[English](2027-01-01-genui-first-turn-discovery.md)

## 摘要

Agent 在实际对话中很少主动使用 Lody 的 `genui` 能力；一旦使用，又容易把内置的 SaaS 计费器与发布调度面板样板拟合成整页仪表盘。由于 `genui` 是嵌在回复 Markdown 中的声明式 DSL、在 `tools/list` 里没有对应的 MCP 工具，启动时不调用 `skills/list` 且不主动注入 MCP server instructions 的外部 ACP 运行时根本无法得知 `skill://genui/SKILL.md` 的存在。owner 批准在 ACP 会话首轮提醒（`firstAcpTurn`）中加入一句资源发现指引，同步把 MCP server instructions 改为边际价值与交付边界判断，并将内置技能中的全部整页业务样板替换为完整的核心属性/回调签名、外部数据溯源与缺失值契约、四大垂直场景质量底线以及可执行微结构见证。去业务样板并补齐微契约后不同模型提供方在真实会话中的主动触发准确率、版式泛化度与首次无容错渲染率尚未通过对照评测度量。

## 问题

两处提示词与发现链路缺口限制或扭曲了实际会话中的 GenUI 输出：

1. **外部 ACP 宿主缺少发现入口。** `lody_automation` 既有公开的 MCP 工具条目，又受首轮 `lody_help` 规则引导去读 `skill://lody-automations/SKILL.md`；而 `genui` 直接写在 assistant Markdown 中，不注册任何 MCP 工具。正如[自动化技能兼容性验证](../architecture/2026-10-25-session-automation-coordinator.zh.md#agent-渐进式说明)所记录，Codex、Claude Agent SDK 以及按需加载 MCP 工具的宿主在初始化阶段通常不会请求 `skills/list`，也未必将 MCP `instructions` 放入首轮上下文。缺少工具条目和首轮提示时，除非用户点名，Agent 完全不知道 `skill://genui/SKILL.md` 可读。此外，`LODY_SKILL_INSTRUCTIONS` 原先将 GenUI 枚举为 `(derived calculators, sliders, segmented controls, filterable tables...)`，把触发先验窄化到了计算器与后台面板。
2. **完整业务样板造成版式锚定。** `SKILL.md` 与 `references/*.md` 原先内置了完整的 SaaS 计费计算器和发布调度卡片样板（外层 `Card` + `Stat` 指标行 + `Slider` + `Chart` + 底部操作栏）。前沿模型本身已掌握 JSX 组合与状态派生，完整业务样板反而向模型传递了隐式先验：一旦使用 GenUI，就应把整段回答包进独立的应用面板，而不是在自然正文或表格中局部嵌入单个控件、轮播、对象胶囊或几何示意图。与此同时，仅靠纯组件参数表又无法约束关键的产品诚实性不变量：同一实体的标题、图片与跳转动作必须指向同一真实对象，禁止编造图片 URL 或资源 ID，以及区分气泡本地 `useState` 沙盘状态与已确认的外部持久化变更。

## 决定

- **首轮发现规则（owner 于 2027-01-01 批准，每个位置一句）。** [tool-help.ts](../../../../apps/cli/src/mcp/tool-help.ts) 导出 `LODY_GENUI_INSTRUCTIONS`：`"For in-chat answers where interactive controls or visuals materially improve understanding or comparison, read the lody MCP resource skill://genui/SKILL.md (edit workspace files for requested project UI changes)."` [session-execution-helpers.ts](../../../../apps/cli/src/session/session-execution-helpers.ts) 沿用[按需命令帮助](2026-12-01-mcp-help-on-demand.zh.md)的边界，仅在 `firstAcpTurn` 将这句话附加到 `LODY_MCP_TOOLS_REMINDER`。在 MCP server instructions 表面，[server.ts](../../../../apps/cli/src/mcp/skills/server.ts)（`LODY_SKILL_INSTRUCTIONS`）去掉计算器场景枚举，改为同样的边际价值与项目源码修改分界，并覆盖扩充后的原语族（`controls, charts, schematics, carousels, images, workspace object chips, and inline Markdown visuals`）。
- **保持标准 MCP 资源消费边界。** 首轮指引直接点明标准 MCP 资源 `skill://genui/SKILL.md`，不新增自定义技能读取工具、不引入私有 ACP 启动技能元数据、不落盘本地快照文件，也不将 `resources/read` 表述为原生 MCP Skills 激活。
- **完整核心签名、数据溯源、领域质量底线与微结构见证（`SKILL.md`）。** [SKILL.md](../../../../apps/cli/src/mcp/skills/genui/SKILL.md) 删除整页业务示例，同时避免只给半截 `Key props` 速查表而诱导模型跳过参考文档硬猜嵌套结构。入口规范依次收敛为：（1）表达与操作诚实性规则（边际价值触发、改项目源码与对话内呈现分界、局部自然嵌入且文字互补不重复、控件因果闭环与语义化 `useState` 命名、气泡本地状态与外部持久化区分）；（2）数据溯源与缺失处理契约（区分上下文真实检索观察与模型推算假设，缺失或未核实字段显式展示为 `"—"` 而非脑补填数或当作负面证据，单条检索记录同时绑定实体的标题/媒体/来源与动作，且仅在上下文观察到真实图片路径或 URL 时才使用 `<Image>` / `SourceCard.image`，示意图形改走 `<svg>` / `<Mock>`）；（3）不限定版式的四类领域质量底线（方案/商品对比、带时区与草案/冲突区分的日程规划、带单位与假设的定量测算、锚定真实工作区对象的代码与多会话协作）；（4）目录索引中的精确属性与回调签名；以及（5）消除 `Chart` vs `BarChart`、`ScheduleGrid` 状态、`Popover` JSX 触发器与 `Flow:Split` / `<svg>` 结构歧义的 3–8 行可执行微片段。
- **深度类型契约参考（`references/*.md`）。** 五份按需参考文档（`controls.md`、`layout-text.md`、`visuals.md`、`expressions.md`、`svg.md`）全部删去 `Worked Exemplar` 业务面板，保留完整的 TypeScript 属性接口、边界裁剪规则、SVG 属性白名单，以及指针 `viewBox` 坐标拖拽和事件内调用 `lody.*` 的最小机械片段。

## 备选方案

- **仅依赖 MCP `skills/list` 与 server `instructions`：** 未采用。延迟加载 MCP 工具且启动不调用 `skills/list` 的外部 ACP 宿主在常规对话轮次中不会暴露 `skill://genui/SKILL.md`，导致能力不可见。
- **把 `SKILL.md` 正文或组件目录常驻注入每个会话提示：** 未采用。违反 [MCP 技能交付边界](../../../../apps/cli/src/mcp/README.md#skills-over-mcp)的按需加载原则，并会让不需要 UI 的普通轮次白白承担两千余 Token。
- **专门新增 `lody_genui_read` MCP 工具以进入 `tools/list`：** 未采用。`apps/cli/src/mcp/skills/AGENTS.md` 明确禁止在标准 `resources/read` 已能读取 `skill://` URI 时增加产品自定义读取工具。
- **保留一个更短的业务示例或规定多轮追问何时重绘：** owner 否决。再短的业务面板也会诱导模型复刻其组件组合，而强行规定追问必须纯文字或重绘会过度限制模型的对话判断。
- **只留组件参数表、不写任何行为与数据诚实性规则：** 未采用。模型不需要 UI 排版教程，但缺少指代一致性与副作用诚实性契约时，容易出现图文链接错位，或让用户误以为勾选气泡内的 `Checkbox` 已持久化到真实工作区。

## 影响

- 每个新建 ACP 会话的第 1 轮（`firstAcpTurn`）增加一句 28 词的资源指引（约 35 Token），后续轮次零额外开销。
- 与 `LODY_HELP_INSTRUCTIONS` 相同，上下文压缩越过第 1 轮、或复用既有存储 ACP session ID 重建的会话，后续仅通过 MCP server `instructions` 与历史消息中的片段保持该指引。
- 不支持原生 MCP Skills 扩展的宿主通过标准 `resources/read` 读取 `skill://genui/SKILL.md`，以普通 MCP 资源文本方式消费技能规范。

## 验证

- 实现 PR：`https://github.com/LodyAI/Lody/pull/5648`。
- [session-execution-helpers.test.ts](../../../../apps/cli/tests/session-execution-helpers.test.ts) 锁定 `LODY_GENUI_INSTRUCTIONS` 仅在 `firstAcpTurn` 注入，并校验其与可选 PR 关联句的拼接顺序。
- [genui-catalog.test.ts](../../../../packages/components/src/components/ai-gui/genui/genui-catalog.test.ts) 校验 `GENUI_CATALOG` 与 `SKILL.md` 目录索引的 1:1 对齐，并编译渲染内置技能中的代码块确保零诊断错误。
- [server.test.ts](../../../../apps/cli/src/mcp/skills/server.test.ts) 与 Rust `mcp_skills_unit` 校验 `SKILL.md` 及五份 `references/*.md` 的摘要哈希、字节长度与内部链接可达性。
- 未验证：在真实多模型提供方会话中，去业务样板前后的主动触发精度、版式多样性与首次无容错渲染率尚未做对照消融评测（[Generative UI Spec](../../../../specs/generative-ui.zh.md)）。
