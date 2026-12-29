// Developer-only synthetic layouts. Nothing from this script runs in the browser bundle.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BatteryFull,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Clock,
  Copy,
  Ellipsis,
  Folder,
  GitBranch,
  Info,
  ListFilter,
  MessagesSquare,
  Mic,
  PanelLeft,
  Plus,
  Search,
  Settings,
  Signal,
  SquarePen,
  Wifi,
} from 'lucide-react';
import { LANDING_AGENTS } from '../components/landing-agents.generated.ts';

const out = new URL('../public/landing/workflow/', import.meta.url);
const mark = readFileSync(new URL('../mark.webp', out)).toString('base64');
const css = readFileSync(new URL('mobile-features.css', import.meta.url), 'utf8');
const icon = (component) =>
  renderToStaticMarkup(createElement(component, { size: 19, strokeWidth: 1.8 }));
const logo = `<img alt="" src="data:image/webp;base64,${mark}">`;
const agents = ['codex', 'claude'].map((id) => LANDING_AGENTS.find((a) => a.id === id).svg);
const projects = ['atlas-web', 'atlas-api', 'studio-ios'];
function preview(lang) {
  const t = (en, zh, hant) => (lang === 'en' ? en : lang === 'zh' ? zh : hant);
  const chats = [
    t('Show weekly trends', '在统计页加上周活跃用户趋势', '在統計頁加入每週活躍使用者趨勢'),
    t('Fix the CSV export timezone', '修复报表导出的时区偏差', '修正匯出報表的時區偏差'),
    t('Compare the two release builds', '对比新旧版本的启动耗时', '比較新舊版本的啟動時間'),
    t(
      'Retry failed uploads on reconnect',
      '网络恢复后重试上传失败的文件',
      '網路恢復後重試上傳失敗的檔案'
    ),
    t('Review the cache invalidation fix', '审查缓存失效的修复方案', '審查快取失效的修正方式'),
    t(
      'Run the integration tests on Linux',
      '在 Linux 上跑一轮集成测试',
      '在 Linux 上跑一輪整合測試'
    ),
    t('Fix the keyboard overlap', '修复键盘遮住输入框的问题', '修正鍵盤擋住輸入框的問題'),
    t('Restore drafts on chat switch', '切换对话后恢复未发送的草稿', '切換對話後還原未送出的草稿'),
    t('Test the Split View layout', '测试分屏下的对话列表布局', '測試分割畫面下的對話列表配置'),
  ];
  const sidebar = [6, 0, 4, 2, 7, 8, 3, 1, 5]
    .map((n, i) => {
      const group =
        i === 0 ? t('Today', '今天', '今天') : i === 6 ? t('Yesterday', '昨天', '昨天') : '';
      const age = ['1m', '6m', '15m', '26m', '38m', '1h', '14h', '18h', '21h'][i];
      return `${group ? `<header>${group}${icon(ChevronDown)}</header>` : ''}
        <section class="${n === 6 ? 'selected' : ''}">
          <div><span>${chats[n]}</span><time>${age}</time></div>
          <small>${icon(Folder)}${projects[Math.floor(n / 3)]}</small>
        </section>`;
    })
    .join('');
  const durations = t(
    ['52s', '1m 34s', '36s'],
    ['52 秒', '1 分 34 秒', '36 秒'],
    ['52 秒', '1 分 34 秒', '36 秒']
  );
  const conversation = [
    [
      t(
        'The keyboard covers the last message on iPad. Can you check why?',
        'iPad 上键盘弹出后，最后一条消息被挡住了，帮我看一下。',
        'iPad 上鍵盤彈出後，最後一則訊息被擋住了，幫我看一下。'
      ),
      t(
        'I reproduced it in Split View. The composer uses the full screen height, even when the app only fills half the screen.',
        '在分屏模式下复现了。输入框的位置按整个屏幕的高度计算，窗口缩小时就会被键盘挡住。',
        '在分割畫面下重現了。輸入框的位置是用整個螢幕的高度計算，視窗縮小時就會被鍵盤擋住。'
      ),
    ],
    [
      t(
        'Use the window size instead. Keep the + button on the left.',
        '按当前窗口的大小来算，左边的加号也要保留。',
        '改用目前的視窗大小計算，左邊的加號也要保留。'
      ),
      t(
        'The composer now follows the keyboard. The last message stays in view when you drag the divider, and the + button stays next to the input.',
        '输入框现在会跟随键盘移动。拖动分隔线时，最后一条消息仍然可见，加号也在左边。',
        '輸入框現在會跟著鍵盤移動。拖曳分隔線時，最後一則訊息仍然可見，加號也在左側。'
      ),
    ],
    [
      t('Check portrait and landscape too.', '再测一下横竖屏切换。', '再測一下橫直向切換。'),
      t(
        'Both passed. Rotating the device keeps your draft and scroll position intact.',
        '横竖屏都测过了。旋转设备后，草稿和阅读位置都会保留。',
        '橫直向都測過了。旋轉裝置後，草稿和閱讀位置都會保留。'
      ),
    ],
  ]
    .map(
      ([prompt, reply], i) => `
    <div class="turn">
      <div class="author">${icon(CircleCheck)} 9:${[31, 34, 40][i]} ${t('AM　Alex Lin', '林沐', '林沐')}</div>
      <div class="request"><p>${prompt}</p><span>${t('A', '林', '林')}</span></div>
      <label>${t('Worked for', '工作了', '工作了')} ${durations[i]}${icon(ChevronRight)}</label>
      ${reply}
      <div class="actions">${icon(Copy)}${icon(Info)}${icon(GitBranch)}</div>
    </div>`
    )
    .join('');
  const split = `<div class="tablet"><div class="screen">
    <div class="status">9:41　${t('Thu Dec 17', '12月17日 周四', '12月17日 週四')}
      <div>${icon(Signal)}${icon(Wifi)}${icon(BatteryFull)}</div>
    </div>
    <aside>
      <nav><b>${logo} Studio</b><b>${icon(Search)}${icon(ListFilter)}</b></nav>
      ${sidebar}
      <footer><b>${icon(MessagesSquare)}${icon(CalendarDays)}${icon(Clock)}${icon(Settings)}</b><b>${icon(SquarePen)}</b></footer>
    </aside>
    <main>
      <nav><b>${icon(PanelLeft)}</b><div>${chats[6]}<small>${icon(CircleCheck)} ${t('Office Mac', '办公电脑', '辦公電腦')}</small></div><b>${icon(Ellipsis)}</b></nav>
      <article>${conversation}</article>
      <footer>
        <b>${icon(GitBranch)} fix/keyboard</b>
        <b>${icon(Plus)}<span>${t('Message Lody…', '给 Lody 发消息…', '傳訊息給 Lody…')}</span>${agents[0]}<small>83%</small>${icon(Mic)}</b>
      </footer>
    </main>
    </div></div>`;

  const tasks = [
    t('Release notes', '整理更新日志', '整理更新日誌'),
    t('Route planner', '路线规划', '路線規劃'),
    t('Weekend hikes', '周末徒步', '週末健行'),
  ];
  const progress = ['iOS', 'Android']
    .map(
      (os, i) => `
    <div class="platform">${os}</div><div class="notice">
    <strong>${logo} Lody</strong>
    ${tasks
      .slice(0, 2 + i)
      .map(
        (task, j) => `<div class="job">
      <b class="${j === 2 ? 'done' : ''}">${j === 2 ? t('Completed', '已完成', '已完成') : t('Running', '进行中', '進行中')}</b>
      <span>${i ? ['C', 'A', 'C'][j] : agents[j]}</span>
      ${task}<time>${[t('now', '刚刚', '剛剛'), '1m', '6m'][j]}</time>
    </div>`
      )
      .join('')}</div>`
    )
    .join('');
  return { split, progress };
}

const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'chromium' });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  for (const lang of ['en', 'zh', 'zh-hant']) {
    for (const [key, html] of Object.entries(preview(lang))) {
      for (const theme of ['dark', 'light']) {
        await page.setContent(
          `<!doctype html><html lang="${lang}" class="${theme}"><meta charset="utf-8"><style>${css}</style><body class="${key}">${html}</body></html>`
        );
        await page.evaluate(() => document.fonts.ready);
        if (key === 'split') {
          await page.evaluate(() => {
            for (const selector of ['article .turn:last-child', 'aside section:last-of-type']) {
              const element = document.querySelector(selector);
              const footer = element.closest('main, aside').querySelector('footer');
              if (element.getBoundingClientRect().bottom > footer.getBoundingClientRect().top)
                throw new Error(
                  'Device preview overflow: ' + document.documentElement.lang + ' ' + selector
                );
            }
          });
        }
        const input = await page.screenshot({ omitBackground: true });
        const name = key + '-' + lang + (theme === 'light' ? '-light' : '') + '.webp';
        execFileSync(
          'cwebp',
          ['-quiet', '-q', '92', '-sharp_yuv', '-o', fileURLToPath(new URL(name, out)), '--', '-'],
          { input }
        );
      }
    }
  }
} finally {
  await browser.close();
}
