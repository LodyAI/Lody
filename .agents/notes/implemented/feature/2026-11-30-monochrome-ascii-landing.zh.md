# 黑白灰 ASCII 落地页与可交互产品演示区

Status: implemented
Translation: current
Supersedes: [官网 shader 占满核显](../../archived/bug-fix/2026-10-15-site-shader-gpu-cost.zh.md)

[English](2026-11-30-monochrome-ascii-landing.md)

## 摘要

官网落地页在每个区块后面都固定渲染一个 three.js 点云场景，定价、下载和更新日志页则在
毛玻璃面板下运行全屏 domain-warp WebGL 场。访客只是在阅读时，两者也一直占用 GPU，
而且每呈现一帧，合成器都要重新模糊所有毛玻璃面板。现在站点改为分层的黑白灰体系：
发丝线、静态 CSS 点阵和预烘焙的径向 hover 光晕，只在首屏用一个小的 Canvas2D 绘制
Lody 标志的 ASCII 版本。产品演示区仍是站点自有的复刻组件，但改为由访客直接操作，
不再由 ghost cursor 脚本驱动。代价是页面更安静、氛围感更弱；在真实核显上的 GPU
与帧时间收益尚未测量。

## 问题

- 落地页场景是 `position: fixed`，在所有演示区之后的区块后面都可见，所以整个访问
  期间都在渲染（上限 40fps）。地形 worker、`compileAsync`、档位看门狗和分阶段懒加载
  都只是为了不让这个场景拖慢首屏。
- 营销页的场即使做了拆分优化，每次采样每像素仍约有两次 `warped()` 计算；归档的
  shader 笔记记录了 GPU 时间节流以及为什么其细纹不能被简化。`--mkt-panel-*` 毛玻璃
  面板让每一帧都重新执行 backdrop blur。
- 脚本演示会自动轮播四个标签、移动假光标，并在运行时全局替换
  `Element.prototype.scrollIntoView` 和 `HTMLElement.prototype.focus`，以免点击把落地页
  滚走。访客只能看，不能自己试。

## 决策

- **配色。** 落地页、定价、下载、更新日志、法律页和博客外壳的 `--landing-*` 在两种
  主题下都是中性灰（饱和度为零）。`--landing-glow`、`--landing-dot`、
  `--landing-dot-alpha` 是仅有的自发光来源。复刻组件的强调色在 `.home` 与
  `.marketing-shell` 内被拉成灰色，状态色和 diff 颜色保留色相，因为它们承载含义。
- **效果预算。** 营销页不使用 WebGL、`backdrop-filter` 或 `filter: blur`。点阵是带遮罩的
  CSS 径向渐变。hover 光晕由一个委托的、经 rAF 节流的 `pointermove` 监听器把
  `--glow-x/--glow-y` 写到指针下的 `[data-glow]` 元素上，淡入一个静态径向渐变，
  hover 从不触发模糊。
- **ASCII 标志。** `ascii-jellyfish.tsx` 只把 favicon 路径栅格化一次成覆盖率网格，再从字形
  图集贴图；发光版本只烘焙一次。约 14fps，只在可见且标签页处于前台时运行，并在
  load + idle 之后启动；减少动态效果时只画一帧静态图。静态 HTML 显示同一标志的 CSS
  点阵剪影（以 `/favicon-dark.svg` 作遮罩）。
- **克制的动效。** CSS 动效（会话树上的移动点、终端光标）只在元素带
  `data-inview="true"` 且允许动效时运行。没有自动轮播、跑马灯或随滚动擦洗的内容。
- **可交互演示区。** `landing-app-preview.tsx` 持有复刻组件的状态。原来每个脚本流程
  （worktree 发送、dev server 预览与标注、PR 变更与 diff、手机新建对话）都可以通过
  点击和输入到达，预置回复通过带 key 的计时器流式输出。复刻组件接受可选的处理函数，
  并给已接线的控件标记 `data-interactive`。运行时会把其余按钮和输入框标记为
  `data-inert-control`（无指针事件、不进入 Tab 顺序），这样未建模的菜单不会暗示存在的
  行为，也不会撑坏 1120×760 布局。没有建模对话的会话行保持惰性。
- **能力演示**保留原生滚动和复刻组件自带的控件，移除了自动切换时间范围和随页面滚动
  擦洗。

## 备选方案

- **保留场景继续调优。** 营销外壳规则禁止降低场的分辨率或质量，而落地页场景在所有
  内容后面都可见，任何版本都会持续占用 GPU。按负责人对安静、专业页面的方向否决。
- **用 DOM 文本做 ASCII。** 每帧更新几千个文本节点会触发样式与布局计算；单个 canvas
  上的字形图集只需绘制、不需布局。
- **演示区用截图或视频。** 无法跟随站点主题和语言，文字也不清晰，这与
  [独立复刻笔记](../architecture/2026-09-24-landing-standalone-product-replica.zh.md)
  否决录屏的理由相同。
- **保留脚本演示再加交互。** 脚本计时器和访客输入会争夺同一份状态，全局原型补丁也会
  留下来。

## 影响

- `site-docs` 移除了 `three` 和 `@types/three`，以及点云、地形 worker、营销场 shader、
  `underwater.css`、`control-plane.css`、功能标签和演示时长表。
- `landing-first-paint.css` 与新的导航和首屏一致；`finalize-prerender-html.mjs` 以
  `home-hero__title` 识别落地页。
- CTA 区域埋点值保持不变（`landing_hero`、`landing_cta`、`landing_cli`），但改由
  `.home-*` 区块类名解析。
- 站点文案未改；新增字符串只有演示区的设备切换和提示语。

## 验证

- `test:static` 通过 `.home-stage__frame textarea` 在 `/` 和 `/zh` 等待演示区输入框；
  `finalize-prerender-html.test.mjs` 固定落地页识别和内联首屏样式表。
- 手动 Playwright 运行（Chromium，1440×900 与 390×844，明暗两种主题）走完了上面列出的
  所有演示流程，并检查了定价、下载、更新日志和法律页。
- 未测量：真实核显上的 GPU 占用或帧时间，以及 ASCII canvas 在低端手机上的开销。
