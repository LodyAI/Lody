import { parseArgs } from 'node:util';
import { type Lang, resolveLang } from './i18n';
import { cuts } from './persona';

export interface Options {
  year: number;
  timeZone: string;
  lang: Lang;
  providers?: string[];
  seal?: string;
  cut?: string;
  from?: string;
  tui: boolean;
  json: boolean;
  demo: boolean;
  open: boolean;
  cache: boolean;
  help: boolean;
}

export function helpFor(lang: Lang = 'zh'): string {
  const cutList = Object.values(cuts).join(lang === 'en' ? ' / ' : '、');
  if (lang === 'en') {
    return `Suiyin (岁印): carve your year with coding agents into a seal

  npx lody wrapped            Read all local sessions and open your year in review
  --year 2026                 Year to summarize (defaults to last year in January)
  --lang zh|en                CLI and browser language (auto-detected by default)
  --seal 知行合一             Custom seal legend, 1 to 4 Chinese characters
  --cut 元朱文                Custom carving style: ${cutList}
  --provider claude           Filter to one agent (repeatable)
  --timezone Asia/Shanghai    Time zone (defaults to system time zone)
  --json                      Print stats as JSON only
  --from report.json          Re-open from an exported JSON report
  --demo                      Preview with demo data
  --no-tui                    Skip fullscreen TUI and print a static summary + link
  --no-open                   Print the link without opening the browser
  --no-cache                  Ignore the local scan cache and rescan everything

Everything runs locally. The link and share cards contain only numbers and a few short recurring phrases—anyone with the link or QR code can read the full report.`;
  }
  return `岁印 suiyin：把这一年和 coding agent 的会话，刻成一枚印

  npx lody wrapped            读取本机全部会话，打开你的年终总结
  --year 2026                 年份（1 月里默认去年）
  --lang zh|en                界面语言（默认跟随系统语言）
  --seal 知行合一             自己定印文，1 到 4 个字
  --cut 元朱文                自己定刻法：${cutList}
  --provider claude           只看某个 agent，可重复
  --timezone Asia/Shanghai    时区，默认跟随系统
  --json                      只输出统计数据
  --from report.json          用已有的统计数据重新打开
  --demo                      用示例数据看看效果
  --no-tui                    不进全屏 TUI，直接输出静态报告和链接
  --no-open                   只给出链接，不打开浏览器
  --no-cache                  忽略本地扫描缓存，强制重扫

读取和统计都在本机完成。结果只有数字和你反复说的几句短话，全部写在链接里，谁拿到链接或分享卡都能看全。`;
}

export const help = helpFor('zh');

/** Reads `--lang` before full argument validation so even parse errors speak the right language. */
export function peekLang(argv: readonly string[], fallback: Lang = 'zh'): Lang {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--lang') return resolveLang(argv[i + 1]) ?? fallback;
    if (arg.startsWith('--lang=')) return resolveLang(arg.slice(7)) ?? fallback;
  }
  return fallback;
}

export function parseOptions(
  argv: readonly string[],
  now = new Date(),
  defaultLang: Lang = 'zh'
): Options {
  const { values } = parseArgs({
    args: [...argv],
    allowNegative: true,
    options: {
      year: { type: 'string' },
      timezone: { type: 'string' },
      lang: { type: 'string' },
      provider: { type: 'string', multiple: true },
      seal: { type: 'string' },
      cut: { type: 'string' },
      from: { type: 'string' },
      json: { type: 'boolean', default: false },
      demo: { type: 'boolean', default: false },
      tui: { type: 'boolean', default: true },
      open: { type: 'boolean', default: true },
      cache: { type: 'boolean', default: true },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const lang = values.lang === undefined ? defaultLang : resolveLang(values.lang);
  if (!lang)
    throw new Error(
      defaultLang === 'en'
        ? `--lang expects zh or en, got ${values.lang}`
        : `--lang 需要 zh 或 en，收到的是 ${values.lang}`
    );
  const en = lang === 'en';
  const year =
    values.year === undefined
      ? now.getFullYear() - (now.getMonth() === 0 ? 1 : 0)
      : Number(values.year);
  if (!Number.isInteger(year) || year < 2020 || year > 2100)
    throw new Error(
      en
        ? `--year expects a year, got ${values.year}`
        : `--year 需要一个年份，收到的是 ${values.year}`
    );
  const timeZone = values.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat('en', { timeZone });
  } catch {
    throw new Error(en ? `Unknown time zone: ${timeZone}` : `不认识的时区 ${timeZone}`);
  }
  const seal = values.seal?.trim();
  if (seal !== undefined && !/^\p{Script=Han}{1,4}$/u.test(seal))
    throw new Error(en ? '--seal requires 1 to 4 Chinese characters' : '--seal 需要 1 到 4 个汉字');
  if (values.cut !== undefined && !Object.values(cuts).includes(values.cut))
    throw new Error(
      en
        ? `--cut expects one of: ${Object.values(cuts).join(', ')}`
        : `--cut 需要一种刻法：${Object.values(cuts).join('、')}`
    );
  return {
    year,
    timeZone,
    lang,
    tui: values.tui,
    json: values.json,
    demo: values.demo,
    open: values.open,
    cache: values.cache,
    help: values.help,
    ...(values.provider ? { providers: values.provider } : {}),
    ...(seal ? { seal } : {}),
    ...(values.cut ? { cut: values.cut } : {}),
    ...(values.from ? { from: values.from } : {}),
  };
}
