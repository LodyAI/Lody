import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { PanelBottom } from 'lucide-react';

import type {
  TerminalChannel,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalTitleEvent,
  Unsubscribe,
} from '@/components/terminal/terminal-channel';
import { TerminalDock, type TerminalDockProps } from '@/components/terminal/terminal-dock';
import { terminalControllerAtom } from '@/components/terminal/terminal-controller';
const storyLayoutStylesStyles = stylex.create({
  row: {
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'calc(var(--spacing) * 2)',
    borderBottomStyle: 'solid',
    borderBottomWidth: '1px',
    borderColor: 'hsl(var(--border) / 1)',
    paddingInline: 'calc(var(--spacing) * 3)',
    paddingBlock: 'calc(var(--spacing) * 2)',
  },
  label: {
    fontSize: 'var(--text-sm)',
    lineHeight: 'var(--text-sm--line-height)',
    color: 'hsl(var(--muted-foreground) / 1)',
  },
  row2: {
    display: 'flex',
    flex: '1',
    alignItems: 'center',
    justifyContent: 'center',
    paddingInline: 'calc(var(--spacing) * 6)',
    textAlign: 'center',
    fontSize: 'var(--text-sm)',
    lineHeight: 'var(--text-sm--line-height)',
    color: 'hsl(var(--muted-foreground) / 1)',
  },
});

const storyLayoutStyles = stylex.create({
  frame: {
    height: 'calc(var(--spacing) * 3.5)',
    width: 'calc(var(--spacing) * 3.5)',
  },
});

const storyLayout = stylex.create({
  toggle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1.5)',
    borderRadius: 'var(--radius-md)',
    borderStyle: 'solid',
    borderWidth: '1px',
    borderColor: 'hsl(var(--border) / 1)',
    paddingInline: 'calc(var(--spacing) * 2)',
    paddingBlock: 'calc(var(--spacing) * 1)',
    fontSize: 'var(--text-xs)',
    lineHeight: 'var(--text-xs--line-height)',
    color: {
      default: 'hsl(var(--muted-foreground) / 1)',
      ':hover': { '@media (hover: hover)': 'hsl(var(--foreground) / 1)' },
    },
  },
  stack: {
    display: 'flex',
    height: '100vh',
    'flex-direction': 'column',
    'background-color': 'hsl(var(--background) / 1)',
    color: 'hsl(var(--foreground) / 1)',
  },
});

const RESET = '\x1b[0m';
const GREEN = '\x1b[32m';
const BLUE = '\x1b[34m';
const DIM = '\x1b[2m';

type StoryInitialTerminal = {
  terminalId: string;
  title: string;
  cwd?: string;
  output?: string;
};

class StoryTerminalChannel implements TerminalChannel {
  private seq = 0;
  private readonly dataHandlers = new Set<(event: TerminalDataEvent) => void>();
  private readonly exitHandlers = new Set<(event: TerminalExitEvent) => void>();
  private readonly titleHandlers = new Set<(event: TerminalTitleEvent) => void>();

  constructor(
    private readonly defaultCwd = '~/Documents/Codex/2026',
    initialTerminals?: StoryInitialTerminal[]
  ) {
    if (initialTerminals) {
      for (const item of initialTerminals) {
        this.terminals.set(item.terminalId, {
          terminalId: item.terminalId,
          cwd: item.cwd ?? defaultCwd,
          title: item.title,
          output: item.output,
          line: '',
        });
      }
    }
  }

  private readonly terminals = new Map<
    string,
    { terminalId: string; cwd: string; title?: string; output?: string; line: string }
  >();

  list() {
    return Promise.resolve(
      [...this.terminals.values()].map((terminal) => ({
        terminalId: terminal.terminalId,
        title: terminal.title ?? this.titleFor(terminal.cwd),
        cwd: terminal.cwd,
      }))
    );
  }

  open() {
    this.seq += 1;
    const terminalId = `story-${this.seq}`;
    this.terminals.set(terminalId, { terminalId, cwd: this.defaultCwd, line: '' });
    return Promise.resolve({ terminalId, cwd: this.defaultCwd });
  }

  attach(terminalId: string): void {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) return;
    queueMicrotask(() => {
      this.emitTitle(terminalId, terminal.title ?? this.titleFor(terminal.cwd));
      this.emitData(
        terminalId,
        terminal.output ??
          `${DIM}(storybook shell - no backend)${RESET}\r\n${this.prompt(terminal.cwd)}`
      );
    });
  }

  input(terminalId: string, data: string): void {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) return;
    for (const char of data) {
      if (char === '\r') {
        this.runCommand(terminal);
      } else if (char === '\x7f') {
        terminal.line = terminal.line.slice(0, -1);
        this.emitData(terminalId, '\b \b');
      } else if (char >= ' ') {
        terminal.line += char;
        this.emitData(terminalId, char);
      }
    }
  }

  resize(): void {}

  close(terminalId: string): void {
    if (!this.terminals.delete(terminalId)) return;
    this.emitExit(terminalId, 0);
  }

  closeSession(): void {
    for (const terminalId of [...this.terminals.keys()]) {
      this.close(terminalId);
    }
  }

  readClipboardText(): string {
    return '';
  }

  writeClipboardText(): void {}

  onData(handler: (event: TerminalDataEvent) => void): Unsubscribe {
    this.dataHandlers.add(handler);
    return () => this.dataHandlers.delete(handler);
  }

  onExit(handler: (event: TerminalExitEvent) => void): Unsubscribe {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  onTitle(handler: (event: TerminalTitleEvent) => void): Unsubscribe {
    this.titleHandlers.add(handler);
    return () => this.titleHandlers.delete(handler);
  }

  private runCommand(terminal: { terminalId: string; cwd: string; line: string }): void {
    const [name, ...args] = terminal.line.trim().split(/\s+/);
    terminal.line = '';
    const output =
      name === 'pwd'
        ? terminal.cwd
        : name === 'ls'
          ? `${BLUE}src${RESET}  package.json  README.md`
          : name === 'echo'
            ? args.join(' ')
            : name
              ? `${DIM}story: '${name}' is not wired up${RESET}`
              : '';
    this.emitData(
      terminal.terminalId,
      `\r\n${output ? `${output}\r\n` : ''}${this.prompt(terminal.cwd)}`
    );
  }

  private prompt(cwd: string): string {
    return `${GREEN}leon${RESET} ${DIM}in${RESET} ${BLUE}${cwd}${RESET}\r\n$ `;
  }

  private titleFor(cwd: string): string {
    const parts = cwd.split('/').filter(Boolean);
    return `leon@story - ${parts[parts.length - 1] ?? cwd}`;
  }

  private emitData(terminalId: string, data: string): void {
    for (const handler of this.dataHandlers) {
      handler({ type: 'data', terminalId, data });
    }
  }

  private emitTitle(terminalId: string, title: string): void {
    for (const handler of this.titleHandlers) handler({ type: 'title', terminalId, title });
  }

  private emitExit(terminalId: string, exitCode: number): void {
    for (const handler of this.exitHandlers) handler({ type: 'exit', terminalId, exitCode });
  }
}

function DockHarness({
  initialTerminals,
  ...props
}: Partial<TerminalDockProps> & {
  initialTerminals?: StoryInitialTerminal[];
}) {
  const channel = useMemo(
    () => new StoryTerminalChannel('~/Documents/Codex/2026', initialTerminals),
    [initialTerminals]
  );
  // Mirrors the session header's dock toggle: the dock is hidden until opened.
  const controller = useAtomValue(terminalControllerAtom);
  return (
    <div {...stylex.props(storyLayout.stack)}>
      <div {...stylex.props(storyLayoutStylesStyles.row)}>
        <span {...stylex.props(storyLayoutStylesStyles.label)}>主内容区（对话）</span>
        <button
          type="button"
          onClick={() => controller?.toggleOpen()}
          {...stylex.props(storyLayout.toggle)}
        >
          <PanelBottom {...stylex.props(storyLayoutStyles.frame)} />
          Toggle terminal dock
        </button>
      </div>
      <div {...stylex.props(storyLayoutStylesStyles.row2)}>
        点击右上角按钮，终端从底部弹出（浮动圆角卡片，tab 头在顶部），body 可拖动顶边调高
      </div>
      <TerminalDock channel={channel} {...props} />
    </div>
  );
}

// Each story renders through `DockHarness`, which injects its own mock channel;
// this meta-level channel only satisfies the required prop type for render-only stories.
const metaChannel = new StoryTerminalChannel();

const meta = {
  title: 'Terminal/TerminalDock',
  component: TerminalDock,
  parameters: { layout: 'fullscreen' },
  args: { channel: metaChannel },
} satisfies Meta<typeof TerminalDock>;

export default meta;
type Story = StoryObj<typeof meta>;

const WORKTREE_INITIAL_TERMINALS: StoryInitialTerminal[] = [
  {
    terminalId: 'wt-1',
    title: '3cf80b7a-40f3-4274-b9d1-8a4f2c1e9012',
    cwd: '~/.lody/worktrees/lody/3cf80b7a-40f3-4274-b9d1-8a4f2c1e9012',
    output:
      `${GREEN}dev${RESET} ${DIM}in${RESET} ${BLUE}lody${RESET} ${DIM}on${RESET} ${GREEN}fix/terminal-tab-material${RESET}\r\n` +
      `$ pnpm --filter @lody/components test tests/terminal-dock.test.tsx\r\n` +
      `${DIM}RUN  v5.0.2 /Users/dev/.lody/worktrees/lody/3cf80b7a-40f3-4274-b9d1-8a4f2c1e9012${RESET}\r\n` +
      `${GREEN}✓${RESET} tests/terminal-dock.test.tsx (12 tests) 418ms\r\n\r\n` +
      `${GREEN}dev${RESET} ${DIM}in${RESET} ${BLUE}lody${RESET} ${DIM}on${RESET} ${GREEN}fix/terminal-tab-material${RESET}\r\n$ `,
  },
  {
    terminalId: 'wt-2',
    title: 'shell',
  },
  {
    terminalId: 'wt-3',
    title: 'vitest --watch',
  },
];

export const WorktreeSession: Story = {
  render: () => (
    <DockHarness
      sessionId="3cf80b7a-40f3-4274-b9d1-8a4f2c1e9012"
      defaultTitle="lody · fix/terminal-tab-material"
      defaultView="terminal"
      initialTerminals={WORKTREE_INITIAL_TERMINALS}
    />
  ),
};

export const InLocalSession: Story = {
  render: () => <DockHarness sessionId="sess-1" defaultView="terminal" autoOpenFirstTerminal />,
};

export const OutOfSession: Story = {
  render: () => <DockHarness />,
};

export const SessionStarting: Story = {
  render: () => <DockHarness sessionId="sess-1" canCreateTerminal={false} />,
};

export const Collapsed: Story = {
  render: () => <DockHarness sessionId="sess-1" />,
};
