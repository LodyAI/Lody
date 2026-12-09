import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import {
  getAgentTeamReplicaData,
  type AgentTeamChildSession,
  type AgentTeamQuickAction,
  type AgentTeamRoleDef,
  type AgentTeamScenarioId,
  type AgentTeamSessionStatus,
} from './landing-roles-data';

type AppendedTurn = {
  id: string;
  roleId: string;
  prompt: string;
  session: AgentTeamChildSession;
  reply: string;
};

function BranchIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="4.5" cy="3.5" r="1.75" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="4.5" cy="12.5" r="1.75" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="11.5" cy="8.5" r="1.75" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M4.5 5.25v5.5M4.5 5.5c0 2.2 1.6 3 5.25 3"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
      className={`roles-chat__chev ${open ? 'roles-chat__chev--open' : ''}`}
    >
      <path
        d="M4.25 2.75 7.5 6 4.25 9.25"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ResetIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.2 8a4.8 4.8 0 1 0 1.4-3.4L3 6.2M3 3v3.2h3.2"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SendIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 12.75V3.5M4.25 7.25 8 3.5l3.75 3.75"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function statusDotClass(status: AgentTeamSessionStatus): string {
  if (status === 'done') return 'ui-dot ui-dot--green';
  if (status === 'reviewing') return 'ui-dot ui-dot--blue ui-motion-pulse';
  return 'ui-dot ui-dot--amber ui-motion-pulse';
}

function statusBadgeClass(status: AgentTeamSessionStatus): string {
  if (status === 'done') return 'roles-chat__status roles-chat__status--done';
  if (status === 'reviewing') return 'roles-chat__status roles-chat__status--reviewing';
  return 'roles-chat__status roles-chat__status--running';
}

/**
 * Interactive single-pane Agent Team chat replica (Option A):
 * Calm Lody conversation canvas showing `@Role` mentions (click any pill to
 * inspect the Role's bundled model, permissions, and brief in a floating card),
 * collapsible delegated child sessions, and an interactive `@` composer.
 */
export function LandingRolesReplica({ locale }: { locale: ShowcaseLocale }) {
  const data = useMemo(() => getAgentTeamReplicaData(locale), [locale]);
  const [scenarioId, setScenarioId] = useState<AgentTeamScenarioId>('research');

  const scenario = useMemo(
    () => data.scenarios.find((entry) => entry.id === scenarioId) ?? data.scenarios[0],
    [data.scenarios, scenarioId]
  );

  // Floating Role inspection popover keyed by chip key (null = clean initial state).
  const [openRolePopover, setOpenRolePopover] = useState<string | null>(null);
  // Expanded child session row (null = clean compact initial state).
  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null);
  const [appendedTurns, setAppendedTurns] = useState<AppendedTurn[]>([]);
  const [usedQuickIds, setUsedQuickIds] = useState<string[]>([]);

  // Composer state
  const [draftRoleId, setDraftRoleId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const [pickerIndex, setPickerIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const nextTurnIdRef = useRef(1);
  const timersRef = useRef<number[]>([]);

  const clearTimers = () => {
    for (const id of timersRef.current) {
      window.clearTimeout(id);
    }
    timersRef.current = [];
  };

  useEffect(() => clearTimers, []);

  // Reset cleanly on locale or scenario switch.
  useEffect(() => {
    clearTimers();
    setOpenRolePopover(null);
    setExpandedSessionId(null);
    setAppendedTurns([]);
    setUsedQuickIds([]);
    setDraftRoleId(null);
    setDraftText('');
    setPickerOpen(false);
    setPickerQuery('');
    setPickerIndex(0);
  }, [data, scenarioId]);

  // Dismiss popovers on outside click or Escape.
  useEffect(() => {
    if (!openRolePopover && !pickerOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (openRolePopover && !target.closest('[data-role-popover-anchor]')) {
        setOpenRolePopover(null);
      }
      if (pickerOpen && !target.closest('[data-roles-composer]')) {
        setPickerOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (pickerOpen) setPickerOpen(false);
      if (openRolePopover) setOpenRolePopover(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [openRolePopover, pickerOpen]);

  const rolesById = useMemo(
    () => new Map(scenario.roles.map((role) => [role.id, role])),
    [scenario.roles]
  );

  const filteredRoles = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    if (!q) return scenario.roles;
    return scenario.roles.filter(
      (role) => role.name.toLowerCase().includes(q) || role.summary.toLowerCase().includes(q)
    );
  }, [pickerQuery, scenario.roles]);

  const safePickerIndex =
    filteredRoles.length > 0 ? Math.min(pickerIndex, filteredRoles.length - 1) : 0;

  const doneCount = scenario.sessions.filter((s) => s.status === 'done').length;

  const prefillRoleInComposer = (role: AgentTeamRoleDef) => {
    setOpenRolePopover(null);
    setDraftRoleId(role.id);
    setDraftText((prev) => (prev.trim() ? prev : role.quickDraft));
    setPickerOpen(false);
    setPickerQuery('');
    inputRef.current?.focus();
  };

  const appendDelegatedTurn = (turn: Omit<AppendedTurn, 'id'>) => {
    const id = `turn-${nextTurnIdRef.current++}`;
    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const initialStatus: AgentTeamSessionStatus = reducedMotion ? 'done' : 'running';
    const created: AppendedTurn = {
      ...turn,
      id,
      session: { ...turn.session, status: initialStatus },
    };

    setOpenRolePopover(null);
    setAppendedTurns((prev) => [...prev, created]);
    setExpandedSessionId(created.session.id);

    if (!reducedMotion) {
      const timerId = window.setTimeout(() => {
        setAppendedTurns((prev) =>
          prev.map((item) =>
            item.id === id ? { ...item, session: { ...item.session, status: 'done' } } : item
          )
        );
      }, 600);
      timersRef.current.push(timerId);
    }

    window.requestAnimationFrame(() => {
      threadEndRef.current?.scrollIntoView({
        behavior: reducedMotion ? 'auto' : 'smooth',
        block: 'nearest',
      });
    });
  };

  const runQuickAction = (action: AgentTeamQuickAction) => {
    if (usedQuickIds.includes(action.id)) return;
    setUsedQuickIds((prev) => [...prev, action.id]);
    appendDelegatedTurn({
      roleId: action.roleId,
      prompt: action.prompt,
      session: {
        id: `${action.id}-${nextTurnIdRef.current}`,
        roleId: action.roleId,
        title: action.sessionTitle,
        status: 'running',
        detail: action.sessionDetail,
      },
      reply: action.reply,
    });
  };

  const commitComposer = () => {
    const cleaned = draftText.trim();
    if (!cleaned) return;
    const role = (draftRoleId ? rolesById.get(draftRoleId) : undefined) ?? scenario.roles[0];

    appendDelegatedTurn({
      roleId: role.id,
      prompt: cleaned,
      session: {
        id: `custom-${nextTurnIdRef.current}`,
        roleId: role.id,
        title:
          locale === 'zh' || locale === 'zh-hant' || locale === 'ja'
            ? `${role.customTaskPrefix}：${cleaned}`
            : `${role.customTaskPrefix}: ${cleaned}`,
        status: 'running',
        detail: role.customTaskResult,
      },
      reply: data.customReply(role.name),
    });

    setDraftText('');
    setDraftRoleId(null);
    setPickerOpen(false);
    setPickerQuery('');
  };

  const handleInputChange = (value: string) => {
    setDraftText(value);
    const match = value.match(/(?:^|\s)@([^\s@]*)$/);
    if (match) {
      setPickerOpen(true);
      setPickerQuery(match[1] ?? '');
      setPickerIndex(0);
    } else if (pickerOpen) {
      setPickerOpen(false);
      setPickerQuery('');
    }
  };

  const chooseRoleFromPicker = (role: AgentTeamRoleDef) => {
    setDraftRoleId(role.id);
    setDraftText((prev) => prev.replace(/(?:^|\s)@[^\s@]*$/, '').trimStart());
    setPickerOpen(false);
    setPickerQuery('');
    inputRef.current?.focus();
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (pickerOpen && filteredRoles.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setPickerIndex((i) => (i + 1) % filteredRoles.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setPickerIndex((i) => (i - 1 + filteredRoles.length) % filteredRoles.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const chosen = filteredRoles[safePickerIndex];
        if (chosen) chooseRoleFromPicker(chosen);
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
      commitComposer();
      return;
    }

    if (event.key === 'Backspace' && draftText === '' && draftRoleId) {
      event.preventDefault();
      setDraftRoleId(null);
    }
  };

  const handleReset = () => {
    clearTimers();
    setOpenRolePopover(null);
    setExpandedSessionId(null);
    setAppendedTurns([]);
    setUsedQuickIds([]);
    setDraftRoleId(null);
    setDraftText('');
    setPickerOpen(false);
  };

  const renderRolePill = (role: AgentTeamRoleDef, chipKey: string) => {
    const isOpen = openRolePopover === chipKey;
    return (
      <span key={chipKey} className="roles-chat__chip-anchor" data-role-popover-anchor="">
        <button
          type="button"
          className={`roles-chat__inline-chip ${isOpen ? 'roles-chat__inline-chip--open' : ''}`}
          aria-expanded={isOpen}
          onClick={() => setOpenRolePopover((prev) => (prev === chipKey ? null : chipKey))}
        >
          <span className="roles-chat__inline-emoji" aria-hidden="true">
            {role.emoji}
          </span>
          <span>@{role.name}</span>
        </button>

        {isOpen ? (
          <div className="roles-chat__popover" role="dialog" aria-label={role.name}>
            <div className="roles-chat__popover-top">
              <span className="roles-chat__popover-emoji" aria-hidden="true">
                {role.emoji}
              </span>
              <span className="roles-chat__popover-name">@{role.name}</span>
            </div>
            <p className="roles-chat__popover-summary">{role.summary}</p>
            <div className="roles-chat__popover-foot">
              <div className="roles-chat__specs">
                {role.specs.map((spec) => (
                  <span className="roles-chat__spec" key={spec}>
                    {spec}
                  </span>
                ))}
              </div>
              <button
                type="button"
                className="roles-chat__popover-action"
                onClick={() => prefillRoleInComposer(role)}
              >
                {data.mentionInComposer}
              </button>
            </div>
          </div>
        ) : null}
      </span>
    );
  };

  const availableQuickActions = scenario.quickActions.filter((a) => !usedQuickIds.includes(a.id));
  const draftRole = draftRoleId ? rolesById.get(draftRoleId) : undefined;
  const isDirty = appendedTurns.length > 0 || draftText.trim().length > 0 || draftRoleId !== null;

  return (
    <figure className="home-panel roles-chat" data-glow="" data-inview="">
      {/* Minimal Lody chrome bar */}
      <div className="roles-chat__bar">
        <div className="roles-chat__bar-left">
          <span className="ui-traffic" aria-hidden="true" />
          <span className="roles-chat__title">{data.chromeTitle}</span>
        </div>

        <div className="roles-chat__bar-right">
          <div className="roles-chat__scenarios" role="tablist" aria-label={data.chromeTitle}>
            {data.scenarios.map((entry) => {
              const active = entry.id === scenario.id;
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`roles-chat__scenario-btn ${active ? 'roles-chat__scenario-btn--active' : ''}`}
                  onClick={() => setScenarioId(entry.id)}
                >
                  {entry.label}
                </button>
              );
            })}
          </div>
          {isDirty ? (
            <button
              type="button"
              className="roles-chat__icon-btn"
              onClick={handleReset}
              aria-label={data.resetLabel}
              title={data.resetLabel}
            >
              <ResetIcon />
            </button>
          ) : null}
        </div>
      </div>

      {/* Single calm conversation sheet */}
      <div className="roles-chat__sheet">
        <div className="roles-chat__messages">
          {/* User turn with inspectable @Role pills */}
          <div className="roles-chat__user-bubble">
            <p className="roles-chat__user-text">
              {scenario.userPrompt.map((part, idx) => {
                if (part.kind === 'text') {
                  return <Fragment key={`t-${idx}`}>{part.text}</Fragment>;
                }
                const role = rolesById.get(part.roleId);
                return role ? renderRolePill(role, `base-${idx}-${role.id}`) : null;
              })}
            </p>
          </div>

          {/* Delegated child sessions card */}
          <div className="roles-chat__assistant">
            <div className="roles-chat__delegated">
              <div className="roles-chat__delegated-head">
                <span className="roles-chat__delegated-title">
                  <BranchIcon />
                  <span>{data.delegatedHeading(scenario.sessions.length)}</span>
                </span>
                <span className="roles-chat__delegated-count">
                  {data.completedBadge(doneCount, scenario.sessions.length)}
                </span>
              </div>

              <div className="roles-chat__session-list">
                {scenario.sessions.map((session) => {
                  const role = rolesById.get(session.roleId);
                  const isExpanded = expandedSessionId === session.id;
                  return (
                    <div
                      key={session.id}
                      className={`roles-chat__session-item ${isExpanded ? 'roles-chat__session-item--open' : ''}`}
                    >
                      <button
                        type="button"
                        className="roles-chat__session-row"
                        aria-expanded={isExpanded}
                        onClick={() =>
                          setExpandedSessionId((prev) => (prev === session.id ? null : session.id))
                        }
                      >
                        <span className={statusDotClass(session.status)} aria-hidden="true" />
                        {role ? (
                          <span className="roles-chat__session-role">
                            <span aria-hidden="true">{role.emoji}</span>
                            <span>@{role.name}</span>
                          </span>
                        ) : null}
                        <span className="roles-chat__session-title">{session.title}</span>
                        <span className={statusBadgeClass(session.status)}>
                          {data.statusLabels[session.status]}
                        </span>
                        <ChevronIcon open={isExpanded} />
                      </button>
                      {isExpanded ? (
                        <div className="roles-chat__session-detail">{session.detail}</div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>

            <p className="roles-chat__synthesis">{scenario.synthesisReply}</p>
          </div>

          {/* Appended interactive follow-up turns */}
          {appendedTurns.map((turn) => {
            const role = rolesById.get(turn.roleId);
            const isExpanded = expandedSessionId === turn.session.id;
            return (
              <Fragment key={turn.id}>
                <div className="roles-chat__user-bubble roles-chat__user-bubble--appended">
                  <p className="roles-chat__user-text">
                    {role ? renderRolePill(role, `${turn.id}-${role.id}`) : null} {turn.prompt}
                  </p>
                </div>

                <div className="roles-chat__assistant">
                  <div className="roles-chat__delegated">
                    <div className="roles-chat__session-list">
                      <div
                        className={`roles-chat__session-item ${isExpanded ? 'roles-chat__session-item--open' : ''}`}
                      >
                        <button
                          type="button"
                          className="roles-chat__session-row"
                          aria-expanded={isExpanded}
                          onClick={() =>
                            setExpandedSessionId((prev) =>
                              prev === turn.session.id ? null : turn.session.id
                            )
                          }
                        >
                          <span
                            className={statusDotClass(turn.session.status)}
                            aria-hidden="true"
                          />
                          {role ? (
                            <span className="roles-chat__session-role">
                              <span aria-hidden="true">{role.emoji}</span>
                              <span>@{role.name}</span>
                            </span>
                          ) : null}
                          <span className="roles-chat__session-title">{turn.session.title}</span>
                          <span className={statusBadgeClass(turn.session.status)}>
                            {data.statusLabels[turn.session.status]}
                          </span>
                          <ChevronIcon open={isExpanded} />
                        </button>
                        {isExpanded ? (
                          <div className="roles-chat__session-detail">{turn.session.detail}</div>
                        ) : null}
                      </div>
                    </div>
                  </div>
                  <p className="roles-chat__synthesis">{turn.reply}</p>
                </div>
              </Fragment>
            );
          })}
          <div ref={threadEndRef} />
        </div>

        {/* Clean interactive @ composer */}
        <div className="roles-chat__composer-wrap" data-roles-composer="">
          <div className="roles-chat__composer">
            {pickerOpen ? (
              <div className="roles-chat__picker" role="listbox" aria-label={data.pickerHeading}>
                <div className="roles-chat__picker-head">{data.pickerHeading}</div>
                {filteredRoles.map((role, idx) => (
                  <button
                    key={role.id}
                    type="button"
                    role="option"
                    aria-selected={idx === safePickerIndex}
                    className={`roles-chat__picker-item ${idx === safePickerIndex ? 'roles-chat__picker-item--active' : ''}`}
                    onMouseEnter={() => setPickerIndex(idx)}
                    onClick={() => chooseRoleFromPicker(role)}
                  >
                    <span className="roles-chat__popover-emoji" aria-hidden="true">
                      {role.emoji}
                    </span>
                    <span className="roles-chat__picker-name">@{role.name}</span>
                    <span className="roles-chat__picker-specs">
                      {role.specs.slice(0, 2).map((spec) => (
                        <span className="roles-chat__spec" key={spec}>
                          {spec}
                        </span>
                      ))}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}

            <button
              type="button"
              className="roles-chat__at-btn"
              aria-label={data.composerRoleHint}
              aria-expanded={pickerOpen}
              title={data.composerRoleHint}
              onClick={() => {
                setPickerOpen((open) => !open);
                setPickerQuery('');
                setPickerIndex(0);
                inputRef.current?.focus();
              }}
            >
              @
            </button>

            {draftRole ? (
              <span className="roles-chat__draft-chip">
                <span aria-hidden="true">{draftRole.emoji}</span>
                <span>@{draftRole.name}</span>
                <button
                  type="button"
                  className="roles-chat__draft-clear"
                  aria-label={data.resetLabel}
                  onClick={() => setDraftRoleId(null)}
                >
                  ×
                </button>
              </span>
            ) : null}

            <input
              ref={inputRef}
              type="text"
              className="roles-chat__input"
              value={draftText}
              placeholder={data.composerPlaceholder}
              onChange={(e) => handleInputChange(e.target.value)}
              onKeyDown={handleInputKeyDown}
            />

            <button
              type="button"
              className="roles-chat__send-btn"
              disabled={!draftText.trim()}
              aria-label={data.composerSendLabel}
              title={data.composerSendLabel}
              onClick={commitComposer}
            >
              <SendIcon />
            </button>
          </div>

          {availableQuickActions.length > 0 ? (
            <div className="roles-chat__try-row">
              <span className="roles-chat__try-label">{data.tryLabel}</span>
              {availableQuickActions.map((action) => {
                const role = rolesById.get(action.roleId);
                return (
                  <button
                    key={action.id}
                    type="button"
                    className="roles-chat__try-link"
                    onClick={() => runQuickAction(action)}
                  >
                    {role ? <span className="roles-chat__try-role">@{role.name}</span> : null}
                    <span>{action.chipLabel}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>
    </figure>
  );
}

export default LandingRolesReplica;
