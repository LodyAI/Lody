# 统一原生 Markdown 划词复制处理

Status: implemented
Translation: current
Supersedes: [将选中的已渲染公式复制为 LaTeX](../../archived/feature/2026-10-16-math-selection-copy.zh.md), [在销毁 jsdom 前完成 Markdown 模块导入](../../archived/testing/2026-10-25-markdown-test-import-drain.zh.md), [PR 页签的浏览器夹具等待懒加载完成](../../archived/testing/2026-10-27-pr-tab-lazy-import-lifetime.zh.md)

[English](2026-12-22-markdown-selection-copy.md)

## 摘要

此前在 Lody 中划词选中渲染后的 Markdown 粘贴到 Slack 等富文本编辑器时，GitHub 引用 Chip 会把列表项拆碎并泄漏隐藏的 `Issue`/`PR` 文本，标题也会丢失加粗。现在原生 Markdown 划词复制统一由导入时零 DOM 依赖的 `markdown-selection-copy.ts` 接管，替代 KaTeX 自带的 `copy-tex` 扩展，通过原地清洗克隆片段并复用浏览器原生离屏 `innerText` 同时规范化 Chip、标题、内嵌控件与公式，而消息和代码块复制按钮继续保持原始文本路径。既有渲染器测试覆盖了 GitHub Chip 渲染（`aria-label` + `owner/repo#123`），jsdom 合成 `copy` 用例已移除；真实 macOS Slack 桌面端粘贴尚未实测。

## 决策与职责

- **单一复制所有者，移除 `katex/contrib/copy-tex`**：`markdown-selection-copy.ts` 通过 `acquireMarkdownSelectionCopy(doc)` 按 `ownerDocument` 注册引用计数的冒泡阶段 `copy` 监听器，并使用 `@lody/ui/dom-realm` 守卫。替代 `katex/contrib/copy-tex` 后，消除了不可取消的懒加载 `import('./markdown-math-copy')`（曾导致 CI 中 jsdom 销毁后的未处理拒绝）、修复了独立弹窗中全局 `document`/`instanceof Node` 失效的问题、不再原地修改活动 `Selection` range，并避免了公式与 Chip/标题混选时被 `copy-tex` 覆盖的问题。
- **标题加粗采用 `style="font-weight: 700"` 而非包裹 `<strong>`**：Lody 渲染标题使用 `fontWeight: 600`（紧凑模式下为 `500`），被 Slack 的 Quill 解析器压平后低于其 `matchStyles` 粗体阈值（`>= 700` 或 `bold`）。在剪贴板 HTML 中输出 `<h1–h6 style="font-weight: 700">` 可在 Slack 中保留加粗，同时让 Turndown/Obsidian 等 HTML→Markdown 转换器与 Notion 保持干净的标题结构，避免产出 `### **标题**`。仅选中标题内部局部子串时继续走浏览器默认复制。
- **GitHub Chip 通过结构化接口绑定 `aria-label`**：`useGitHubReferenceChip` 将模块私有的 Chip 主体（标准 GitHub 写法 `owner/repo#123`）与外层 `<a>` 的本地化 `aria-label`（`PR`/`Issue`）成对返回。移除行内视觉隐藏文本节点后，原生复制、表格复制与消息引用都不会再泄漏 `Issue`/`PR`，且不依赖调用方靠注释记忆手动补 `aria-label`。
- **原地片段清洗 + 浏览器原生离屏 `innerText`**：由于 `range.cloneContents()` 克隆出的节点本身不带计算内联样式（无 `display: inline-flex` / `font-weight: 600`），`markdown-selection-copy.ts` 直接在克隆片段上做原地清洗（删除 `.katex` 之外的 chrome/装饰节点、拆除 Chip/布局壳子、补回 `<pre>` 换行、剥离噪音属性、为标题设置加粗），不维护 HTML 标签白名单；纯文本则在副本上把 `.katex` 替换为 TeX 定界符后，通过临时离屏节点读取浏览器原生 `innerText`，不手写纯文本序列化器。
- **共享 DOM 契约与事件顺序**：`markdown-selection-copy.ts` 持有 `MARKDOWN_DOM` 标记（包括直接挂在工具栏/按钮上的自包含 `data-markdown-copy-chrome`，以及与 `data-markdown-code-line` 并列的 `data-markdown-diff-line`）和纯 DOM 辅助函数，由 `message-quote-markdown.ts`、`message-quote-navigation.ts` 和 `markdown-table.tsx` 共同复用。冒泡监听器严格在 `useConversationTextSelection` 的捕获阶段守卫（对未水合行执行 `preventDefault` + `stopImmediatePropagation`）之后运行，并跳过 `defaultPrevented` 事件、可编辑控件以及不含 Chip/标题/内嵌控件/公式的普通正文。消息复制按钮与代码块复制按钮继续直接复制原始 Markdown/源码文本。

## 被否决的备选方案

- **在剪贴板 HTML 中为标题套一层 `<h3><strong>...</strong></h3>`**：虽然 Slack 必然加粗，但会导致 Turndown/Obsidian 及 Notion 导出 Markdown 产生双重加粗 `### **标题**`，并在标题块上附加多余的 bold 标记。
- **在新增处理器旁继续保留 `katex/contrib/copy-tex`**：`copy-tex` 不检查 `event.defaultPrevented`、原地修改 `Selection`、硬编码全局 `document`/`window`，还迫使新处理器做 `documentElement` 抢占 + `stopPropagation()` 并在多个测试文件中等待动态导入排空。
- **为复制监听器引入 Effect TS**：浏览器 `copy` 处理器必须在同步事件 tick 内读取 `Selection` 并写入 `clipboardData`；`packages/components` 对文档级监听器统一使用同步的 `(doc: Document) => () => void` 安装器而非 Effect fiber。

## 验证与限制

- 既有[渲染器测试](../../../../packages/components/tests/markdown-streaming-reparse.test.ts)验证 GitHub Chip 渲染（`aria-label` 与 `owner/repo#123` 文本），[选区测试](../../../../packages/components/tests/conversation-text-selection.test.tsx)验证消息引用与选区驻留，不再依赖 `katex/contrib/copy-tex`。
- 因 jsdom 缺少布局感知的 `innerText` 与真实剪贴板语义，已移除 jsdom 合成 `copy` 剪贴板用例；真实 Chromium/Electron 与 macOS Slack 桌面端粘贴验收尚未实测。
