/* The stage's Check Landing: the app's chat-landing HomeDashboard (Now board,
   plan usage, agent share, last-7-days strip) above the new-chat composer. */

import * as stylex from '@stylexjs/stylex';
import { ArrowUp, Folder, GitBranch, GitPullRequest, Hand, Monitor, Plus } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { StageChrome } from './chrome-copy';
import { AgentMark, agentName, fill } from './parts';
import type { StageHomeItem, StageScenario } from './scenario';

const s = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    height: '100%',
    overflowY: 'auto',
    paddingInline: space[6],
    paddingTop: 56,
    paddingBottom: space[4],
    backgroundColor: colors.background,
    color: colors.label,
    fontSize: text.subheadlineSize,
    scrollbarWidth: 'none',
  },
  column: { display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 640, gap: space[3] },
  heading: {
    margin: 0,
    marginBottom: space[2],
    textAlign: 'center',
    fontSize: 30,
    fontWeight: 600,
    letterSpacing: '-0.03em',
  },
  strip: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[3],
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
  },
  chip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: 3,
    paddingInline: space[2],
    borderRadius: radius.full,
    backgroundColor: colors.trayBackground,
    color: colors.label,
  },
  chipNum: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
    fontVariantNumeric: 'tabular-nums',
  },
  bars: { display: 'inline-flex', gap: 2 },
  bar: { width: 4, height: 4, borderRadius: 1, backgroundColor: colors.accent },
  barDim: { opacity: 0.35 },
  grid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: space[2] },
  stack: { display: 'flex', flexDirection: 'column', gap: space[2], minWidth: 0 },
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    padding: space[3],
    borderRadius: radius.medium,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.raised,
  },
  cardHead: {
    display: 'flex',
    alignItems: 'center',
    marginBottom: space[1],
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
  },
  cardTitle: { marginInlineEnd: 'auto' },
  badge: {
    minWidth: 18,
    paddingInline: 5,
    borderRadius: radius.mini,
    backgroundColor: colors.trayBackground,
    color: colors.label,
    fontSize: text.captionSize,
    textAlign: 'center',
    fontVariantNumeric: 'tabular-nums',
  },
  item: {
    display: 'grid',
    gridTemplateColumns: '16px minmax(0, 1fr) auto',
    alignItems: 'center',
    gap: space[2],
    height: 24,
    marginInline: -4,
    paddingInline: 4,
    borderWidth: 0,
    borderRadius: radius.mini,
    backgroundColor: 'transparent',
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: 'inherit',
    textAlign: 'start',
    cursor: 'default',
  },
  itemOpenable: {
    cursor: 'pointer',
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
  },
  itemTitle: { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' },
  meta: { color: colors.tertiaryLabel, fontSize: text.captionSize, whiteSpace: 'nowrap' },
  more: { marginTop: 2, color: colors.tertiaryLabel, fontSize: text.captionSize },
  usageRow: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: space[3] },
  usageLine: { display: 'flex', justifyContent: 'space-between', fontSize: text.footnoteSize },
  track: {
    height: 4,
    marginBlock: 6,
    overflow: 'hidden',
    borderRadius: radius.full,
    backgroundColor: colors.trayBackground,
  },
  fill: (percent: number) => ({
    width: `${percent}%`,
    height: '100%',
    backgroundColor: colors.accent,
  }),
  agentRow: {
    display: 'grid',
    gridTemplateColumns: '14px 88px minmax(0, 1fr) 34px',
    alignItems: 'center',
    gap: space[2],
    height: 22,
    fontSize: text.footnoteSize,
  },
  agentTrack: {
    height: 4,
    overflow: 'hidden',
    borderRadius: radius.full,
    backgroundColor: colors.trayBackground,
  },
  agentFill: (percent: number) => ({
    width: `${percent * 2}%`,
    height: '100%',
    backgroundColor: colors.label,
    opacity: 0.6,
  }),
  pct: { color: colors.secondaryLabel, textAlign: 'end', fontVariantNumeric: 'tabular-nums' },
  warning: { color: colors.warning },
  success: { color: colors.success },
  muted: { color: colors.tertiaryLabel },
  composer: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    width: '100%',
    maxWidth: 640,
    marginTop: 'auto',
    paddingTop: space[6],
  },
  pills: {
    display: 'flex',
    gap: space[1.5],
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
  },
  pill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 22,
    paddingInline: space[1.5],
    borderRadius: radius.mini,
    backgroundColor: colors.trayBackground,
  },
  box: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: radius.large,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.raised,
  },
  placeholder: { minHeight: 40, color: colors.tertiaryLabel },
  boxFoot: { display: 'flex', alignItems: 'center', gap: space[2], color: colors.secondaryLabel },
  send: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 26,
    height: 26,
    marginInlineStart: 'auto',
    borderRadius: 9999,
    backgroundColor: colors.label,
    color: colors.background,
    opacity: 0.35,
  },
});

function HomeItem({
  item,
  icon,
  meta,
  onOpen,
}: {
  item: StageHomeItem;
  icon: React.ReactNode;
  meta: string;
  onOpen: (id: string) => void;
}) {
  const sessionId = item.sessionId;
  return (
    <button
      type="button"
      data-interactive={sessionId ? '' : undefined}
      onClick={sessionId ? () => onOpen(sessionId) : undefined}
      {...stylex.props(s.item, Boolean(sessionId) && s.itemOpenable)}
    >
      {icon}
      <span {...stylex.props(s.itemTitle)}>{item.title}</span>
      <span {...stylex.props(s.meta)}>{meta}</span>
    </button>
  );
}

export function StageHome({
  chrome,
  scenario,
  onOpen,
}: {
  chrome: StageChrome;
  scenario: StageScenario;
  onOpen: (id: string) => void;
}) {
  const home = scenario.home;
  const codex = agentName('codex');
  return (
    <div {...stylex.props(s.root)}>
      <div {...stylex.props(s.column)}>
        <h2 {...stylex.props(s.heading)}>{chrome.heading}</h2>
        <div {...stylex.props(s.strip)}>
          <span {...stylex.props(s.chip)}>
            {chrome.now}
            <span {...stylex.props(s.chipNum)}>
              <Hand size={12} {...stylex.props(s.warning)} />
              {home.attentionTotal}
            </span>
            <span {...stylex.props(s.chipNum)}>
              <Spinner size="small" label={chrome.running} />
              {home.runningTotal}
            </span>
            <span {...stylex.props(s.chipNum)}>● {home.unreadTotal}</span>
          </span>
          <span>{chrome.week}</span>
          <span {...stylex.props(s.bars)} aria-hidden="true">
            {[1, 1, 0, 1, 1, 1, 0].map((on, index) => (
              <span key={index} {...stylex.props(s.bar, !on && s.barDim)} />
            ))}
          </span>
          <span>
            {home.lines.toLocaleString()} {chrome.linesUnit}
          </span>
        </div>

        <div {...stylex.props(s.grid)}>
          <div {...stylex.props(s.stack)}>
            <section {...stylex.props(s.card)}>
              <div {...stylex.props(s.cardHead)}>
                <span {...stylex.props(s.cardTitle)}>{chrome.attention}</span>
                <span {...stylex.props(s.badge)}>{home.attentionTotal}</span>
              </div>
              {home.attention.map((item) => (
                <HomeItem
                  key={item.id}
                  item={item}
                  icon={<Hand size={13} {...stylex.props(s.warning)} />}
                  meta={chrome.waiting}
                  onOpen={onOpen}
                />
              ))}
              <span {...stylex.props(s.more)}>
                {fill(chrome.showAll, { count: home.attentionTotal })}
              </span>
            </section>
            <section {...stylex.props(s.card)}>
              <div {...stylex.props(s.cardHead)}>
                <span {...stylex.props(s.cardTitle)}>{chrome.running}</span>
                <span {...stylex.props(s.badge)}>{home.runningTotal}</span>
              </div>
              {home.running.map((item) => (
                <HomeItem
                  key={item.id}
                  item={item}
                  icon={<Spinner size="small" label={chrome.running} />}
                  meta={item.meta}
                  onOpen={onOpen}
                />
              ))}
              <span {...stylex.props(s.more)}>
                {fill(chrome.showAll, { count: home.runningTotal })}
              </span>
            </section>
          </div>
          <div {...stylex.props(s.stack)}>
            <section {...stylex.props(s.card)}>
              <div {...stylex.props(s.cardHead)}>
                <span {...stylex.props(s.cardTitle)}>
                  <AgentMark agent="codex" /> {codex}
                </span>
                <span>{chrome.usage}</span>
              </div>
              <div {...stylex.props(s.usageRow)}>
                {home.usage.map((window) => (
                  <div key={window.label}>
                    <div {...stylex.props(s.usageLine)}>
                      <span>{window.label}</span>
                      <span>{window.percent}%</span>
                    </div>
                    <div {...stylex.props(s.track)}>
                      <div {...stylex.props(s.fill(window.percent))} />
                    </div>
                    <span {...stylex.props(s.meta)}>{window.resets}</span>
                  </div>
                ))}
              </div>
            </section>
            <section {...stylex.props(s.card)}>
              <div {...stylex.props(s.cardHead)}>
                <span {...stylex.props(s.cardTitle)}>{chrome.agents}</span>
                <span>{chrome.week}</span>
              </div>
              {home.agents.map((entry) => (
                <div key={entry.agent} {...stylex.props(s.agentRow)}>
                  <AgentMark agent={entry.agent} />
                  <span>{agentName(entry.agent)}</span>
                  <span {...stylex.props(s.agentTrack)}>
                    <span
                      {...stylex.props(s.agentFill(entry.percent))}
                      style={{ display: 'block' }}
                    />
                  </span>
                  <span {...stylex.props(s.pct)}>{entry.percent}%</span>
                </div>
              ))}
            </section>
            <section {...stylex.props(s.card)}>
              <div {...stylex.props(s.cardHead)}>
                <span {...stylex.props(s.cardTitle)}>{chrome.next}</span>
                <span {...stylex.props(s.badge)}>{home.next.length}</span>
              </div>
              {home.next.map((item) => (
                <HomeItem
                  key={item.id}
                  item={{ id: item.id, title: item.title, meta: '', sessionId: item.sessionId }}
                  icon={
                    <GitPullRequest size={13} {...stylex.props(item.ready ? s.success : s.muted)} />
                  }
                  meta={fill(item.ready ? chrome.readyToMerge : chrome.inReview, {
                    pr: ` · #${item.pr}`,
                  })}
                  onOpen={onOpen}
                />
              ))}
            </section>
          </div>
        </div>
      </div>

      <div {...stylex.props(s.composer)}>
        <div {...stylex.props(s.pills)}>
          <span {...stylex.props(s.pill)}>
            <Monitor size={12} />
            {scenario.machine}
          </span>
          <span {...stylex.props(s.pill)}>
            <Folder size={12} />
            lody
          </span>
          <span {...stylex.props(s.pill)}>
            <GitBranch size={12} />
            main · worktree
          </span>
        </div>
        <div {...stylex.props(s.box)}>
          <span {...stylex.props(s.placeholder)}>{scenario.composerPlaceholder}</span>
          <div {...stylex.props(s.boxFoot)}>
            <Plus size={15} />
            <AgentMark agent="codex" />
            <span>GPT-5.5 · Medium</span>
            <span {...stylex.props(s.send)}>
              <ArrowUp size={14} />
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
