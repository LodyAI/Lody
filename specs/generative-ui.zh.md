# Generative UI

Status: draft
Translation: current

[English](generative-ui.md)

Agent 用声明式的、有状态的 UI 嵌入 Markdown 来回答，超越了 `html render` 能提供的：
组件是 Lody 自己的，状态属于宿主，模型从不投递可执行的 web 代码。

## 场景

一个 assistant turn 想展示一个过滤列表的滑杆、一个改变推荐的开关，或一个复制结果的
按钮。把原始 HTML 写进回答是兜底手段：它什么都做得了——包括宿主从未同意的事——而且
它把 web chrome 渲染进了一个原生对话里。生成式路径则让模型发射一棵受限的组件树，
交互状态由宿主持有，用 `@lody/ui` 基元在当前主题下渲染。

## 职责

- **Surface 来源**：assistant Markdown 里的一个 ```` ```genui ```` 围栏块。块内顶部
  可选写标准 JavaScript 声明（`const [x, setX] = useState(init)`、派生 `const`、
  纯 `function`，同时静默兼容历史 `{@state ...}`），后接 JSX 子集标记。一个已写完
  的围栏会挂载为活的 surface；仍在流式输出中的围栏走容错的部分编译挂载：元素在其
  开标签闭合时出现，子节点流入开元素中，被截断的尾部在屏外等待——只有闭合的构造
  才会落地。
- **内联标签**：展示型目录标签（`GENUI_INLINE_TAGS`：叶子标签 `Icon`、`Badge`、
  `Progress`、`Kbd`、`Avatar`、`Citation`、`FileRef`、`SessionRef`、`TodayRef`，以及静态视觉子树 `Mock` /
  `Mock:*` 与 `svg` / SVG 原语）也可以直接出现在普通 Markdown 里——句子中或 GFM
  表格单元格里——仅允许字面量 prop（字符串、数字、布尔值）和静态子节点；运行时表达
  式、事件、状态或不在允许名单里的标签会让这段标记保持原样。一个 remark pass（`remarkGenuiInline`）把符合条件的节点
  改写进同一套 `GENUI_CATALOG` 渲染器，且标签或容器只在闭合标签到达后提交，所以
  流式写了一半的标记永远不会挂载。
- **`@lody/genui`（packages/genui）**：与框架无关的运行时——指令切分、用
  acorn/acorn-jsx 解析成 `UiNode` 树、一个受限的解释器处理 `{expr}` 插值和回调，
  以及 `SurfaceState`，一个版本化的宿主持有的状态存储。没有 React，没有 DOM。
  `compileSurfacePartial` 是流式对应的入口：已提交的指令和节点照常编译，被截断的
  尾部作为 `pending` 返回，不产生诊断。
- **React 适配器**（`components/ai-gui/genui/`）：`GenuiSurface` 编译源码、跨重挂载
  持有每个 surface 的状态、在每次提交的状态写入后重新求值表达式，并通过
  `GENUI_CATALOG` 把标签映射到 @lody/ui 组件。只有已提交的节点到达 DOM：未提交的
  流式尾部被扣住，不会以原始标记的形式展示。
- **目录（catalog）**：模型可用的完整标签清单（另支持同一 surface 内定义的局部
  函数组件）。未知标签渲染为诊断，不进 DOM。布局、表面、媒体、引用、反馈、数据、内容、折叠与
  控件标签包装 `@lody/ui` 基元（`Card`、响应式 `Grid`、横向吸附轮播 `Carousel`、支持完整安全尺寸/背景/圆角/
  边框/裁剪/滚动/定位、白名单 `transform`/`transition` 与 `onClick`/`onMouseEnter` 的低粒度 `Box`/`Row`/`Column`、
  遵循安全协议与只读分享边界并支持缩放预览或自定义 `onClick` 的受控 `Image`、工作区对象引用胶囊 `FileRef`/`SessionRef`/`TodayRef`、
  自动校验来源域名防止伪造的外部引用胶囊与实体卡 `Citation`/`SourceCard`、`Avatar`/`AvatarGroup`、`Kbd`、局部浮层 `Tooltip`/`Popover`、
  `Text`（支持 `inline`）/`Span`、`List`/`List:Item`、`Code`、`CodeBlock`、`Diff`、`Link`、`Progress`、`Alert`、`Tabs`、`Accordion`、
  `Table`、`SegmentedControl`、`RadioGroup`/`Radio`、`Select`、`Slider`、`NumberField`、`Input`（支持回车 `onSubmit`）、
  `Textarea`、`DateRangePicker`、`Checkbox`、`Switch`、`Button`），共享统一的受控契约（`value`/`checked`、
  `onChange`、`options`，并静默兼容历史消息中的 `onValueChange`/`onCheckedChange`/`items`）。
  零坐标解释性视觉原语（带 hover 读数与 `onSelect` 的 `Chart`、`Stat`、`BarChart`、
  `Timeline`、区分已确认日程与提议草案并自动检测时段重叠冲突的日/周网格 `ScheduleGrid`，以及 `Flow` / `Flow:Node` / `Flow:Arrow` / `Flow:Split`）让模型只需声明
  指标、数据序列、对比、排期与结构化流程，由宿主计算对齐、坐标轴刻度与主题语义色。
  SVG 族（`svg`、`defs`/`linearGradient`/`radialGradient`/`stop`/`clipPath`/`marker`、
  基础图形、`svg:text`）放行固定白名单——几何、绘制、严格本地 `url(#id)` 引用、图形级
  `onClick`/`onMouseEnter`/`transition`，以及自动换算到 `viewBox` `{ x, y, pressed }` 坐标系的
  连续指针拖拽回调（`onPointerDown`/`onPointerMove`/`onPointerUp`）；外部资源引用、脚本与内嵌 HTML 均无通路。其上的 `Mock`
  从嵌套的 `Mock:Col`/`Mock:Row`/`Mock:Cell`/`Mock:Box` 布局渲染灰阶 SVG 线框图——
  模型描述结构，渲染器计算每个坐标。
- **内联 HTML 逃生舱（`genui-html`）**：当回答确实需要超出声明式 JSX 的命令式
  浏览器能力（`<canvas>`、WebGL、Web Audio、60fps 物理仿真）时，模型可发射单文件
  自包含的 ```` ```genui-html ```` 代码块（普通 ```` ```html ```` 仍按语法高亮代码
  渲染）。`GenuiHtmlSurface` 在围栏闭合后才挂载，剥离源码中的 CSP/base/refresh
  meta 覆盖，前置 Lody 零外网 `STATIC_HTML_PREVIEW_CONTENT_SECURITY_POLICY`，注入实时
  `--lody-*` 主题变量并支持不重载 iframe 的亮/暗色动态同步，在 Electron/Chromium 下
  以透明源 `credentialless` + `sandbox="allow-scripts"` 自动渲染（WebKit 降级为点击
  运行，不支持引擎回退源码）。同时活跃的 iframe 受 LRU 上限（默认 `3` 个）约束，
  `postMessage` 桥（自适应高度 `resize` 与受用户激活和限流门控的
  `window.lody.{copy,sendPrompt,fillPrompt,toast}`）严格校验 `event.source` 与每实例
  随机 `nonce`。
- **目录下发**：模型通过渐进披露学习这套 DSL——入口文档提供紧凑目录索引（每个标签一行：用途
  和关键 prop）、最小语法见证与表达/指代诚实性规则，完整的类型级 prop 与运行时契约放在按组件族分开的纯参考文档里，
  模型只为它实际使用的组件族去读这些文档。skill 和参考文件位于
  `apps/cli/src/mcp/skills/genui/`，通过 Lody MCP server 的 skills 扩展
  （`skill://genui/SKILL.md`）送达 agent，并由 MCP server instructions 与 ACP 会话首轮单句资源指引共同暴露入口（[首轮发现与去业务样板契约](../.agents/notes/implemented/feature/2027-01-01-genui-first-turn-discovery.zh.md)）。下发是静态的、不做运行时协商：目录随
  Lody 自己的 prompt/skill 文档一起发布，所以模型看到的 DSL 与渲染它的发布版本
  绑定——没有按请求的注入、不破坏 prompt 缓存、也不会在"模型可以发射什么"和"宿主
  接受什么"之间产生版本漂移。

## 线路格式

```genui
const [value, setValue] = useState(65)
const [enabled, setEnabled] = useState(true)
const status = enabled ? `${value}%` : 'Paused'

<Card>
  <Heading level={4}>Progress · {status}</Heading>
  <Slider label="Target" value={value} min={0} max={100} unit="%" disabled={!enabled} onChange={setValue} />
  <Checkbox checked={enabled} onChange={setEnabled}>Enabled</Checkbox>
  <Button onClick={() => setValue(65)}>Reset</Button>
</Card>
```

- JSX 上方的顶层声明直接使用标准 JavaScript：`const [name, setName] = useState(init)`
  声明宿主持有的交互状态（历史 `{@state const [name, setName] = useState(init)}` 仍
  保持兼容）；`const name = expr` 与 `function fn(...) { ... }` 声明派生值、静态数据表、
  纯辅助函数以及局部可复用组件（`<MyTile />`），每次渲染按声明顺序求值（单条错误隔离，
  不影响兄弟绑定）；`useInterval(cb, delayMs)` 注册宿主托管的周期定时器（50–60,000 ms，
  `null`/`false`/`0` 暂停，卸载自动清理，且禁止调用 `lody.*`）。若受控控件成对使用
  `value={x}`/`checked={x}` 与 `onChange={setX}` 却遗漏 `useState` 声明，编译器会
  自动补全初始状态。
- 表达式是被限制的 JavaScript：字面量、算术、三元、模板字符串、箭头函数、对可达值
  的成员访问/调用、`Array.from`、常见数组/Map/Set 回调方法，以及白名单纯内置构造器
  （`Date`、`RegExp`、`Map`、`Set`、`Intl`、`URLSearchParams`）。没有环境全局变量、
  没有 `import`、没有 async、没有 `eval`，`__proto__`/`prototype`/`constructor` 访问
  被拒绝。求值在步数和调用深度预算内运行。
- 事件 prop 是求值结果为函数的普通表达式；宿主能力在 `lody` 命名空间下到达，
  这是 surface 唯一的对外桥梁，且被限定只能在用户触发的事件回调中执行（渲染期
  被动调用会报 `eval` 诊断）。能力集合是静态的——固定在 skill 里文档化、由同一
  Lody 发布版本绑定，绝不按 surface 或按请求协商——目前提供 `sendPrompt`、
  `fillPrompt`、`copy`、`openFile`、`openSession`、`openToday`、
  `openConnectorSetup`、`downloadText` 和 `toast`。调用一个不在清单里的成员会像其他目录违规一样产生诊断。

## 保证

- 状态槽位按 `surfaceId` 寻址——由 session、消息/块（或渲染器实例）与围栏文档
  偏移共同限定作用域——所以重渲染或被修订的 surface 保留已提交的用户输入，且不会
  跨消息或跨会话串状态；重新声明的槽位保留它的值（初始化只跑一次）。内存存储会
  pin 住已挂载的 surface，并对已卸载条目按有界 LRU 淘汰。
- 任何失败——解析不了的标记、坏指令、求值错误、未知标签——都会降级，绝不出抛异常
  的渲染或半个 DOM。完全无法挂载的 surface 回退成它自己的围栏代码块：解析诊断
  面向模型（下面的错误反馈回路），绝不面向读者。
- 目录就是契约：目录之外的东西到不了 DOM、网络或宿主 API。
- **渲染诊断反馈**：已落定且产生诊断的 surface 会把诊断上报给宿主；宿主按 surface、
  围栏正文和诊断签名去重并限量排队，只把这些诊断追加到该客户端下一次用户回合的
  执行提示词里。用户落笔的消息保持不变，流式围栏不上报，没有产生诊断的失败也不在
  反馈范围内。
- **交互状态连续性**：读者在已落定的 surface 上操作控件后，只有被修改过（dirty）的
  状态槽位会按会话跟踪，并在每次产生新变化时以有界摘要追加到下一次用户回合的执行
  提示词中（受 surface 数、键数、值长度和总字符上限约束）。未触碰的默认值不上报，
  未变化的快照不跨回合重复发送，用户落笔的消息块保持不变。

## 未决问题

- 是否把 surface 状态持久化进 session 文档（Loro），让状态在重启后存活，还是只保留
  session 级的内存。
- 是否需要修订补丁（agent 更新一个已挂载的 surface 而不是追加）——前缀流式可以挂载
  新节点，但没有协议去编辑一棵已提交的树。

## 证据

- 运行时：`packages/genui/src/`（`directives.ts`、`jsx.ts`、`jsx-partial.ts`、
  `evaluate.ts`、`state.ts`、`surface.ts`）；测试在
  `packages/genui/test/genui.test.ts`。
- React 适配器：`packages/components/src/components/ai-gui/genui/`（`genui-surface.tsx`、
  `genui-surface-scope-context.ts`、`genui-capabilities.ts`、`genui-catalog.tsx`、
  `genui-visuals.tsx`、`genui-chart.tsx`、`genui-content.tsx`）。
- 诊断与状态反馈：`packages/components/src/components/ai-gui/genui/genui-diagnostics.ts`、
  `genui-state-feedback.ts`，以及 `session-chat-interface.tsx` 里的
  `GenuiDiagnosticsContext` / `GenuiStateContext` 接线；测试在
  `packages/components/tests/genui-diagnostics.test.tsx`。
- 内联分发：`remark-genui-inline.ts` 加 `markdown-renderer.tsx`
  `createMarkdownComponents` 里的 `genui-inline` 入口；测试在
  `remark-genui-inline.test.ts`。
- 围栏分发：`markdown-renderer.tsx` `MarkdownPre`（`genui` 语言）。
- 创作契约：`apps/cli/src/mcp/skills/genui/`（索引加按族参考文档，作为 `genui`
  skill 经 Lody MCP 提供）。
