import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../harness/fixtures.js';
import type { AcpPromptAction, ScriptedAcpServer } from '../harness/scripted-acp-server.js';
import type {
  TurnAcpEvent,
  TurnLifecycleFixture,
  TurnPromptMode,
} from '../support/fixtures/turn-lifecycle-fixture.js';
import { ElectronHarness } from '../support/electron-harness.js';
import { TurnLifecyclePage } from '../support/pages/turn-lifecycle-page.js';
import { reserveTcpPort } from '../support/world-utils.js';

const HOLD_OUTPUT = 'Synthetic long-running work started.';
const JOURNEY_MODES: ReadonlySet<string> = new Set([
  'permission',
  'crash',
  'recover',
  'before',
  'after',
  'hold',
  'continue',
]);

function classifyTurnMode(text: string): TurnPromptMode {
  const markers = [...text.matchAll(/\[LODY-TURN-00\d:([A-Z-]+)\]/gu)];
  const newest = markers.length > 0 ? markers[markers.length - 1]![1]!.toLowerCase() : null;
  if (newest === 'hold' && text.includes(HOLD_OUTPUT)) return 'continue';
  return (newest as TurnPromptMode | null) ?? 'continue';
}

function handleTurnPrompt(text: string): AcpPromptAction {
  const mode = classifyTurnMode(text);
  if (mode === 'permission') {
    return {
      type: 'permission',
      mode: 'permission',
      title: 'Edit synthetic-turn.txt',
      kind: 'edit',
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
      outcomeReplyPrefix: 'Synthetic permission outcome: ',
    };
  }
  if (mode === 'hold') {
    return {
      type: 'stream-and-hold',
      mode: 'hold',
      prefix: HOLD_OUTPUT,
      holdKey: 'turn-hold',
    };
  }
  if (mode === 'crash') {
    return {
      type: 'crash',
      mode: 'crash',
      prefix: 'Synthetic output before the agent crash.',
      exitCode: 17,
    };
  }
  const replies: Record<string, string> = {
    continue: 'Synthetic work resumed after restart.',
    recover: 'Synthetic recovery reply.',
    before: 'Synthetic reply before restart.',
    after: 'Synthetic reply after restart.',
  };
  return {
    type: 'reply',
    mode,
    text: replies[mode] ?? 'Synthetic response complete.',
  };
}

function createTurnFixtureAdapter(acp: ScriptedAcpServer): TurnLifecycleFixture {
  return {
    scriptedAgentCommandLine: acp.commandSpec().commandLine,
    acpEventLogPath: '',
    readAcpEvents: () => acp.events as unknown as TurnAcpEvent[],
    waitForEvent: async (predicate: (event: TurnAcpEvent) => boolean) =>
      (await acp.waitForEvent(
        (event) => predicate(event as unknown as TurnAcpEvent),
        30_000,
        'turn lifecycle ACP event'
      )) as unknown as TurnAcpEvent,
    journeyPromptStarts: () =>
      acp.events
        .filter((entry) => entry.event === 'prompt-start' && JOURNEY_MODES.has(entry.mode ?? ''))
        .map((entry) => ({ mode: entry.mode as TurnPromptMode, pid: entry.pid })),
    permissionOutcomes: () =>
      acp.events
        .filter((entry) => entry.event === 'permission-outcome')
        .map((entry) => entry.outcome ?? ''),
  } as unknown as TurnLifecycleFixture;
}

test(
  'permission approval delivers once, agent crash releases the Turn, and follow-up recovers in a replacement process',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-TURN-001'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp({
      onPrompt: ({ promptText }) => handleTurnPrompt(promptText),
    });
    await desktop.seedAgent({
      name: 'Deterministic Turn Lifecycle Agent',
      server: acp,
      select: true,
    });

    const turnPage = new TurnLifecyclePage(desktop.page, createTurnFixtureAdapter(acp));
    await turnPage.startSessionAwaitingPermission();
    await turnPage.approvePermission();
    await turnPage.sendTurnThatCrashesTheAgent();
    await turnPage.expectCrashedTurnReleasedAndFollowUpRecovers();
  }
);

test(
  'reopened Session after cold desktop restart runs a follow-up once in order',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-TURN-002'],
  },
  async ({ desktop, harness, startAcp }) => {
    const acp = await startAcp({
      onPrompt: ({ promptText }) => handleTurnPrompt(promptText),
    });
    await desktop.seedAgent({
      name: 'Deterministic Turn Lifecycle Agent',
      server: acp,
      select: true,
    });

    const adapter = createTurnFixtureAdapter(acp);
    const beforePage = new TurnLifecyclePage(desktop.page, adapter);
    const sessionId = await beforePage.completeTurnBeforeRestart();

    const root = harness.getIsolatedRoot();
    await harness.close({ preserveRoot: true });
    await harness.launch({ reuseRoot: root, forceOnboarding: false });
    await desktop.waitForWorkspaceReady();

    const afterPage = new TurnLifecyclePage(desktop.page, adapter);
    await afterPage.reopenSessionAndSendFollowUp(sessionId);
  }
);

test(
  'interrupted Turn continues automatically once after graceful desktop restart',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-TURN-003'],
  },
  async ({ desktop, harness, startAcp }) => {
    const acp = await startAcp({
      onPrompt: ({ promptText }) => handleTurnPrompt(promptText),
    });
    await desktop.seedAgent({
      name: 'Deterministic Turn Lifecycle Agent',
      server: acp,
      select: true,
    });

    const adapter = createTurnFixtureAdapter(acp);
    const beforePage = new TurnLifecyclePage(desktop.page, adapter);
    const sessionId = await beforePage.startLongRunningTurn();

    const root = harness.getIsolatedRoot();
    await harness.close({ preserveRoot: true });
    await harness.launch({ reuseRoot: root, forceOnboarding: false });
    await desktop.waitForWorkspaceReady();

    const afterPage = new TurnLifecyclePage(desktop.page, adapter);
    await afterPage.expectInterruptedTurnContinuesWithoutUserAction(sessionId);
  }
);

test(
  'interrupted Turn continues automatically once after desktop and CLI process tree SIGKILL',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-TURN-004'],
  },
  async ({ desktop, harness, startAcp }) => {
    const acp = await startAcp({
      onPrompt: ({ promptText }) => handleTurnPrompt(promptText),
    });
    await desktop.seedAgent({
      name: 'Deterministic Turn Lifecycle Agent',
      server: acp,
      select: true,
    });

    const adapter = createTurnFixtureAdapter(acp);
    const beforePage = new TurnLifecyclePage(desktop.page, adapter);
    const sessionId = await beforePage.startLongRunningTurn();

    const root = harness.getIsolatedRoot();
    await harness.killProcessTree();
    await harness.launch({ reuseRoot: root, forceOnboarding: false });
    await desktop.waitForWorkspaceReady();

    const afterPage = new TurnLifecyclePage(desktop.page, adapter);
    await afterPage.expectInterruptedTurnContinuesWithoutUserAction(sessionId);
  }
);

test(
  'newly created Session remains listed with history after desktop and CLI process tree SIGKILL',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-TURN-005'],
  },
  async ({ desktop, harness, startAcp }) => {
    const acp = await startAcp({
      onPrompt: ({ promptText }) => handleTurnPrompt(promptText),
    });
    await desktop.seedAgent({
      name: 'Deterministic Turn Lifecycle Agent',
      server: acp,
      select: true,
    });

    const adapter = createTurnFixtureAdapter(acp);
    const beforePage = new TurnLifecyclePage(desktop.page, adapter);
    const sessionId = await beforePage.startLongRunningTurn();

    const root = harness.getIsolatedRoot();
    await harness.killProcessTree();
    await harness.launch({ reuseRoot: root, forceOnboarding: false });
    await desktop.waitForWorkspaceReady();

    const afterPage = new TurnLifecyclePage(desktop.page, adapter);
    await afterPage.expectSessionListedWithHistory(sessionId);
  }
);

test(
  'a Turn keeps running in the daemon across a desktop restart when agents are kept running',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-TURN-006'],
  },
  async ({ desktop, harness, startAcp }) => {
    test.skip(process.platform === 'win32', 'the desktop does not use the daemon on Windows');
    const root = harness.getIsolatedRoot();
    await harness.close({ preserveRoot: true });
    writeFileSync(
      join(root, 'lody-data', 'electron-settings.json'),
      JSON.stringify({ keepAgentsRunning: true })
    );
    const daemonPort = await reserveTcpPort();
    const launch = async () => {
      // The setting needs a daemon release source, which a running daemon never contacts.
      const extraEnv = { LODY_RUNTIME_BASE_URL: 'http://127.0.0.1:9' };
      await harness.launch({ reuseRoot: root, daemonPort, extraEnv });
      await desktop.waitForWorkspaceReady();
    };
    const acp = await startAcp({ onPrompt: ({ promptText }) => handleTurnPrompt(promptText) });
    const adapter = createTurnFixtureAdapter(acp);
    ElectronHarness.runDaemonCommand(root, daemonPort, 'start', '--skip-auth-check');
    try {
      await launch();
      await desktop.seedAgent({
        name: 'Deterministic Turn Lifecycle Agent',
        server: acp,
        select: true,
      });
      const sessionId = await new TurnLifecyclePage(
        desktop.page,
        adapter
      ).startSessionAwaitingPermission();

      await harness.close({ preserveRoot: true });
      const [turn] = adapter.journeyPromptStarts();
      expect(() => process.kill(turn!.pid, 0), 'the agent outlives the desktop').not.toThrow();

      await launch();
      const afterPage = new TurnLifecyclePage(desktop.page, adapter);
      await afterPage.openSession(sessionId);
      await afterPage.approvePermission();
      expect(adapter.journeyPromptStarts(), 'nothing was re-sent or continued').toEqual([turn]);

      const settings = await desktop.openSettings('preferences');
      await settings.getByRole('switch', { name: 'Keep agents running after quitting' }).click();
      await expect(
        () => expect(() => process.kill(turn!.pid, 0)).toThrow(),
        'turning the setting off stops the daemon and its agents'
      ).toPass({ timeout: 30_000 });
    } finally {
      ElectronHarness.runDaemonCommand(root, daemonPort, 'stop');
    }
  }
);
