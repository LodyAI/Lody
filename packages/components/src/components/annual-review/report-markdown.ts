import { formatCompactNumber } from '@/lib/format-compact-number';
import type { AnnualReviewModel } from '@/lib/annual-review';

const WEEKDAY_NAMES = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;

export function formatHourRange(hour: number): string {
  const start = ((Math.round(hour) % 24) + 24) % 24;
  const end = (start + 1) % 24;
  return `${String(start).padStart(2, '0')}:00 – ${String(end).padStart(2, '0')}:00`;
}

export function formatAgentHours(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0h';
  const totalMinutes = Math.round(ms / 60_000);
  if (totalMinutes < 60) return `${Math.max(1, totalMinutes)}m`;
  const hours = Math.round(ms / 3_600_000);
  return `${hours}h`;
}

export function formatShortDate(isoDate: string | null, locale = 'en'): string {
  if (!isoDate) return '';
  const parts = isoDate.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return isoDate;
  const date = new Date(parts[0]!, parts[1]! - 1, parts[2]!);
  try {
    return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date);
  } catch {
    return isoDate;
  }
}

export function formatDateSpan(
  firstDate: string | null,
  lastDate: string | null,
  year: number,
  locale = 'en'
): string {
  if (!firstDate || !lastDate) return String(year);
  if (firstDate === lastDate) return `${formatShortDate(firstDate, locale)}, ${year}`;
  return `${formatShortDate(firstDate, locale)} – ${formatShortDate(lastDate, locale)}, ${year}`;
}

export function resolveTopWeekdayIndex(weekday: readonly number[]): number {
  let bestIndex = 0;
  let bestValue = -1;
  for (let i = 0; i < weekday.length; i += 1) {
    const count = weekday[i] ?? 0;
    if (count > bestValue) {
      bestValue = count;
      bestIndex = i;
    }
  }
  return bestIndex;
}

/**
 * Formats the Annual Review model as a self-contained Markdown report ready to
 * paste into notes, team updates, or year-end reflections.
 */
export function formatAnnualReviewMarkdown(model: AnnualReviewModel, locale = 'en'): string {
  const { summary, calendar, fleet, rhythm, territories } = model;
  const span = formatDateSpan(
    model.dateSpan.firstDate,
    model.dateSpan.lastDate,
    model.year,
    locale
  );
  const topWeekday = WEEKDAY_NAMES[resolveTopWeekdayIndex(rhythm.weekday)] ?? 'Wednesday';
  const worktreePct = Math.round(fleet.worktreeRate * 100);
  const weekendPct = Math.round(rhythm.weekendShare * 100);
  const mergePct =
    summary.totalPrs > 0 ? Math.round((summary.mergedPrs / summary.totalPrs) * 100) : 0;

  const lines: string[] = [
    `# ${model.year} Annual Report — ${model.workspaceName}`,
    '',
    `_${span} · ${model.source === 'sample' ? 'Sample Preview' : 'Local Workspace'}_`,
    '',
    '## Summary',
    '',
    `| Metric | Value | Detail |`,
    `| --- | ---: | --- |`,
    `| Sessions | ${formatCompactNumber(summary.totalSessions, locale)} | ${summary.rootSessions} root · ${summary.delegatedSessions} delegated |`,
    `| Lines changed | ${formatCompactNumber(summary.linesChanged, locale)} | +${formatCompactNumber(summary.linesAdded, locale)} / -${formatCompactNumber(summary.linesRemoved, locale)} |`,
    `| Pull requests | ${summary.mergedPrs} | ${summary.totalPrs > 0 ? `${mergePct}% merged of ${summary.totalPrs} opened` : 'No PRs tracked'} |`,
    `| Active days | ${calendar.activeDays} | ${calendar.longestStreak}d longest streak |`,
    `| Agent runtime | ${formatAgentHours(summary.agentActiveMs)} | Peak ${summary.peakConcurrency}x parallel |`,
  ];

  if (calendar.peakDay) {
    const peakDate = formatShortDate(calendar.peakDay.date, locale);
    const repoPart = calendar.peakDay.topRepo ? ` in \`${calendar.peakDay.topRepo}\`` : '';
    const titlePart = calendar.peakDay.highlightTitle
      ? ` ("${calendar.peakDay.highlightTitle}")`
      : '';
    lines.push(
      '',
      `**Busiest day:** ${peakDate} — ${calendar.peakDay.sessions} sessions, ${calendar.peakDay.lines.toLocaleString(locale)} lines${repoPart}${titlePart}.`
    );
  }

  if (fleet.agents.length > 0) {
    lines.push(
      '',
      '## Agent Fleet',
      '',
      '| Agent | Sessions | Share | Top model |',
      '| --- | ---: | ---: | --- |'
    );
    for (const agent of fleet.agents) {
      lines.push(
        `| ${agent.label} | ${agent.sessions} | ${Math.round(agent.share * 100)}% | ${agent.topModel ?? '—'} |`
      );
    }
  }

  if (fleet.machines.length > 0) {
    lines.push(
      '',
      '**Machines:** ' +
        fleet.machines.map((m) => `${m.name} (${Math.round(m.share * 100)}%)`).join(' · ')
    );
  }

  lines.push(
    '',
    '## Working Rhythm',
    '',
    `- **Peak hour:** ${formatHourRange(rhythm.peakHour)}`,
    `- **Most active weekday:** ${topWeekday}`,
    `- **Weekend share:** ${weekendPct}%`,
    `- **Worktree isolation:** ${worktreePct}% of sessions`,
    `- **Max branch fanout:** ${fleet.maxBranchFanout} branches`
  );

  if (territories.topRepos.length > 0) {
    lines.push(
      '',
      '## Repositories',
      '',
      '| Repository | Sessions | Lines changed | Merged PRs | Share |',
      '| --- | ---: | ---: | ---: | ---: |'
    );
    for (const repo of territories.topRepos) {
      lines.push(
        `| \`${repo.fullName}\` | ${repo.sessions} | ${formatCompactNumber(repo.lines, locale)} | ${repo.mergedPrs} | ${Math.round(repo.share * 100)}% |`
      );
    }
  }

  const craftParts: string[] = [];
  if (territories.topTools.length > 0) {
    craftParts.push(
      `- **Top tools:** ${territories.topTools
        .slice(0, 4)
        .map((t) => `${t.name} (${t.count.toLocaleString(locale)})`)
        .join(' · ')}`
    );
  }
  if (territories.topMcpServers.length > 0) {
    craftParts.push(
      `- **MCP servers:** ${territories.topMcpServers
        .slice(0, 4)
        .map((m) => `${m.name} (${m.count.toLocaleString(locale)})`)
        .join(' · ')}`
    );
  }
  if (territories.topSkills.length > 0) {
    craftParts.push(
      `- **Skills invoked:** ${territories.topSkills
        .slice(0, 4)
        .map((s) => `${s.name} (${s.count.toLocaleString(locale)})`)
        .join(' · ')}`
    );
  }
  if (craftParts.length > 0) {
    lines.push('', '## Craft & Tooling', '', ...craftParts);
  }

  lines.push('');
  return lines.join('\n');
}
