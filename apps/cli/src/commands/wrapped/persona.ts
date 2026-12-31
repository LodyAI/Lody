import { habits, times } from './habits';
import type { Intent } from './lexicon/index';
import type { Cut, Persona, Streak, Tally } from './report';

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
const share = (part: number, whole: number) => (whole === 0 ? 0 : part / whole);
const count = (value: number) => value.toLocaleString('en-US');
const percent = (value: number) => Math.round(value * 100);

/** What a seal can say about each trait. The first is the plainest. */
const texts = {
  night: ['不夜之人', '夜以继日', '枕戈待旦', '披星戴月'],
  morning: ['日出而作', '闻鸡起舞', '一日之计'],
  streak: ['日日不辍', '持之以恒', '水滴石穿', '风雨无阻'],
  many: ['统御百工', '兼收并蓄', '海纳百川'],
  loyal: ['从一而终', '情有独钟', '一往情深'],
  marathon: ['一以贯之', '锲而不舍', '马不停蹄'],
  again: ['再接再厉', '得寸进尺', '一鼓作气', '继往开来'],
  polite: ['以礼待机', '彬彬有礼', '谦谦君子'],
  picky: ['百炼成金', '精益求精', '千锤百炼'],
  curious: ['格物致知', '学而不厌', '不耻下问'],
  terse: ['一字千金', '惜墨如金', '言必有中', '大道至简'],
  verbose: ['千言万语', '滔滔不绝', '娓娓道来'],
  weekend: ['全年无休', '乐此不疲', '乐在其中'],
  delegate: ['分身有术', '千军万马', '一呼百应', '调兵遣将'],
  hands: ['雷厉风行', '大兴土木', '动如脱兔'],
  polyglot: ['触类旁通', '融会贯通', '博采众长'],
  balanced: ['知行合一', '从容不迫', '张弛有度'],
};
export const legends = Object.values(texts).flat();

/** Why a year got its text: a sentence round one whole number. A link carries the number, and the sentence is said again from here. */
export const reasons: Record<keyof typeof texts, (value: number, word: string) => string> = {
  balanced: () => '说到的，都做了',
  night: (value) => `${value}% 的话是在夜里 11 点到凌晨 5 点之间说的`,
  morning: (value) => `${value}% 的话是在早上 9 点之前说的`,
  streak: (value) => `连续 ${value} 天没有断过`,
  many: (value) => `同时用着 ${value} 家 agent`,
  loyal: (value) => `${count(value)} 个会话，只用一家`,
  marathon: (value) => `最长的一个会话累计跑了 ${(value / 10).toFixed(1)} 小时`,
  again: (value, word) => `说了 ${count(value)} 次「${word}」`,
  polite: (value) => `对着机器客气了 ${count(value)} 次`,
  picky: (value) => `打回去 ${count(value)} 次才肯收下`,
  curious: (value) => `问了 ${count(value)} 次为什么`,
  terse: (value) => `平均一句话只有 ${value} 个字`,
  verbose: (value) => `平均一句话要说 ${value} 个字`,
  weekend: (value) => `${value}% 的话是在周末说的`,
  delegate: (value) => `派出去 ${count(value)} 个分身`,
  hands: (value) => `你说一句，它动 ${value} 次手`,
  polyglot: (value) => `${value} 种语言都改得不少`,
};

/** Which of several alike goes by whose machine it is, so it stays the same however the year goes on. The name itself is not kept. */
function pick(options: readonly string[], owner: string): string {
  const mark = owner
    ? [...owner].reduce((hash, char) => (hash * 31 + char.codePointAt(0)!) % 9973, 7)
    : 0;
  return options[mark % options.length]!;
}

/**
 * Each trait scores how far a year sits past an ordinary one; 1 is "clearly this person".
 * The strongest wins, so a seal always names the least ordinary thing about the year.
 */
export function personaOf(tally: Tally, streak: Streak, owner = ''): Persona {
  const said = (...ids: Intent[]) => ids.reduce((sum, id) => sum + times(tally.said, id), 0);
  /** In the words the user really used. */
  const word = (id: Intent) => habits(tally.said, []).find((habit) => habit.id === id)?.text ?? '';
  const night = share(sum(tally.hours.slice(0, 5)) + tally.hours[23]!, tally.prompts);
  const morning = share(sum(tally.hours.slice(5, 9)), tally.prompts);
  const weekend = share(tally.weekdays[0]! + tally.weekdays[6]!, tally.prompts);
  const sessions = Object.values(tally.sessions);
  const agents = sessions.filter((count) => count >= 3).length;
  const length = share(tally.typedChars, tally.prompts);
  const marathon = (tally.marathon?.ms ?? 0) / 3_600_000;
  const languages = Object.values(tally.languages).filter((count) => count >= 50).length;
  const [sent, moves] = [
    share(tally.subagents, tally.prompts),
    share(tally.toolCalls, tally.prompts),
  ];
  const candidates: { id: keyof typeof texts; score: number; value: number }[] = [
    { id: 'night', score: night / 0.25, value: percent(night) },
    { id: 'morning', score: morning / 0.25, value: percent(morning) },
    { id: 'streak', score: streak.days / 45, value: streak.days },
    { id: 'many', score: agents / 4, value: agents },
    {
      id: 'loyal',
      score: sum(sessions) >= 30 && sessions.length === 1 ? 0.8 : 0,
      value: sum(sessions),
    },
    { id: 'marathon', score: marathon / 40, value: Math.round(marathon * 10) },
    { id: 'again', score: share(said('go'), tally.prompts) / 0.12, value: said('go') },
    {
      id: 'polite',
      score: share(said('thanks', 'please'), tally.prompts) / 0.1,
      value: said('thanks', 'please'),
    },
    {
      id: 'picky',
      score: share(said('wrong', 'ugly', 'again'), tally.prompts) / 0.1,
      value: said('wrong', 'ugly', 'again'),
    },
    {
      id: 'curious',
      score: share(said('why', 'unclear'), tally.prompts) / 0.1,
      value: said('why', 'unclear'),
    },
    { id: 'terse', score: length === 0 ? 0 : 18 / length, value: Math.round(length) },
    { id: 'verbose', score: length / 260, value: Math.round(length) },
    { id: 'weekend', score: weekend / 0.36, value: percent(weekend) },
    { id: 'delegate', score: sent / 0.3, value: tally.subagents },
    { id: 'hands', score: moves / 60, value: Math.round(moves) },
    { id: 'polyglot', score: languages / 6, value: languages },
  ];
  const best = candidates.reduce((a, b) => (b.score > a.score ? b : a));
  // A handful of prompts cannot characterise anybody.
  const { id, value } =
    tally.prompts < 20 || best.score < 0.6 ? { id: 'balanced' as const, value: 0 } : best;
  return {
    id,
    text: pick(texts[id], owner),
    value,
    reason: reasons[id](value, id === 'again' ? word('go') : ''),
  };
}

/** The ways a face can be cut, named as seal carvers name them. */
export const cuts: Record<Cut['id'], string> = {
  han: '白文',
  qin: '田字格',
  xi: '宽边朱文',
  yuan: '元朱文',
  mixed: '朱白相间',
  round: '圆印',
};

/** As with the texts: one number, one sentence. */
export const cutReasons: Record<Cut['id'], (value: number) => string> = {
  han: () => '四平八稳，字占满整面',
  qin: (value) => `连着 ${value} 天没断，一格一格码得整齐`,
  xi: (value) => `一句话换 ${value} 次动手，边框比字还粗`,
  yuan: (value) => `一句话平均 ${value} 个字，说得细，线也细`,
  mixed: () => '两家 agent 用得差不多，一半红一半白',
  round: () => '几乎只用一家，转来转去还是它',
};
/** A cut asked for by name. */
export function named(name: string): Cut {
  const [id] = (Object.entries(cuts) as [Cut['id'], string][]).find(([, known]) => known === name)!;
  return { id, name, value: 0, asked: true, reason: '你自己选的刻法' };
}

/** The text says what stands out most; the cut says how the year went about it. */
export function cutOf(tally: Tally, streak: Streak): Cut {
  const [first = 0, second = 0] = Object.values(tally.sessions).sort((a, b) => b - a);
  const all = sum(Object.values(tally.sessions));
  const length = share(tally.typedChars, tally.prompts);
  const moves = share(tally.toolCalls, tally.prompts);
  const candidates: { id: Cut['id']; score: number; value: number }[] = [
    { id: 'han', score: 1, value: 0 },
    { id: 'qin', score: streak.days / 14, value: streak.days },
    { id: 'xi', score: moves / 45, value: Math.round(moves) },
    { id: 'yuan', score: length / 180, value: Math.round(length) },
    { id: 'mixed', score: share(second, first) / 0.6, value: 0 },
    { id: 'round', score: all >= 20 && share(first, all) >= 0.95 ? 1.2 : 0, value: 0 },
  ];
  const { id, value } =
    tally.prompts < 20 ? candidates[0]! : candidates.reduce((a, b) => (b.score > a.score ? b : a));
  return { id, name: cuts[id], value, asked: false, reason: cutReasons[id](value) };
}

export function streakOf(dates: readonly string[]): Streak {
  let best: Streak = { days: 0, from: '', to: '' };
  let run: Streak = best;
  for (const date of [...dates].sort()) {
    const next = run.to !== '' && Date.parse(date) - Date.parse(run.to) === 86_400_000;
    run = next ? { ...run, days: run.days + 1, to: date } : { days: 1, from: date, to: date };
    if (run.days > best.days) best = run;
  }
  return best;
}
