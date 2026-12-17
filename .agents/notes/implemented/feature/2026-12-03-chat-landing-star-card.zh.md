# Chat Landing 开源 GitHub Star 卡片与免打扰触发策略

Status: implemented
Translation: current

[English](2026-12-03-chat-landing-star-card.md)

## 摘要

开源桌面产品的 GitHub Star 引导常见两类失误：要么在冷启动尚未交付任何价值时过早索取，要么插在输入框上方或固定在角落直到用户手动关闭。Lody 在桌面端 Chat Landing 页面（`WebChatLandingScreen`）采用 `04 / Signal` 粒子点阵设计，放入脱离文档流的右下角槽位，在视口空间不足以避让内容时自动隐退，并通过本地多日活跃门槛、平静上下文门控与“静默忽略自动退场”控制打扰。真实桌面流量的点击转化率有待发版后观测。

## 决策

### 为何在 `01 / Dither` 与 `04 / Signal` 之间选择 `04 / Signal`

结合 Lody 令牌规范（`packages/ui/src/tokens/RULES.md`）与 `HomeDashboard` 视觉结构对比两款候选方案：

- **`01 / Dither`（未采用）：** 依赖写死的 `#181918` 深色底板与高密度 1-bit Bayer 像素块。在 Lody Light 零饱和纯白底面上，反相深色卡片会像一块外来弹窗补丁（`RULES.md` 明确禁止在浅色表面叠放反相深色块），视觉重量会与主发送按钮及 `ChatComposer` 抢夺注意力；复古 1-bit 像素纹理在产品其余界面中也没有呼应。
- **`04 / Signal`（采用）：** 以确定性伪随机种子在三维五角星体积内投射 620 个点云粒子，配合四角细线对位准星与右侧渐隐点阵底纹。卡片直接使用 `colors.elevatedBackground` 与 `shadow.card`，无需反相即可原生适配 Lody Light 与 Vesper Dark。静止时点云通透克制，与侧边栏 `WorkingGrid` 及 `WeekBento` 贡献墙共享同一套几何点阵语言；指针移入时再以三维微倾与局部径向排斥反馈回应探索。

原型页面使用常驻 `requestAnimationFrame` 空转渲染；`GitHubStarCard`（`packages/components/src/components/chat/github-star-card.tsx`）改为静止时仅绘制单帧高清静态画布（零静默 CPU/GPU 唤醒），仅在指针进入时启动帧循环，并在指针离开、倾角与排斥衰减归零后立即停表。开启 `prefers-reduced-motion: reduce` 时保持静态展示。

### 固定右下角 `absolute` 定位与窄视口退让

将卡片放入 `composerNotice` 会挤占运行阻塞提示（额度上限、E2EE 恢复、MCP 异常、Pi 迁移）的专属区域，并压缩 `useLandingRoom` 留给 `HomeDashboard` 的行数；塞入 `NowBoard` 或 `WeekBento` 则会破坏工作区指标面板的列高预算，且在面板默认折叠（`lody:homeBoard`）时不可见；而在中等宽度下动态抬高到 `ChatComposer` 上方的做法在视觉审阅中因下方悬空留白怪异而被否决。

因此，`WebChatLandingScreen` 将 `cornerAccessory` 以固定的 `position: absolute; right: 16px; bottom: 16px` 挂载在 `FocusScope` 之外（确保 `useChatLandingKeyboardNav` 方向键导航始终留在输入区控件内）。`296px` 宽的卡片要在居中 `48rem`（`768px`）输入框右侧留出完整间距，需要内容区宽度达到 `1420px`（`768 + 2 * (296 + 16 + 14)`）。最初按这个宽度阈值隐藏卡片，但内容区宽度是扣除侧边栏后的剩余宽度，笔记本上除非关闭侧边栏，卡片几乎永远不会出现——恰恰对星标卡片的目标受众不可见。单纯放宽阈值也不可行：实测真实 composer 几何后发现，任何横向侵入都会落在输入框底栏控件上（发送按钮距输入框右缘仅约 30px），即遮挡输入框不可接受，而遮挡无交互的舞台区可以接受。

因此 `useLandingCornerSlotPlacement`（`packages/components/src/components/chat/use-landing-corner-slot.ts`）用 `ResizeObserver` 测量实际渲染的 composer 盒（`[data-lody-composer-box]`）与卡片槽位。当右下角停靠位置会与 composer 横向重叠时，卡片上浮进入 composer 上方的空白垂直边距（`bottom = 面板高度 - composer 顶边 + 16px`），悬浮在无交互内容的舞台侧；宽面板保持贴底的停靠位置；高度不足以容纳上浮卡片的面板回退为隐藏（`GitHubStarCardHost` 的曝光停留检查已将空 client rects 视为未曝光）。CSS 容器查询仍在面板窄于 `1024px` 时让出槽位（上浮位置也会挤压输入框列），全宽对话模式（`conversationWideModeAtom`）照旧隐藏。

### 免打扰触发与退场策略

状态以 `lody:github-star-card:v1`（`GitHubStarCardState`）保存在设备本地，不发起任何云端请求，保持本地优先桌面端边界（同时通过 `sidebarPromoBannerVisibleAtom` 避免与侧边栏商业促销横幅同屏叠加）：

- **先交付价值再开口：** 仅在本地会话元数据满足“多日习惯”（`>= 3` 个活跃自然日且 `>= 5` 个根会话）或“实质产出”（`>= 2` 个活跃日且合并过至少 `1` 个 PR 或累计改动 `>= 500` 行代码）后才解锁。
- **平静上下文门控：** 存在环境配置提示（无机器、无 Agent）、`composerNotice`、`SidebarPromoBanner`，或 `HomeNow` 有 `>= 3` 个待处理阻塞会话（`attention`），或进入页面时已有未发送草稿时一律静默。草稿空置状态在挂载瞬间锁存，用户随后开始打字不会触发余光里的卡片闪退。
- **静默忽略自动退场：** 卡片真实可见且未被窄视口隐藏满 `2,000ms` 才记一次有效曝光，并在 `12` 小时窗口内去重（同一工作日多次新建标签页只计 1 次）。若连续 `3` 次独立访问未点击，无需用户去点 `×`，自动静默 `45` 天。
- **最多两轮生命周期上限：** 点击 `Star on GitHub` 打开 `https://github.com/LodyAI/Lody` 并永久完成（`starredAtMs`）；首次点击 `×` 静默 `60` 天，第二次进入静默周期（无论主动点 `×` 还是静默忽略满额）永久停用（`permanentlyDismissed: true`）。

## 影响与验证边界

纯函数与 jsdom 测试（`packages/components/tests/github-star-card.test.tsx`）验证了价值与上下文门控、12 小时曝光去重、3 次忽略自动静默、两轮永久退场、`FocusScope` 焦点隔离以及打字不闪退锁存；Storybook（`ChatLandingView.stories.tsx`）在无头 Chromium 中覆盖了亮色、暗色、`Now` 展开态与简体中文状态。真实发布后的点击转化率，以及 3 天 / 5 会话阈值是否需要微调，仍有待线上观察。
