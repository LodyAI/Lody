import type { Meta, StoryObj } from '@storybook/react';
import { useEffect, useState } from 'react';
import { GenuiCapabilitiesContext } from '@/components/ai-gui/genui/genui-capabilities-context';
import { GenuiSurface } from '@/components/ai-gui/genui/genui-surface';
import { MarkdownRenderer } from '@/components/ai-gui/markdown-renderer';

const meta = {
  title: 'AI GUI/GenUI Surface',
  component: GenuiSurface,
  tags: ['autodocs'],
} satisfies Meta<typeof GenuiSurface>;

export default meta;
type Story = StoryObj<typeof meta>;

const interactive = `{@state const [value, setValue] = useState(65)}
{@state const [enabled, setEnabled] = useState(true)}
<Card>
  <Column gap={8}>
    <Row>
      <Heading level={4}>Progress</Heading>
      <Badge tone={enabled ? 'success' : 'neutral'}>{enabled ? 'On' : 'Off'}</Badge>
    </Row>
    <Slider value={value} min={0} max={100} disabled={!enabled} onChange={(n) => setValue(n)} />
    <Row>
      <Switch checked={enabled} onCheckedChange={(v) => setEnabled(v)} />
      <Button onClick={() => setValue(65)}>Reset</Button>
    </Row>
  </Column>
</Card>`;

export const Interactive: Story = {
  args: { code: interactive },
};

export const Broken: Story = {
  args: { code: '<Card><unclosed' },
};

const streaming = `{@state const [value, setValue] = useState(65)}
<Card>
  <Column gap={8}>
    <Row>
      <Heading level={4}>Progress</Heading>
      <Badge tone="success">live</Badge>
    </Row>
    <Slider value={value} min={0} max={100} onChange={(n) => setValue(n)} />
    <Row>
      <Button onClick={() => setValue(65)}>Re`;

/** A fence still being written: committed nodes mount, the tail waits. */
export const Streaming: Story = {
  args: { code: streaming, streaming: true },
};

const streamingFence = `前缀文字。

\`\`\`genui
{@state const [value, setValue] = useState(65)}
<Card>
  <Column gap={8}>
    <Slider value={value} min={0} max={100} onChange={(n) => setValue(n)} />
    <Row>
      <Button onClick={() => setValue(6`;

const closedFence = `${streamingFence}5)}>Reset</Button>
    </Row>
  </Column>
</Card>
\`\`\``;

/** The real dispatch path: an unclosed ```genui fence inside markdown. */
export const InMarkdownStream: Story = {
  args: { code: streamingFence },
  render: () => <MarkdownRenderer text={streamingFence} isStreaming />,
};

export const InMarkdownClosed: Story = {
  args: { code: closedFence },
  render: () => <MarkdownRenderer text={closedFence} />,
};

const brokenFence = `前文。

\`\`\`genui
<Card><Slider value={v
\`\`\`

后文。`;

/** A fence that cannot mount degrades to its own code block, never an error. */
export const InMarkdownBroken: Story = {
  args: { code: brokenFence },
  render: () => <MarkdownRenderer text={brokenFence} />,
};

const mockSchematicDoc = `分层架构示意图：

\`\`\`genui
<Mock>
  <Mock:Row>
    <Mock:Box tone="mid" label="Desktop" sub="Electron shell" />
    <Mock:Box tone="mid" label="CLI & MCP" sub="Local daemon" />
    <Mock:Box tone="mid" label="Mobile" sub="iOS & Android" />
  </Mock:Row>
  <Mock:Box tone="band" label="Platform Contracts & Shared UI" />
  <Mock:Row>
    <Mock:Box tone="soft" label="SQLite + Loro" sub="Local-first state" hint="Offline ready" />
    <Mock:Box tone="faint" label="Cloud Relay" sub="Optional E2EE sync" hint="Zero-knowledge" />
  </Mock:Row>
</Mock>
\`\`\``;

export const MockSchematic: Story = {
  args: { code: mockSchematicDoc },
  render: () => <MarkdownRenderer text={mockSchematicDoc} />,
};

const liveDoc = `进度卡片：

\`\`\`genui
{@state const [value, setValue] = useState(65)}
<Card>
  <Column gap={8}>
    <Row>
      <Heading level={4}>Progress</Heading>
      <Badge tone="success">live</Badge>
    </Row>
    <Slider value={value} min={0} max={100} onChange={(n) => setValue(n)} />
    <Row>
      <Button onClick={() => setValue(65)}>Reset</Button>
    </Row>
  </Column>
</Card>
\`\`\`

收尾文字。`;

function LiveStream() {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (n >= liveDoc.length) return;
    const t = setTimeout(() => setN((v) => Math.min(v + 2, liveDoc.length)), 24);
    return () => clearTimeout(t);
  }, [n]);
  const done = n >= liveDoc.length;
  return <MarkdownRenderer text={liveDoc.slice(0, n)} isStreaming={!done} />;
}

/** The fence types in character by character; elements mount as tags close. */
export const StreamingLive: Story = {
  args: { code: liveDoc },
  render: () => <LiveStream />,
};

const sendPromptDoc = `试试下面的卡片：

\`\`\`genui
<Card>
  <Column gap={8}>
    <Heading level={4}>Ask the agent</Heading>
    <Row gap={8}>
      <Button onClick={() => lody.sendPrompt('Summarize this PR')}>Summarize PR</Button>
      <Button onClick={() => lody.sendPrompt('Fix the failing checks')}>Fix CI</Button>
    </Row>
  </Column>
</Card>
\`\`\``;

/** `lody.sendPrompt` rides the host's ordinary send path (logged here). */
export const LodySendPrompt: Story = {
  args: { code: sendPromptDoc },
  render: () => (
    <GenuiCapabilitiesContext.Provider
      value={{
        sendPrompt: (prompt: unknown) => {
          // eslint-disable-next-line no-console -- storybook only
          console.log('lody.sendPrompt', prompt);
        },
      }}
    >
      <MarkdownRenderer text={sendPromptDoc} />
    </GenuiCapabilitiesContext.Provider>
  ),
};
