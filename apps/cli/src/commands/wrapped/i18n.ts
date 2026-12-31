import type { Cut, Persona } from './report';

export type Lang = 'zh' | 'en';

/** Accepts `zh`, `en`, `zh-CN`, `en-US`, etc. Returns undefined for unrecognized values. */
export function resolveLang(value?: string | null): Lang | undefined {
  if (!value) return undefined;
  const lower = value.trim().toLowerCase();
  if (lower.startsWith('zh')) return 'zh';
  if (lower.startsWith('en')) return 'en';
  return undefined;
}

/** Picks CLI language from POSIX env vars (skipping neutral C/POSIX) and then system locale. */
export function detectCliLang(
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
  systemLocale = Intl.DateTimeFormat().resolvedOptions().locale
): Lang {
  for (const key of ['LC_ALL', 'LC_MESSAGES', 'LANG'] as const) {
    const raw = env[key];
    if (!raw || /^(?:c|posix)(?:\.|$)/i.test(raw)) continue;
    const hit = resolveLang(raw);
    if (hit) return hit;
  }
  return resolveLang(systemLocale) ?? 'zh';
}

export const LODY_BRAND = {
  zh: {
    name: 'Lody',
    work: '岁印',
    sealName: '岁印',
    what: '一个工作区，驾驭所有 Coding Agent',
    site: 'lody.ai',
    url: 'https://lody.ai/zh/',
  },
  en: {
    name: 'Lody',
    work: 'Suiyin',
    sealName: '岁印',
    what: 'One workspace for every coding agent',
    site: 'lody.ai',
    url: 'https://lody.ai/',
  },
} as const;

export const fmtInt = (value: number): string => Math.round(value).toLocaleString('en-US');

export function fmtSpoken(value: number, lang: Lang): string {
  if (lang === 'zh') {
    if (value < 1e5) return fmtInt(value);
    const [scaled, unit] = value >= 1e8 ? [value / 1e8, '亿'] : [value / 1e4, '万'];
    return `${scaled < 10 ? scaled.toFixed(1) : fmtInt(scaled)} ${unit}`;
  }
  if (value < 1e3) return fmtInt(value);
  const [scaled, unit] =
    value >= 1e9 ? [value / 1e9, 'B'] : value >= 1e6 ? [value / 1e6, 'M'] : [value / 1e3, 'K'];
  return `${scaled < 10 ? scaled.toFixed(1) : Math.round(scaled)}${unit}`;
}

export const fmtMoney = (value: number): string =>
  `$${value < 10 ? value.toFixed(2) : fmtInt(value)}`;

const MONTHS_EN = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;
export const monthShort = (monthIndex: number, lang: Lang): string =>
  lang === 'zh' ? `${monthIndex + 1} 月` : (MONTHS_EN[monthIndex] ?? String(monthIndex + 1));

export function fmtDay(date: string, lang: Lang): string {
  const [, month, day] = date.split('-').map(Number);
  return lang === 'zh' ? `${month} 月 ${day} 日` : `${MONTHS_EN[(month ?? 1) - 1] ?? month} ${day}`;
}

export function fmtHour(hour: number, lang: Lang): string {
  if (lang === 'zh') {
    const part =
      hour < 5
        ? '凌晨'
        : hour < 9
          ? '早上'
          : hour < 12
            ? '上午'
            : hour < 14
              ? '中午'
              : hour < 18
                ? '下午'
                : '晚上';
    return `${part} ${hour > 12 ? hour - 12 : hour} 点`;
  }
  const suffix = hour < 12 ? 'AM' : 'PM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12} ${suffix}`;
}

export const fmtClock = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** Monday = 0 .. Sunday = 6 */
export const weekdayNames = (lang: Lang): readonly string[] =>
  lang === 'zh'
    ? ['一', '二', '三', '四', '五', '六', '日']
    : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export const weekdaySingle = (lang: Lang): readonly string[] =>
  lang === 'zh' ? ['一', '二', '三', '四', '五', '六', '日'] : ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

/** Plural helper for English labels. */
export const plural = (count: number, one: string, many = `${one}s`): string =>
  `${fmtInt(count)} ${count === 1 ? one : many}`;

/** Tool display names. Wire format in `src/names.ts` stays Chinese forever. */
const TOOL_EN: Record<string, string> = {
  终端: 'Terminal',
  读文件: 'Read',
  改文件: 'Edit',
  搜代码: 'Search',
  上网: 'Web',
  派分身: 'Subagents',
  列计划: 'Plan',
  MCP: 'MCP',
  其他: 'Other',
};
export const toolLabel = (name: string, lang: Lang): string =>
  lang === 'en' ? (TOOL_EN[name] ?? name) : name;

/** Cut names stay traditional Chinese; English adds a short carving gloss beside the name. */
const CUT_GLOSS_EN: Record<Cut['id'], string> = {
  han: 'Intaglio',
  qin: 'Grid Intaglio',
  xi: 'Broad Relief',
  yuan: 'Fine Relief',
  mixed: 'Split Face',
  round: 'Round Seal',
};
export const cutGloss = (id: Cut['id'], lang: Lang): string =>
  lang === 'en' ? CUT_GLOSS_EN[id] : '';
export const cutLabel = (cut: Pick<Cut, 'id' | 'name'>, lang: Lang): string =>
  lang === 'en' ? `${cut.name} (${CUT_GLOSS_EN[cut.id]})` : cut.name;

/** English explanations for seal traits (`persona.text` itself stays Chinese). */
const PERSONA_REASONS_EN: Record<string, (value: number, word: string) => string> = {
  balanced: () => 'Said what needed saying, and shipped it',
  night: (value) => `${value}% of your prompts landed between 11 PM and 5 AM`,
  morning: (value) => `${value}% of your prompts landed before 9 AM`,
  streak: (value) => `${value} straight days without breaking the streak`,
  many: (value) => `Worked across ${value} agents side by side`,
  loyal: (value) => `${fmtInt(value)} sessions, all on one agent`,
  marathon: (value) => `Your longest session ran for ${(value / 10).toFixed(1)} hours`,
  again: (value, word) => `Said “${word || 'continue'}” ${fmtInt(value)} times`,
  polite: (value) => `Thanked or asked politely ${fmtInt(value)} times`,
  picky: (value) => `Sent work back ${fmtInt(value)} times until it felt right`,
  curious: (value) => `Asked "why" ${fmtInt(value)} times`,
  terse: (value) => `${value} characters per prompt on average`,
  verbose: (value) => `${value} characters per prompt on average`,
  weekend: (value) => `${value}% of your prompts landed on weekends`,
  delegate: (value) => `Dispatched ${fmtInt(value)} subagents`,
  hands: (value) => `${value} tool calls for every prompt you sent`,
  polyglot: (value) => `Made real edits in ${value} languages`,
};

export function personaReasonText(persona: Persona, lang: Lang, againWord = ''): string {
  if (lang === 'zh') return persona.reason;
  const fn = PERSONA_REASONS_EN[persona.id];
  if (!fn) return persona.reason;
  const match =
    persona.id === 'again' && !againWord
      ? (/「([^」]*)」/.exec(persona.reason)?.[1] ?? '')
      : againWord;
  return fn(persona.value, match);
}

/** English explanations for cut treatments (`cut.name` itself stays Chinese). */
const CUT_REASONS_EN: Record<Cut['id'], (value: number) => string> = {
  han: () => 'Steady and balanced, letters filling the face',
  qin: (value) => `${value} straight days, lined up square by square`,
  xi: (value) => `${value} tool calls per prompt, frame thicker than the strokes`,
  yuan: (value) => `${value} characters per prompt — fine words, fine lines`,
  mixed: () => 'Two agents split almost down the middle, half red, half white',
  round: () => 'Almost exclusively one agent, circling back to it every time',
};

export function cutReasonText(cut: Cut, lang: Lang): string {
  if (lang === 'zh') return cut.reason;
  if (cut.asked) return 'A carving style you chose yourself';
  return CUT_REASONS_EN[cut.id](cut.value);
}

const STEMS_PINYIN = [
  'Jia',
  'Yi',
  'Bing',
  'Ding',
  'Wu',
  'Ji',
  'Geng',
  'Xin',
  'Ren',
  'Gui',
] as const;
const BRANCHES_PINYIN = [
  'zi',
  'chou',
  'yin',
  'mao',
  'chen',
  'si',
  'wu',
  'wei',
  'shen',
  'you',
  'xu',
  'hai',
] as const;

/** Pinyin sexagenary year name: 2026 → Bingwu. */
export const ganzhiPinyin = (year: number): string =>
  `${STEMS_PINYIN[(((year - 4) % 10) + 10) % 10]!}${BRANCHES_PINYIN[(((year - 4) % 12) + 12) % 12]!}`;

/** English translation of the carved side inscription (`colophon.text`). */
export const colophonEn = (year: number, prompts: number, short = false): string =>
  short
    ? `${ganzhiPinyin(year)}, ${plural(prompts, 'prompt')}`
    : `In ${year} (Year of ${ganzhiPinyin(year)}), ${plural(prompts, 'prompt')} ${prompts === 1 ? 'was' : 'were'} spoken.`;

/** Pinyin and concise English meanings for all 56 carved seal legends (`src/names.ts`). */
export const LEGEND_INFO: Record<string, { pinyin: string; meaning: string }> = {
  不夜之人: { pinyin: 'bù yè zhī rén', meaning: 'One who never sleeps' },
  夜以继日: { pinyin: 'yè yǐ jì rì', meaning: 'Day into night' },
  枕戈待旦: { pinyin: 'zhěn gē dài dàn', meaning: 'Ready before dawn' },
  披星戴月: { pinyin: 'pī xīng dài yuè', meaning: 'Under stars and moon' },
  日出而作: { pinyin: 'rì chū ér zuò', meaning: 'Up with the sunrise' },
  闻鸡起舞: { pinyin: 'wén jī qǐ wǔ', meaning: 'Rising at first crow' },
  一日之计: { pinyin: 'yī rì zhī jì', meaning: 'First light sets the day' },
  日日不辍: { pinyin: 'rì rì bù chuò', meaning: 'Unbroken every day' },
  持之以恒: { pinyin: 'chí zhī yǐ héng', meaning: 'Steady and enduring' },
  水滴石穿: { pinyin: 'shuǐ dī shí chuān', meaning: 'Drops wear through stone' },
  风雨无阻: { pinyin: 'fēng yǔ wú zǔ', meaning: 'Come rain or shine' },
  统御百工: { pinyin: 'tǒng yù bǎi gōng', meaning: 'Commander of crafts' },
  兼收并蓄: { pinyin: 'jiān shōu bìng xù', meaning: 'Drawing from all' },
  海纳百川: { pinyin: 'hǎi nà bǎi chuān', meaning: 'Sea to every river' },
  从一而终: { pinyin: 'cóng yī ér zhōng', meaning: 'Faithful to one' },
  情有独钟: { pinyin: 'qíng yǒu dú zhōng', meaning: 'A singular devotion' },
  一往情深: { pinyin: 'yī wǎng qíng shēn', meaning: 'Deeply committed' },
  一以贯之: { pinyin: 'yī yǐ guàn zhī', meaning: 'One unbroken thread' },
  锲而不舍: { pinyin: 'qiè ér bù shě', meaning: 'Relentless persistence' },
  马不停蹄: { pinyin: 'mǎ bù tíng tí', meaning: 'Never slowing stride' },
  再接再厉: { pinyin: 'zài jiē zài lì', meaning: 'Pressing ever onward' },
  得寸进尺: { pinyin: 'dé cùn jìn chǐ', meaning: 'Give an inch, take a mile' },
  一鼓作气: { pinyin: 'yī gǔ zuò qì', meaning: 'All in one charge' },
  继往开来: { pinyin: 'jì wǎng kāi lái', meaning: 'Carrying forward anew' },
  以礼待机: { pinyin: 'yǐ lǐ dài jī', meaning: 'Polite to the machine' },
  彬彬有礼: { pinyin: 'bīn bīn yǒu lǐ', meaning: 'Graceful and courteous' },
  谦谦君子: { pinyin: 'qiān qiān jūn zǐ', meaning: 'Modest and gentle' },
  百炼成金: { pinyin: 'bǎi liàn chéng jīn', meaning: 'Refined to pure gold' },
  精益求精: { pinyin: 'jīng yì qiú jīng', meaning: 'Always striving for better' },
  千锤百炼: { pinyin: 'qiān chuí bǎi liàn', meaning: 'Forged a thousand times' },
  格物致知: { pinyin: 'gé wù zhì zhī', meaning: 'Seek truth through study' },
  学而不厌: { pinyin: 'xué ér bù yàn', meaning: 'Never tired of learning' },
  不耻下问: { pinyin: 'bù chǐ xià wèn', meaning: 'Humble enough to ask' },
  一字千金: { pinyin: 'yī zì qiān jīn', meaning: 'Every word worth gold' },
  惜墨如金: { pinyin: 'xī mò rú jīn', meaning: 'Sparing with every word' },
  言必有中: { pinyin: 'yán bì yǒu zhòng', meaning: 'Every line hits the mark' },
  大道至简: { pinyin: 'dà dào zhì jiǎn', meaning: 'Truth lies in simplicity' },
  千言万语: { pinyin: 'qiān yán wàn yǔ', meaning: 'A thousand words poured out' },
  滔滔不绝: { pinyin: 'tāo tāo bù jué', meaning: 'An endless flow of words' },
  娓娓道来: { pinyin: 'wěi wěi dào lái', meaning: 'Told with patient detail' },
  全年无休: { pinyin: 'quán nián wú xiū', meaning: 'No days off all year' },
  乐此不疲: { pinyin: 'lè cǐ bù pí', meaning: 'Endless joy in the craft' },
  乐在其中: { pinyin: 'lè zài qí zhōng', meaning: 'Finding joy in the work' },
  分身有术: { pinyin: 'fēn shēn yǒu shù', meaning: 'Master of many selves' },
  千军万马: { pinyin: 'qiān jūn wàn mǎ', meaning: 'Leading a vast army' },
  一呼百应: { pinyin: 'yī hū bǎi yìng', meaning: 'One call, a hundred answer' },
  调兵遣将: { pinyin: 'diào bīng qiǎn jiàng', meaning: 'Directing the whole fleet' },
  雷厉风行: { pinyin: 'léi lì fēng xíng', meaning: 'Swift as thunder and wind' },
  大兴土木: { pinyin: 'dà xīng tǔ mù', meaning: 'Building on a grand scale' },
  动如脱兔: { pinyin: 'dòng rú tuō tù', meaning: 'Quick to leap into action' },
  触类旁通: { pinyin: 'chù lèi páng tōng', meaning: 'Connecting across domains' },
  融会贯通: { pinyin: 'róng huì guàn tōng', meaning: 'Mastery across the whole' },
  博采众长: { pinyin: 'bó cǎi zhòng cháng', meaning: 'Taking the best of all' },
  知行合一: { pinyin: 'zhī xíng hé yī', meaning: 'Thought and action as one' },
  从容不迫: { pinyin: 'cóng róng bù pò', meaning: 'Calm and unhurried' },
  张弛有度: { pinyin: 'zhāng chí yǒu dù', meaning: 'Balanced in pace' },
};

export const legendInfo = (text: string): { pinyin: string; meaning: string } | undefined =>
  LEGEND_INFO[text];

/** Classical Chinese carving verses with concise English translations. */
export const VERSES = [
  { zh: '锲而不舍，金石可镂', en: 'Persistence carves even metal and stone' },
  { zh: '精诚所至，金石为开', en: 'True devotion moves stone and metal' },
  { zh: '千磨万击还坚劲', en: 'Steadfast through a thousand trials' },
  { zh: '长风破浪会有时', en: 'A day will come to ride the wind and waves' },
  { zh: '纸上得来终觉浅', en: 'Words on paper alone stay shallow' },
  { zh: '绝知此事要躬行', en: 'True knowing comes only from doing' },
  { zh: '星垂平野阔', en: 'Stars hang low over the wide plain' },
  { zh: '月涌大江流', en: 'The moon rides the rushing river' },
  { zh: '夜深知雪重', en: 'Late at night, you feel the heavy snow' },
  { zh: '山高月小，水落石出', en: 'High peaks shrink the moon; low waters reveal the stone' },
  { zh: '万物静观皆自得', en: 'In stillness, all things find harmony' },
  { zh: '岁暮阴阳催短景', en: 'Year’s end hastens the short winter light' },
] as const;

export const cutAskedReason = (lang: Lang): string =>
  lang === 'en' ? 'A carving style you chose yourself' : '你自己选的刻法';
