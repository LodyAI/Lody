# Bot 何时发出回复

Status: implemented
Translation: current

[English](2026-12-29-bot-visible-replies.md)

## 摘要

Bot 聊天中隐藏的普通助手文本曾出现在通知预览和外部会话里。子任务结束一轮，也可能让 Bot 在用户要求的结果就绪前发出汇报。现在只有 Bot 明确发出的消息能提供回复内容。是否值得发言仍由模型判断，打扰是否减少、交付是否及时还需要用真实对话验证。

## 决策

[Ludamn 对 Claude Project 的分析](https://x.com/ludamn513/status/2137524128374784121)来自社区逆向研究。值得借鉴的是把收到结果、向人发言、发送通知分开。在 `85761a0ce6` 上用合成回合验证时，只有普通文本的回复在 Bot 聊天中不可见，却同时出现在通知摘录和模拟飞书私聊里。两种文本并存时，聊天和飞书显示正式消息，通知仍摘取隐藏文本。

[聊天界面](../../../../packages/components/src/components/bot/bot-stream-model.ts)、[通知摘录](2026-10-23-notification-reply-preview.zh.md)和[连接器](../../../../apps/cli/src/automations/connectors/dispatch.ts)现在都从 `bot_message` 提取回复内容。工具名无法证明派发成功，也无法保证后续有人跟进。后台回合可以直接静默，无需额外工具。外部渠道收到直接消息却未答复时，工作项显示阻塞。触发器读不到输出时按读取失败处理，与正常静默区分。系统报错、权限请求、通知资格和同事请求的私有草稿仍各自处理。

## 2026-12-29 负责人确认的汇报原则

- [Bot 主聊天](../../../../apps/cli/src/bot/bot-system-prompt.md)直接回答用户的问题，只在交付所需结果或里程碑、请求必要决策或说明无法自行解决的阻塞时主动发言。
- [外部聊天](../../../../apps/cli/src/bot/bot-channel-system-prompt.md)中的收件人看不到桌面派发记录，开始耗时工作时额外简短确认一次。
- [触发器](../../../../apps/cli/src/bot/bot-trigger-system-prompt.md)在满足所有者设定的条件时交付约定的摘要或提醒，其余情况保持安静。

用户要求“开 PR 后给我链接”，CI 仍在运行时就能交付。用户要求“CI 通过后给我链接，别合并”，还需要有执行者跟进或成功登记[等待条件](../../../../apps/cli/src/automations/README.md)。同一个位置的新登记会替换旧登记，并行等待要分别使用不同的键。仅凭子对话空闲或看板分栏，无法判断哪种要求已经满足。

## 证据与局限

[通知](../../../../apps/cli/tests/message-handler-terminal-cleanup.test.ts)、[渠道](../../../../apps/cli/src/automations/connectors/feishu-channel-service.test.ts)和[触发器](../../../../apps/cli/src/automations/connectors/connectors.test.ts)测试覆盖已保存的回合和模拟投递。模型是否遵循提示词、真机能否收到消息仍未验证。并行任务和直接提问漏答的[评估方案](../../proposed/feature/2026-11-11-project-coordinator-mode.zh.md#评估工作区-bot-的回复)仍待验证。
