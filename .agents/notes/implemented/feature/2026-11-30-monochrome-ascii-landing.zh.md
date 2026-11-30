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
Lody 标志的 ASCII 版本。产品演示区不再使用 ghost cursor 脚本演示，而是用站点自有组件在
`@lody/ui` 基础控件上重建 App 当前的桌面外壳；`@lody/ui` 是站点唯一允许引用的 workspace
包。代价是页面更安静，且 App 外观变化后演示区仍需重新对照复制；在真实核显上的 GPU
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
- **基于 `@lody/ui` 的演示区。** `components/landing-stage/` 用站点自有组件重建 App 当前的桌面外壳
  （状态 + 团队视图侧边栏与父子会话、Check Landing 面板、把工作交给工程师与审查员
  Agent Role 的会话、“更多”菜单、团队共享、关联多个 PR 及其 diff、终端 Dock），底层使用
  `@lody/ui` 的 `Menu`、`Popover`、`Avatar`、`Spinner` 和 `ThemeRoot`。只有导航和展开类交互是
  活的，输入框为静态，演示区只有桌面端。App 界面文案从 `locales/*.json` 复制。
- **边界。** `site-docs/scripts/app-boundary.mjs` 现在允许 `@lody/ui`（其自身约定只依赖 React、Base UI
  和 StyleX），仍然拒绝 `@lody/components`、`@lody/shared` 和 `packages/components/src`。
  StyleX 插件在所有环境做转换，但只在客户端构建输出 CSS：SSR 产物里没有
  `index-*.css` 时它会把规则追加到 `legal-*.css`，导致预渲染页面引用客户端没有生成的样式表。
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
- **直接渲染 App 自己的组件。** HomeDashboard、会话列表、终端 Dock 和对话依赖 react-i18next
  资源、jotai atom、App hook 和运行时状态；嵌入它们会把独立复刻已删除的别名、shim 和
  Tailwind 扫描重新带回来。
- **继续用 Tailwind 复刻。** App 迁到 StyleX 和 `@lody/ui` 之后，手工复制无法对齐它的菜单、
  弹层和控件。

## 影响

- `site-docs` 移除了 `three` 和 `@types/three`，以及点云、地形 worker、营销场 shader、
  `underwater.css`、`control-plane.css`、功能标签和演示时长表。
- `landing-first-paint.css` 与新的导航和首屏一致；`finalize-prerender-html.mjs` 以
  `home-hero__title` 识别落地页。
- CTA 区域埋点值保持不变（`landing_hero`、`landing_cta`、`landing_cli`），但改由
  `.home-*` 区块类名解析。
- 站点文案未改；新增字符串只有演示区提示语和场景文案。
- 删除了脚本演示区、它的手机视图和 `landing-preview-data.ts`；`landing-replica/` 保留为
  文档预览使用的基础组件。

## 验证

- `test:static` 在 `/` 和 `/zh` 等待 `.home-stage__frame h2`，并在预渲染页面引用了客户端
  构建中不存在的样式表时失败；`app-boundary.test.mjs` 固定允许与拒绝的导入；
  `finalize-prerender-html.test.mjs` 固定落地页识别和内联首屏样式表。
- 手动 Playwright 运行（Chromium，1440×900 与 390×844，明暗两种主题，开发与生产构建）
  打开了演示区的会话、菜单、弹层、PR 切换和终端标签页，并检查了定价、下载、更新日志和法律页。
- 未测量：真实核显上的 GPU 占用或帧时间，以及 ASCII canvas 在低端手机上的开销。
