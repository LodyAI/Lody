# 扩展主题携带仅在选中时存在的样式

Status: implemented
Translation: current
Archived: 2026-12-15

[English](2026-12-25-extension-theme-styles.md)

## 摘要

Aqua 是第一个主题不只是配色的内置客户端扩展：它的按钮、侧边栏和开关都是种子色板表达不出的渐变材质。因此 `themes[].styles` 让 manifest 指明随包分发的 CSS，由外观注册表在该主题生效时挂载、失效时移除。选中状态只留在当前窗口，它是扩展外观的预览，不是第五种被保存的外观。

## 决定与证据

- **按主题的样式，而不是注册期样式。** 顶层 `styles` 资源的生命周期与扩展注册一致，适合扩展页面自用的标记，不适合主题：未生效的主题会把宿主也涂上。`createPluginAppearance` 在工作区被接纳时就读出所有 `themes[].styles` 资源，但只有 `select()` 挂载对应的 `<style>` 节点，所以切换主题不产生资源读取。
- **先挂载后卸载。** `select()` 先挂载新主题的节点，再移除旧的，因此切换期间不会出现两者都没画上的帧。所有样式仍经 `insertRule('@layer lody-plugin {...}')` 进入，资源里多出的闭合花括号无法溢出到相邻层。
- **有插件色板时 `color-scheme` 以它为准。** 宿主是 `system`、系统解析为深色，而扩展提供浅色主题时，`color-scheme: light dark` 会让浅色页面里的原生滚动条、焦点环和表单控件保持深色。现在 `theme-provider.tsx` 在插件色板生效时写入解析后的模式。

## 放弃的方案

- **把扩展主题存成一种外观模式。** 扩展条目会随工作区 catalog 被安装、禁用和替换；持久化的主题 id 要为每种转换定义回退，还会把宿主并不拥有的主题喂给原生窗口外框。窗口内的预览让 `next-themes` 继续独占持久化。
- **把材质做成 token。** 渐变节点、内嵌高光和按变体区分的文字色属于绘制，不是 token；`pluginThemeTokens` 仍是宿主直接读取的那一小部分。
- **让扩展在检查器里自己切换主题。** 已移除的 `chooseTheme` 属性会为宿主无法控制的条目调用宿主回调。现在检查器只给 `sourceKey: 'workspace'` 的条目渲染开关，并且只经 `activatePluginTheme` / `deactivatePluginTheme` 驱动，机器 catalog 的条目无法占用宿主色板。

## 限制

Aqua 的 CSS 移植自 Igor Duca 的 MIT 许可 registry，许可证随资源放在 `packages/components/src/plugins/builtins/aqua/LICENSE`，插件 README 也指向它。它暂未进入应用内生成的第三方署名清单，该清单需要在全新安装后重新生成。
