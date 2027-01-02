# 设置导航按用途分组，并引入子页面

Status: implemented
Translation: current

[English](2026-12-03-settings-navigation.md)

## 摘要

设置导航曾有 19 个入口、三个分组：个人、工作区（14 个入口，混着管理、机器、Agent
配置、报表和清单）和其他。owner 要求入口更少、像 Linear 那样渐进暴露复杂度、像 VS Code
那样可以搜索。现在导航是：个人（账号入口行、偏好设置）、工作区（通用、成员、机器、
项目）、Agent（AI Providers、需开 Beta 的 Lody Agent、MCP、角色、Prompt、记忆）、用量与
账单（AI 用量、账单），以及无标题的关于。键盘快捷键、GitHub 连接、分享链接管理、导入 / 导出
成为从上级页面一行进入的子页面；外观并入偏好设置，不常改的设置收在默认折叠的“高级”里。
搜索和“未配置 Provider”小圆点是后续单独的改动。

## 决定与落选方案

- **按用途和频率分组，不按归属。** 最初方案按归属把个人和工作区分开。owner 否掉了只有两项的
  分组（只含机器和项目的“运行环境”），并把整个工作区组放到 Agent 之前，因为邀请成员、改
  工作区名称很常用。给 Agent 组整体标“工作区共享”的想法也否掉了：机器、角色、Prompt 都可以
  私有，所以共享状态按每条记录显示。
- **个人组有标题，账号入口是一行导航。** 账号与偏好设置是并列的两页：顶部曾经无标题，
  头像 + 用户名的账号入口看起来像资料头，紧贴其下的偏好设置像它的子项。桌面给这组加
  「个人」标题，并在账号行尾加 chevron（移动端账号卡片已有）；移动端列表的账号卡片
  在分组列表之上，故不画这个标题。换序不解决误读：账号行会夹在偏好设置与「工作区」
  标题之间，看起来属于工作区。
- **不设“其他”分组。** owner 提议把关于、AI 用量、账单放进“其他”。下面的调研没有找到用兜底
  分组的产品，剩余项都进有名字的分组。账单和用量合为“用量与账单”（Sentry 的分法），关于单独
  放在最底部。
- **成员单独成页**，与 Linear、Vercel、Sentry、PostHog、Supabase、Stripe 一致，邀请按钮在
  这一页。
- **偏好设置保留为导航入口**，不收进账号卡片：本地版没有账号卡片，而偏好设置是最常改的一页。
  改为打开设置时默认停在偏好设置。
- **Lody Agent 保留独立入口**，在 AI Providers 之后。曾提议收成子页面后又撤回：它是一整套
  配置流程，而且只有开了开发者模式和它的 Beta 才出现。
- **“Provider”只有一个意思。** Agents 改名 AI Providers；Lody Agent 里的模型账号也是
  Provider，所以那一页沿用这个词。zh_CN 文案用 Provider 取代“提供商”。
- **子页面保留路由和深链接名。** `/settings/github` 是 GitHub 授权的回跳地址，必须继续可用；
  `lody://settings/<tab>` 的名字是公开词汇。

## 调研（2026-12-03，官方文档与源码）

- 账单总在工作区或管理员一侧、该组靠后的位置，通常只给管理员（Linear、Notion、Plane、
  Cal.com、GitHub、Vercel）；也有放到网页后台的（Slack、Figma、Cursor、Zed）。
- 用量挨着账单（Slack、Cursor、monday、Sentry 的“Usage & Billing”），或者是任何成员都能看的
  顶级页面（Vercel、Sentry Stats）。
- 关于/版本通常在应用或帮助菜单里（VS Code、Slack、Figma、Cursor、Claude）；放在设置里的都在
  最底部（Discord、Outline、Raycast）。
- 搜索是大型桌面设置的标配（VS Code、Zed、Raycast、Discord）。

## 局限

Lody 不按角色隐藏入口：普通成员仍能打开账单，并看到由谁管理。偏好设置“高级”里放哪些项由实现者
决定，在设计中经 owner 过目。Storybook 布局测试已更新，但未在编写环境中运行。各页内部的行写法见
[设置页行写法](2026-09-26-settings-row-grammar.zh.md)。
