# 将工作区外框收为薄包边

Status: implemented
Translation: current

[English](2026-10-23-thin-workspace-frame.md)

## 摘要

工作区页面原有的 8px 间距让内容看起来像悬浮卡片。启动页和工作区现在共用 5px 间距和 14px 圆角。macOS 窗口按钮的位置取决于有无最左侧导航栏，收起二级列表或切页时保持不动。

## 几何与职责

`WORKSPACE_FRAME_CSS` 通过 `--lody-frame-gutter` 为启动页和 `WorkspaceCard` 统一设置间距，默认圆角与 `radius.large` 相同。常规页面通过投影和 `::after` 高光与窗口底色分隔。有最左侧导航栏时，`WorkspaceColumns` 统一裁切所有栏的圆角，靠底色区分区域。见[启动框架与交接](../../../docs/components-package.md#startup-frame-and-handoff)。

常规窗口按钮从 (16, 16) 开始。显示 60px 导航栏时，首颗按钮从 (6, 10) 开始，三颗按钮中心位于 y=17。二级列表、对话和右侧面板的顶栏高 34px，中心位于 y=22。

没有采用只在侧栏收起时移动原生按钮的方案，因为窗口控件会在布局操作时跳动，而且渲染层状态必须跨到 Electron 主进程。保留 8px 间距再把页面控件抬到 y=23，则 28px 按钮与画布边缘之间只剩 1px。把所有页面顶栏抽到新的窗口级 slot 也能统一坐标，但它会把一次视觉修正扩大为跨页面所有权迁移，并不能改善已经确认的薄包边构图。

## 验证

浏览器测试会比较启动外框和真实 `WorkspaceCard` 的布局，并在收起和展开二级列表时检查导航栏宽度与按钮占位。原生按钮的位置和点击区域需在 macOS 上验证。

本修正仅部分替换此前[启动外框交接决定](../feature/2026-10-19-boot-shell-layout-handoff.zh.md)记录的几何；其中关于启动所有权和就绪条件的保证仍然有效。
