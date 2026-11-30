/* The stage's open conversation: parent/child session tabs, the app's "more"
   menu and team sharing, a conversation that hands work to Agent Roles, the
   info bar with several linked PRs, and the composer. */

import * as stylex from '@stylexjs/stylex';
import {
  Archive,
  ArrowUp,
  Check,
  Copy,
  Ellipsis,
  FileText,
  GitBranch,
  GitFork,
  GitPullRequest,
  GitPullRequestArrow,
  Globe,
  History,
  Image,
  Info,
  Maximize2,
  PanelRight,
  Pencil,
  Plus,
  Search,
  SquareTerminal,
  Terminal,
  Users,
} from 'lucide-react';
import { Menu } from '@lody/ui/menu';
import { Popover } from '@lody/ui/popover';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { StageChrome } from './chrome-copy';
import { AgentMark, MemberAvatar, StatusMark, agentName, fill } from './parts';
import {
  STAGE_MEMBERS,
  type StageBlock,
  type StageMessage,
  type StageScenario,
  type StageSession,
} from './scenario';

const s = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    height: '100%',
    backgroundColor: colors.background,
    color: colors.label,
    fontSize: text.subheadlineSize,
  },
  tabBar: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    height: 44,
    paddingInline: space[2],
    flexShrink: 0,
  },
  tabs: { display: 'flex', flex: 1, minWidth: 0, gap: space[1.5] },
  tab: {
    display: 'flex',
    flex: '1 1 0',
    minWidth: 0,
    maxWidth: 220,
    alignItems: 'center',
    gap: space[1.5],
    height: 30,
    paddingInline: space[3],
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: { default: colors.trayBackground, ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: 'inherit',
    cursor: 'pointer',
  },
  tabActive: { backgroundColor: colors.selectedFill, color: colors.label, fontWeight: 500 },
  tabTitle: { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' },
  iconButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: 28,
    height: 28,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    cursor: 'pointer',
  },
  iconStatic: { cursor: 'default', backgroundColor: 'transparent' },
  shareChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    height: 28,
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    cursor: 'pointer',
  },
  avatars: { display: 'inline-flex' },
  avatarStack: { marginInlineStart: -4 },
  stream: {
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    paddingBlock: space[4],
    scrollbarWidth: 'none',
  },
  column: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    width: '100%',
    maxWidth: 680,
    marginInline: 'auto',
    paddingInline: space[4],
    boxSizing: 'border-box',
  },
  userRow: { display: 'flex', justifyContent: 'flex-end', alignItems: 'flex-start', gap: space[2] },
  bubble: {
    maxWidth: '78%',
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: radius.large,
    backgroundColor: colors.trayBackground,
    lineHeight: text.bodyLeading,
  },
  author: { marginBottom: 2, color: colors.tertiaryLabel, fontSize: text.captionSize },
  agent: { display: 'flex', flexDirection: 'column', gap: space[2], lineHeight: text.bodyLeading },
  roleLine: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
  },
  p: { margin: 0 },
  card: {
    overflow: 'hidden',
    borderRadius: radius.medium,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.raised,
    fontSize: text.footnoteSize,
  },
  cardHead: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    paddingBlock: space[1.5],
    paddingInline: space[3],
    color: colors.secondaryLabel,
  },
  cardRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minHeight: 30,
    paddingInline: space[3],
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  cardRowButton: {
    width: '100%',
    borderWidth: 0,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: 'inherit',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
  },
  firstRow: { borderTopWidth: 0 },
  grow: {
    flex: 1,
    minWidth: 0,
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
  },
  dim: { color: colors.tertiaryLabel },
  add: { color: colors.success, fontVariantNumeric: 'tabular-nums' },
  del: { color: colors.destructive, fontVariantNumeric: 'tabular-nums' },
  done: { color: colors.success },
  mono: {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: text.captionSize,
  },
  worked: { color: colors.tertiaryLabel, fontSize: text.captionSize },
  review: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    padding: space[3],
    borderRadius: radius.medium,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.raised,
    fontSize: text.footnoteSize,
  },
  bottom: { flexShrink: 0, paddingBottom: space[3] },
  infoBar: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    height: 30,
    marginBottom: space[1.5],
    paddingInline: space[2],
    borderRadius: radius.small,
    backgroundColor: colors.trayBackground,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
  },
  prChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    height: 22,
    paddingInline: 6,
    borderWidth: 0,
    borderRadius: radius.mini,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.success,
    fontFamily: 'inherit',
    fontSize: 'inherit',
    fontWeight: 600,
    cursor: 'pointer',
  },
  more: { color: colors.secondaryLabel, fontWeight: 500 },
  branch: { color: colors.label },
  composer: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: radius.large,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.raised,
  },
  placeholder: { minHeight: 36, color: colors.tertiaryLabel },
  composerFoot: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    color: colors.secondaryLabel,
  },
  send: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 26,
    height: 26,
    marginInlineStart: 'auto',
    borderRadius: radius.small,
    backgroundColor: colors.trayBackground,
    opacity: 0.6,
  },
  popTitle: { margin: 0, fontSize: text.subheadlineSize, fontWeight: 600 },
  popRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minHeight: 30,
    fontSize: text.footnoteSize,
  },
  popMeta: { marginInlineStart: 'auto', color: colors.tertiaryLabel },
  primary: {
    paddingInline: 6,
    borderRadius: radius.mini,
    backgroundColor: colors.trayBackground,
    color: colors.label,
    fontSize: text.captionSize,
    fontWeight: 600,
  },
  sharedOn: { color: colors.success },
});

function Blocks({
  blocks,
  chrome,
  onOpen,
}: {
  blocks: StageBlock[];
  chrome: StageChrome;
  onOpen: (id: string) => void;
}) {
  return (
    <>
      {blocks.map((block, index) => {
        if (block.type === 'text') {
          return (
            <p key={index} {...stylex.props(s.p)}>
              {block.text}
            </p>
          );
        }
        if (block.type === 'tools') {
          return (
            <div key={index} {...stylex.props(s.card)}>
              {block.calls.map((call, callIndex) => (
                <div key={callIndex} {...stylex.props(s.cardRow, callIndex === 0 && s.firstRow)}>
                  {call.kind === 'run' ? (
                    <Terminal size={13} {...stylex.props(s.dim)} />
                  ) : call.kind === 'edit' ? (
                    <Pencil size={13} {...stylex.props(s.dim)} />
                  ) : (
                    <FileText size={13} {...stylex.props(s.dim)} />
                  )}
                  <span {...stylex.props(s.grow, s.mono)}>{call.label}</span>
                  <Check size={13} {...stylex.props(s.done)} />
                </div>
              ))}
            </div>
          );
        }
        if (block.type === 'children') {
          return (
            <div key={index} {...stylex.props(s.card)}>
              <div {...stylex.props(s.cardHead)}>
                <GitPullRequestArrow size={13} />
                {chrome.relatedSessions}
              </div>
              {block.rows.map((row) => (
                <button
                  key={row.id}
                  type="button"
                  data-interactive=""
                  onClick={() => onOpen(row.id)}
                  {...stylex.props(s.cardRow, s.cardRowButton)}
                >
                  {row.done ? (
                    <Check size={13} {...stylex.props(s.done)} />
                  ) : (
                    <Spinner size="small" />
                  )}
                  <span {...stylex.props(s.grow)}>{row.title}</span>
                  <span {...stylex.props(s.dim)}>
                    {row.role.emoji}{' '}
                    {fill(chrome.roleOnProvider, {
                      role: row.role.name,
                      provider: agentName(row.agent),
                    })}
                  </span>
                </button>
              ))}
            </div>
          );
        }
        if (block.type === 'files') {
          const add = block.files.reduce((sum, file) => sum + file.add, 0);
          const del = block.files.reduce((sum, file) => sum + file.del, 0);
          return (
            <div key={index} {...stylex.props(s.card)}>
              <div {...stylex.props(s.cardHead)}>
                <span {...stylex.props(s.grow)}>
                  {fill(chrome.editedFiles, { count: block.files.length })}
                </span>
                <span {...stylex.props(s.add)}>+{add}</span>
                <span {...stylex.props(s.del)}>−{del}</span>
              </div>
              {block.files.map((file) => (
                <div key={file.name} {...stylex.props(s.cardRow)}>
                  <span {...stylex.props(s.grow)}>
                    <strong>{file.name}</strong> <span {...stylex.props(s.dim)}>{file.dir}</span>
                  </span>
                  <span {...stylex.props(s.add)}>+{file.add}</span>
                  <span {...stylex.props(s.del)}>−{file.del}</span>
                </div>
              ))}
            </div>
          );
        }
        return (
          <div key={index} {...stylex.props(s.review)}>
            <span {...stylex.props(s.roleLine)}>
              <FileText size={12} />
              <span {...stylex.props(s.mono)}>
                {block.file}:{block.line}
              </span>
              {block.resolved ? <Check size={12} {...stylex.props(s.done)} /> : null}
            </span>
            <span>“{block.body}”</span>
          </div>
        );
      })}
    </>
  );
}

function Message({
  message,
  chrome,
  onOpen,
}: {
  message: StageMessage;
  chrome: StageChrome;
  onOpen: (id: string) => void;
}) {
  if (message.role === 'user') {
    const member = STAGE_MEMBERS[message.author];
    return (
      <div {...stylex.props(s.userRow)}>
        <div {...stylex.props(s.bubble)}>
          {message.author !== 'leon' && member ? (
            <div {...stylex.props(s.author)}>{member.name}</div>
          ) : null}
          {message.text}
        </div>
        <MemberAvatar member={message.author} size="small" />
      </div>
    );
  }
  return (
    <div {...stylex.props(s.agent)}>
      {message.agentRole ? (
        <span {...stylex.props(s.roleLine)}>
          <AgentMark agent={message.agent} />
          {message.agentRole.emoji}{' '}
          {fill(chrome.roleOnProvider, {
            role: message.agentRole.name,
            provider: agentName(message.agent),
          })}
        </span>
      ) : null}
      <Blocks blocks={message.blocks} chrome={chrome} onOpen={onOpen} />
      {message.workedFor ? (
        <span {...stylex.props(s.worked)}>
          {fill(chrome.workedFor, { duration: message.workedFor })}
        </span>
      ) : null}
    </div>
  );
}

function MoreMenu({ chrome }: { chrome: StageChrome }) {
  return (
    <Menu.Root>
      <Menu.Trigger
        data-interactive=""
        aria-label={chrome.moreActions}
        {...stylex.props(s.iconButton)}
      >
        <Ellipsis size={15} />
      </Menu.Trigger>
      <Menu.Content align="end" sideOffset={4}>
        <Menu.Item icon={Info}>{chrome.info}</Menu.Item>
        <Menu.Item icon={Maximize2}>{chrome.fullWidth}</Menu.Item>
        <Menu.Item icon={Pencil}>{chrome.rename}</Menu.Item>
        <Menu.Item icon={Search} shortcut="⌘F">
          {chrome.find}
        </Menu.Item>
        <Menu.Separator />
        <Menu.Item icon={GitFork}>{chrome.fork}</Menu.Item>
        <Menu.Item icon={FileText}>{chrome.copyContext}</Menu.Item>
        <Menu.Submenu>
          <Menu.SubmenuTrigger icon={History}>{chrome.changeStatus}</Menu.SubmenuTrigger>
          <Menu.Content>
            <Menu.Item>{chrome.moveToFocus}</Menu.Item>
            <Menu.Item>{chrome.snooze}</Menu.Item>
            <Menu.Item>{chrome.settle}</Menu.Item>
          </Menu.Content>
        </Menu.Submenu>
        <Menu.Submenu>
          <Menu.SubmenuTrigger icon={Users}>{chrome.share}</Menu.SubmenuTrigger>
          <Menu.Content>
            <Menu.Item icon={Users}>{chrome.shareWithTeam}</Menu.Item>
            <Menu.Item icon={Globe}>{chrome.publicLink}</Menu.Item>
            <Menu.Item icon={Image}>{chrome.shareAsImage}</Menu.Item>
          </Menu.Content>
        </Menu.Submenu>
        <Menu.Submenu>
          <Menu.SubmenuTrigger icon={Copy}>{chrome.copy}</Menu.SubmenuTrigger>
          <Menu.Content>
            <Menu.Item>{chrome.copyMarkdown}</Menu.Item>
            <Menu.Item>{chrome.copyUrl}</Menu.Item>
            <Menu.Item>{chrome.copyDeepLink}</Menu.Item>
            <Menu.Item>{chrome.copyPath}</Menu.Item>
            <Menu.Item>{chrome.copyBaseBranch}</Menu.Item>
          </Menu.Content>
        </Menu.Submenu>
        <Menu.Item icon={SquareTerminal}>{fill(chrome.openIn, { name: 'Cursor' })}</Menu.Item>
        <Menu.Separator />
        <Menu.Item icon={Archive}>{chrome.archive}</Menu.Item>
      </Menu.Content>
    </Menu.Root>
  );
}

function SharePopover({ chrome, scenario }: { chrome: StageChrome; scenario: StageScenario }) {
  return (
    <Popover.Root>
      <Popover.Trigger
        data-interactive=""
        aria-label={chrome.sharedWithTeam}
        {...stylex.props(s.shareChip)}
      >
        <span {...stylex.props(s.avatars)}>
          {scenario.shareMembers.map((entry, index) => (
            <span key={entry.member} {...stylex.props(index > 0 && s.avatarStack)}>
              <MemberAvatar member={entry.member} />
            </span>
          ))}
        </span>
      </Popover.Trigger>
      <Popover.Content align="end" sideOffset={4} width={300}>
        <h3 {...stylex.props(s.popTitle)}>{chrome.share}</h3>
        <div {...stylex.props(s.popRow)}>
          <Users size={14} />
          {chrome.sharedWithTeam}
          <Check size={14} {...stylex.props(s.popMeta, s.sharedOn)} />
        </div>
        {scenario.shareMembers.map((entry) => (
          <div key={entry.member} {...stylex.props(s.popRow)}>
            <MemberAvatar member={entry.member} size="small" />
            {STAGE_MEMBERS[entry.member]?.name}
            {entry.role === 'owner' ? (
              <span {...stylex.props(s.popMeta)}>{chrome.ownerLabel}</span>
            ) : null}
          </div>
        ))}
        <div {...stylex.props(s.popRow)}>
          <Globe size={14} />
          {chrome.publicLink}
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}

function LinkedPrs({ chrome, scenario }: { chrome: StageChrome; scenario: StageScenario }) {
  const [primary, ...rest] = scenario.prs;
  if (!primary) return null;
  return (
    <Popover.Root>
      <Popover.Trigger
        data-interactive=""
        aria-label={chrome.linkedPrs}
        {...stylex.props(s.prChip)}
      >
        <GitPullRequest size={13} />#{primary.number}
        {rest.length ? <span {...stylex.props(s.more)}>+{rest.length}</span> : null}
      </Popover.Trigger>
      <Popover.Content align="start" side="top" sideOffset={6} width={300}>
        <h3 {...stylex.props(s.popTitle)}>
          {chrome.linkedPrs} <span {...stylex.props(s.dim)}>{scenario.prs.length}</span>
        </h3>
        {scenario.prs.map((pr, index) => (
          <div key={pr.number} {...stylex.props(s.popRow)}>
            <GitPullRequest size={14} {...stylex.props(s.done)} />
            {pr.repo}#{pr.number}
            {index === 0 ? <span {...stylex.props(s.primary)}>{chrome.primary}</span> : null}
          </div>
        ))}
      </Popover.Content>
    </Popover.Root>
  );
}

export function StageSessionView({
  chrome,
  scenario,
  session,
  tabIds,
  panelOpen,
  onOpen,
  onTogglePanel,
}: {
  chrome: StageChrome;
  scenario: StageScenario;
  session: StageSession;
  tabIds: string[];
  panelOpen: boolean;
  onOpen: (id: string) => void;
  onTogglePanel: () => void;
}) {
  const add = scenario.prs.reduce((sum, pr) => sum + pr.additions, 0);
  const del = scenario.prs.reduce((sum, pr) => sum + pr.deletions, 0);
  return (
    <div {...stylex.props(s.root)}>
      <div {...stylex.props(s.tabBar)}>
        <div {...stylex.props(s.tabs)} role="tablist">
          {tabIds.map((id) => {
            const tab = scenario.sessions[id];
            if (!tab) return null;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={id === session.id}
                data-interactive=""
                onClick={() => onOpen(id)}
                {...stylex.props(s.tab, id === session.id && s.tabActive)}
              >
                {tab.status === 'running' || tab.status === 'attention' ? (
                  <StatusMark status={tab.status} />
                ) : (
                  <AgentMark agent={tab.agent} />
                )}
                <span {...stylex.props(s.tabTitle)}>
                  {tab.role ? `${tab.role.emoji} ` : ''}
                  {tab.title}
                </span>
              </button>
            );
          })}
          <span {...stylex.props(s.iconButton, s.iconStatic)}>
            <Plus size={15} />
          </span>
        </div>
        <SharePopover chrome={chrome} scenario={scenario} />
        <MoreMenu chrome={chrome} />
        {panelOpen ? null : (
          <button
            type="button"
            data-interactive=""
            aria-label={chrome.allChanges}
            onClick={onTogglePanel}
            {...stylex.props(s.iconButton)}
          >
            <PanelRight size={15} />
          </button>
        )}
      </div>

      <div {...stylex.props(s.stream)}>
        <div {...stylex.props(s.column)}>
          {session.messages.map((message) => (
            <Message key={message.id} message={message} chrome={chrome} onOpen={onOpen} />
          ))}
        </div>
      </div>

      <div {...stylex.props(s.bottom)}>
        <div {...stylex.props(s.column)}>
          <div>
            <div {...stylex.props(s.infoBar)}>
              <LinkedPrs chrome={chrome} scenario={scenario} />
              <span>{scenario.repo}</span>
              <GitBranch size={12} />
              <span {...stylex.props(s.branch)}>{scenario.branch}</span>
              <span {...stylex.props(s.add)}>+{add}</span>
              <span {...stylex.props(s.del)}>−{del}</span>
            </div>
            <div {...stylex.props(s.composer)}>
              <span {...stylex.props(s.placeholder)}>{scenario.composerPlaceholder}</span>
              <div {...stylex.props(s.composerFoot)}>
                <Plus size={15} />
                <AgentMark agent={session.agent} />
                <span>{agentName(session.agent)}</span>
                <span {...stylex.props(s.send)}>
                  <ArrowUp size={14} />
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
