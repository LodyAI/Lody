import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  getRateLimitEntryKey,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';

import { ProviderRow } from '@/components/settings/provider-row';
import { SessionUsagePopover } from '@/components/sessions/session-usage-popover';
import {
  setCodexResetForecastStoreForTests,
  type CodexResetForecastState,
  type CodexResetForecastStore,
  type CodexResetStatus,
  type CodexResetWatch,
} from '@/lib/codex-reset-forecast';

const styles = stylex.create({
  usageTrigger: { width: 'fit-content' },
  caption: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  section: {
    borderRadius: radius.large,
    borderStyle: 'solid',
    borderWidth: '1px',
    borderColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
  },
  stack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  entries: {
    display: 'flex',
    width: '560px',
    maxWidth: '100%',
    flexDirection: 'column',
    gap: space[8],
  },
  narrow: { width: '340px' },
});

const NOW_MS = Date.parse('2026-08-20T06:00:00.000Z');

const watch: CodexResetWatch = {
  level: 'strong',
  chancePercent: 65,
  observedAtMs: NOW_MS - 3_600_000,
  expiresAtMs: NOW_MS + 5 * 3_600_000,
  text: 'Old news actually from a bunch of days ago, but crossed that 15M. Enjoy a nice reset everyone.',
  source: { author: 'thsottiaux', url: 'https://x.com/thsottiaux/status/1' },
};

const readyState = (data: CodexResetStatus): CodexResetForecastState => ({
  status: 'ready',
  data,
});

/** A store that serves one fixed state, so a story never touches the network. */
const stubStore = (state: CodexResetForecastState): CodexResetForecastStore => ({
  subscribe: () => () => {},
  getState: () => state,
  revalidate: async () => {},
  refresh: async () => {},
});

function WithStubbedForecast({
  state,
  children,
}: {
  state: CodexResetForecastState;
  children: ReactNode;
}) {
  // Install synchronously for the first render and re-install in `useEffect` so
  // React StrictMode's mount -> cleanup -> remount cycle never leaks to the live endpoint.
  const store = useMemo(() => stubStore(state), [state]);
  setCodexResetForecastStoreForTests(store);
  useEffect(() => {
    setCodexResetForecastStoreForTests(store);
    return () => setCodexResetForecastStoreForTests(null);
  }, [store]);
  return <>{children}</>;
}

const machineId = 'machine-1' as MachineId;

const codexMachine: MachineViewMeta = {
  id: machineId,
  name: 'Workstation',
  cliVersion: '0.44.0',
  os: 'macOS',
  sessions: [],
  acpCapabilities: {
    ['cfg-codex' as AgentConfigId]: {
      cliType: 'builtin',
      agentType: 'codex',
      modes: [],
      models: [],
      fetchedAt: NOW_MS,
      rateLimits: { version: 1 },
    },
  },
  raceLimits: {
    [getRateLimitEntryKey('codex', 'codex', 'cfg-codex' as AgentConfigId)]: {
      limitId: 'codex',
      scope: { providerId: 'codex' },
      planName: 'ChatGPT Plus',
      windows: [
        {
          usedPercent: 41,
          windowDurationSeconds: 5 * 60 * 60,
          resetsAtEpochSeconds: Math.floor(NOW_MS / 1_000) + 2 * 60 * 60,
        },
        {
          usedPercent: 29,
          windowDurationSeconds: 7 * 24 * 60 * 60,
          resetsAtEpochSeconds: Math.floor(NOW_MS / 1_000) + 5 * 24 * 60 * 60,
        },
      ],
    },
  },
};

const codexConfig: AgentConfigMeta = {
  id: 'cfg-codex' as AgentConfigId,
  machineId,
  name: 'Codex',
  cliType: 'builtin',
  agentType: 'codex',
  description: undefined,
  env: {},
};

type StoryProps = {
  state: CodexResetForecastState;
  showActions?: boolean;
  narrow?: boolean;
  withoutRateLimits?: boolean;
};

/**
 * Both entry points side by side, each in the surface it actually ships in: the
 * composer's usage popover, and the settings provider row beside its rate limits.
 */
function EntryPoints({ state, showActions, narrow, withoutRateLimits }: StoryProps) {
  const [lastAction, setLastAction] = useState<string | null>(null);
  return (
    <WithStubbedForecast state={state}>
      <div {...stylex.props(styles.entries, narrow && styles.narrow)}>
        <section {...stylex.props(styles.stack)}>
          <p {...stylex.props(styles.caption)}>Composer usage popover</p>
          <SessionUsagePopover
            contextWindowUsage={{ size: 258_400, used: 203_700 }}
            rateLimits={codexMachine.raceLimits}
            agentType="codex"
            agentConfigId={codexConfig.id}
            modelId="codex"
            modelLabel="5.6-Sol"
            showCodexResetForecast
            xstyle={styles.usageTrigger}
          />
        </section>

        <section {...stylex.props(styles.stack)}>
          <p {...stylex.props(styles.caption)}>Provider row</p>
          <div {...stylex.props(styles.section)}>
            <ProviderRow
              config={codexConfig}
              machine={withoutRateLimits ? { ...codexMachine, raceLimits: {} } : codexMachine}
              onEdit={() => {}}
              onRefresh={
                showActions
                  ? async () => {
                      setLastAction('Refreshed Codex');
                      return { success: true };
                    }
                  : undefined
              }
              onDelete={showActions ? async () => {} : undefined}
            />
          </div>
          {lastAction ? (
            <p role="status" aria-label="Provider action result">
              {lastAction}
            </p>
          ) : null}
        </section>
      </div>
    </WithStubbedForecast>
  );
}

const meta = {
  title: 'CodexReset/CodexResetForecastEntry',
  component: EntryPoints,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
} satisfies Meta<typeof EntryPoints>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ActiveForecast: Story = {
  args: { state: readyState({ watch, scheduledReset: null, latestReset: null }) },
};

export const ActiveForecastWithActions: Story = {
  args: { ...ActiveForecast.args, showActions: true },
};

export const ActiveForecastNarrowWithActions: Story = {
  args: { ...ActiveForecastWithActions.args, narrow: true },
};

export const WithoutProbability: Story = {
  args: {
    state: readyState({
      watch: { ...watch, chancePercent: null, level: 'elevated' },
      scheduledReset: null,
      latestReset: null,
    }),
  },
};

/**
 * No forecast in force: the popover row disappears entirely, while the provider
 * row keeps its direct entry into the forecast dialog.
 */
export const NoActiveWatch: Story = {
  args: { state: readyState({ watch: null, scheduledReset: null, latestReset: null }) },
};

export const NoActiveWatchWithActions: Story = {
  args: { ...NoActiveWatch.args, showActions: true, withoutRateLimits: true },
};

export const ScheduledReset: Story = {
  args: {
    state: readyState({
      watch: null,
      latestReset: null,
      scheduledReset: {
        announcedAtMs: watch.observedAtMs,
        scheduledForMs: watch.expiresAtMs,
        text: 'A reset is scheduled for later today.',
        source: watch.source,
      },
    }),
  },
};
