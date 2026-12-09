'use client';

import {
  Check,
  ChevronRight,
  Hand,
  ListTodo,
  MessageSquare,
  Plus,
  RotateCcw,
  X,
} from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import {
  getTodayReplicaData,
  type TodayDayGroup,
  type TodayInlinePart,
  type TodayOutlineNode,
  type TodayReplicaCopy,
  type TodayReplicaMember,
  type TodayReplicaMemberId,
  type TodayReplicaSession,
  type TodaySessionStatus,
} from './landing-today-data';

type ZoomTarget =
  | null
  | { kind: 'day'; dayId: TodayDayGroup['id'] }
  | { kind: 'node'; dayId: TodayDayGroup['id']; nodeId: string };

type PickerTab = 'all' | 'sessions' | 'members';

type PickerCandidate =
  | { kind: 'session'; id: string; label: string; status: TodaySessionStatus }
  | { kind: 'member'; id: TodayReplicaMemberId; label: string; member: TodayReplicaMember };

const RING = {
  cx: 6,
  cy: 6,
  r: 5,
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
} as const;

const STROKE = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

/** Exact 12px Linear-style status marks mirrored from production `today-session-mention.tsx`. */
function TodayStatusGlyph({ status }: { status: TodaySessionStatus }) {
  const cls = `today-rep__glyph-svg ${status === 'done' ? 'today-rep__glyph-svg--done' : ''}`;
  if (status === 'waiting') {
    return <Hand size={12} strokeWidth={1.75} className={cls} aria-hidden="true" />;
  }
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" className={cls} aria-hidden="true">
      {status === 'idle' ? <circle {...RING} strokeDasharray="2.2 1.8" /> : null}
      {status === 'running' ? (
        <>
          <circle {...RING} />
          <path d="M6 2.5 A3.5 3.5 0 0 1 6 9.5 Z" fill="currentColor" />
        </>
      ) : null}
      {status === 'unread' ? (
        <>
          <circle {...RING} />
          <circle cx="6" cy="6" r="2.25" fill="currentColor" />
        </>
      ) : null}
      {status === 'later' ? (
        <>
          <circle {...RING} />
          <path d="M6 3.5 V6 L7.75 7.1" {...STROKE} />
        </>
      ) : null}
      {status === 'done' ? (
        <>
          <circle {...RING} />
          <path d="M3.9 6.1 L5.4 7.5 L8.1 4.7" {...STROKE} />
        </>
      ) : null}
    </svg>
  );
}

function MemberAvatar({ member, size = 'sm' }: { member: TodayReplicaMember; size?: 'xs' | 'sm' }) {
  return (
    <span
      className={`today-rep__avatar today-rep__avatar--${member.tone} today-rep__avatar--${size}`}
      aria-hidden="true"
    >
      {member.initials}
    </span>
  );
}

function cloneNodes(nodes: readonly TodayOutlineNode[]): TodayOutlineNode[] {
  return nodes.map((node) => ({
    ...node,
    parts: node.parts.map((part) => ({ ...part })),
    children: cloneNodes(node.children),
  }));
}

function cloneStreams(
  streams: TodayReplicaCopy['streams']
): Record<TodayReplicaMemberId, TodayDayGroup[]> {
  return {
    me: streams.me.map((day) => ({ ...day, nodes: cloneNodes(day.nodes) })),
    maya: streams.maya.map((day) => ({ ...day, nodes: cloneNodes(day.nodes) })),
    alex: streams.alex.map((day) => ({ ...day, nodes: cloneNodes(day.nodes) })),
  };
}

function updateNodeInTree(
  nodes: TodayOutlineNode[],
  nodeId: string,
  updater: (node: TodayOutlineNode) => TodayOutlineNode
): TodayOutlineNode[] {
  return nodes.map((node) => {
    if (node.id === nodeId) return updater(node);
    if (node.children.length === 0) return node;
    const nextChildren = updateNodeInTree(node.children, nodeId, updater);
    return nextChildren === node.children ? node : { ...node, children: nextChildren };
  });
}

function findNodePath(
  nodes: readonly TodayOutlineNode[],
  targetId: string,
  trail: TodayOutlineNode[] = []
): TodayOutlineNode[] | null {
  for (const node of nodes) {
    const next = [...trail, node];
    if (node.id === targetId) return next;
    const found = findNodePath(node.children, targetId, next);
    if (found) return found;
  }
  return null;
}

function plainNodeLabel(
  node: TodayOutlineNode,
  sessionsById: Map<string, TodayReplicaSession>,
  membersById: Map<TodayReplicaMemberId, TodayReplicaMember>
): string {
  return node.parts
    .map((part) => {
      if (part.kind === 'text') return part.text;
      if (part.kind === 'session') return sessionsById.get(part.id)?.title ?? '';
      return membersById.get(part.id)?.handle ?? '';
    })
    .join('')
    .trim();
}

function needsGap(char: string | undefined): boolean {
  return char !== undefined && !/[\s\p{P}]/u.test(char);
}

/**
 * Interactive high-fidelity UI/UX replica of Lody's desktop Today outliner:
 * fold/unfold subtrees, click bullets to zoom with breadcrumb navigation,
 * toggle checkboxes, mutate live `@session` statuses via the real status menu
 * or peek card, switch teammate Today streams, and compose new lines with an
 * authentic `@` All / Conversations / Members mention picker.
 */
export function LandingTodayReplica({ locale }: { locale: ShowcaseLocale }) {
  const seed = useMemo(() => getTodayReplicaData(locale), [locale]);
  const [activeMember, setActiveMember] = useState<TodayReplicaMemberId>('me');
  const [streams, setStreams] = useState<Record<TodayReplicaMemberId, TodayDayGroup[]>>(() =>
    cloneStreams(seed.streams)
  );
  const [sessions, setSessions] = useState<TodayReplicaSession[]>(() =>
    seed.sessions.map((s) => ({ ...s }))
  );
  const [zoom, setZoom] = useState<ZoomTarget>(null);
  const [statusMenu, setStatusMenu] = useState<{ key: string; sessionId: string } | null>(null);
  const [peekSessionId, setPeekSessionId] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);

  // Composer state
  const [draftParts, setDraftParts] = useState<TodayInlinePart[]>([]);
  const [draftText, setDraftText] = useState('');
  const [draftIsTask, setDraftIsTask] = useState(false);
  const [draftIndent, setDraftIndent] = useState<0 | 1>(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerTab, setPickerTab] = useState<PickerTab>('all');
  const [pickerQuery, setPickerQuery] = useState('');
  const [pickerIndex, setPickerIndex] = useState(0);

  const rootRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const nextIdRef = useRef(1);

  // Reset cleanly if locale prop changes in client navigation.
  useEffect(() => {
    setActiveMember('me');
    setStreams(cloneStreams(seed.streams));
    setSessions(seed.sessions.map((s) => ({ ...s })));
    setZoom(null);
    setStatusMenu(null);
    setPeekSessionId(null);
    setDraftParts([]);
    setDraftText('');
    setDraftIsTask(false);
    setDraftIndent(0);
    setPickerOpen(false);
    setDirty(false);
  }, [seed]);

  // Dismiss menus on outside pointerdown or Escape.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (statusMenu && !target.closest('[data-today-status-popover]')) {
        setStatusMenu(null);
      }
      if (pickerOpen && !target.closest('[data-today-composer]')) {
        setPickerOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (pickerOpen) {
        setPickerOpen(false);
        return;
      }
      if (statusMenu) {
        setStatusMenu(null);
        return;
      }
      if (peekSessionId) {
        setPeekSessionId(null);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [pickerOpen, statusMenu, peekSessionId]);

  const membersById = useMemo(
    () => new Map(seed.members.map((member) => [member.id, member])),
    [seed.members]
  );
  const sessionsById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);

  const currentDays = streams[activeMember];
  const activeMemberObj = membersById.get(activeMember) ?? seed.members[0];

  const zoomedDay = zoom ? (currentDays.find((d) => d.id === zoom.dayId) ?? null) : null;
  const zoomedPath =
    zoom?.kind === 'node' && zoomedDay ? findNodePath(zoomedDay.nodes, zoom.nodeId) : null;
  const zoomedNode = zoomedPath ? (zoomedPath[zoomedPath.length - 1] ?? null) : null;

  // Filtered `@` picker candidates.
  const pickerCandidates = useMemo<PickerCandidate[]>(() => {
    const q = pickerQuery.trim().toLowerCase();
    const sessionItems: PickerCandidate[] = sessions
      .filter((s) => !q || s.title.toLowerCase().includes(q) || s.agent.toLowerCase().includes(q))
      .map((s) => ({ kind: 'session', id: s.id, label: s.title, status: s.status }));
    const memberItems: PickerCandidate[] = seed.members
      .filter((m) => !q || m.name.toLowerCase().includes(q) || m.handle.toLowerCase().includes(q))
      .map((m) => ({ kind: 'member', id: m.id, label: m.name, member: m }));
    if (pickerTab === 'sessions') return sessionItems;
    if (pickerTab === 'members') return memberItems;
    return [...sessionItems.slice(0, 4), ...memberItems];
  }, [pickerQuery, pickerTab, sessions, seed.members]);

  const safePickerIndex =
    pickerCandidates.length > 0 ? Math.min(pickerIndex, pickerCandidates.length - 1) : 0;

  const updateCurrentDayNodes = (
    dayId: TodayDayGroup['id'],
    updater: (nodes: TodayOutlineNode[]) => TodayOutlineNode[]
  ) => {
    setDirty(true);
    setStreams((prev) => ({
      ...prev,
      [activeMember]: prev[activeMember].map((day) =>
        day.id === dayId ? { ...day, nodes: updater(day.nodes) } : day
      ),
    }));
  };

  const toggleFold = (dayId: TodayDayGroup['id'], nodeId: string) => {
    updateCurrentDayNodes(dayId, (nodes) =>
      updateNodeInTree(nodes, nodeId, (node) => ({ ...node, folded: !node.folded }))
    );
  };

  const toggleCheck = (dayId: TodayDayGroup['id'], nodeId: string) => {
    updateCurrentDayNodes(dayId, (nodes) =>
      updateNodeInTree(nodes, nodeId, (node) => ({
        ...node,
        isTask: true,
        checked: !node.checked,
      }))
    );
  };

  const toggleIsTask = (dayId: TodayDayGroup['id'], nodeId: string) => {
    updateCurrentDayNodes(dayId, (nodes) =>
      updateNodeInTree(nodes, nodeId, (node) => ({
        ...node,
        isTask: !node.isTask,
        checked: node.isTask ? false : node.checked,
      }))
    );
  };

  const setSessionStatus = (sessionId: string, status: TodaySessionStatus, countdown?: string) => {
    setDirty(true);
    setSessions((prev) => prev.map((s) => (s.id === sessionId ? { ...s, status, countdown } : s)));
    setStatusMenu(null);
  };

  const switchMember = (memberId: TodayReplicaMemberId) => {
    setActiveMember(memberId);
    setZoom(null);
    setStatusMenu(null);
    setPeekSessionId(null);
    setDraftIndent(0);
    if (memberId !== 'me') setDirty(true);
  };

  const resetAll = () => {
    setActiveMember('me');
    setStreams(cloneStreams(seed.streams));
    setSessions(seed.sessions.map((s) => ({ ...s })));
    setZoom(null);
    setStatusMenu(null);
    setPeekSessionId(null);
    setDraftParts([]);
    setDraftText('');
    setDraftIsTask(false);
    setDraftIndent(0);
    setPickerOpen(false);
    setDirty(false);
  };

  const handleDraftChange = (value: string) => {
    setDraftText(value);
    const match = /(?:^|\s)@([^\s@]*)$/u.exec(value);
    if (match) {
      setPickerOpen(true);
      setPickerQuery(match[1] ?? '');
      setPickerIndex(0);
    } else if (pickerOpen) {
      setPickerOpen(false);
      setPickerQuery('');
    }
  };

  const insertCandidate = (candidate: PickerCandidate) => {
    const cleaned = draftText.replace(/(?:^|\s)@[^\s@]*$/u, (full) =>
      full.startsWith(' ') ? ' ' : ''
    );
    const nextParts: TodayInlinePart[] = [...draftParts];
    if (cleaned.length > 0) {
      nextParts.push({ kind: 'text', text: cleaned });
    }
    if (candidate.kind === 'session') {
      nextParts.push({ kind: 'session', id: candidate.id });
    } else {
      nextParts.push({ kind: 'member', id: candidate.id });
    }
    setDraftParts(nextParts);
    setDraftText('');
    setPickerOpen(false);
    setPickerQuery('');
    setPickerIndex(0);
    inputRef.current?.focus();
  };

  const commitDraft = () => {
    const trimmed = draftText.trim();
    if (draftParts.length === 0 && trimmed.length === 0) return;

    const parts: TodayInlinePart[] = [...draftParts];
    if (draftText.length > 0) {
      parts.push({ kind: 'text', text: draftText });
    }
    const newNode: TodayOutlineNode = {
      id: `user-node-${nextIdRef.current++}`,
      isTask: draftIsTask || undefined,
      checked: draftIsTask ? false : undefined,
      parts,
      children: [],
    };

    const targetDayId: TodayDayGroup['id'] = zoomedDay?.id ?? 'today';
    updateCurrentDayNodes(targetDayId, (nodes) => {
      if (zoom?.kind === 'node') {
        return updateNodeInTree(nodes, zoom.nodeId, (node) => ({
          ...node,
          folded: false,
          children: [...node.children, newNode],
        }));
      }
      if (draftIndent === 1 && nodes.length > 0) {
        const lastIndex = nodes.length - 1;
        return nodes.map((node, idx) =>
          idx === lastIndex
            ? { ...node, folded: false, children: [...node.children, newNode] }
            : node
        );
      }
      return [...nodes, newNode];
    });

    setDraftParts([]);
    setDraftText('');
    setPickerOpen(false);
    setPickerQuery('');
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (pickerOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (pickerCandidates.length > 0) {
          setPickerIndex((i) => (i + 1) % pickerCandidates.length);
        }
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (pickerCandidates.length > 0) {
          setPickerIndex((i) => (i - 1 + pickerCandidates.length) % pickerCandidates.length);
        }
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const chosen = pickerCandidates[safePickerIndex];
        if (chosen) insertCandidate(chosen);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setPickerOpen(false);
        return;
      }
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      commitDraft();
      return;
    }

    if (event.key === 'Tab' && !zoom) {
      event.preventDefault();
      setDraftIndent(event.shiftKey ? 0 : 1);
      return;
    }

    if (event.key === 'Backspace' && draftText === '') {
      if (draftParts.length > 0) {
        event.preventDefault();
        setDraftParts((prev) => prev.slice(0, -1));
      } else if (draftIndent === 1) {
        event.preventDefault();
        setDraftIndent(0);
      }
    }
  };

  const openPickerFromButton = () => {
    setPickerOpen((open) => !open);
    setPickerQuery('');
    setPickerTab('all');
    setPickerIndex(0);
    inputRef.current?.focus();
  };

  const renderInlineParts = (
    parts: readonly TodayInlinePart[],
    rowKey: string,
    isChecked = false
  ) =>
    parts.map((part, idx) => {
      const prev = parts[idx - 1];
      const next = parts[idx + 1];
      const prevChar =
        prev?.kind === 'text' ? prev.text[prev.text.length - 1] : prev ? 'x' : undefined;
      const nextChar = next?.kind === 'text' ? next.text[0] : next ? 'x' : undefined;

      if (part.kind === 'text') {
        return isChecked ? (
          <span key={`${rowKey}-t-${idx}`} className="today-rep__plain-done">
            {part.text}
          </span>
        ) : (
          <Fragment key={`${rowKey}-t-${idx}`}>{part.text}</Fragment>
        );
      }

      if (part.kind === 'member') {
        const member = membersById.get(part.id);
        if (!member) return null;
        return (
          <button
            key={`${rowKey}-m-${idx}`}
            type="button"
            className={`today-rep__member-chip ${needsGap(prevChar) ? 'today-rep__chip-gap-start' : ''} ${needsGap(nextChar) ? 'today-rep__chip-gap-end' : ''}`}
            onClick={() => switchMember(member.id)}
          >
            <MemberAvatar member={member} size="xs" />
            <span>{member.name}</span>
          </button>
        );
      }

      const session = sessionsById.get(part.id);
      if (!session) return null;
      const menuKey = `${rowKey}-s-${idx}`;
      const isMenuOpen = statusMenu?.key === menuKey;
      const isDone = session.status === 'done';

      return (
        <span
          key={menuKey}
          className={`today-rep__mention ${needsGap(prevChar) ? 'today-rep__chip-gap-start' : ''} ${!needsGap(nextChar) ? 'today-rep__mention--flush-end' : ''}`}
          data-today-status-popover=""
        >
          <button
            type="button"
            className="today-rep__mention-icon"
            aria-label={`${session.title}: ${seed.statusLabels[session.status]}`}
            aria-expanded={isMenuOpen}
            title={seed.statusLabels[session.status]}
            onClick={() =>
              setStatusMenu((prevMenu) =>
                prevMenu?.key === menuKey ? null : { key: menuKey, sessionId: session.id }
              )
            }
          >
            <span className="today-rep__glyph-slot">
              <TodayStatusGlyph status={session.status} />
            </span>
            {session.status === 'later' && session.countdown ? (
              <span className="today-rep__countdown">{session.countdown}</span>
            ) : null}
          </button>
          {'\u2060'}
          <button
            type="button"
            className={`today-rep__mention-title ${isDone ? 'today-rep__mention-title--done' : ''} ${peekSessionId === session.id ? 'today-rep__mention-title--active' : ''}`}
            onClick={() => {
              setStatusMenu(null);
              setPeekSessionId((prevId) => (prevId === session.id ? null : session.id));
            }}
          >
            {session.title}
          </button>

          {isMenuOpen ? (
            <div className="today-rep__status-menu" role="menu">
              {session.status === 'unread' ? (
                <button
                  type="button"
                  role="menuitem"
                  className="today-rep__menu-item"
                  onClick={() => setSessionStatus(session.id, 'idle')}
                >
                  <TodayStatusGlyph status="idle" />
                  <span>{seed.menuActions.markRead}</span>
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className="today-rep__menu-item"
                  onClick={() => setSessionStatus(session.id, 'unread')}
                >
                  <TodayStatusGlyph status="unread" />
                  <span>{seed.menuActions.markUnread}</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                className="today-rep__menu-item"
                onClick={() => setSessionStatus(session.id, 'running')}
              >
                <TodayStatusGlyph status="running" />
                <span>{seed.menuActions.setRunning}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="today-rep__menu-item"
                onClick={() => setSessionStatus(session.id, 'waiting')}
              >
                <TodayStatusGlyph status="waiting" />
                <span>{seed.menuActions.setWaiting}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="today-rep__menu-item"
                onClick={() => setSessionStatus(session.id, 'later', '2h')}
              >
                <TodayStatusGlyph status="later" />
                <span>{seed.menuActions.setLater}</span>
              </button>
              <div className="today-rep__menu-sep" role="separator" />
              {isDone ? (
                <button
                  type="button"
                  role="menuitem"
                  className="today-rep__menu-item"
                  onClick={() => setSessionStatus(session.id, 'running')}
                >
                  <TodayStatusGlyph status="running" />
                  <span>{seed.menuActions.reopen}</span>
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className="today-rep__menu-item"
                  onClick={() => setSessionStatus(session.id, 'done')}
                >
                  <TodayStatusGlyph status="done" />
                  <span>{seed.menuActions.setDone}</span>
                </button>
              )}
            </div>
          ) : null}
        </span>
      );
    });

  const renderNodeTree = (
    nodes: readonly TodayOutlineNode[],
    dayId: TodayDayGroup['id'],
    depth: number
  ): React.ReactNode =>
    nodes.map((node) => {
      const hasChildren = node.children.length > 0;
      const isFolded = Boolean(node.folded && hasChildren);
      return (
        <div className="today-rep__branch" key={node.id}>
          <div className="today-rep__row" style={{ paddingLeft: `${depth * 22}px` }}>
            {Array.from({ length: depth }).map((_, level) => (
              <span
                key={level}
                className="today-rep__guide"
                style={{ left: `${level * 22 + 24}px` }}
                aria-hidden="true"
              />
            ))}

            <button
              type="button"
              className={`today-rep__fold ${hasChildren ? '' : 'today-rep__fold--empty'} ${isFolded ? 'today-rep__fold--shown' : ''}`}
              aria-label={isFolded ? seed.unfoldLabel : seed.foldLabel}
              aria-expanded={hasChildren ? !isFolded : undefined}
              tabIndex={hasChildren ? 0 : -1}
              onClick={() => hasChildren && toggleFold(dayId, node.id)}
            >
              <ChevronRight
                size={12}
                strokeWidth={2}
                className={`today-rep__fold-ico ${hasChildren && !isFolded ? 'today-rep__fold-ico--open' : ''}`}
                aria-hidden="true"
              />
            </button>

            <button
              type="button"
              className="today-rep__bullet"
              title={seed.zoomHint}
              aria-label={`${plainNodeLabel(node, sessionsById, membersById)} (${seed.zoomHint})`}
              onClick={() => setZoom({ kind: 'node', dayId, nodeId: node.id })}
            >
              <span className="today-rep__halo">
                <span className={`today-rep__dot ${isFolded ? 'today-rep__dot--folded' : ''}`} />
              </span>
            </button>

            {node.isTask ? (
              <button
                type="button"
                role="checkbox"
                aria-checked={Boolean(node.checked)}
                aria-label={seed.checkLabel}
                className="today-rep__check-btn"
                onClick={() => toggleCheck(dayId, node.id)}
              >
                <span
                  className={`today-rep__checkbox ${node.checked ? 'today-rep__checkbox--done' : ''}`}
                >
                  {node.checked ? <Check size={10} strokeWidth={2.5} aria-hidden="true" /> : null}
                </span>
              </button>
            ) : null}

            <div className="today-rep__text">
              {renderInlineParts(node.parts, node.id, Boolean(node.checked))}
            </div>

            <button
              type="button"
              className="today-rep__row-action"
              title={seed.toggleTaskLabel}
              aria-label={seed.toggleTaskLabel}
              onClick={() => toggleIsTask(dayId, node.id)}
            >
              <ListTodo size={13} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>

          {hasChildren && !isFolded ? renderNodeTree(node.children, dayId, depth + 1) : null}
        </div>
      );
    });

  const peekSession = peekSessionId ? (sessionsById.get(peekSessionId) ?? null) : null;

  const renderComposer = (depth: number) => (
    <div
      className="today-rep__composer-wrap"
      style={{ paddingLeft: `${depth * 22}px` }}
      data-today-composer=""
    >
      {Array.from({ length: depth }).map((_, level) => (
        <span
          key={level}
          className="today-rep__guide"
          style={{ left: `${level * 22 + 24}px` }}
          aria-hidden="true"
        />
      ))}

      <div className="today-rep__composer-row">
        <span className="today-rep__bullet today-rep__bullet--add" aria-hidden="true">
          <Plus size={12} strokeWidth={2} />
        </span>

        {draftIsTask ? (
          <button
            type="button"
            className="today-rep__check-btn"
            aria-label={seed.toggleTaskLabel}
            onClick={() => setDraftIsTask(false)}
          >
            <span className="today-rep__checkbox" />
          </button>
        ) : null}

        <div className="today-rep__composer-field">
          {draftParts.map((part, idx) => {
            if (part.kind === 'text') {
              return (
                <span key={`dp-${idx}`} className="today-rep__draft-text">
                  {part.text}
                </span>
              );
            }
            if (part.kind === 'member') {
              const member = membersById.get(part.id);
              if (!member) return null;
              return (
                <span key={`dp-${idx}`} className="today-rep__member-chip">
                  <MemberAvatar member={member} size="xs" />
                  <span>{member.name}</span>
                </span>
              );
            }
            const session = sessionsById.get(part.id);
            if (!session) return null;
            return (
              <span key={`dp-${idx}`} className="today-rep__draft-session">
                <TodayStatusGlyph status={session.status} />
                <span>{session.title}</span>
              </span>
            );
          })}

          <input
            ref={inputRef}
            type="text"
            className="today-rep__input"
            value={draftText}
            placeholder={draftParts.length === 0 ? seed.addPlaceholder : ''}
            aria-label={seed.addPlaceholder}
            onChange={(event) => handleDraftChange(event.target.value)}
            onKeyDown={handleInputKeyDown}
          />
        </div>

        <div className="today-rep__composer-tools">
          <button
            type="button"
            className={`today-rep__tool-btn ${draftIsTask ? 'today-rep__tool-btn--active' : ''}`}
            title={seed.toggleTaskLabel}
            aria-label={seed.toggleTaskLabel}
            aria-pressed={draftIsTask}
            onClick={() => {
              setDraftIsTask((v) => !v);
              inputRef.current?.focus();
            }}
          >
            <ListTodo size={13} strokeWidth={1.75} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`today-rep__tool-btn today-rep__tool-btn--at ${pickerOpen ? 'today-rep__tool-btn--active' : ''}`}
            title={seed.mentionButtonLabel}
            aria-label={seed.mentionButtonLabel}
            aria-expanded={pickerOpen}
            onClick={openPickerFromButton}
          >
            @
          </button>
        </div>
      </div>

      {pickerOpen ? (
        <div className="today-rep__picker" role="listbox" aria-label={seed.mentionButtonLabel}>
          <div className="today-rep__picker-tabs" role="tablist">
            {(
              [
                ['all', seed.tabs.all],
                ['sessions', seed.tabs.sessions],
                ['members', seed.tabs.members],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={pickerTab === id}
                className={`today-rep__picker-tab ${pickerTab === id ? 'today-rep__picker-tab--active' : ''}`}
                onClick={() => {
                  setPickerTab(id);
                  setPickerIndex(0);
                  inputRef.current?.focus();
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="today-rep__picker-list">
            {pickerCandidates.length === 0 ? (
              <div className="today-rep__picker-empty">{seed.emptyMatches}</div>
            ) : (
              pickerCandidates.map((cand, idx) => (
                <button
                  key={`${cand.kind}-${cand.id}`}
                  type="button"
                  role="option"
                  aria-selected={idx === safePickerIndex}
                  className={`today-rep__picker-item ${idx === safePickerIndex ? 'today-rep__picker-item--hi' : ''}`}
                  onMouseEnter={() => setPickerIndex(idx)}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    insertCandidate(cand);
                  }}
                >
                  <span className="today-rep__picker-ico">
                    {cand.kind === 'session' ? (
                      <TodayStatusGlyph status={cand.status} />
                    ) : (
                      <MemberAvatar member={cand.member} size="xs" />
                    )}
                  </span>
                  <span className="today-rep__picker-label">{cand.label}</span>
                  {cand.kind === 'session' ? (
                    <span className="today-rep__picker-meta">{seed.statusLabels[cand.status]}</span>
                  ) : (
                    <span className="today-rep__picker-meta">{cand.member.handle}</span>
                  )}
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );

  return (
    <figure ref={rootRef} className="home-panel today-rep" data-glow="" data-inview="">
      <div className="home-panel__bar today-rep__bar">
        <span className="ui-traffic" aria-hidden="true" />

        <nav className="today-rep__crumbs" aria-label={seed.rootTitle}>
          <button
            type="button"
            className={`today-rep__crumb ${!zoom ? 'today-rep__crumb--current' : ''}`}
            onClick={() => setZoom(null)}
          >
            {seed.rootTitle}
          </button>

          {zoomedDay ? (
            <>
              <ChevronRight size={12} className="today-rep__crumb-sep" aria-hidden="true" />
              <button
                type="button"
                className={`today-rep__crumb today-rep__crumb--fixed ${zoom?.kind === 'day' ? 'today-rep__crumb--current' : ''}`}
                onClick={() => setZoom({ kind: 'day', dayId: zoomedDay.id })}
              >
                {zoomedDay.label}
              </button>
            </>
          ) : null}

          {zoomedPath
            ? zoomedPath.map((node, index) => {
                const isLast = index === zoomedPath.length - 1;
                const label = plainNodeLabel(node, sessionsById, membersById);
                return (
                  <Fragment key={node.id}>
                    <ChevronRight size={12} className="today-rep__crumb-sep" aria-hidden="true" />
                    {isLast ? (
                      <span className="today-rep__crumb today-rep__crumb--current" title={label}>
                        {label}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="today-rep__crumb"
                        title={label}
                        onClick={() =>
                          setZoom({ kind: 'node', dayId: zoomedDay!.id, nodeId: node.id })
                        }
                      >
                        {label}
                      </button>
                    )}
                  </Fragment>
                );
              })
            : null}
        </nav>

        <div className="today-rep__bar-right">
          <div className="today-rep__members" role="group" aria-label={seed.tabs.members}>
            {seed.members.map((member) => (
              <button
                key={member.id}
                type="button"
                className="today-rep__member-tab"
                aria-pressed={activeMember === member.id}
                onClick={() => switchMember(member.id)}
              >
                <MemberAvatar member={member} size="xs" />
                <span>{member.name}</span>
              </button>
            ))}
          </div>

          {dirty ? (
            <button
              type="button"
              className="today-rep__reset"
              title={seed.resetLabel}
              aria-label={seed.resetLabel}
              onClick={resetAll}
            >
              <RotateCcw size={12} strokeWidth={2} aria-hidden="true" />
            </button>
          ) : null}

          {!zoom ? (
            <kbd className="home-kbd" aria-label={seed.shortcutLabel}>
              <span className="home-kbd__key" aria-hidden="true">
                ⌘
              </span>
              <span className="home-kbd__key home-kbd__shift" aria-hidden="true">
                <svg width="11" height="11" viewBox="0 0 14 14" fill="none">
                  <path
                    d="M7 2.2 2.4 7.3h2.7v4.2h3.8V7.3h2.7L7 2.2Z"
                    stroke="currentColor"
                    strokeWidth="1.45"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
              <span className="home-kbd__key" aria-hidden="true">
                D
              </span>
            </kbd>
          ) : null}
        </div>
      </div>

      <div className="today-rep__sheet">
        {zoom?.kind === 'node' && zoomedNode && zoomedDay ? (
          <div className="today-rep__day">
            <div className="today-rep__zoom-head">
              {zoomedNode.isTask ? (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={Boolean(zoomedNode.checked)}
                  aria-label={seed.checkLabel}
                  className="today-rep__check-btn today-rep__check-btn--lg"
                  onClick={() => toggleCheck(zoomedDay.id, zoomedNode.id)}
                >
                  <span
                    className={`today-rep__checkbox ${zoomedNode.checked ? 'today-rep__checkbox--done' : ''}`}
                  >
                    {zoomedNode.checked ? (
                      <Check size={10} strokeWidth={2.5} aria-hidden="true" />
                    ) : null}
                  </span>
                </button>
              ) : null}
              <h3 className="today-rep__zoom-title">
                {renderInlineParts(
                  zoomedNode.parts,
                  `${zoomedNode.id}-head`,
                  Boolean(zoomedNode.checked)
                )}
              </h3>
            </div>

            <div className="today-rep__outline">
              {renderNodeTree(zoomedNode.children, zoomedDay.id, 0)}
              {renderComposer(0)}
            </div>
          </div>
        ) : (
          (zoom?.kind === 'day' && zoomedDay ? [zoomedDay] : currentDays).map((day, dayIdx) => (
            <div className="today-rep__day" key={`${activeMember}-${day.id}`}>
              <div className="today-rep__day-head">
                <button
                  type="button"
                  className="today-rep__day-btn"
                  onClick={() => setZoom({ kind: 'day', dayId: day.id })}
                >
                  <span className="today-rep__day-label">{day.label}</span>
                  <span className="today-rep__day-date">{day.dateLabel}</span>
                </button>
                {dayIdx === 0 && activeMember !== 'me' ? (
                  <span className="today-rep__owner-badge">
                    <MemberAvatar member={activeMemberObj} size="xs" />
                    <span>{activeMemberObj.handle}</span>
                  </span>
                ) : null}
              </div>

              <div className="today-rep__outline">
                {renderNodeTree(day.nodes, day.id, 0)}
                {day.id === 'today' ? renderComposer(draftIndent) : null}
              </div>
            </div>
          ))
        )}
      </div>

      {peekSession ? (
        <div className="today-rep__peek" role="region" aria-label={peekSession.title}>
          <div className="today-rep__peek-head">
            <span className="today-rep__peek-title">
              <MessageSquare size={13} strokeWidth={1.8} aria-hidden="true" />
              <span>{peekSession.title}</span>
            </span>
            <span className="today-rep__peek-badges">
              <span className="ui-pill ui-pill--subtle">{peekSession.agent}</span>
              <span className="ui-pill ui-pill--subtle">{peekSession.refLabel}</span>
              <span className="today-rep__diff">
                <span className="today-rep__diff-add">+{peekSession.diffAdd}</span>
                <span className="today-rep__diff-del">−{peekSession.diffDel}</span>
              </span>
            </span>
            <button
              type="button"
              className="today-rep__peek-close"
              aria-label={seed.peekActions.close}
              onClick={() => setPeekSessionId(null)}
            >
              <X size={13} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>

          <div className="today-rep__peek-body">
            <span className="today-rep__peek-summary">{peekSession.summary}</span>
            {peekSession.status === 'waiting' ? (
              <button
                type="button"
                className="today-rep__peek-cta today-rep__peek-cta--amber"
                onClick={() => setSessionStatus(peekSession.id, 'running')}
              >
                {seed.peekActions.approve}
              </button>
            ) : peekSession.status === 'done' ? (
              <button
                type="button"
                className="today-rep__peek-cta"
                onClick={() => setSessionStatus(peekSession.id, 'running')}
              >
                {seed.peekActions.reopen}
              </button>
            ) : (
              <button
                type="button"
                className="today-rep__peek-cta"
                onClick={() => setSessionStatus(peekSession.id, 'done')}
              >
                {seed.peekActions.markDone}
              </button>
            )}
          </div>
        </div>
      ) : null}
    </figure>
  );
}

export default LandingTodayReplica;
