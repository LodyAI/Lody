# 黑白灰 ASCII 落地页与 Storybook 截图产品演示区

Status: implemented
Translation: current
Supersedes: [官网 shader 占满核显](../../archived/bug-fix/2026-10-15-site-shader-gpu-cost.zh.md)

[English](2026-11-30-monochrome-ascii-landing.md)

## 摘要

官网落地页在每个区块后面都固定渲染一个 three.js 点云场景，定价、下载和更新日志页则在
毛玻璃面板下运行全屏 domain-warp WebGL 场。访客只是在阅读时，两者也一直占用 GPU，
而且每呈现一帧，合成器都要重新模糊所有毛玻璃面板。现在站点改为分层的黑白灰体系：
发丝线、静态 CSS 点阵和预烘焙的径向 hover 光晕，只在首屏用一个小的 Canvas2D 绘制
Lody logo 的 ASCII 版本。产品演示区不再使用 ghost cursor 脚本演示，而是展示 App 自身组件
的截图：用一个专用 Storybook story 为 8 种语言、明暗两种主题分别截取，每次访问只懒加载
一张。代价是页面更安静，演示区是图片而不是可操作的演示；在真实核显上的 GPU 与帧时间
收益尚未测量。

## 问题

- 落地页场景是 `position: fixed`，在所有演示区之后的区块后面都可见，所以整个访问
  期间都在渲染（上限 40fps）。地形 worker、`compileAsync`、档位看门狗和分阶段懒加载
  都只是为了不让这个场景拖慢首屏。
- 营销页的场即使做了拆分优化，每次采样每像素仍约有两次 `warped()` 计算；归档的
  shader 笔记记录了 GPU 时间节流以及为什么其细纹不能被简化。`--mkt-panel-*` 毛玻璃
  面板让每一帧都重新执行 backdrop blur。
- 脚本演示会自动轮播四个标签、移动假光标，并在运行时全局替换
  `Element.prototype.scrollIntoView` 和 `HTMLElement.prototype.focus`，以免点击把落地页
  滚走。
- 本分支先尝试过手写复刻当前 App，结果一接触就走样：编造了 App 没有的侧边栏分组
  （Merged、顶层的 Later）、新建分组按钮、分享弹层、PR 标签页和终端内容。靠肉眼对照
  复制外观无法保持一致。

## 决策

- **配色。** 落地页、定价、下载、更新日志、法律页和博客外壳的 `--landing-*` 在两种
  主题下都是中性灰（饱和度为零）。`--landing-glow`、`--landing-dot`、
  `--landing-dot-alpha` 是仅有的自发光来源。复刻组件的强调色在 `.home` 与
  `.marketing-shell` 内被拉成灰色，状态色和 diff 颜色保留色相，因为它们承载含义。
- **效果预算。** 营销页不使用 WebGL、`backdrop-filter` 或 `filter: blur`。点阵是带遮罩的
  CSS 径向渐变。hover 光晕由一个委托的、经 rAF 节流的 `pointermove` 监听器把
  `--glow-x/--glow-y` 写到指针下的 `[data-glow]` 元素上，淡入一个静态径向渐变，
  hover 从不触发模糊。
- **ASCII 标志。** `ascii-jellyfish.tsx` 把 `site-docs/public/landing/lody-mark-mask.png`
  （透明的彩色 App logo：alpha 表示形状，归一化亮度决定字符疏密）一次性绘制成网格，再从
  预渲染的字形图集贴图，发光行只烘焙一次。静止时标志整体调暗，鼠标附近被提亮的发光字符
  才显得像光；全程保持黑白灰。约 14fps，只在可见且标签页处于前台时
  运行，并在 load + idle 之后启动；减少动态效果时只画一帧静态图。静态 HTML 显示用同一文件
  做遮罩的 CSS 点阵剪影。
- **克制的动效。** CSS 动效（会话树上的移动点、终端光标）只在元素带
  `data-inview="true"` 且允许动效时运行。没有自动轮播或跑马灯。当时也排除了随滚动驱动的动效，
  见 2026-12-11 更新。
- **演示区为截图。** story `Product/Landing Showcase › Workspace`
  （`packages/components/src/stories/LandingShowcase.stories.tsx`）用生产组件拼出：状态 +
  团队视图侧边栏（父对话与子对话，稍后 / 已完成收起），固定在旁边的每日笔记（提及成员
  和对话），以及一个对话：用户消息提及工程师和审查员两个 Agent Role，子会话卡片从只读的
  目录 fixture 解析这两个 Role，信息栏带团队共享和关联 PR。只有场景文案和头像是合成的，
  8 种语言都写了。`site-docs/scripts/capture-landing-showcase.mjs` 以 1440×900 截取 2400 px
  宽的图，输出 1200 和 2400 px 的 AVIF 与 WebP 到 `site-docs/public/landing/showcase/`。
- **加载。** 落地页只引用当前语言的文件。每个主题是一个 `loading="lazy"` 的
  `<picture>`，CSS 隐藏非当前主题，所以访客只下载一张图（约 40–140 KB）。隐藏规则也通过
  `landing-first-paint.css` 内联：只靠延迟加载的共享样式表时，规则生效前两种主题都会被下载。
- **边界。** `site-docs/scripts/app-boundary.mjs` 拒绝 `@lody/components`、`@lody/shared`、
  `@lody/ui` 和 `packages/components/src`；站点不渲染任何 App 代码，因此 StyleX 和
  `@lody/ui` 不再是站点依赖。
- **能力演示**保留原生滚动和复刻组件自带的控件，移除了自动切换时间范围和随页面滚动
  擦洗。

## 备选方案

- **保留场景继续调优。** 营销外壳规则禁止降低场的分辨率或质量，而落地页场景在所有
  内容后面都可见，任何版本都会持续占用 GPU。按负责人对安静、专业页面的方向否决。
- **用 DOM 文本做 ASCII。** 每帧更新几千个文本节点会触发样式与布局计算；单个 canvas
  上的字形图集只需绘制、不需布局。
- **直接放彩色 logo 图片，或用 favicon 路径做 ASCII 来源。** 负责人要的是 logo 轮廓的点阵
  效果，而不是一张彩色图片；favicon 路径是简化剪影，丢失了 logo 内部的明暗条带。
- **页面或标志上加颜色。** 做过三种小样，都被负责人否决：用 logo 青绿做全站强调色（区块
  编号、卡片悬停光晕、鼠标光效）；把悬停处的字符染成该位置的 logo 颜色；悬停时用聚光圈
  露出细点网处理的 logo 原图。黑白灰的发光更契合整个页面。
- **演示区用视频。** 录屏文字不清晰，且同样需要按语言和主题各出一份，这也是
  [独立复刻笔记](../architecture/2026-09-24-landing-standalone-product-replica.zh.md)
  否决录屏的理由；按语言和主题各一张静态图，在 2 倍屏上文字仍然清晰。
- **保留脚本演示再加交互。** 脚本计时器和访客输入会争夺同一份状态，全局原型补丁也会
  留下来。
- **站点自有的可交互复刻（Tailwind 或 `@lody/ui`）。** 本分支做过又放弃：引入 `@lody/ui`
  后菜单和控件才对齐，但周围的产品界面仍是手工复制，依然走样（见问题）；还需要 StyleX
  构建插件和只在客户端输出 CSS 的变通。
- **嵌入 App 组件（直接引用或 iframe）。** HomeDashboard、会话列表、对话和终端 Dock 依赖
  react-i18next 资源、jotai atom、App hook 和运行时状态。直接引用会带回独立复刻删掉的
  别名和 shim；单独构建的 iframe 按之前的测量估计有数 MB（裁剪前约 5.3 MB JS 加 2.3 MB
  CRDT Wasm），而负责人并不需要可交互的演示。
- **截取真实 App。** 真实工作区内容无法本地化成 8 种语言；story 用同样的组件渲染本地化的
  fixture。

## 影响

- `site-docs` 移除了 `three` 和 `@types/three`，以及点云、地形 worker、营销场 shader、
  `underwater.css`、`control-plane.css`、功能标签和演示时长表。
- `landing-first-paint.css` 与新的导航和首屏一致；`finalize-prerender-html.mjs` 以
  `home-hero__title` 识别落地页。
- CTA 区域埋点值保持不变（`landing_hero`、`landing_cta`、`landing_cli`），但改由
  `.home-*` 区块类名解析。
- 站点文案未改，只新增了演示区的本地化 alt 文本；场景文案在 story 里。
- 删除了脚本演示区、它的手机视图、`landing-preview-data.ts` 和复刻的移动端外壳；
  `landing-replica/` 保留为文档预览使用的基础组件。
- App 界面变化后，截图会过时，直到有人在运行中的 Storybook 上执行
  `pnpm --filter @lody/site-docs capture:showcase` 并提交输出；没有检查会发现过时。

## 2026-12-11 更新：场景化、滚动联动与极简文案

由一位工作区成员在落地页重做分支（PR #4070）上提出；它推翻了上文三点，尚未单独得到
owner 确认。

- **重新允许随滚动联动的动效**，但仍在效果预算内：只改 transform、opacity 和
  clip-path，样式表默认值就是到位后的状态，没有脚本就不固定画面，减少动效或小屏下
  不启用。当初禁止是因为脚本演示会擦洗内容并在全页改写滚动；现在的场景不改内容，
  除了访客点击图例之外也不移动页面。
- **首屏与产品演示区合成一个场景。** 标题在截图上方，三只 ASCII 水母共用一张画布垫在
  窗口后面。向下滚动时窗口放大到整屏，镜头在同一张截图上平移。演示区仍是截图，不是
  复刻。
- **每个板块只留一个标题和最多一个文档链接。** 小标签、首屏徽标与副标题、正文段落、
  特性列表、团队分级按钮以及面板上的红绿灯圆点都已移除，八种语言里对应的文案一并
  删除。手机跑马灯改成随滚动展开的一排。

## 验证

- `test:static` 在 `/` 和 `/zh` 滚动到演示区，等待可见图片解码，若加载了其他语言的截图或
  两种主题都被加载则失败；预渲染页面引用了客户端构建中不存在的样式表时也会失败。
  `app-boundary.test.mjs` 固定拒绝的导入；`finalize-prerender-html.test.mjs` 固定落地页识别
  和内联首屏样式表。
- story `product-landing-showcase--workspace` 在 Storybook 工具栏的每种语言下都能渲染；
  截图审阅了 `zh`，其他语言做了抽查。
- 未测量：真实核显上的 GPU 占用或帧时间，以及 ASCII canvas 在低端手机上的开销。
