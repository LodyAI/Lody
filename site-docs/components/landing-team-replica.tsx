import { useEffect, useMemo, useRef, useState } from 'react';
import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import {
  getTeamCollabData,
  type TeamChatAccess,
  type TeamCollabTabId,
  type TeamHumanMember,
} from './landing-team-data';

const ACCESS_CYCLE: readonly TeamChatAccess[] = ['edit', 'view', 'none'];

function PortraitAvatar({
  member,
  size = 'md',
}: {
  member: TeamHumanMember;
  size?: 'xs' | 'sm' | 'md';
}) {
  const px = size === 'xs' ? 18 : size === 'sm' ? 24 : 34;
  return (
    <picture className={`team-rep__avatar team-rep__avatar--${size}`}>
      <source srcSet={`${member.avatarBase}.avif`} type="image/avif" />
      <img
        src={`${member.avatarBase}.webp`}
        alt={member.name}
        width={px}
        height={px}
        loading="lazy"
        decoding="async"
        className="team-rep__avatar-img"
      />
    </picture>
  );
}

function LockIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="3" y="7.2" width="10" height="6.8" rx="2" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M5.2 7.2V5.3a2.8 2.8 0 0 1 5.6 0v1.9"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  );
}

function LaptopIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="2.2"
        y="3"
        width="11.6"
        height="8"
        rx="1.6"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path d="M1.2 12.6h13.6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  );
}

function FolderIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.2 4.5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.3 1.5h4.6a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5H3.7a1.5 1.5 0 0 1-1.5-1.5V4.5Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path
        d="M2.8 7.3 5.6 10l5.6-6"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SessionDotIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <circle cx="6" cy="6" r="4.5" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="6" cy="6" r="1.9" fill="currentColor" />
    </svg>
  );
}

function SwitchControl({
  checked,
  label,
  onToggle,
}: {
  checked: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`team-rep__switch ${checked ? 'team-rep__switch--on' : ''}`}
      onClick={onToggle}
    >
      <span className="team-rep__switch-thumb" aria-hidden="true" />
    </button>
  );
}

function formatNameList(names: string[], locale: ShowcaseLocale): string {
  if (names.length === 0) return '';
  if (names.length === 1) return names[0];
  if (locale === 'zh' || locale === 'zh-hant' || locale === 'ja') {
    return names.join('、');
  }
  const conj: Partial<Record<ShowcaseLocale, string>> = {
    en: ' and ',
    es: ' y ',
    fr: ' et ',
    ru: ' и ',
  };
  const joiner = conj[locale];
  if (joiner) {
    return `${names.slice(0, -1).join(', ')}${joiner}${names[names.length - 1]}`;
  }
  return names.join(', ');
}

/**
 * Interactive Human Workspace Collaboration panel:
 * Deliberately distinct from Agent Team above via realistic locale-matched
 * portrait avatars, human full names + emails, real resource sharing toggles,
 * per-teammate chat access controls, and `@teammate` Daily Notes preview.
 */
export function LandingTeamReplica({
  locale,
  activeTab,
  onTabChange,
}: {
  locale: ShowcaseLocale;
  activeTab: TeamCollabTabId;
  onTabChange: (tab: TeamCollabTabId) => void;
}) {
  const data = useMemo(() => getTeamCollabData(locale), [locale]);

  const [chatShared, setChatShared] = useState(true);
  const [accessByMember, setAccessByMember] = useState<Record<string, TeamChatAccess>>(() =>
    Object.fromEntries(data.members.map((m) => [m.id, m.initialAccess]))
  );
  const [resourceShared, setResourceShared] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(data.resources.items.map((item) => [item.id, item.defaultShared]))
  );
  const [inviteCopied, setInviteCopied] = useState(false);
  const [focusedNoteMemberId, setFocusedNoteMemberId] = useState<string>(data.members[0].id);
  const inviteTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setChatShared(true);
    setAccessByMember(Object.fromEntries(data.members.map((m) => [m.id, m.initialAccess])));
    setResourceShared(
      Object.fromEntries(data.resources.items.map((item) => [item.id, item.defaultShared]))
    );
    setInviteCopied(false);
    setFocusedNoteMemberId(data.members[0].id);
  }, [data]);

  useEffect(
    () => () => {
      if (inviteTimerRef.current !== null) window.clearTimeout(inviteTimerRef.current);
    },
    []
  );

  const cycleMemberAccess = (memberId: string) => {
    if (!chatShared) setChatShared(true);
    setAccessByMember((prev) => {
      const current = prev[memberId] ?? 'view';
      const next = ACCESS_CYCLE[(ACCESS_CYCLE.indexOf(current) + 1) % ACCESS_CYCLE.length];
      return { ...prev, [memberId]: next };
    });
  };

  const toggleResource = (id: string) => {
    setResourceShared((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleInviteClick = () => {
    setInviteCopied(true);
    if (inviteTimerRef.current !== null) window.clearTimeout(inviteTimerRef.current);
    inviteTimerRef.current = window.setTimeout(() => setInviteCopied(false), 1800);
  };

  const activeMembers = data.members.filter(
    (m) => chatShared && (accessByMember[m.id] ?? m.initialAccess) !== 'none'
  );
  const editors = data.members.filter(
    (m) => chatShared && (accessByMember[m.id] ?? m.initialAccess) === 'edit'
  );
  const focusedNoteMember =
    data.members.find((m) => m.id === focusedNoteMemberId) ?? data.members[0];

  const tabs: readonly TeamCollabTabId[] = ['chat', 'resources', 'members'];

  return (
    <figure className="home-panel team-rep" data-glow="" data-inview="">
      {/* Window chrome bar */}
      <div className="team-rep__bar">
        <div className="team-rep__bar-left">
          <span className="ui-traffic" aria-hidden="true" />
          <span className="team-rep__title">{data.chromeTitle}</span>
        </div>

        <div className="team-rep__tabs" role="tablist" aria-label={data.chromeTitle}>
          {tabs.map((tabId) => {
            const selected = activeTab === tabId;
            return (
              <button
                key={tabId}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`team-rep__tab ${selected ? 'team-rep__tab--active' : ''}`}
                onClick={() => onTabChange(tabId)}
              >
                {data.tabs[tabId]}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tab 1: Shared live conversation with teammates */}
      {activeTab === 'chat' ? (
        <div className="team-rep__sheet" role="tabpanel">
          <div className="team-rep__session-card">
            <div className="team-rep__session-copy">
              <div className="team-rep__session-top">
                <span
                  className={chatShared ? 'ui-dot ui-dot--green ui-motion-pulse' : 'ui-dot'}
                  aria-hidden="true"
                />
                <span className="team-rep__session-name">{data.chat.sessionTitle}</span>
              </div>
              <span className="team-rep__session-meta">
                {chatShared && activeMembers.length > 0
                  ? data.chat.sharedPill(activeMembers.length)
                  : data.chat.privatePill}
              </span>
            </div>

            <div className="team-rep__toggle-wrap">
              <span className="team-rep__toggle-text">{data.chat.shareToggleLabel}</span>
              <SwitchControl
                checked={chatShared}
                label={data.chat.shareToggleLabel}
                onToggle={() => setChatShared((v) => !v)}
              />
            </div>
          </div>

          <div
            className={`team-rep__member-list ${chatShared ? '' : 'team-rep__member-list--muted'}`}
          >
            {data.members.map((member) => {
              const effectiveAccess: TeamChatAccess = chatShared
                ? (accessByMember[member.id] ?? member.initialAccess)
                : 'none';
              return (
                <div className="team-rep__member-row" key={member.id}>
                  <PortraitAvatar member={member} size="md" />
                  <div className="team-rep__member-meta">
                    <div className="team-rep__member-line">
                      <span className="team-rep__member-name">{member.name}</span>
                      <span className="team-rep__member-email">{member.email}</span>
                    </div>
                    <span className="team-rep__member-hint">
                      {data.chat.accessHints[effectiveAccess]}
                    </span>
                  </div>

                  <button
                    type="button"
                    className={`team-rep__access-btn team-rep__access-btn--${effectiveAccess}`}
                    onClick={() => cycleMemberAccess(member.id)}
                  >
                    <span>{data.chat.accessLabels[effectiveAccess]}</span>
                    <span className="team-rep__caret" aria-hidden="true">
                      ▾
                    </span>
                  </button>
                </div>
              );
            })}
          </div>

          <div className="team-rep__presence">
            {chatShared && activeMembers.length > 0 ? (
              <div className="team-rep__avatar-stack" aria-hidden="true">
                {activeMembers.map((member) => (
                  <PortraitAvatar key={member.id} member={member} size="sm" />
                ))}
              </div>
            ) : (
              <span className="team-rep__lock-icon">
                <LockIcon />
              </span>
            )}
            <span className="team-rep__presence-text">
              {!chatShared || activeMembers.length === 0
                ? data.chat.liveFooterPrivate
                : editors.length > 0
                  ? data.chat.liveFooterEdit(
                      formatNameList(
                        editors.map((m) => m.shortName),
                        locale
                      )
                    )
                  : data.chat.liveFooterViewOnly}
            </span>
          </div>
        </div>
      ) : null}

      {/* Tab 2: Machine & project sharing switches */}
      {activeTab === 'resources' ? (
        <div className="team-rep__sheet" role="tabpanel">
          <div className="team-rep__resource-list">
            {data.resources.items.map((item) => {
              const isShared = resourceShared[item.id] ?? item.defaultShared;
              return (
                <div
                  key={item.id}
                  className={`team-rep__resource-row ${isShared ? 'team-rep__resource-row--shared' : ''}`}
                >
                  <div className="team-rep__resource-head">
                    <span className="team-rep__resource-icon">
                      {item.kind === 'machine' ? <LaptopIcon /> : <FolderIcon />}
                    </span>
                    <div className="team-rep__resource-titles">
                      <div className="team-rep__resource-line">
                        <span className="team-rep__resource-name">{item.name}</span>
                        <span className="team-rep__kind-tag">{item.kindLabel}</span>
                      </div>
                      <p className="team-rep__resource-desc">
                        {isShared ? item.onDetail : item.offDetail}
                      </p>
                    </div>
                    <div className="team-rep__resource-ctrl">
                      <span
                        className={`team-rep__state-pill ${isShared ? 'team-rep__state-pill--shared' : ''}`}
                      >
                        {!isShared && item.lockedBoundary ? <LockIcon /> : null}
                        <span>
                          {isShared ? data.resources.sharedState : data.resources.privateState}
                        </span>
                      </span>
                      <SwitchControl
                        checked={isShared}
                        label={data.resources.toggleAria(item.name)}
                        onToggle={() => toggleResource(item.id)}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* Tab 3: Workspace member directory + @teammate in Daily Notes */}
      {activeTab === 'members' ? (
        <div className="team-rep__sheet" role="tabpanel">
          <div className="team-rep__dir-head">
            <span className="team-rep__dir-title">{data.membersTab.directoryTitle}</span>
            <button
              type="button"
              className={`team-rep__invite-btn ${inviteCopied ? 'team-rep__invite-btn--copied' : ''}`}
              onClick={handleInviteClick}
            >
              {inviteCopied ? <CheckIcon /> : null}
              <span>
                {inviteCopied ? data.membersTab.inviteCopied : data.membersTab.inviteLabel}
              </span>
            </button>
          </div>

          <div className="team-rep__dir-list">
            {data.members.map((member) => (
              <div className="team-rep__dir-row" key={member.id}>
                <PortraitAvatar member={member} size="sm" />
                <div className="team-rep__dir-copy">
                  <span className="team-rep__member-name">{member.name}</span>
                  <span className="team-rep__member-email">{member.email}</span>
                </div>
                <span className="team-rep__role-badge">{member.workspaceRole}</span>
              </div>
            ))}
          </div>

          <div className="team-rep__today-box">
            <div className="team-rep__today-head">
              <span className="team-rep__today-title">{data.membersTab.todayHeading}</span>
              <span className="team-rep__today-hint">{data.membersTab.todayHint}</span>
            </div>

            <div className="team-rep__note-rows">
              <div className="team-rep__note-row">
                <span className="team-rep__note-dot" aria-hidden="true" />
                <p className="team-rep__note-text">
                  {data.membersTab.note1Before}
                  <button
                    type="button"
                    className={`team-rep__person-chip ${focusedNoteMemberId === data.members[0].id ? 'team-rep__person-chip--active' : ''}`}
                    onClick={() => setFocusedNoteMemberId(data.members[0].id)}
                  >
                    <PortraitAvatar member={data.members[0]} size="xs" />
                    <span>{data.members[0].shortName}</span>
                  </button>
                  {data.membersTab.note1After}
                </p>
              </div>

              <div className="team-rep__note-row">
                <span className="team-rep__note-dot" aria-hidden="true" />
                <p className="team-rep__note-text">
                  {data.membersTab.note2Before}
                  <button
                    type="button"
                    className={`team-rep__person-chip ${focusedNoteMemberId === data.members[1].id ? 'team-rep__person-chip--active' : ''}`}
                    onClick={() => setFocusedNoteMemberId(data.members[1].id)}
                  >
                    <PortraitAvatar member={data.members[1]} size="xs" />
                    <span>{data.members[1].shortName}</span>
                  </button>
                  {data.membersTab.note2Between}
                  <span className="team-rep__session-mention">
                    <SessionDotIcon />
                    <span>{data.membersTab.note2Session}</span>
                  </span>
                </p>
              </div>
            </div>

            <div className="team-rep__stream-bar">
              <PortraitAvatar member={focusedNoteMember} size="xs" />
              <span>{data.membersTab.streamPreview(focusedNoteMember.shortName)}</span>
            </div>
          </div>
        </div>
      ) : null}
    </figure>
  );
}

export default LandingTeamReplica;
