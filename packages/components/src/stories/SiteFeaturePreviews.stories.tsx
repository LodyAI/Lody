import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { ConversationColumn } from '@/components/shared/conversation-column';
import { fn } from 'storybook/test';
import {
  DEFAULT_AUTO_DELIVER_OPTIONS,
  SessionAutoDeliveryNote,
} from '@/components/sessions/session-auto-delivery';
import { useTranslation } from 'react-i18next';
import type { SessionHistoryParsed } from '@lody/shared';
import { IosSimulatorPanelView } from '@/components/sessions/ios-simulator/session-ios-simulator-panel';
import { SessionConversationStoryHarness } from './SessionConversationPage.stories';
import simulator, { PreviewingLocal } from './SessionIosSimulatorPanel.stories';
import dog from './site-workspace/dog.webp';

export default {
  title: 'Site/Feature previews',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;

const styles = stylex.create({
  window: {
    display: 'flex',
    height: '100dvh',
    color: 'hsl(var(--foreground))',
    backgroundColor: 'hsl(var(--background))',
  },
  chat: { flex: 1, minWidth: 0 },
  device: { width: '39%', borderInlineStart: '1px solid hsl(var(--border))' },
});

const examples = {
  en: {
    author: 'Alex Park',
    mac: 'Office Mac',
    automation: [
      'Fix the failing checks',
      'Keep an eye on PR #284. Fix any failing checks and merge once they pass.',
      '**PR #284 merged.** The offline test tried to read a draft before it was saved. I made it wait for the write to finish.',
      '| Check | First run | Rerun |',
      '| Unit tests | 128 passed | 128 passed |',
      '| Offline drafts | ✗ 1 failed | ✓ Passed |',
      '| TypeScript | Passed | Passed |',
    ],
    mobile: [
      'Check the iOS layout',
      'Can you check the new avatars on iPhone? Do long messages still fit?',
      '**The iPhone 16 Pro simulator is running.** I opened a shared conversation with two people.',
      'Both avatars line up with the first line of each message. Longer replies wrap inside the bubble.',
      'Try scrolling in the simulator on the right.',
    ],
    genui: [
      'Estimate API costs',
      'We get 20k requests a day. What happens to our API bill if traffic doubles?',
      'At **$0.001 per request**, here’s a 30-day estimate. Try changing the daily volume.',
      'Daily requests (thousands)',
      'Monthly cost',
      '50% cache hit rate',
      'At 40k requests a day, a 50% cache hit rate keeps the bill at **$600**.',
    ],
  },
  zh_CN: {
    author: '林沐',
    mac: '办公电脑',
    automation: [
      '修复失败的 CI 检查',
      '帮我盯一下 PR #284，修好失败的检查，通过后自动合并。',
      '**PR #284 已合并。** 离线测试在草稿写入前就读取了内容。我让它等写入完成后再读取，复测全部通过。',
      '| 检查项 | 首次运行 | 修复后 |',
      '| 单元测试 | 128 项通过 | 128 项通过 |',
      '| 离线草稿 | ✗ 1 项失败 | ✓ 通过 |',
      '| 类型检查 | 通过 | 通过 |',
    ],
    mobile: [
      '检查 iOS 消息布局',
      '帮我在 iPhone 上看下新加的头像，消息太长会挤到头像吗？',
      '**已启动 iPhone 16 Pro 模拟器**，右侧打开的是两个人的共享会话。',
      '两位发送者的头像都和消息首行对齐。长消息在气泡内换行，和头像之间还有间距。',
      '你可以在右侧滑动，看看其他消息。',
    ],
    genui: [
      '估算 API 费用',
      '每天 2 万次请求，流量翻倍后每月要花多少钱？',
      '按每次请求 **0.001 美元**、每月 30 天估算。拖动滑块，看看费用变化。',
      '每日请求量（千次）',
      '预计月费',
      '缓存命中率 50%',
      '每天 4 万次请求，如果一半命中缓存，月费仍是 **600 美元**。',
    ],
  },
  zh_Hant: {
    author: '林沐',
    mac: '辦公電腦',
    automation: [
      '修復失敗的 CI 檢查',
      '幫我盯一下 PR #284，修好失敗的檢查，通過後自動合併。',
      '**PR #284 已合併。** 離線測試在草稿寫入前就讀取了內容。我讓它等寫入完成後再讀取，重新測試全部通過。',
      '| 檢查項目 | 首次執行 | 修正後 |',
      '| 單元測試 | 128 項通過 | 128 項通過 |',
      '| 離線草稿 | ✗ 1 項失敗 | ✓ 通過 |',
      '| 型別檢查 | 通過 | 通過 |',
    ],
    mobile: [
      '檢查 iOS 訊息版面',
      '幫我在 iPhone 上看一下新加的頭像，訊息太長會擠到頭像嗎？',
      '**已啟動 iPhone 16 Pro 模擬器**，右側開啟的是兩個人的共享對話。',
      '兩位傳送者的頭像都和訊息首行對齊。長訊息在氣泡內換行，和頭像之間還有間距。',
      '你可以在右側滑動，看看其他訊息。',
    ],
    genui: [
      '估算 API 費用',
      '每天 2 萬次請求，流量翻倍後每月要花多少錢？',
      '按每次請求 **0.001 美元**、每月 30 天估算。拖曳滑桿，看看費用變化。',
      '每日請求量（千次）',
      '預估月費',
      '快取命中率 50%',
      '每天 4 萬次請求，如果一半命中快取，月費仍是 **600 美元**。',
    ],
  },
} as const;

type Scene = 'automation' | 'mobile' | 'genui';

function response(scene: Scene, [, , intro, first, second, third, fourth]: readonly string[]) {
  if (scene === 'mobile') return [intro, first, second].join('\n\n');
  if (scene === 'automation')
    return [intro, '', first, '|---|---|---|', second, third, fourth].join('\n');
  return [
    intro,
    '',
    '```genui',
    `{@state const [volume, setVolume] = useState(20)}
{@state const [cached, setCached] = useState(false)}
<Card>
 <Column gap={10}>
  <Row><Heading level={4}>${first}</Heading><Spacer/><Text muted={true}>${second}</Text><Badge tone="success"><Text size={18}>{'$' + volume * (cached ? 15 : 30)}</Text></Badge></Row>
  <Slider value={volume} min={0} max={80} step={1} onChange={(n) => setVolume(n)} />
  <Row><Switch checked={cached} onCheckedChange={(v) => setCached(v)} /><Text>${third}</Text></Row>
 </Column>
</Card>`,
    '```',
    '',
    fourth,
  ].join('\n');
}

function Preview({ scene }: { scene: Scene }) {
  const { i18n } = useTranslation();
  const copy =
    i18n.language === 'zh_CN'
      ? examples.zh_CN
      : i18n.language === 'zh_Hant'
        ? examples.zh_Hant
        : examples.en;
  const [title, prompt] = copy[scene];
  const history: SessionHistoryParsed[] = [
    {
      id: 'task',
      role: 'user',
      userId: 'writer',
      read: true,
      timestamp: '2026-12-08T02:21:00Z',
      items: [{ type: 'text', text: prompt }],
    },
    {
      id: 'result',
      role: 'assistant',
      read: true,
      finished: true,
      timestamp: '2026-12-08T02:21:05Z',
      endedAt: Date.parse('2026-12-08T02:22:29Z'),
      items: [{ type: 'text', text: response(scene, copy[scene]) }],
    },
  ];
  const [repo, branch] = {
    automation: ['paper', 'fix/offline-test'],
    mobile: ['mobile', 'feat/avatars'],
    genui: ['api', 'perf/cache'],
  }[scene];
  return (
    <div {...stylex.props(styles.window)}>
      <div {...stylex.props(styles.chat)}>
        <SessionConversationStoryHarness
          state="idle"
          frame="desktop"
          embedded
          sessionTitle={title}
          repoFullName={'sunday/' + repo}
          branchName={branch}
          composerText=""
          composerModelLabel="GPT-5.5"
          sharedExample={{
            history,
            authors: { writer: { name: copy.author, image: dog } },
            deliveryNote: scene === 'automation' && (
              <ConversationColumn>
                <SessionAutoDeliveryNote
                  status={{ state: 'merged', updatedAt: 1700000000000 }}
                  now={1700000060000}
                  options={DEFAULT_AUTO_DELIVER_OPTIONS}
                  onOptionsChange={fn()}
                  onTurnOff={fn()}
                  onDismiss={fn()}
                  onResume={fn()}
                />
              </ConversationColumn>
            ),
            machine: copy.mac,
            pr: {
              url: 'https://github.com/sunday/' + repo + '/pull/284',
              status: scene === 'automation' ? 'merged' : 'open',
            },
            changes: { add: 16, del: 4 },
          }}
        />
      </div>
      {scene === 'mobile' && (
        <div {...stylex.props(styles.device)}>
          <IosSimulatorPanelView {...simulator.args} {...PreviewingLocal.args} />
        </div>
      )}
    </div>
  );
}

export const Automation: StoryObj = { render: () => <Preview scene="automation" /> };
export const Mobile: StoryObj = { render: () => <Preview scene="mobile" /> };
export const Genui: StoryObj = { render: () => <Preview scene="genui" /> };
