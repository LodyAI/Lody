# 谁可以请求恢复工作区模块加载

Status: implemented
Translation: current
PR: [#4390](https://github.com/LodyAI/Lody/pull/4390)

[English](2026-12-14-workspace-startup-imports.md)

## 摘要

登录页预热与首次打开工作区可能等待同一个布局文件。下载一失败就刷新会丢掉表单输入，根组件开始渲染就停止恢复又会让冷启动卡住。首个可用工作区布局提交前，只有当前使用模块的组件可以请求恢复。宿主决定是否刷新。

## 决策

保留[布局交接](../feature/2026-10-19-boot-shell-layout-handoff.zh.md)的独立职责。重定向时 Suspense 可能隐藏或保留启动壳，无法从壳是否可见判断刷新是否安全。

路由上下文可选地传入宿主接口。运行时真正使用模块时才处理导入失败。如果连创建运行时的调用也一起捕获，业务错误就可能触发刷新。布局导入失败后，只有实际提交的错误视图可以请求恢复，卸载时撤销请求。移动端外层布局可能早于可见内容栈提交，使用栈的路由由内容栈报告就绪。未提供接口的宿主保留原有局部错误处理。

## 验证

[布局测试](../../../../packages/components/tests/preloaded-main-layout.test.tsx)覆盖请求撤销与替代页面。[预热重试测试](../../../../packages/components/tests/preloaded-main-layout-retry.test.ts)覆盖预加载失败。这些组件测试无法验证宿主的缓存策略和重试额度。
