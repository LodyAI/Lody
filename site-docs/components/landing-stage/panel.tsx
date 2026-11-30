/* The stage's right panel: All Changes / PR tabs (switching between the
   session's linked PRs, each with its diff) above the terminal dock, whose "+"
   opens another terminal tab. */

import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  FileDiff,
  Files,
  GitMerge,
  GitPullRequest,
  PanelRight,
  Plus,
  SquareTerminal,
  X,
} from 'lucide-react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { MOCK_CHANGE_FILES } from './change-files';
import { ReplicaDiffViewer } from '../landing-replica/changes';
import type { ReplicaChangeFile } from '../landing-replica/types';
import type { StageChrome } from './chrome-copy';
import type { StageScenario } from './scenario';

const DOCS_FILE: ReplicaChangeFile = {
  path: 'content/docs/en/sharing.mdx',
  add: 7,
  del: 2,
  oldText:
    '## Share with your team\n\nOpen the session menu and choose **Share**.\nTeammates can read the conversation.\n',
  newText:
    '## Share with your team\n\nClick the avatars in the session tab bar to open the share sheet.\nTurn on **Shared with team** to let teammates read and continue the conversation.\nUse **Public link…** for read-only access outside the workspace.\n',
};

const s = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    width: 360,
    minWidth: 360,
    maxWidth: 360,
    overflow: 'hidden',
    height: '100%',
    minHeight: 0,
    borderLeftWidth: 1,
    borderLeftStyle: 'solid',
    borderLeftColor: colors.separator,
    backgroundColor: colors.background,
    color: colors.label,
    fontSize: text.subheadlineSize,
  },
  tabBar: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    height: 44,
    flexShrink: 0,
    paddingInline: space[2],
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  tab: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    height: 28,
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: { default: colors.trayBackground, ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: 'inherit',
    cursor: 'pointer',
  },
  tabStatic: { cursor: 'default', backgroundColor: colors.trayBackground },
  tabActive: { backgroundColor: colors.selectedFill, color: colors.label },
  spacer: { flex: 1 },
  iconButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 26,
    height: 26,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    cursor: 'pointer',
  },
  body: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    overflowX: 'hidden',
    overflowY: 'auto',
    scrollbarWidth: 'none',
  },
  prSwitch: {
    display: 'flex',
    gap: space[1],
    padding: space[2],
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  prPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 24,
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: radius.mini,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    cursor: 'pointer',
  },
  prPillActive: { backgroundColor: colors.selectedFill, color: colors.label },
  prHead: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    paddingBlock: space[3],
    paddingInline: space[3],
  },
  prTitle: {
    margin: 0,
    fontSize: text.headlineSize,
    fontWeight: 600,
    lineHeight: text.headlineLeading,
  },
  prMeta: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
  },
  open: { color: colors.success },
  add: { color: colors.success },
  del: { color: colors.destructive },
  checks: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    padding: space[2],
    borderRadius: radius.small,
    backgroundColor: colors.trayBackground,
    fontSize: text.footnoteSize,
  },
  merge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    marginInlineStart: 'auto',
    height: 24,
    paddingInline: space[2],
    borderRadius: radius.mini,
    backgroundColor: colors.success,
    color: 'hsl(0 0% 100%)',
    fontWeight: 600,
  },
  diffs: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    minWidth: 0,
    padding: space[3],
    paddingTop: 0,
  },
  dock: {
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
  },
  dockOpen: { height: 190 },
  dockBar: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    height: 32,
    paddingInline: space[1.5],
  },
  termTab: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 22,
    paddingInlineStart: space[2],
    paddingInlineEnd: 2,
    borderWidth: 0,
    borderRadius: radius.mini,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    cursor: 'pointer',
  },
  termTabActive: { backgroundColor: colors.selectedFill, color: colors.label },
  close: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 16,
    height: 16,
    borderRadius: 4,
    color: colors.tertiaryLabel,
  },
  term: {
    flex: 1,
    minHeight: 0,
    margin: 0,
    overflow: 'auto',
    paddingBlock: space[1],
    paddingInline: space[3],
    color: colors.label,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: 11.5,
    lineHeight: 1.6,
    whiteSpace: 'pre',
    scrollbarWidth: 'none',
  },
  prompt: { color: colors.success },
  cursor: {
    display: 'inline-block',
    width: 7,
    height: 13,
    verticalAlign: 'middle',
    backgroundColor: colors.label,
    opacity: 0.7,
  },
});

type Tab = 'changes' | 'pr';

export function StagePanel({
  chrome,
  scenario,
  dark,
  onClose,
}: {
  chrome: StageChrome;
  scenario: StageScenario;
  dark: boolean;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<Tab>('pr');
  const [prIndex, setPrIndex] = useState(0);
  const [terminals, setTerminals] = useState([1]);
  const [activeTerminal, setActiveTerminal] = useState(1);
  const [dockOpen, setDockOpen] = useState(true);
  const pr = scenario.prs[prIndex] ?? scenario.prs[0]!;
  const files = prIndex === 0 ? MOCK_CHANGE_FILES : [DOCS_FILE];
  const allFiles = [...MOCK_CHANGE_FILES, DOCS_FILE];

  const addTerminal = () => {
    const next = Math.max(...terminals) + 1;
    setTerminals((list) => [...list, next]);
    setActiveTerminal(next);
    setDockOpen(true);
  };
  const closeTerminal = (id: number) => {
    if (terminals.length === 1) return;
    const rest = terminals.filter((value) => value !== id);
    setTerminals(rest);
    if (activeTerminal === id) setActiveTerminal(rest[rest.length - 1]!);
  };

  return (
    <aside {...stylex.props(s.root)}>
      <div {...stylex.props(s.tabBar)} role="tablist">
        <span {...stylex.props(s.tab, s.tabStatic)}>
          <Files size={13} />
          {chrome.files}
        </span>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'changes'}
          data-interactive=""
          onClick={() => setTab('changes')}
          {...stylex.props(s.tab, tab === 'changes' && s.tabActive)}
        >
          <FileDiff size={13} />
          {chrome.allChanges}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'pr'}
          data-interactive=""
          onClick={() => setTab('pr')}
          {...stylex.props(s.tab, tab === 'pr' && s.tabActive)}
        >
          <GitPullRequest size={13} />
          PR
        </button>
        <span {...stylex.props(s.spacer)} />
        <button type="button" data-interactive="" onClick={onClose} {...stylex.props(s.iconButton)}>
          <PanelRight size={15} />
        </button>
      </div>

      <div {...stylex.props(s.body)}>
        {tab === 'pr' ? (
          <>
            <div {...stylex.props(s.prSwitch)}>
              {scenario.prs.map((item, index) => (
                <button
                  key={item.number}
                  type="button"
                  data-interactive=""
                  onClick={() => setPrIndex(index)}
                  {...stylex.props(s.prPill, index === prIndex && s.prPillActive)}
                >
                  <GitPullRequest size={12} {...stylex.props(s.open)} />
                  {item.repo.split('/')[1]}#{item.number}
                </button>
              ))}
            </div>
            <div {...stylex.props(s.prHead)}>
              <h3 {...stylex.props(s.prTitle)}>
                {pr.title} <span {...stylex.props(s.prMeta)}>#{pr.number}</span>
              </h3>
              <div {...stylex.props(s.prMeta)}>
                <span {...stylex.props(s.open)}>● {chrome.prOpen}</span>
                <span>{pr.repo}</span>
                <span {...stylex.props(s.add)}>+{pr.additions}</span>
                <span {...stylex.props(s.del)}>−{pr.deletions}</span>
              </div>
              <div {...stylex.props(s.checks)}>
                <Check size={14} {...stylex.props(s.open)} />
                {chrome.checksPassed}
                <span {...stylex.props(s.merge)}>
                  <GitMerge size={12} />
                  {chrome.verdictReady}
                </span>
              </div>
            </div>
            <div className={`${stylex.props(s.diffs).className ?? ''} lody-app-preview`}>
              {files.map((file) => (
                <ReplicaDiffViewer key={file.path} file={file} dark={dark} />
              ))}
            </div>
          </>
        ) : (
          <div
            className={`${stylex.props(s.diffs).className ?? ''} lody-app-preview`}
            style={{ paddingTop: 12 }}
          >
            {allFiles.map((file) => (
              <ReplicaDiffViewer key={file.path} file={file} dark={dark} />
            ))}
          </div>
        )}
      </div>

      <div {...stylex.props(s.dock, dockOpen && s.dockOpen)}>
        <div {...stylex.props(s.dockBar)}>
          {terminals.map((id) => (
            <button
              key={id}
              type="button"
              data-interactive=""
              onClick={() => {
                setActiveTerminal(id);
                setDockOpen(true);
              }}
              {...stylex.props(s.termTab, id === activeTerminal && s.termTabActive)}
            >
              <SquareTerminal size={12} />
              leon@lody{id > 1 ? ` (${id})` : ''}
              <span
                role="button"
                aria-label="Close"
                onClick={(event) => {
                  event.stopPropagation();
                  closeTerminal(id);
                }}
                {...stylex.props(s.close)}
              >
                <X size={10} />
              </span>
            </button>
          ))}
          <button
            type="button"
            data-interactive=""
            aria-label={chrome.terminal}
            onClick={addTerminal}
            {...stylex.props(s.iconButton)}
          >
            <Plus size={14} />
          </button>
          <span {...stylex.props(s.spacer)} />
          <button
            type="button"
            data-interactive=""
            aria-label={dockOpen ? chrome.hideTerminal : chrome.showTerminal}
            onClick={() => setDockOpen((open) => !open)}
            {...stylex.props(s.iconButton)}
          >
            {dockOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          </button>
        </div>
        {dockOpen ? (
          <pre {...stylex.props(s.term)}>
            {activeTerminal === 1 ? scenario.terminalLines.join('\n') + '\n' : ''}
            <span {...stylex.props(s.prompt)}>leon</span> in ~/lody on {scenario.branch}
            {'\n$ '}
            <span {...stylex.props(s.cursor)} />
          </pre>
        ) : null}
      </div>
    </aside>
  );
}
