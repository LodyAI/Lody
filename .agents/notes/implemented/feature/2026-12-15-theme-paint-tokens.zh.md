# 主题材质是组件 paint token，而不是宿主样式表

Status: implemented
Translation: current
Supersedes: [2026-12-25-extension-theme-styles.zh.md](../../archived/feature/2026-12-25-extension-theme-styles.zh.md)

[English](2026-12-15-theme-paint-tokens.md)

## 摘要

Aqua Classic 需要种子色板表达不出的渐变、高光、描边和投影。最初的实现让主题挂载一份带 `!important` 的宿主 DOM 选择器样式表：它只涂到属性碰巧匹配的元素，拍平了圆角几何，让禁用按钮保留高亮渐变，还会误伤 composer 按钮这类组件局部处理。现在主题声明 `tokens.paint`，宿主把它写到文档规定的 `--lody-paint-*` 根变量，组件 token 组带默认值读取。`themes[].styles` 已删除，主题不再选中宿主 DOM，新组件也会自动继承材质。

## 决定与证据

- **材质属于组件 token，不属于样式表。** Button、field、card、dialog、popup 和 sidebar 的 token 组以宿主默认值读取 `--lody-paint-*` 变量，沿用当前把运行时 VS Code 主题映射成语义色的同一通道。主题只提供自己改动的键；切换主题时这些根变量被替换并在失效后移除。
- **禁用态与局部意图仍归宿主。** 禁用 token 默认回退到启用态材质，保留库原有的「禁用只降透明度」规则，除非主题显式提供禁用 finish。组件局部的 `createTheme`（composer 动作按钮的纯墨色）会覆盖自身元素上的 token 组，全局主题材质不会误涂它。
- **字体让位于用户界面字体，几何按角色拆分。** 主题字体写入 `--lody-theme-font-*`，位于 `--lody-interface-font-family` 之下，而不是覆盖 `--font-sans`。没有消费者的全局 `radius` 与 `density` 字段已删除；button 组改为通过 `geometry` 暴露三档控件圆角，主题可以声明药丸形控件而不拍平宿主所有按钮。
- **选中仍只作用于当前窗口，`color-scheme` 跟随色板。** 该预览不会变成被保存的外观模式；宿主为 `system` 而系统解析为深色、扩展提供浅色主题时，宿主仍写入解析后的模式，让原生滚动条、焦点环和表单控件保持浅色。检查器只为 `sourceKey: 'workspace'` 的条目渲染开关，并经 `activatePluginTheme` / `deactivatePluginTheme` 驱动，机器 catalog 条目无法占用宿主色板。

## 放弃的方案

- **把扩展主题存成一种外观模式。** 扩展条目会随工作区 catalog 被安装、禁用和替换；持久化主题 id 需要为每种转换定义回退，还会把宿主不拥有的主题喂给原生窗口外框。
- **保留只声明自定义属性的主题 CSS。** 即使只允许 `--lody-*` 变量声明，变量词表仍会脱离组件所有权；宿主直接从 manifest 数据写入变量，无需加载主题 CSS。顶层 `styles` 只继续服务扩展自有标记，不用于主题。
- **让扩展在检查器里自己切换主题。** 已移除的 `chooseTheme` 属性会为宿主无法控制的条目调用宿主回调。

## 限制

Aqua 的 paint 值移植自 Igor Duca 的 MIT 许可 Aqua registry；许可证随 manifest 放在 `packages/components/src/plugins/builtins/aqua/LICENSE`，应用内生成的第三方署名清单仍需在全新安装后重新生成才会列出它。
