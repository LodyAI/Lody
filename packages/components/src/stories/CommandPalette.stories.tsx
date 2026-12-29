import type { Meta, StoryObj } from '@storybook/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space } from '@lody/ui/tokens/scales.stylex';

import { COMMAND_ICONS } from '@/components/commands/command-icons';
import {
  CommandPaletteView,
  type CommandPaletteLabels,
  type CommandPaletteViewProps,
  type PaletteResult,
} from '@/components/commands/command-palette-view';
import { fuzzyMatch } from '@/components/commands/fuzzy-match';

const LABELS: CommandPaletteLabels = {
  placeholder: 'Search commands and chats...',
  empty: 'No results found.',
  emptyTitle: 'No matching results',
  emptyForQuery: (query) => `No commands or chats match “${query}”.`,
  clearSearch: 'Clear search',
  navigate: 'Navigate',
  select: 'Select',
  close: 'Close',
};

const noop = () => {};

const RECENT_CHATS: PaletteResult[] = [
  {
    kind: 'session',
    key: 'session:s1',
    title: 'Fix Command Palette focus & first-fold hierarchy',
    subtitle: 'loro-dev/lody · feat/refine-command-palette',
    shortcut: null,
    trailing: '2m',
    group: 'Recent chats',
    run: noop,
  },
  {
    kind: 'session',
    key: 'session:s2',
    title: 'Audit mention menu WAAPI morph transitions',
    subtitle: 'loro-dev/lody · main',
    shortcut: null,
    trailing: '18m',
    group: 'Recent chats',
    run: noop,
  },
  {
    kind: 'session',
    key: 'session:s3',
    title: 'Trim Storybook preview preload graph',
    subtitle: 'loro-dev/lody · perf/storybook',
    shortcut: null,
    trailing: '2h',
    group: 'Recent chats',
    run: noop,
  },
  {
    kind: 'session',
    key: 'session:s4',
    title: 'Reclaim clean worktrees for settled threads',
    subtitle: 'my-local-project · main',
    shortcut: null,
    trailing: '1d',
    group: 'Recent chats',
    run: noop,
  },
];

const CURATED_COMMANDS: PaletteResult[] = [
  {
    kind: 'command',
    key: 'command:session.new',
    title: 'New Chat',
    subtitle: null,
    shortcut: 'Mod+n',
    icon: COMMAND_ICONS['session.new'],
    group: 'Session',
    run: noop,
  },
  {
    kind: 'command',
    key: 'command:session.searchCurrent',
    title: 'Find in Current Chat',
    subtitle: null,
    shortcut: 'Mod+f',
    icon: COMMAND_ICONS['session.searchCurrent'],
    group: 'Session',
    run: noop,
  },
  {
    kind: 'command',
    key: 'command:session.toggleCurrentPinned',
    title: 'Toggle Current Chat Pinned',
    subtitle: null,
    shortcut: 'Mod+Alt+p',
    icon: COMMAND_ICONS['session.toggleCurrentPinned'],
    group: 'Session',
    run: noop,
  },
  {
    kind: 'command',
    key: 'command:session.togglePlan',
    title: 'Toggle Plan Mode',
    subtitle: null,
    shortcut: 'Alt+Shift+p',
    icon: COMMAND_ICONS['session.togglePlan'],
    group: 'Session',
    run: noop,
  },
  {
    kind: 'command',
    key: 'command:today.open',
    title: 'Open Today',
    subtitle: null,
    shortcut: 'Mod+Shift+d',
    icon: COMMAND_ICONS['today.open'],
    group: 'Navigation',
    run: noop,
  },
  {
    kind: 'command',
    key: 'command:nav.back',
    title: 'Back',
    subtitle: null,
    shortcut: 'Mod+[',
    icon: COMMAND_ICONS['nav.back'],
    group: 'Navigation',
    run: noop,
  },
  {
    kind: 'command',
    key: 'command:schedules.open',
    title: 'Open Schedules',
    subtitle: null,
    shortcut: null,
    icon: COMMAND_ICONS['schedules.open'],
    group: 'Workspace',
    run: noop,
  },
  {
    kind: 'command',
    key: 'command:schedules.new',
    title: 'New Schedule',
    subtitle: null,
    shortcut: null,
    icon: COMMAND_ICONS['schedules.new'],
    group: 'Workspace',
    run: noop,
  },
  {
    kind: 'command',
    key: 'command:workspace.openSettings',
    title: 'Open Settings',
    subtitle: null,
    shortcut: 'Mod+,',
    icon: COMMAND_ICONS['workspace.openSettings'],
    group: 'Workspace',
    run: noop,
  },
  {
    kind: 'command',
    key: 'command:sidebar.toggle',
    title: 'Toggle Sidebar',
    subtitle: null,
    shortcut: 'Mod+b',
    icon: COMMAND_ICONS['sidebar.toggle'],
    group: 'View',
    run: noop,
  },
  {
    kind: 'command',
    key: 'command:layout.toggleZenMode',
    title: 'Toggle Zen Layout',
    subtitle: null,
    shortcut: 'Mod+.',
    icon: COMMAND_ICONS['layout.toggleZenMode'],
    group: 'View',
    run: noop,
  },
  {
    kind: 'command',
    key: 'command:app.cycleTheme',
    title: 'Cycle Theme',
    subtitle: null,
    shortcut: null,
    icon: COMMAND_ICONS['app.cycleTheme'],
    group: 'View',
    run: noop,
  },
];

const DEFAULT_RESULTS: PaletteResult[] = [...RECENT_CHATS, ...CURATED_COMMANDS];

const MIXED_RESULTS: PaletteResult[] = [
  {
    kind: 'session',
    key: 's2',
    title: 'Command palette redesign',
    subtitle: 'loro-dev/lody · feat/refine-command-palette',
    shortcut: null,
    trailing: '2m',
    run: noop,
  },
  {
    kind: 'command',
    key: 'c5',
    title: 'Copy Current Branch',
    subtitle: null,
    shortcut: 'Alt+Shift+b',
    icon: COMMAND_ICONS['session.copyCurrentBranch'],
    run: noop,
  },
  {
    kind: 'session',
    key: 's1',
    title: 'Fix cross-platform hotkey composition',
    subtitle: 'loro-dev/lody · main',
    shortcut: null,
    trailing: '24m',
    run: noop,
  },
  {
    kind: 'command',
    key: 'c1',
    title: 'Copy Current URL',
    subtitle: null,
    shortcut: 'Alt+Shift+c',
    icon: COMMAND_ICONS['session.copyUrl'],
    run: noop,
  },
];

const demoStyles = stylex.create({
  shell: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    maxWidth: '640px',
    marginInline: 'auto',
    padding: space[6],
    color: colors.label,
  },
  composer: {
    width: '100%',
    minHeight: '88px',
    padding: space[3],
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    backgroundColor: colors.elevatedBackground,
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: '14px',
    resize: 'none',
  },
  targetButton: {
    alignSelf: 'flex-start',
    paddingInline: space[3],
    paddingBlock: space[1.5],
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.small,
    backgroundColor: colors.secondaryBackground,
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: '13px',
  },
  status: {
    margin: 0,
    fontSize: '12px',
    color: colors.secondaryLabel,
  },
});

function Harness(props: CommandPaletteViewProps) {
  const [query, setQuery] = useState(props.query);
  return <CommandPaletteView {...props} query={query} onQueryChange={setQuery} />;
}

function InteractiveFocusReturnHarness() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [lastAction, setLastAction] = useState('none');
  const settingsTargetRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (!next) setQuery('');
  }, []);

  const results = useMemo<PaletteResult[]>(() => {
    const items = DEFAULT_RESULTS.map((item) => ({
      ...item,
      run: () => {
        handleOpenChange(false);
        setLastAction(item.title);
        if (item.key === 'command:workspace.openSettings') {
          queueMicrotask(() => settingsTargetRef.current?.focus());
        }
      },
    }));
    const trimmed = query.trim();
    if (!trimmed) return items;
    const scored: Array<{ item: PaletteResult; score: number }> = [];
    for (const item of items) {
      const score = fuzzyMatch(trimmed, item.title);
      if (score !== null) {
        scored.push({ item: { ...item, group: undefined }, score });
      }
    }
    return scored.sort((a, b) => b.score - a.score).map((entry) => entry.item);
  }, [handleOpenChange, query]);

  return (
    <div {...stylex.props(demoStyles.shell)}>
      <textarea
        data-testid="demo-composer-input"
        placeholder="Composer input — focus here, press ⌘K, then press Esc to verify focus return"
        defaultValue="Drafting a message in the Composer..."
        {...stylex.props(demoStyles.composer)}
      />
      <button
        ref={settingsTargetRef}
        type="button"
        data-testid="demo-settings-target"
        {...stylex.props(demoStyles.targetButton)}
      >
        Settings destination target
      </button>
      <p data-testid="demo-last-action" {...stylex.props(demoStyles.status)}>
        Last action: {lastAction}
      </p>
      <CommandPaletteView
        open={open}
        onOpenChange={handleOpenChange}
        query={query}
        onQueryChange={setQuery}
        results={results}
        labels={LABELS}
      />
    </div>
  );
}

const meta = {
  title: 'Components/CommandPalette',
  component: CommandPaletteView,
  parameters: { layout: 'fullscreen' },
  render: (args) => <Harness {...args} />,
} satisfies Meta<typeof CommandPaletteView>;

export default meta;
type Story = StoryObj<typeof meta>;

const baseArgs = {
  open: true as const,
  onOpenChange: noop,
  onQueryChange: noop,
  labels: LABELS,
};

/** Default view: recent root chats followed by curated command groups with icons. */
export const Commands: Story = {
  args: { ...baseArgs, query: '', results: DEFAULT_RESULTS },
};

/** Searching: commands + chats interleaved by relevance with matched-character emphasis. */
export const WithConversations: Story = {
  args: { ...baseArgs, query: 'co', results: MIXED_RESULTS },
};

/** No matches: height stays locked, query is echoed, and Clear search refocuses input. */
export const Empty: Story = {
  args: { ...baseArgs, query: 'zzzzz', results: [] },
};

/** Interactive focus-return harness for verifying Esc vs. command execution. */
export const InteractiveFocusReturn: Story = {
  args: { ...baseArgs, query: '', results: DEFAULT_RESULTS },
  render: () => <InteractiveFocusReturnHarness />,
};
