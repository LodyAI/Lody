/* The stage sidebar in the app's Status + team view: custom sections, status
   groups, parent conversations with their child sessions, owner avatars. */

import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import {
  Archive,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  ListTodo,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  SquarePen,
} from 'lucide-react';
import { Menu } from '@lody/ui/menu';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { StageChrome } from './chrome-copy';
import { MemberAvatar, StatusMark } from './parts';
import type { StageGroup, StageRow, StageScenario } from './scenario';

const s = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    width: 272,
    height: '100%',
    backgroundColor: colors.secondaryBackground,
    borderRightWidth: 1,
    borderRightStyle: 'solid',
    borderRightColor: colors.separator,
    color: colors.label,
    fontSize: text.subheadlineSize,
    userSelect: 'none',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    height: 44,
    paddingInline: space[3],
    gap: space[1],
  },
  wordmark: {
    marginInlineEnd: 'auto',
    fontSize: 18,
    fontWeight: 600,
    letterSpacing: '-0.03em',
  },
  iconButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.mini,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    cursor: 'pointer',
  },
  iconButtonStatic: { cursor: 'default', opacity: 0.5, backgroundColor: 'transparent' },
  nav: { display: 'flex', flexDirection: 'column', gap: 1, paddingInline: space[1.5] },
  navRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    height: 30,
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
  },
  navRowActive: { backgroundColor: colors.selectedFill },
  navRowStatic: { cursor: 'default', backgroundColor: 'transparent' },
  scroll: {
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    paddingInline: space[1.5],
    paddingBlock: space[2],
    scrollbarWidth: 'none',
  },
  groupHead: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    height: 28,
    marginTop: space[2],
    paddingInline: space[2],
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    fontWeight: 500,
  },
  groupLabel: { marginInlineEnd: 'auto' },
  count: { color: colors.tertiaryLabel, fontVariantNumeric: 'tabular-nums' },
  row: {
    display: 'grid',
    gridTemplateColumns: '14px 20px minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: space[1.5],
    minHeight: 42,
    paddingBlock: 5,
    paddingInlineStart: space[1],
    paddingInlineEnd: space[2],
    borderRadius: radius.small,
    cursor: 'default',
  },
  rowOpenable: {
    cursor: 'pointer',
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
  },
  rowSelected: { backgroundColor: colors.selectedFill },
  child: { paddingInlineStart: 22, minHeight: 34 },
  chevron: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 14,
    height: 14,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.tertiaryLabel,
    cursor: 'pointer',
  },
  titles: { display: 'flex', minWidth: 0, flexDirection: 'column' },
  title: {
    overflow: 'hidden',
    color: colors.label,
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
  },
  subtitle: {
    overflow: 'hidden',
    color: colors.tertiaryLabel,
    fontSize: text.captionSize,
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
  },
  role: { marginInlineEnd: 4 },
  collapsedHead: { cursor: 'default' },
  footer: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    height: 40,
    paddingInline: space[3],
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  workspace: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    marginInlineEnd: 'auto',
    fontWeight: 500,
  },
  logo: { width: 18, height: 18, borderRadius: 9999 },
});

export function StageSidebar({
  chrome,
  scenario,
  selectedId,
  isOpenable,
  onSelect,
}: {
  chrome: StageChrome;
  scenario: StageScenario;
  selectedId: string | null;
  isOpenable: (id: string) => boolean;
  onSelect: (id: string | null) => void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ share: true });
  const [view, setView] = useState('status');

  const groupLabel = (group: StageGroup) =>
    group.label ??
    {
      focus: chrome.focus,
      pullRequest: chrome.pullRequest,
      merged: chrome.merged,
      settled: chrome.settled,
      later: chrome.later,
      section: '',
    }[group.id];

  const renderRow = (row: StageRow, isChild = false) => {
    const openable = isOpenable(row.id);
    const hasChildren = Boolean(row.children?.length);
    const open = expanded[row.id] ?? false;
    return (
      <div key={row.id}>
        <div
          role={openable ? 'button' : undefined}
          tabIndex={openable ? 0 : undefined}
          data-interactive={openable ? '' : undefined}
          aria-current={selectedId === row.id ? 'page' : undefined}
          onClick={openable ? () => onSelect(row.id) : undefined}
          onKeyDown={
            openable
              ? (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelect(row.id);
                  }
                }
              : undefined
          }
          {...stylex.props(
            s.row,
            isChild && s.child,
            openable && s.rowOpenable,
            selectedId === row.id && s.rowSelected
          )}
        >
          {hasChildren ? (
            <button
              type="button"
              data-interactive=""
              aria-expanded={open}
              aria-label={row.title}
              onClick={(event) => {
                event.stopPropagation();
                setExpanded((state) => ({ ...state, [row.id]: !open }));
              }}
              {...stylex.props(s.chevron)}
            >
              {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
          ) : (
            <span />
          )}
          <MemberAvatar member={row.owner} />
          <span {...stylex.props(s.titles)}>
            <span {...stylex.props(s.title)}>
              {row.role ? <span {...stylex.props(s.role)}>{row.role.emoji}</span> : null}
              {row.title}
            </span>
            {isChild ? null : <span {...stylex.props(s.subtitle)}>{row.subtitle}</span>}
          </span>
          <StatusMark status={row.status} />
        </div>
        {hasChildren && open ? row.children!.map((childRow) => renderRow(childRow, true)) : null}
      </div>
    );
  };

  return (
    <aside {...stylex.props(s.root)}>
      <div {...stylex.props(s.header)}>
        <span {...stylex.props(s.wordmark)}>Lody</span>
        <button type="button" disabled {...stylex.props(s.iconButton, s.iconButtonStatic)}>
          <ChevronLeft size={14} />
        </button>
        <button type="button" disabled {...stylex.props(s.iconButton, s.iconButtonStatic)}>
          <ChevronRight size={14} />
        </button>
      </div>
      <nav {...stylex.props(s.nav)}>
        <button
          type="button"
          data-interactive=""
          onClick={() => onSelect(null)}
          {...stylex.props(s.navRow, selectedId === null && s.navRowActive)}
        >
          <SquarePen size={15} />
          {chrome.newChat}
        </button>
        <span {...stylex.props(s.navRow, s.navRowStatic)}>
          <ListTodo size={15} />
          {chrome.schedules}
        </span>
        <span {...stylex.props(s.navRow, s.navRowStatic)}>
          <Search size={15} />
          {chrome.search}
        </span>
      </nav>

      <div {...stylex.props(s.scroll)}>
        <div {...stylex.props(s.groupHead)}>
          <span {...stylex.props(s.groupLabel)}>{chrome.pinned}</span>
          <Menu.Root>
            <Menu.Trigger
              data-interactive=""
              aria-label={scenario.customizeSections}
              {...stylex.props(s.iconButton)}
            >
              <Plus size={14} />
            </Menu.Trigger>
            <Menu.Content align="start" sideOffset={4}>
              <Menu.Item icon={Plus}>{scenario.newSection}</Menu.Item>
              <Menu.Separator />
              <Menu.GroupLabel>{scenario.customizeSections}</Menu.GroupLabel>
              {scenario.sections
                .filter((group) => group.id !== 'settled' && group.id !== 'later')
                .map((group) => (
                  <Menu.CheckboxItem key={group.id} defaultChecked>
                    {groupLabel(group)}
                  </Menu.CheckboxItem>
                ))}
            </Menu.Content>
          </Menu.Root>
          <Menu.Root>
            <Menu.Trigger
              data-interactive=""
              aria-label={chrome.filterTrigger}
              {...stylex.props(s.iconButton)}
            >
              <SlidersHorizontal size={14} />
            </Menu.Trigger>
            <Menu.Content align="start" sideOffset={4}>
              <Menu.GroupLabel>{chrome.viewHeading}</Menu.GroupLabel>
              <Menu.RadioGroup value={view} onValueChange={(value) => setView(String(value))}>
                <Menu.RadioItem value="updated">{chrome.viewUpdated}</Menu.RadioItem>
                <Menu.RadioItem value="status">{chrome.viewStatus}</Menu.RadioItem>
                <Menu.RadioItem value="project">{chrome.viewProject}</Menu.RadioItem>
              </Menu.RadioGroup>
              <Menu.Separator />
              <Menu.GroupLabel>{chrome.owner}</Menu.GroupLabel>
              <Menu.CheckboxItem defaultChecked>{chrome.memberYou}</Menu.CheckboxItem>
              <Menu.CheckboxItem defaultChecked>Zixuan</Menu.CheckboxItem>
              <Menu.CheckboxItem defaultChecked>Wibus</Menu.CheckboxItem>
              <Menu.Separator />
              <Menu.CheckboxItem>{chrome.showBranch}</Menu.CheckboxItem>
            </Menu.Content>
          </Menu.Root>
        </div>

        {scenario.sections.map((group) =>
          group.collapsedCount ? (
            <div key={group.id} {...stylex.props(s.groupHead, s.collapsedHead)}>
              <span>{groupLabel(group)}</span>
              <span {...stylex.props(s.count)}>{group.collapsedCount}</span>
              <ChevronRight size={12} />
            </div>
          ) : (
            <div key={group.id}>
              <div {...stylex.props(s.groupHead)}>
                <span {...stylex.props(s.groupLabel)}>{groupLabel(group)}</span>
                <span {...stylex.props(s.count)}>{group.rows.length}</span>
              </div>
              {group.rows.map((row) => renderRow(row))}
            </div>
          )
        )}
      </div>

      <div {...stylex.props(s.footer)}>
        <span {...stylex.props(s.workspace)}>
          <img src="/landing/icon-transparent.png" alt="" {...stylex.props(s.logo)} />
          Lody
        </span>
        {[CircleHelp, Archive, Settings].map((Icon, index) => (
          <span key={index} {...stylex.props(s.iconButton, s.iconButtonStatic)}>
            <Icon size={14} />
          </span>
        ))}
      </div>
    </aside>
  );
}
