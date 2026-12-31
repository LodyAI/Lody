import {
  buildSinceYouCameStory,
  buildStoryTokens,
  type SinceYouCameStory,
  type StoryIdentity,
  type StoryQuotes,
  type StorySessionInput,
  type StoryTokens,
} from '@/lib/annual-review';

const tidepoolLogo = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="96" height="96"><rect width="96" height="96" fill="#1f4e5f"/><circle cx="48" cy="58" r="22" fill="#f2b880"/><path d="M0 62c16-10 32-10 48 0s32 10 48 0v34H0z" fill="#79c2b5"/></svg>'
)}`;

/* Invented people. Everything the page shows about them is computed the way it is for real ones. */

export const IDENTITY: StoryIdentity = {
  workspace: { name: 'Tidepool Studio', logo: tidepoolLogo },
  person: 'Mika',
};
export const UNNAMED_IDENTITY: StoryIdentity = {
  workspace: { name: 'International Harbour Observatory and Friends', logo: null },
  person: null,
};

export const FIXTURE_NOW = new Date(2026, 11, 24, 23, 40).getTime();

const AGENTS: Record<string, { cliType: string; label: string }> = {
  claude: { cliType: 'builtin', label: 'Claude Code' },
  codex: { cliType: 'builtin', label: 'Codex' },
  kimi: { cliType: 'builtin', label: 'Kimi' },
  opencode: { cliType: 'registry', label: 'OpenCode' },
};

export const fixtureCompanionName = (session: StorySessionInput): string =>
  AGENTS[session.agentType]?.label ?? session.agentType;

let nextId = 0;
export function session(
  at: Date | number,
  more: Partial<StorySessionInput> = {}
): StorySessionInput {
  const createdAt = typeof at === 'number' ? at : at.getTime();
  const agentType = more.agentType ?? 'claude';
  nextId += 1;
  return {
    id: `s${nextId}`,
    createdAt,
    lastMessageAt: createdAt + 20 * 60_000,
    machineId: 'laptop',
    cliType: AGENTS[agentType]?.cliType ?? 'custom',
    agentType,
    lines: 40,
    mergedPrUrls: [],
    ...more,
  };
}

const story = (seedKey: string, sessions: readonly StorySessionInput[]): SinceYouCameStory =>
  buildSinceYouCameStory({
    sessions,
    now: FIXTURE_NOW,
    seedKey,
    machineNames: new Map([
      ['laptop', 'MacBook Pro'],
      ['studio', 'Studio Linux Box'],
      ['vm', 'Build VM'],
    ]),
    companionName: fixtureCompanionName,
  })!;

const dice = (seed: number) => () =>
  (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;

const december = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);

/** Someone who arrived 23 days ago, mostly in the evenings. */
export function newcomerStory(): SinceYouCameStory {
  const roll = dice(77);
  const perDay = [2, 1, 2, 0, 2, 3, 2, 2, 3, 2, 2, 0, 0, 2, 3, 2, 0, 3, 1, 0, 0, 2, 1];
  const titles = [
    '给记账页加一个空状态',
    '为什么这个测试只在 CI 上失败',
    '本地数据库的迁移脚本',
    '整理一下终端的配色',
    '把分类改成可以拖动排序',
  ];
  const sessions: StorySessionInput[] = [];
  perDay.forEach((count, index) => {
    for (let n = 0; n < count; n += 1) {
      const late = roll() < 0.16;
      const hour = late ? 24 : 19 + Math.floor(roll() * 5);
      const aside = roll() < 0.18;
      sessions.push(
        session(december(index + 2, hour, Math.floor(roll() * 50)), {
          title:
            index === 0 && n === 0
              ? '帮我看懂这个仓库是怎么跑起来的'
              : titles[Math.floor(roll() * titles.length)],
          project: aside ? 'dotfiles' : 'pocket-ledger',
          agentType: roll() < 0.68 ? 'claude' : 'codex',
          lines: Math.floor(roll() * 160),
        })
      );
    }
  });
  const thatDay: [number, number, string, string, number][] = [
    [10, 8, '登录页先照旧版改颜色', 'codex', 80],
    [11, 32, '不行，把登录页重写一遍', 'claude', 640],
    [14, 15, '表单校验挪到一处', 'claude', 210],
    [16, 50, '为什么键盘会挡住输入框', 'codex', 36],
    [20, 6, '记住上次登录的邮箱', 'claude', 58],
    [22, 41, '深色样式也补上', 'claude', 140],
    [23, 38, '把登录页再看最后一遍', 'claude', 120],
  ];
  for (const [hour, minute, title, agentType, lines] of thatDay) {
    sessions.push(
      session(december(13, hour, minute), {
        title,
        agentType,
        lines,
        project: 'pocket-ledger',
        ...(hour === 23 ? { lastMessageAt: december(14, 1, 24).getTime() } : {}),
      })
    );
  }
  sessions.push(
    session(december(19, 20, 14), {
      title: '离线也能记账的小应用，先把本地存储跑通',
      project: 'pocket-ledger',
      lines: 1102,
      lastMessageAt: december(23, 23, 52).getTime(),
      mergedPrUrls: ['https://example.com/pull/1', 'https://example.com/pull/2'],
    }),
    session(december(9, 21, 5), {
      title: '给记账页加一个空状态',
      project: 'pocket-ledger',
      mergedPrUrls: ['https://example.com/pull/3'],
    })
  );
  return story('newcomer', sessions);
}

/** Someone who has been here since January, with helpers and several machines. */
export function yearStory(): SinceYouCameStory {
  const roll = dice(42);
  const sessions: StorySessionInput[] = [
    session(new Date(2026, 0, 4, 21, 10), {
      title: '试一下，给 README 补一段安装说明',
      project: 'lody',
    }),
  ];
  const titles = [
    '会话列表滚动不再掉帧',
    '快照压缩后的恢复测试',
    '给设计系统补暗色样例',
    '命令行的错误提示重写',
    '把差异视图改成流式',
  ];
  const start = new Date(2026, 0, 5);
  for (let day = 0; day < 353; day += 1) {
    const at = new Date(start);
    at.setDate(at.getDate() + day);
    if (at.getMonth() === 9 && at.getDate() === 14) continue;
    const weekend = at.getDay() === 0 || at.getDay() === 6;
    const sprint = day >= 256 && day <= 292;
    if (!sprint && roll() < (weekend ? 0.75 : 0.32)) continue;
    const count = sprint ? 3 + Math.floor(roll() * 3) : 1 + Math.floor(roll() * 3);
    for (let n = 0; n < count; n += 1) {
      const spread = roll();
      const hour =
        spread < 0.3
          ? 8 + Math.floor(roll() * 4)
          : spread < 0.62
            ? 13 + Math.floor(roll() * 4)
            : spread < 0.95
              ? 20 + Math.floor(roll() * 3)
              : 24;
      const pick = roll();
      /* One project gives way to another in summer, and the evenings are for something small. */
      const [main, other] = day < 170 ? ['loro', 'lody'] : ['lody', 'loro'];
      const project =
        hour >= 20
          ? pick < 0.3
            ? main
            : pick < 0.4
              ? other
              : 'notes'
          : pick < 0.6
            ? main
            : pick < 0.84
              ? other
              : 'design-system';
      const parent = session(
        new Date(at.getFullYear(), at.getMonth(), at.getDate(), hour, Math.floor(roll() * 60)),
        {
          title: titles[Math.floor(roll() * titles.length)],
          project,
          agentType: (project === 'loro'
            ? ['codex', 'codex', 'codex', 'codex', 'claude', 'kimi', 'codex']
            : ['claude', 'claude', 'claude', 'codex', 'codex', 'kimi', 'opencode'])[
            Math.floor(roll() * 7)
          ],
          machineId: ['laptop', 'laptop', 'studio', 'vm'][Math.floor(roll() * 4)],
          lines: Math.floor(roll() * 260),
          mergedPrUrls: roll() < 0.09 ? [`https://example.com/pull/${sessions.length}`] : [],
        }
      );
      sessions.push(parent);
      if (roll() < 0.09) {
        for (let k = 0; k < 5; k += 1) {
          sessions.push(
            session(new Date(at.getFullYear(), at.getMonth(), at.getDate(), 16, k * 3), {
              parentSessionId: parent.id,
              agentType: 'codex',
              project: 'lody',
            })
          );
        }
      }
    }
  }
  const october = (day: number, hour: number, minute: number) =>
    new Date(2026, 9, day, hour, minute);
  const thatDay: [number, number, string, string, number][] = [
    [8, 31, '昨晚那个调度，先让它能跑', 'claude', 300],
    [9, 54, '两个工作区会抢同一个端口', 'claude', 120],
    [11, 20, '给每个工作区单独分端口', 'codex', 420],
    [13, 6, '合并冲突了，帮我看看', 'codex', 60],
    [15, 12, '五个一起跑，第三个总卡住', 'kimi', 240],
    [17, 45, '原来是锁没放开', 'claude', 80],
    [20, 18, '并行调度，今晚一定要跑通', 'claude', 1900],
    [22, 57, '把调试日志删干净', 'opencode', 200],
    [23, 50, '五个都跑通了，提交', 'claude', 100],
  ];
  for (const [hour, minute, title, agentType, lines] of thatDay) {
    sessions.push(
      session(october(14, hour, minute), {
        title,
        agentType,
        lines,
        project: 'lody',
        ...(hour === 23 ? { lastMessageAt: october(15, 3, 26).getTime() } : {}),
      })
    );
  }
  sessions.push(
    session(new Date(2026, 8, 22, 9, 40), {
      title: '同步引擎断线重连，从头想一遍',
      project: 'loro',
      lines: 2980,
      lastMessageAt: october(1, 0, 36).getTime(),
    })
  );
  return story('year', sessions);
}

export const NEWCOMER_QUOTES: StoryQuotes = {
  firstWords: '帮我看懂这个仓库是怎么跑起来的',
  deepestFirst: '离线也能记账的小应用，先把本地存储跑通',
  deepestLast: '断网也能记账了。先去睡觉',
  deepestRounds: 63,
};

export const YEAR_QUOTES: StoryQuotes = {
  firstWords: '试一下，给 README 补一段安装说明',
  deepestFirst: '同步引擎断线重连，从头想一遍',
  deepestLast: '拔了网线再插上，一个字都没丢',
  deepestRounds: 148,
};

/** First day, first session, nothing merged, nothing changed. */
export function firstDayStory(): SinceYouCameStory {
  return story('first-day', [
    session(december(24, 22, 5), { title: '你好，先随便聊聊', lines: 0, project: undefined }),
  ]);
}

/** Made-up usage that follows the sessions of a story, with a colleague's beside it. */
export function tokensFor(story: SinceYouCameStory): StoryTokens | null {
  const roll = dice(9);
  const DAY = 24 * 60 * 60 * 1000;
  const buckets = story.days.map((day, index) => {
    const tokens = Math.round((day?.sessions ?? 0) * (2 + 9 * roll() ** 2) * 1_000_000);
    return {
      bucketStartMs: Date.parse(`${story.dayDates[index]}T00:00:00Z`),
      byUser: [
        { userId: 'you', tokens, costUSD: (tokens / 1_000_000) * 0.62 },
        { userId: 'colleague', tokens: 80_000_000, costUSD: 50 },
      ],
    };
  });
  return buildStoryTokens({ bucketSizeMs: DAY, totals: {}, buckets }, 'you', story.now);
}
