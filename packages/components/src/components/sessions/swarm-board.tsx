import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { ArrowRight, X } from 'lucide-react';
import { styles as task } from '../ai-gui/subagent-task-panel.stylex';
import { Button } from '@lody/ui/button';
import { Tabs } from '@lody/ui/tabs';
import {
  useWindowDragRegionStyle,
  useWindowsCaptionPadStyle,
  WINDOW_DRAG_EXEMPT_CLASS,
} from '@/ui/window-drag-region';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import type { MachineId, SessionId } from '@lody/shared';
import type { SwarmBoard } from '@lody/shared/local-machine-rpc';
import type { WorkspaceRuntime } from '@/atoms/runtime';

type Source = {
  machineId: MachineId;
  sessionId: SessionId;
  load: NonNullable<WorkspaceRuntime['requestSessionLiveStatus']>;
};
type Member = SwarmBoard['members'][number];
type Post = SwarmBoard['posts'][number];
type Filter = { from: string; to?: string };

const s = stylex.create({
  panel: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    paddingInline: space[3],
    backgroundColor: colors.background,
    color: colors.label,
    fontSize: text.subheadlineSize,
  },
  header: { display: 'flex', alignItems: 'center', gap: space[2], paddingBlock: space[2] },
  title: {
    fontWeight: 600,
    minWidth: 0,
    flex: 1,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  body: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 },
  scroll: { minHeight: 0, overflowY: 'auto', paddingBlock: space[2], outlineOffset: '-2px' },
  item: { paddingBlock: space[2], overflowWrap: 'anywhere' },
  info: {
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    fontVariantNumeric: 'tabular-nums',
  },
  copy: { marginTop: space[1], whiteSpace: 'pre-wrap', lineHeight: text.bodyLeading },
  graph: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0,1fr) minmax(42px,1.3fr) minmax(0,1fr)',
    alignItems: 'center',
    paddingBlock: space[3],
  },
  node: { display: 'flex', alignItems: 'center', height: 40 },
  curve: { color: colors.accent, width: '100%' },
});

export function SwarmPanel({ source, onClose }: { source: Source; onClose: () => void }) {
  const { machineId, sessionId, load } = source;
  const [board, setBoard] = useState<SwarmBoard | null>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (!document.hidden) {
        try {
          const result = await load(machineId, sessionId, { includeSwarm: true, timeoutMs: 5000 });
          if (disposed) return;
          if (
            !result?.success ||
            result.sessionId !== sessionId ||
            result.machineId !== machineId ||
            result.swarm === undefined
          )
            throw new Error('Swarm unavailable');
          setBoard(result.swarm);
          setFailed(false);
        } catch {
          if (!disposed) setFailed(true);
        }
      }
      if (!disposed) timer = setTimeout(poll, 1500);
    }
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [load, machineId, sessionId]);
  return <SwarmView board={board} failed={failed} onClose={onClose} />;
}

// A directed link counts posts, not mentions. Do not infer recipients from
// an agent's assignment or arbitrary substrings in a name.
export function indexBoard({ members, posts }: Pick<SwarmBoard, 'members' | 'posts'>) {
  const names = new Map(members.map((m) => [m.name.toLowerCase(), m.name]));
  const edges = new Map<string, { from: string; to: string; count: number }>();
  const recipients = new Map<number, Set<string>>();
  for (const p of posts) {
    const targets = new Set<string>();
    for (const match of p.text.matchAll(
      /(?:^|[^\p{L}\p{N}_@.-])@([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*)/gu
    )) {
      const key = match[1]!.toLowerCase();
      if (key === 'all') for (const m of members) targets.add(m.name);
      else {
        const name = names.get(key);
        if (name) targets.add(name);
      }
    }
    targets.delete(p.agent);
    recipients.set(p.seq, targets);
    for (const to of targets) {
      const id = JSON.stringify([p.agent, to]);
      const edge = edges.get(id) ?? { from: p.agent, to, count: 0 };
      edge.count++;
      edges.set(id, edge);
    }
  }
  return { edges: [...edges.values()], recipients };
}

type RowProps = { member: Member; posts: Post[]; select: (filter: Filter) => void };
function Person({ member: m, posts, select }: RowProps) {
  const { t } = useTranslation();
  const own = posts.filter((p) => p.agent === m.name);
  const last = own.at(-1);
  const unread = (posts.at(-1)?.seq ?? 0) - m.lastRead;
  const tone = m.failed ? task.markFailed : m.state === 'working' && task.markDone;
  const labels = {
    working: t('sessions.working'),
    waiting: t('swarm.waiting'),
    killed: t('sidebar.cli.stopped'),
    unknown: t('sessions.subagentTasks.statusUnknown'),
  };
  return (
    <article data-testid="swarm-member" {...stylex.props(s.item, task.rowRuled)}>
      <div {...stylex.props(task.line)}>
        <strong {...stylex.props(s.title)} title={m.name}>
          {m.name}
        </strong>
        <span {...stylex.props(s.info, tone)}>
          {m.failed ? t('sessions.subagentTasks.statusFailed') : labels[m.state]}
        </span>
      </div>
      <div {...stylex.props(s.info)}>{[m.role, m.model, m.tool].filter(Boolean).join(' · ')}</div>
      {last && (
        <div title={last.text} {...stylex.props(task.description)}>
          #{last.seq} {last.text}
        </div>
      )}
      <div {...stylex.props(task.line, s.info)}>
        {t('swarm.steps', { n: m.steps })}
        {unread > 0 && <span>{t('swarm.unread', { n: unread })}</span>}
        <Button variant="ghost" size="mini" onClick={() => select({ from: m.name })}>
          {t('swarm.posts', { n: own.length })}
          <ArrowRight size={13} />
        </Button>
      </div>
    </article>
  );
}

function Graph({
  members,
  edges,
  select,
}: {
  members: Member[];
  edges: ReturnType<typeof indexBoard>['edges'];
  select: (pair: Filter) => void;
}) {
  const { t } = useTranslation();
  const marker = useId();
  const names = members.map((m) => m.name);
  const column = (
    <div>
      {names.map((name) => (
        <div key={name} {...stylex.props(s.node)}>
          <span title={name} {...stylex.props(task.description)}>
            {name}
          </span>
        </div>
      ))}
    </div>
  );
  const y = (name: string) => 20 + 40 * names.indexOf(name);
  const h = 40 * names.length;
  const links = edges.filter((e) => names.includes(e.from));
  if (!links.length) return <p {...stylex.props(s.info)}>{t('swarm.noLinks')}</p>;
  return (
    <>
      <div {...stylex.props(s.graph)}>
        {column}
        <svg
          aria-hidden="true"
          {...stylex.props(s.curve)}
          viewBox={'0 0 120 ' + h}
          height={h}
          preserveAspectRatio="none"
        >
          <defs>
            <marker id={marker} markerWidth="5" markerHeight="5" refX="5" refY="2.5" orient="auto">
              <path d="M0 0 L5 2.5 L0 5Z" fill="currentColor" />
            </marker>
          </defs>
          {links.map(({ from, to, count }) => (
            <path
              key={JSON.stringify([from, to])}

              d={['M', 0, y(from), 'C', 60, y(from), 60, y(to), 113, y(to)].join(' ')}
              strokeWidth={1.5 + Math.min(2, Math.log2(count))}
              markerEnd={'url(#' + marker + ')'}
              stroke="currentColor"
              fill="none"
            />
          ))}
        </svg>
        {column}
      </div>
      {links.map((e) => (
        <div key={JSON.stringify([e.from, e.to])}>
          <Button variant="ghost" size="small" onClick={() => select(e)}>
            {e.from} → {e.to} ×{e.count}
          </Button>
        </div>
      ))}
    </>
  );
}
export function SwarmView({
  board,
  failed,
  onClose,
}: {
  board?: SwarmBoard | null;
  failed: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const header = stylex.props(s.header, useWindowDragRegionStyle(), useWindowsCaptionPadStyle());
  const [tab, setTab] = useState('members');
  const [filter, setFilter] = useState<Filter>();
  const members = board?.members ?? [];
  const posts = board?.posts ?? [];
  const { edges, recipients } = indexBoard({ members, posts });
  function select(f: Filter) {
    setFilter(f);
    setTab('posts');
  }
  const visible = posts
    .filter(
      (p) =>
        !filter ||
        (filter.to
          ? p.agent === filter.from && recipients.get(p.seq)?.has(filter.to)
          : p.agent === filter.from || recipients.get(p.seq)?.has(filter.from))
    )
    .reverse();
  return (
    <aside aria-label={t('swarm.title')} {...stylex.props(s.panel)}>
      <header {...header}>
        <strong {...stylex.props(s.title)} title={board?.title}>
          {board?.title || t('swarm.title')}
        </strong>
        <span {...stylex.props(s.info)}>
          {board && t('swarm.posts', { n: posts.at(-1)?.seq ?? 0 })}
        </span>
        <span className={WINDOW_DRAG_EXEMPT_CLASS}>
          <Button
            size="small"
            variant="ghost"
            icon
            aria-label={t('common.close')}
            onClick={onClose}
          >
            <X size={16} />
          </Button>
        </span>
      </header>
      {failed && (
        <div role="status" {...stylex.props(s.info)}>
          {t('sessions.route.reconnectingTitle')}
        </div>
      )}
      {board?.truncated && <div {...stylex.props(s.info)}>{t('swarm.limited')}</div>}
      {!board ? (
        !failed && (
          <p {...stylex.props(s.info)}>{board === null ? t('swarm.empty') : t('common.loading')}</p>
        )
      ) : (
        <Tabs.Root value={tab} onValueChange={(v) => setTab(String(v))} xstyle={s.body}>
          <Tabs.List size="small" stretch aria-label={t('swarm.title')}>
            <Tabs.Tab value="members">
              {t('sessions.access.members')} · {members.length}
            </Tabs.Tab>
            <Tabs.Tab value="posts">{t('swarm.board')}</Tabs.Tab>
            <Tabs.Tab value="graph">{t('swarm.graph')}</Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="members" xstyle={s.scroll} data-text-selectable>
            {members.map((m) => (
              <Person key={m.name} member={m} posts={posts} select={select} />
            ))}
          </Tabs.Panel>
          <Tabs.Panel value="posts" xstyle={s.scroll} data-text-selectable>
            {filter && (
              <Button
                variant="secondary"
                size="small"
                aria-label={t('sessions.prTab.clearFilter')}
                onClick={() => setFilter(undefined)}
              >
                {filter.from}
                {filter.to ? ' → ' + filter.to : ''}
                <X size={12} />
              </Button>
            )}
            {!visible.length && <p {...stylex.props(s.info)}>{t('swarm.noPosts')}</p>}
            {visible
              .slice()
              .reverse()
              .map((p) => (
                <article
                  key={p.seq}

                  {...stylex.props(task.rowRuled, s.item)}
                >
                  <div {...stylex.props(task.line, s.info)}>
                    #{p.seq} <strong {...stylex.props(task.actor)}>{p.agent}</strong>
                    <time {...stylex.props(task.meta)}>{p.time}</time>
                  </div>
                  <div {...stylex.props(s.copy)}>{p.text}</div>
                </article>
              ))}
          </Tabs.Panel>
          <Tabs.Panel value="graph" xstyle={s.scroll}>
            <Graph members={members} edges={edges} select={select} />
          </Tabs.Panel>
        </Tabs.Root>
      )}
    </aside>
  );
}
