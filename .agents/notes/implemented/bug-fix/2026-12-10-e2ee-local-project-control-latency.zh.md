# 加密工作区的同机项目目录控制仍走本地 IPC

Status: implemented
Translation: current

[English](2026-12-10-e2ee-local-project-control-latency.md)

## 摘要

加密工作区把文档平面强制为 cloud，导致“添加文件夹”选择器里的每次同机目录浏览、新建和 prepare-add 都走加密 Streams 写通道，而不是 Electron 本地 IPC。现在当宿主确认目标就是这台机器时，`local-project/control` 改走 `localProjects.control`；其他机器仍走加密 feature 通道。daemon 仍会把请求绑定到自己的 machine，并在操作涉及 workspace 时校验 workspace，项目内容不经过网络。代价是同机写操作不再经过加密写通道的签名请求与 claim；跨机器控制仍会经过。

## 决策

`WorkspaceTargetRouter` 依据 plane 选择本地 IPC，而 `RuntimeProvider` 在受保护内容下发布 `syncMode: 'cloud'`，因此按 plane 的路由看不到这台机器。`requestLocalProjectControl` 于是也把宿主标识的本地机器（`isLocalControlMachine`）视为本地。既有的 Electron `localProjects.control` IPC 会到达 daemon 的项目控制分发器，后者检查 machine，并在操作需要时解析或校验 workspace。

被否决的方案：

- 所有受保护请求继续走加密通道：只保留一条授权路径，但同机目录的每一步都要经历加密 prepare、传输和校验往返；新建文件夹需要两次。
- 只给读操作（`list-roots`/`browse-dir`）加快速路径：选择器延迟减半，但“新建文件夹”和“添加”仍然慢。
- 改走 `machineRpc.send`：daemon 的同机 machine RPC switch 会拒绝 `local-project/control`，因为该方法由专门的项目控制分发器提供。

## 限制与验证

本决定有意让同机项目文件系统控制绕过加密写通道的签名 ingress 和 claim。它依赖明文工作区已在使用的本地 IPC 边界，以及 daemon 在适用场景下的 machine/workspace 检查；这不是新的远程控制授权。对其他机器而言，`local-project/control` 仍是写通道远程方法。项目登记仍经过工作区 CRDT writer。

facade 测试覆盖同机 browse/create 通过 `localProjects.control`，以及远端机器仍走 RPC client。未做打包后的双设备延迟测量。

PR: [#4106](https://github.com/LodyAI/Lody/pull/4106)。
