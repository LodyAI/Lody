import type { Meta, StoryObj } from '@storybook/react';
import { GenuiCapabilitiesContext } from '@/components/ai-gui/genui/genui-capabilities-context';
import { MarkdownRenderer } from '@/components/ai-gui/markdown-renderer';

const meta = {
  title: 'AI GUI/GenUI Inline Tags',
  component: MarkdownRenderer,
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <GenuiCapabilitiesContext.Provider
        value={{
          openFile: (path: unknown, opts?: unknown) => {
            // eslint-disable-next-line no-console -- storybook only
            console.log('lody.openFile', path, opts);
          },
          openSession: (target: unknown) => {
            // eslint-disable-next-line no-console -- storybook only
            console.log('lody.openSession', target);
          },
          openToday: (target?: unknown) => {
            // eslint-disable-next-line no-console -- storybook only
            console.log('lody.openToday', target);
          },
        }}
      >
        <Story />
      </GenuiCapabilitiesContext.Provider>
    ),
  ],
} satisfies Meta<typeof MarkdownRenderer>;

export default meta;
type Story = StoryObj<typeof meta>;

const checkTable = `| 检查项 | 负责人 / 依据 | 位置 / 上下文 | 状态 |
|---|---|---|---|
| CLI tests 1/2 | <Avatar name="Ada Lovelace" size="mini" /> <Citation index={1} href="https://www.rfc-editor.org/rfc/rfc9110" label="RFC 9110" /> | <FileRef path="apps/cli/src/mcp/skills/server.test.ts" line={18} /> | <Icon name="circle-x" color="danger" /> 失败 |
| Lint & Spec | <Avatar name="林晓" size="mini" /> 按 <Kbd keys="⌘+Shift+P" /> 重跑 | <TodayRef date="2027-01-01" /> · <SessionRef id="sess_3041">PR #3041</SessionRef> | <Icon name="check" color="success" /> 通过 |`;

const prose = `部署已完成 <Icon name="check" color="success" />（快捷键 <Kbd keys="⌘+K" /> 呼出面板，详见规范 <Citation index={1} href="https://www.rfc-editor.org/rfc/rfc9110" label="RFC 9110" title="HTTP Semantics (STD 97)" />），负责人 <Avatar name="Ada Lovelace" size="mini" />，改动见 <FileRef path="packages/components/src/components/ai-gui/genui/genui-content.tsx" line={440} />，关联讨论 <SessionRef id="sess_42">GenUI 评审</SessionRef> 与今日计划 <TodayRef date="2027-01-01" />，两个服务在线 <Badge tone="success">running</Badge>。`;

export const InTable: Story = {
  args: { text: checkTable },
};

export const InProse: Story = {
  args: { text: prose },
};

export const StreamingPartial: Story = {
  args: { text: 'status: <Icon name="x-ci', isStreaming: true },
};
