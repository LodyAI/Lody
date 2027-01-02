# 移动端 HTML 文件与聊天附件预览

Status: implemented
Translation: current
PR: [#1525](https://github.com/LodyAI/Lody/pull/1525)

[English](2026-10-13-mobile-html-preview.md)

## 摘要

移动端 HTML 文件此前默认显示源码，WebKit 又因不支持 credentialless iframe 而无法使用现有的脚本预览。现在会话文件查看器与项目文件浏览器默认预览完整 HTML，眼睛按钮可切换回原始源码。WebKit 的初始预览在空沙箱内展示内联 HTML/CSS 与嵌入媒体。桌面端聊天附件会在隔离的页面中自动运行内联脚本，即使没有实时文件路径，也能显示由脚本生成的界面。

## 决策与职责

会话文件查看器在支持 credentialless 的浏览器中保留现有 Managed Preview。移动端与桌面端会话文件标签页现在均默认预览（本记录最初落地时桌面端默认显示源码）。`ReadOnlyHtmlPreview` 负责兼容 iframe，`buildReadOnlyHtmlPreviewDocument` 负责文档策略。移动端独立项目浏览器默认只读，在支持的引擎上，用户可以为当前文档选择“运行脚本”，无需会话批注上下文。

只读文档移除脚本、嵌套文档、模板、刷新标签、跳转属性和 SVG 属性修改。CSP 禁止脚本与网络资源，空 iframe 沙箱独立禁止脚本、表单、同源访问、弹窗和顶层跳转。没有采用直接移除可执行预览 credentialless 检查的方案，因为不透明来源本身不能隔离任意自导航请求的凭据。原有可执行路径及其限制见[浏览器行为](../../../docs/sessions-browser.md)。

本地项目读取此前会丢失传输返回的文本截断标记。现在 provider 和查看器转换都会保留该标记，截断 HTML 仅显示源码。不改变传输上限、文件授权、传输协议或原生壳能力。本次仅涉及普通 React 和文档转换，不需要 Effect 生命周期迁移。

## 附件弹窗补漏（2026-10-14）

PR #1525 未覆盖 `SessionFilePreviewDialog`：聊天附件无法打开实时文件或已有／已报告的浏览器目标时，会回退到这个弹窗。该面板此前只渲染 Markdown，因此合并后移动端 HTML 附件仍可能显示源码且没有小眼睛。此前两个浏览器场景没有验证这第三个入口。

网页端和移动端的附件面板默认用相同的只读组件预览完整 HTML，眼睛按钮放在复制按钮旁。复制始终返回原始文本，截断 HTML 仅显示源码。读取、授权与已有的附件跳转路径不变。

## 移动端附件 Sheet（2026-10-14）

这个共用预览入口的 HTML、Markdown 和纯文本统一使用移动端近全屏底部 Sheet。复用 `@lody/ui` Drawer，由 `useIsMobile` 选择。桌面端会话使用侧栏标签页，没有侧栏的宿主保留居中 Dialog。移动面板约占 94dvh，同时避开顶部与底部安全区，标题栏固定，正文独立滚动，HTML 填满剩余高度。使用 Drawer 自己的 Title 和 Close，保证可访问名称和关闭行为绑定正确的模态上下文。图片图库和实时会话／项目查看器属于其他独立界面。浏览器验收覆盖 HTML／源码切换、Markdown／纯文本 Sheet 的尺寸与关闭，以及桌面弹窗。

[附件验收场景](../../../../packages/components/tests/e2e/session-file-preview-acceptance.spec.ts)覆盖真实面板、剪贴板原文、Sheet 尺寸、关闭和截断。[查看器验收场景](../../../../packages/components/tests/e2e/code-collab-stories-smoke.spec.ts)覆盖移动端显式启用脚本。浏览器测试未覆盖原生设备行为。

## 桌面端单文件预览

只读预览会移除构建页面的内联脚本。在 Electron 中直接换用现有的可执行 `srcdoc` 仍然会留下空白页面，因为它会继承应用渲染进程的脚本策略。固定地址 `lody-html-preview://static/index.html` 提供带独立策略的引导页，保留应用的 CSP，也无需授权访问本地文件树。预览框提供一次性消息端口，父页面可以通过该端口发送文档，避免向通配来源的窗口发送 HTML。

没有 `allow-forms` 时，Chromium 的沙箱连本地提交事件也会阻止。桌面预览允许这些事件，先让页面自行取消提交，再处理剩余的导航请求。CSP 仍禁止向任何地址提交表单。[附件测试](../../../../packages/components/tests/session-file-card.test.tsx)覆盖脚本渲染、本地提交和预览销毁。[协议测试](../../../../apps/electron/src/main/services/local-html-preview.test.mjs)覆盖响应策略和本地文件隔离。
