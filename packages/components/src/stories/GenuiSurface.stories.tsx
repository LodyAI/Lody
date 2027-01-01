import type { Meta, StoryObj } from '@storybook/react';
import { useEffect, useState } from 'react';
import { GenuiCapabilitiesContext } from '@/components/ai-gui/genui/genui-capabilities-context';
import { createGenuiHtmlActiveRegistry } from '@/components/ai-gui/genui/genui-html-document';
import { GenuiHtmlSurface } from '@/components/ai-gui/genui/genui-html-surface';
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

const workbench = `const PLANS = [
  { value: 'starter', label: 'Starter', price: 24 },
  { value: 'pro', label: 'Pro', price: 68 },
  { value: 'scale', label: 'Scale', price: 180 },
]
const [plan, setPlan] = useState('pro')
const [seats, setSeats] = useState(8)
const [annual, setAnnual] = useState(true)
const active = PLANS.find((p) => p.value === plan) ?? PLANS[0]
const months = annual ? 10 : 12
const annualTotal = active.price * months * seats
const comparison = PLANS.map((p) => ({ name: p.label, cost: p.price * months * seats }))

<Card title="Team Capacity & Cost Estimator" subtitle="Derived values, controls, chart, and interactive table.">
  <Column gap={12}>
    <Row justify="between" align="center">
      <SegmentedControl value={plan} onChange={setPlan} options={PLANS} />
      <Badge tone={annual ? 'success' : 'neutral'}>{annual ? '2 months free' : 'Monthly'}</Badge>
    </Row>
    <Slider label="Seats" value={seats} min={1} max={50} onChange={setSeats} />
    <Switch checked={annual} onChange={setAnnual}>Annual billing</Switch>
    <Grid cols={2} gap={12}>
      <Stat label="Annual Total" value={\`$\${annualTotal.toLocaleString()}\`} tone="accent" />
      <Stat label="Per Seat / mo" value={\`$\${Math.round(annualTotal / 12 / seats)}\`} caption={\`\${seats} seats · \${active.label}\`} />
    </Grid>
    <Chart type="bar" xKey="name" series={[{ dataKey: 'cost', label: 'Annual Cost', valuePrefix: '$' }]} data={comparison} />
    <Table compact>
      <Table:Row header>
        <Table:Cell>Tier</Table:Cell>
        <Table:Cell align="end">Annual</Table:Cell>
      </Table:Row>
      {PLANS.map((p) => (
        <Table:Row key={p.value} selected={p.value === plan} onClick={() => setPlan(p.value)}>
          <Table:Cell><Text weight="medium">{p.label}</Text></Table:Cell>
          <Table:Cell align="end"><Text tabular>$\${(p.price * months * seats).toLocaleString()}</Text></Table:Cell>
        </Table:Row>
      ))}
    </Table>
  </Column>
</Card>`;

export const InteractiveWorkbench: Story = {
  args: { code: workbench },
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

const timelineDoc = `我会这样调度 AI Agents：

\`\`\`genui
<Timeline
  title="GA Critical Path"
  columns={['12/1', '12/2', '12/3', '12/4', '12/5', '12/6', '12/7', '12/8']}
  rows={[
    { label: 'Agent A', subtitle: 'Runtime 分发', start: '12/1', end: '12/3', tone: 'slate' },
    { label: 'Agent B', subtitle: 'Control RPC', start: '12/1', end: '12/3', tone: 'slate' },
    { label: 'Agent C', subtitle: 'Onboarding', start: '12/1', end: '12/4', tone: 'slate' },
    { label: 'Agent D', subtitle: 'Sorbet 稳定性', start: '12/1', end: '12/5', tone: 'slate' },
    { label: 'Agent E', subtitle: 'Sandbox / E2E', start: '12/1', end: '12/6', tone: 'slate' },
    { label: 'Integration', subtitle: '双仓库集成', start: '12/3', end: '12/6', tone: 'teal' },
    { label: 'Dogfood', subtitle: '实际使用验证', start: '12/5', end: 6.7, tone: 'teal' },
  ]}
  milestones={[{ at: '12/8', label: 'GA', tone: 'teal' }]}
  caption="五条独立研发线，逐步进入集成与实际使用验证，而不是等待所有开发工作结束后才开始测试。"
/>
\`\`\``;

export const TimelineSchedule: Story = {
  args: { code: timelineDoc },
  render: () => <MarkdownRenderer text={timelineDoc} />,
};

const evolutionFlowDoc = `\`\`\`genui
<Flow title="Lody Plugin System 的演进">
  <Flow:Node variant="plain" title="Paseo 的启发" subtitle="Agent Workspace 可以被深度扩展" />
  <Flow:Arrow />
  <Flow:Node
    variant="outlined"
    title="早期 Lody Plugin System"
    subtitle="动态代码 · SDK · Runtime · Distribution · Trust"
    note="逐渐演变为通用插件平台"
  />
  <Flow:Arrow label="架构收敛 / #3735" />
  <Flow:Split>
    <Flow:Node
      title="Internal Extensions"
      items={['静态注册', 'UI 扩展点', '业务 RPC', '内部能力解耦']}
    />
    <Flow:Node
      title="Portable Workflows"
      items={['Roles', 'Prompt Shortcuts', 'Schedules', '社区资源共享']}
    />
  </Flow:Split>
  <Flow:Node variant="subtle" subtitle="MCP / ACP 继续承担独立的外部执行扩展能力" />
</Flow>
\`\`\``;

export const EvolutionFlow: Story = {
  args: { code: evolutionFlowDoc },
  render: () => <MarkdownRenderer text={evolutionFlowDoc} />,
};

const errorPropagationDoc = `\`\`\`genui
<Flow subtitle="此前已发生的错误传播">
  <Flow:Node variant="subtle" title="CodeMode State Owner" />
  <Flow:Arrow />
  <Flow:Node variant="subtle" title="Context XML Rendering" />
  <Flow:Arrow />
  <Flow:Node variant="subtle" title="Invalid / Duplicate Entry" />
  <Flow:Arrow tone="danger" />
  <Flow:Node variant="outlined" tone="danger" title="Entire Run Failed" />
</Flow>
\`\`\``;

export const ErrorPropagationFlow: Story = {
  args: { code: errorPropagationDoc },
  render: () => <MarkdownRenderer text={errorPropagationDoc} />,
};

const decisionFlowDoc = `\`\`\`genui
<Flow gap={0}>
  <Flow:Node width="auto" variant="subtle" title="Internal Failure" />
  <Flow:Arrow variant="line" />
  <Flow:Node width="auto" variant="outlined" title="是否影响核心执行正确性？" />
  <Flow:Split labels={['否', '是']}>
    <Flow:Node variant="tinted" tone="success" title="Warning / Feedback" subtitle="继续当前 Run" />
    <Flow:Node variant="tinted" tone="warning" title="Scoped Failure" subtitle="终止最小受影响范围" />
  </Flow:Split>
  <Flow:Split from={1}>
    <Flow:Node variant="outlined" title="Task / Run Failed" subtitle="Session 仍可使用" />
    <Flow:Node variant="tinted" tone="danger" title="Session Blocked" subtitle="仅不可安全继续时" />
  </Flow:Split>
</Flow>
\`\`\``;

export const DecisionFlow: Story = {
  args: { code: decisionFlowDoc },
  render: () => <MarkdownRenderer text={decisionFlowDoc} />,
};

const illustratedListDoc = `\`\`\`genui
<Card>
  <Column gap={14}>
    <Row wrap={false} gap={16} align="center">
      <svg viewBox="0 0 84 52" width="84" height="52" role="img" aria-label="new_session">
        <rect x="2" y="14" width="24" height="34" rx="4" fill="currentColor" fill-opacity="0.06" stroke="currentColor" stroke-opacity="0.35" />
        <rect x="30" y="14" width="24" height="34" rx="4" fill="currentColor" fill-opacity="0.06" stroke="currentColor" stroke-opacity="0.35" />
        <rect x="58" y="14" width="24" height="34" rx="4" fill="currentColor" fill-opacity="0.06" stroke="currentColor" stroke-opacity="0.35" />
        <line x1="14" y1="2" x2="14" y2="11" stroke="currentColor" stroke-opacity="0.45" />
        <line x1="42" y1="2" x2="42" y2="11" stroke="currentColor" stroke-opacity="0.45" />
        <line x1="70" y1="2" x2="70" y2="11" stroke="currentColor" stroke-opacity="0.45" />
      </svg>
      <Column gap={6} flex={1}>
        <Row><Code>new_session</Code></Row>
        <Text>每次触发创建一个新会话，当前默认行为。</Text>
      </Column>
    </Row>
    <Divider />
    <Row wrap={false} gap={16} align="center">
      <svg viewBox="0 0 84 52" width="84" height="52" role="img" aria-label="own_session">
        <rect x="16" y="14" width="52" height="34" rx="5" fill="currentColor" fill-opacity="0.06" stroke="currentColor" stroke-opacity="0.35" />
        <rect x="22" y="21" width="26" height="4" rx="2" fill="currentColor" fill-opacity="0.28" />
        <rect x="22" y="29" width="38" height="4" rx="2" fill="currentColor" fill-opacity="0.2" />
        <rect x="22" y="37" width="30" height="4" rx="2" fill="currentColor" fill-opacity="0.16" />
        <line x1="28" y1="2" x2="42" y2="12" stroke="currentColor" stroke-opacity="0.45" />
        <line x1="42" y1="2" x2="42" y2="12" stroke="currentColor" stroke-opacity="0.45" />
        <line x1="56" y1="2" x2="42" y2="12" stroke="currentColor" stroke-opacity="0.45" />
      </svg>
      <Column gap={6} flex={1}>
        <Row><Code>own_session</Code></Row>
        <Text>Schedule 拥有一个专属会话，后续执行始终进入该会话。</Text>
      </Column>
    </Row>
    <Divider />
    <Row wrap={false} gap={16} align="center">
      <svg viewBox="0 0 84 52" width="84" height="52" role="img" aria-label="existing_session">
        <rect x="16" y="8" width="52" height="38" rx="5" fill="currentColor" fill-opacity="0.06" stroke="currentColor" stroke-opacity="0.35" />
        <rect x="22" y="14" width="26" height="4" rx="2" fill="currentColor" fill-opacity="0.25" />
        <line x1="22" y1="24" x2="62" y2="24" stroke="currentColor" stroke-opacity="0.28" stroke-dasharray="3 2" />
        <rect x="22" y="30" width="34" height="4" rx="2" fill="#2a9d8f" />
        <line x1="2" y1="32" x2="18" y2="32" stroke="#2a9d8f" stroke-width="1.6" />
      </svg>
      <Column gap={6} flex={1}>
        <Row><Code>existing_session</Code></Row>
        <Text>向已经存在的指定会话追加执行 Turn，保留原有上下文。</Text>
      </Column>
    </Row>
  </Column>
</Card>
\`\`\``;

export const IllustratedConceptList: Story = {
  args: { code: illustratedListDoc },
  render: () => <MarkdownRenderer text={illustratedListDoc} />,
};

const statsBentoDoc = `\`\`\`genui
<Grid cols={2} gap={12}>
  <Stat label="E2E Journeys" value="20 / 20" tone="success" caption="PR 报告通过" />
  <Stat label="架构领域覆盖" value="8 / 8" caption="已定义的领域" />
  <Stat
    span={2}
    label="Release Workflow 实际执行的 Journey"
    value="1 / 20"
    progress={1}
    max={20}
    progressTone="warning"
    caption="当前发版只强制执行 ACP Release Gate。"
  />
</Grid>
\`\`\``;

export const StatsBento: Story = {
  args: { code: statsBentoDoc },
  render: () => <MarkdownRenderer text={statsBentoDoc} />,
};

const comparisonBarsDoc = `\`\`\`genui
<BarChart
  title="Runtime 能力与产品暴露程度"
  subtitle="基于源码的定性判断"
  series={[
    { label: 'Sorbet 底层', tone: 'slate' },
    { label: 'Lody 用户侧', tone: 'teal' },
  ]}
  items={[
    { label: '基础会话与工具执行', values: [100, 90] },
    { label: '模型及凭证管理', values: [90, 70] },
    { label: '多 Agent 协作', values: [90, 60] },
    { label: '持久化与故障恢复', values: [100, 60] },
    { label: '插件与扩展能力', values: [90, 40] },
    { label: '权限策略', values: [90, 60] },
  ]}
/>
\`\`\``;

export const ComparisonBars: Story = {
  args: { code: comparisonBarsDoc },
  render: () => <MarkdownRenderer text={comparisonBarsDoc} />,
};

const inlineTableVisualsDoc = `普通 Markdown 表格中直接内嵌 \`Mock\`、\`svg\`、\`Progress\`、\`Badge\`、\`Icon\`：

| Destination | 示意图 | 覆盖度 | 状态 |
|---|---|---|---|
| \`new_session\` | <svg viewBox="0 0 76 38" width="76" height="38"><rect x="2" y="10" width="20" height="24" rx="3" fill="currentColor" fill-opacity="0.08" stroke="currentColor" stroke-opacity="0.35" /><rect x="28" y="10" width="20" height="24" rx="3" fill="currentColor" fill-opacity="0.08" stroke="currentColor" stroke-opacity="0.35" /><rect x="54" y="10" width="20" height="24" rx="3" fill="currentColor" fill-opacity="0.08" stroke="currentColor" stroke-opacity="0.35" /></svg> | <Progress value={100} tone="success" /> | <Badge tone="success">default</Badge> |
| \`own_session\` | <Mock w={96} h={38}><Mock:Row><Mock:Cell w={26} tone="band" label="Nav" /><Mock:Box tone="soft" label="Session" /></Mock:Row></Mock> | <Progress value={75} tone="running" /> | <Badge tone="running">active</Badge> |
| \`existing_session\` | <svg viewBox="0 0 76 38" width="76" height="38"><rect x="16" y="4" width="52" height="30" rx="4" fill="currentColor" fill-opacity="0.08" stroke="currentColor" stroke-opacity="0.35" /><rect x="22" y="22" width="34" height="4" rx="2" fill="#2a9d8f" /><line x1="2" y1="24" x2="18" y2="24" stroke="#2a9d8f" stroke-width="1.6" /></svg> | <Progress value={40} tone="warning" /> | <Icon name="triangle-alert" color="warning" /> |`;

export const InlineTableVisuals: Story = {
  args: { code: inlineTableVisualsDoc },
  render: () => <MarkdownRenderer text={inlineTableVisualsDoc} />,
};

const SAMPLE_PREVIEW_A =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAFCAIAAAD38zoCAAAADklEQVR42mNk+M9AFAAABVABAf7H0W0AAAAASUVORK5CYII=';
const SAMPLE_PREVIEW_B =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAFCAIAAAD38zoCAAAAEElEQVR42mNgYGD4z0AUAAAFUAEB/sfRbQAAAABJRU5ErkJggg==';

const carouselMediaAndRefsDoc = `横向吸附轮播 \`Carousel\`、受控图片 \`Image\` 与内联对象胶囊 \`FileRef\` / \`SessionRef\` / \`TodayRef\`：

\`\`\`genui
<Carousel title="方案与现场证据" subtitle="横向吸附浏览，点击图片可放大预览，点击胶囊直达对象" itemWidth={220} gap={12}>
  <Box variant="outlined">
    <Image src="${SAMPLE_PREVIEW_A}" alt="Visual Layout" aspectRatio="16/10" fit="cover" />
    <Text weight="semibold">商品视觉比较</Text>
    <Row><FileRef path="packages/components/src/components/ai-gui/genui/genui-content.tsx" line={440} /></Row>
  </Box>
  <Box variant="outlined">
    <svg viewBox="0 0 180 96" role="img" aria-label="Conflict diagram">
      <rect x="0" y="0" width="180" height="96" rx="8" fill="currentColor" fill-opacity="0.05" />
      <rect x="14" y="20" width="96" height="22" rx="5" fill="currentColor" fill-opacity="0.2" />
      <rect x="70" y="48" width="96" height="22" rx="5" fill="currentColor" fill-opacity="0.2" />
      <rect x="70" y="20" width="40" height="50" fill="#ef4444" fill-opacity="0.18" />
      <line x1="70" y1="12" x2="70" y2="82" stroke="#ef4444" stroke-dasharray="3 2" />
      <line x1="110" y1="12" x2="110" y2="82" stroke="#ef4444" stroke-dasharray="3 2" />
    </svg>
    <Text weight="semibold">时间冲突分析</Text>
    <Row gap={6}>
      <SessionRef id="sess_schedule_audit">排期评审</SessionRef>
      <TodayRef date="2027-01-01" />
    </Row>
  </Box>
  <Box variant="outlined">
    <Image src="${SAMPLE_PREVIEW_B}" alt="Snapshot B" aspectRatio="16/10" caption="离线栅格快照" />
    <Text weight="semibold">附件快照</Text>
    <Row><FileRef path="specs/generative-ui.md" line={30} endLine={42} /></Row>
  </Box>
</Carousel>
\`\`\``;

export const CarouselMediaAndRefs: Story = {
  args: { code: carouselMediaAndRefsDoc },
  render: () => (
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
      <MarkdownRenderer text={carouselMediaAndRefsDoc} />
    </GenuiCapabilitiesContext.Provider>
  ),
};

const scheduleCitationsAndMicroDoc = `消费级日程网格 \`ScheduleGrid\`（已确认实框 vs 提议草案虚框 + 自动冲突高亮）、日期区间选择 \`DateRangePicker\`、防伪来源引用 \`Citation\` / \`SourceCard\` 以及 \`Kbd\` / \`AvatarGroup\` / \`Tooltip\` / \`Popover\`：

\`\`\`genui
const [range, setRange] = useState({ start: '2027-01-05', end: '2027-01-07', days: 3 })
const [focused, setFocused] = useState('sync')
<Column gap={14}>
  <Row justify="between" align="center">
    <DateRangePicker
      label="出差窗口"
      start={range.start}
      end={range.end}
      defaultMonth="2027-01"
      presets={[
        { label: '3 天紧凑版', start: '2027-01-05', end: '2027-01-07' },
        { label: '整周驻场', start: '2027-01-04', end: '2027-01-08' }
      ]}
      onChange={setRange}
    />
    <Row gap={10} align="center">
      <Tooltip content="参与评审的 4 位协作者">
        <AvatarGroup max={3} items={[
          { name: 'Ada Lovelace' },
          { name: '林晓' },
          { name: 'Grace Hopper' },
          { name: 'Ken Thompson' }
        ]} />
      </Tooltip>
      <Popover label="排期假设" title="时区与缓冲假设" description="基于 UTC+8 航班时刻计算">
        <Text size="small">市内通勤默认预留 45 分钟；虚框代表尚未写入日历的提议草案。</Text>
        <Row gap={6} align="center">
          <Text size="xs" muted>快速搜索日程：</Text>
          <Kbd keys="⌘+K" />
        </Row>
      </Popover>
    </Row>
  </Row>

  <ScheduleGrid
    title="东京技术峰会行程推演"
    subtitle={'当前窗口：' + range.start + ' → ' + range.end + '（共 ' + range.days + ' 天）'}
    timeZone="UTC+9"
    startHour={9}
    endHour={16}
    now={{ day: 'tue', time: '10:45' }}
    days={[
      { key: 'tue', label: '周二', sublabel: '1月5日', today: true },
      { key: 'wed', label: '周三', sublabel: '1月6日' },
      { key: 'thu', label: '周四', sublabel: '1月7日' }
    ]}
    events={[
      { id: 'pass', day: 'tue', title: '峰会通行证有效', allDay: true, status: 'confirmed', tone: 'teal' },
      { id: 'flight', day: 'tue', title: 'NH960 抵达成田', start: '09:30', end: '11:30', location: 'NRT T1', status: 'confirmed' },
      { id: 'sync', day: 'tue', title: '合作伙伴午餐会', start: '11:00', end: '12:30', location: '丸之内', status: 'proposed' },
      { id: 'keynote', day: 'wed', title: '主会场架构演讲', start: '10:00', end: '11:30', location: 'Hall A', status: 'confirmed', tone: 'teal' },
      { id: 'free-wed', day: 'wed', title: '可约时段', start: '13:00', end: '15:00', status: 'free' },
      { id: 'demo', day: 'thu', title: '路线方案 B（待定）', start: '10:30', end: '12:00', location: '涩谷', status: 'proposed' }
    ]}
    selectedId={focused}
    onSelect={(ev) => setFocused(ev.id)}
    caption={'当前选中事件 ID：' + focused + '（周二 11:00–11:30 存在航班与午餐会重叠冲突）'}
  />

  <Grid cols={2} gap={10}>
    <SourceCard
      index={1}
      title="RFC 9110: HTTP Semantics"
      href="https://www.rfc-editor.org/rfc/rfc9110"
      source="IETF"
      meta="Std 97"
      badge="Verified"
      tone="success"
      snippet="Defines core HTTP request, response, caching, and content-negotiation semantics."
      image="${SAMPLE_PREVIEW_A}"
    />
    <SourceCard
      index={2}
      title="Narita Express Timetable & Transfer Guide"
      href="https://www.jreast.co.jp/multi/en/nex/"
      meta="53 min to Tokyo Stn"
      snippet="Direct express service every 30 minutes from Narita Terminal 1 to Tokyo Station."
      image="${SAMPLE_PREVIEW_B}"
    />
  </Grid>
</Column>
\`\`\``;

export const ScheduleCitationsAndMicro: Story = {
  args: { code: scheduleCitationsAndMicroDoc },
  render: () => <MarkdownRenderer text={scheduleCitationsAndMicroDoc} />,
};

/** Widgets that size themselves from the viewport, and ones that are shorter than the default. */
const htmlSizingDocs = [
  '<title>Short</title><div style="height:150px">Short content</div>',
  '<title>Full height stage</title><header style="height:40px">Title</header><main style="height:100vh">Stage</main>',
  '<title>Padded page</title><style>body{padding:16px}main{min-height:100dvh}</style><main>Page</main>',
  '<title>Percentage height</title><style>html,body{height:100%}</style><header style="height:40px">Title</header><main style="height:100%">Stage</main>',
  '<title>Window canvas</title><canvas id="c"></canvas><script>const fit = () => { c.height = innerHeight; }; fit(); addEventListener("resize", fit);</script>',
  '<title>Fixed canvas</title><canvas style="position:fixed;inset:0"></canvas>',
  '<title>Collapsible</title><button onclick="d.hidden = !d.hidden">Details</button><div id="d" style="height:500px">Details</div>',
];
const htmlSizingRegistry = createGenuiHtmlActiveRegistry(htmlSizingDocs.length);

export const HtmlSizing: Story = {
  args: { code: '' },
  render: () => (
    <>
      {htmlSizingDocs.map((code) => (
        <GenuiHtmlSurface
          key={code}
          code={code}
          supportOverride="automatic"
          registry={htmlSizingRegistry}
        />
      ))}
    </>
  ),
};
