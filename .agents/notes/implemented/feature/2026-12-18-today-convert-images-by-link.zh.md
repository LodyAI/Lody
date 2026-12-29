# Today 任务用链接传递图片，并附一句取图说明

Status: implemented
Translation: current

[English](2026-12-18-today-convert-images-by-link.md)

## 摘要

「转换为任务」会丢掉被转换节点下的所有图片，因为提示词序列化没有图片行。owner 要求任务带上
节点里的全部内容，且不重新上传图片。现在图片写成 `![替代文字](<节点链接>)` 行，Agent 通过已有的
`getImage` 动作取图。Agent 无法自己知道 Today 链接可以取图，所以 owner 批准在这个入口加一句常驻
Agent 文案，是[提示词不含流程](../simplification/2026-11-11-agent-prompts-without-workflow.zh.md)的例外。

## 决定

- 链接在工作区有 https 网页链接时用它，否则用带 `focus` 的 `lody://today` 链接；Node 与 Rust 的
  `getImage` 都接受这两种形式，与 `read` 输出写的形式相同。
- `TODAY_CONVERT_IMAGE_HINT` 只在提示词含图片时追加一次。它陈述事实（这些行是 Lody Today 图片），
  并写明取图的工具与 CLI，不加入审查或核对步骤。
- `lody_today` 的说明写明：读取结果和任务中的 `![alt](link)` 行是图片，`getImage` 可以取回，
  直接读 Today 的 Agent 也能知道这一点。
- 弹窗以缩略图显示图片。只保存在另一台机器上的本地图片会显示警告并提供改选那台机器，绝不悄悄复制：
  在机器之间搬运字节会绕过守护进程存储的边界。

## 备选方案

- 把图片重新上传为对话附件：owner 否决，存储重复，加密工作区还要多一条密钥路径。
- 不加说明：被否决，没有说明时 Agent 会把这行当成失效链接或普通文字。

## 验证

`packages/components/tests/today-block-selection.test.ts` 固定提示词内容，
`packages/components/tests/e2e/today-convert.spec.ts` 在真实浏览器里检查弹窗与提示词，Node 的
`today-service.test.ts` 与 Rust 的 `mcp_today_schedule_preview_runtime_e2e.rs` 用两种链接取回图片。
