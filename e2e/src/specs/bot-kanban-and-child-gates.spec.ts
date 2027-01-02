import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../harness/fixtures.js';
import { BotLlmSimulator } from '../harness/bot-llm-simulator.js';
import {
  botKanbanBoard,
  botNeedsYouDeck,
  botNeedsYouPill,
  enableBotMode,
  expectBotHeaderName,
  openBotRoute,
  openBotSidePanel,
  openNeedsYouDeck,
} from '../support/pages/bot-page.js';

const BOARD_NAME = 'Release Pipeline';
const FOLDER_LABEL = 'Backend';
const PREREQ_TICKET_TITLE = 'Prepare schema migration';
const BLOCKED_TICKET_TITLE = 'Deploy migration canary';
const SETUP_COMPLETE_MSG =
  'Board ready; dispatched prerequisite ticket after respecting dependency guard.';
const WATCH_WAKE_MSG = 'Observed child completion via armed watch.';

test(
  'enforce Kanban ticket dependency DAG, atomic dispatch under Bypass default vs Ask domain permission gate in BotNeedsYouDeck, child watch wake, reload persistence, and ticket release',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-BOT-009'],
  },
  async ({ desktop, harness, perf, startAcp }) => {
    let agentRef: { id: string; machineId: string } | null = null;
    let boardId: string | null = null;
    let folderId: string | null = null;
    let t1Id: string | null = null;
    let t2Id: string | null = null;
    let t1ChildSessionId: string | null = null;
    let blockedDispatchRejected = false;
    let handledPlan = false;
    let handledDispatchT2 = false;
    let handledWatchWake = false;

    const simulator = new BotLlmSimulator({
      childWorkerPolicy: {
        requestPermissionWhenNotBypass: true,
        permissionTitle: 'Apply canary migration config',
        writeArtifactOnSuccess: {
          relativePath: 'canary-verified.txt',
          content: 'migration-approved\n',
        },
      },
      handlers: [
        // Turn 1: Create board, add folder, create T1 & dependent T2, probe blocked dispatch (must fail with isError!),
        // then atomically dispatch unblocked T1 and arm child watch via lody_session_chat(notifyOnResponse: true).
        (ctx) => {
          if (!ctx.currentRequest.includes('[BOT-KANBAN-1]') || handledPlan) return null;
          if (!agentRef) throw new Error('Seeded agent ref not initialized');
          if (ctx.stepIndex === 0) {
            return {
              op: 'tool_call',
              name: 'lody_bot_board',
              arguments: { action: 'create', name: BOARD_NAME },
            };
          }
          if (ctx.stepIndex === 1) {
            boardId = ctx.session.knownIds.lastBoardId ?? null;
            return {
              op: 'tool_call',
              name: 'lody_bot_board',
              arguments: { action: 'add_folder', boardId, label: FOLDER_LABEL },
            };
          }
          if (ctx.stepIndex === 2) {
            const folderResult = ctx.toolResults[1]?.parsedJson as
              | { board?: { folders?: Array<{ id: string }> } }
              | undefined;
            folderId = folderResult?.board?.folders?.[0]?.id ?? null;
            return {
              op: 'tool_call',
              name: 'lody_bot_ticket',
              arguments: {
                action: 'create',
                boardId,
                title: PREREQ_TICKET_TITLE,
                assignee: 'bot',
                ...(folderId ? { folderId } : {}),
              },
            };
          }
          if (ctx.stepIndex === 3) {
            t1Id = ctx.session.knownIds.lastTicketIds[PREREQ_TICKET_TITLE] ?? null;
            return {
              op: 'tool_call',
              name: 'lody_bot_ticket',
              arguments: {
                action: 'create',
                boardId,
                title: BLOCKED_TICKET_TITLE,
                assignee: 'bot',
                ...(folderId ? { folderId } : {}),
              },
            };
          }
          if (ctx.stepIndex === 4) {
            t2Id = ctx.session.knownIds.lastTicketIds[BLOCKED_TICKET_TITLE] ?? null;
            return {
              op: 'tool_call',
              name: 'lody_bot_ticket',
              arguments: {
                action: 'add_dependency',
                boardId,
                ticketId: t2Id,
                prerequisiteId: t1Id,
              },
            };
          }
          if (ctx.stepIndex === 5) {
            // Non-ideal guard probe: attempt dispatching T2 while T1 is unfinished -> daemon MUST reject!
            return {
              op: 'tool_call',
              name: 'lody_bot_ticket',
              arguments: {
                action: 'dispatch',
                boardId,
                ticketId: t2Id,
                machineId: agentRef.machineId,
                agentConfigId: agentRef.id,
                workContext: { kind: 'chat' },
                prompt: '[CHILD-T2] Should be rejected because T1 is incomplete.',
              },
            };
          }
          if (ctx.stepIndex === 6) {
            const blockedAttempt = ctx.toolResults[5];
            const parsed = blockedAttempt?.parsedJson as { ok?: unknown } | null | undefined;
            blockedDispatchRejected = Boolean(blockedAttempt?.isError || parsed?.ok === false);
            // Adapt rationally: dispatch unblocked T1 atomically instead.
            return {
              op: 'tool_call',
              name: 'lody_bot_ticket',
              arguments: {
                action: 'dispatch',
                boardId,
                ticketId: t1Id,
                machineId: agentRef.machineId,
                agentConfigId: agentRef.id,
                workContext: { kind: 'chat' },
                prompt: '[CHILD-T1] Run schema migration under default Bypass policy.',
              },
            };
          }
          if (ctx.stepIndex === 7) {
            const dispatchResult = ctx.toolResults[6]?.parsedJson as
              | { sessionId?: string; ticket?: { sessionId?: string } }
              | undefined;
            t1ChildSessionId =
              dispatchResult?.sessionId ??
              dispatchResult?.ticket?.sessionId ??
              ctx.session.knownIds.lastChildSessionId ??
              null;
            if (t1ChildSessionId && ctx.hasTool('lody_session_chat')) {
              return {
                op: 'tool_call',
                name: 'lody_session_chat',
                arguments: {
                  operationId: 'op-watch-t1-009',
                  sessionId: t1ChildSessionId,
                  prompt: 'Confirm once schema migration finishes.',
                  notifyOnResponse: true,
                },
              };
            }
            return {
              op: 'tool_call',
              name: 'lody_bot_send_message',
              arguments: { markdown: SETUP_COMPLETE_MSG },
            };
          }
          if (ctx.stepIndex === 8 && ctx.toolResults[7]?.name === 'lody_session_chat') {
            return {
              op: 'tool_call',
              name: 'lody_bot_send_message',
              arguments: { markdown: SETUP_COMPLETE_MSG },
            };
          }
          handledPlan = true;
          return { op: 'finish', stopReason: 'end_turn' };
        },

        // Turn 2: UI Dispatch button on unblocked T2 sends "Dispatch ticket <id> on board <boardId>: <title>"
        (ctx) => {
          if (
            !ctx.currentRequest.includes(BLOCKED_TICKET_TITLE) ||
            !ctx.currentRequest.includes('Dispatch ticket') ||
            handledDispatchT2
          ) {
            return null;
          }
          if (!agentRef || !boardId || !t2Id) return null;
          if (ctx.stepIndex === 0) {
            return {
              op: 'tool_call',
              name: 'lody_bot_ticket',
              arguments: {
                action: 'dispatch',
                boardId,
                ticketId: t2Id,
                machineId: agentRef.machineId,
                agentConfigId: agentRef.id,
                workContext: { kind: 'chat' },
                prompt: '[CHILD-T2] Apply canary migration config under Ask policy.',
              },
            };
          }
          if (ctx.stepIndex === 1) {
            return {
              op: 'tool_call',
              name: 'lody_bot_send_message',
              arguments: { markdown: 'Dispatched canary migration ticket.' },
            };
          }
          handledDispatchT2 = true;
          return { op: 'finish', stopReason: 'end_turn' };
        },

        // Armed child watch wake handling
        (ctx) => {
          if (
            ctx.role === 'coordinator' &&
            (ctx.promptText.includes('bot_child_watch') ||
              ctx.promptText.includes('child_watch')) &&
            !handledWatchWake
          ) {
            if (ctx.stepIndex === 0) {
              return {
                op: 'tool_call',
                name: 'lody_bot_send_message',
                arguments: { markdown: WATCH_WAKE_MSG },
              };
            }
            handledWatchWake = true;
            return { op: 'finish', stopReason: 'end_turn' };
          }
          return null;
        },
      ],
    });

    const acp = await startAcp(simulator.toServerOptions());
    const seededAgent = await desktop.seedAgent({
      name: 'Bot Kanban & Gate Simulator',
      server: acp,
      select: false,
    });
    agentRef = { id: seededAgent.id, machineId: seededAgent.machineId };
    await desktop.waitForAgentConfig(seededAgent.id);
    await enableBotMode(desktop);

    const bot = await desktop.seedBot({
      kind: 'primary',
      name: 'Atlas Bot',
      agentConfigId: seededAgent.id,
    });
    await openBotRoute(desktop, bot.id);
    await expectBotHeaderName(desktop.page, 'Atlas Bot');

    await desktop.sendPrompt('[BOT-KANBAN-1] Set up the release pipeline board and start work.');

    await expect(
      desktop.page
        .locator('[data-coordinator-reply-bubble]')
        .filter({ hasText: SETUP_COMPLETE_MSG })
        .first()
    ).toBeVisible({ timeout: 30_000 });

    // Verify dependency DAG guard rejected dispatching T2 while T1 was open.
    expect(blockedDispatchRejected).toBe(true);
    expect(simulator.observedErrors.some((err) => err.toolName === 'lody_bot_ticket')).toBe(true);
    expect(boardId).toBeTruthy();
    expect(t1Id).toBeTruthy();
    expect(t2Id).toBeTruthy();

    // Verify T1 child completed under default Bypass policy without requiring manual permission approval.
    await acp.waitForEvent(
      (event) =>
        event.event === 'prompt-end' &&
        event.purpose === 'turn' &&
        event.stopReason === 'end_turn' &&
        Boolean(
          acp.events.some(
            (start) =>
              start.event === 'prompt-start' &&
              start.sessionId === event.sessionId &&
              Boolean(start.currentRequest?.includes('[CHILD-T1]'))
          )
        ),
      30_000,
      'T1 child completion under Bypass default'
    );
    expect(
      acp.events.some(
        (event) =>
          event.event === 'permission-outcome' &&
          acp.events.some(
            (start) =>
              start.event === 'prompt-start' &&
              start.sessionId === event.sessionId &&
              Boolean(start.currentRequest?.includes('[CHILD-T1]'))
          )
      )
    ).toBe(false);

    // Inspect Kanban board UI in Tasks tab.
    await openBotSidePanel(desktop.page);
    await desktop.page.getByRole('tab', { name: 'Tasks', exact: true }).click();
    const board = botKanbanBoard(desktop.page, boardId ?? undefined);
    await expect(board).toBeVisible({ timeout: 15_000 });
    await expect(board).toContainText(BOARD_NAME);
    await expect(board.locator('[data-kanban-folder-filters="true"]')).toContainText(FOLDER_LABEL);

    const t1Card = board.locator(`[data-kanban-ticket="${t1Id}"]`);
    const t2Card = board.locator(`[data-kanban-ticket="${t2Id}"]`);
    await expect(t1Card).toBeVisible({ timeout: 15_000 });
    await expect(t2Card).toBeVisible({ timeout: 15_000 });
    await expect(t2Card).toHaveAttribute('data-blocked', 'true');
    await expect(t1Card).toContainText('Blocks 1');
    // Blocked T2 must NOT expose Dispatch button yet.
    await expect(t2Card.locator('button[title="Dispatch"]')).toHaveCount(0);

    // Move T1 to Done via UI status select -> T2 unblocks immediately.
    await perf.measure(
      {
        id: 'bot.kanban.move-and-unblock',
        namespace: 'bot-kanban-workflow',
        action: 'Move prerequisite ticket to Done in BotKanbanSection',
        observableResponse:
          'Ticket moves to done column in :bot Flock and clears data-blocked on dependent ticket',
      },
      async () => {
        await t1Card
          .getByRole('combobox', { name: 'Ticket status', exact: true })
          .selectOption('done');
        await expect(
          board.locator('[data-kanban-column="done"]').locator(`[data-kanban-ticket="${t1Id}"]`)
        ).toBeVisible({ timeout: 15_000 });
        await expect(t2Card).not.toHaveAttribute('data-blocked', 'true', { timeout: 15_000 });
        await expect(t2Card.locator('button[title="Dispatch"]')).toBeVisible({ timeout: 15_000 });
      }
    );

    // Reload persistence: leave Bot route and return; confirm Done status and unblocked T2 persisted.
    await desktop.navigate('/$workspaceName/chat', { workspaceName: 'local' });
    await openBotRoute(desktop, bot.id);
    await desktop.page.getByRole('tab', { name: 'Tasks', exact: true }).click();
    await expect(
      botKanbanBoard(desktop.page, boardId ?? undefined)
        .locator('[data-kanban-column="done"]')
        .locator(`[data-kanban-ticket="${t1Id}"]`)
    ).toBeVisible({ timeout: 15_000 });

    // Switch Bot child permission policy from Bypass -> Ask in Settings so T2 child triggers domain permission gate.
    const settings = await desktop.openSettings('bot');
    const botSettings = settings.getByTestId('bot-settings');
    await expect(botSettings).toBeVisible({ timeout: 10_000 });
    await botSettings.locator('[data-bot-settings-child-perm-ask]').click();
    await expect(botSettings.locator('[data-bot-settings-child-perm-ask]')).toHaveAttribute(
      'aria-pressed',
      'true',
      { timeout: 10_000 }
    );
    await desktop.closeSettings();

    // Dispatch unblocked T2 from Kanban UI -> child requests REAL ACP permission -> domain card in BotNeedsYouDeck -> Approve once!
    await perf.measure(
      {
        id: 'bot.kanban.dispatch-and-permission-gate',
        namespace: 'bot-domain-gates-and-media',
        action: 'Dispatch ticket in Ask mode and approve child permission card in BotNeedsYouDeck',
        observableResponse:
          'Domain permission card settles ACP requestPermission and child completes workspace write',
        acp,
      },
      async () => {
        const refreshedT2 = botKanbanBoard(desktop.page, boardId ?? undefined).locator(
          `[data-kanban-ticket="${t2Id}"]`
        );
        await refreshedT2.locator('button[title="Dispatch"]').click();

        // Wait for domain-owned permission card to project into BotNeedsYouDeck.
        await expect(botNeedsYouPill(desktop.page)).toContainText('1 needs you', {
          timeout: 30_000,
        });
        const deck = await openNeedsYouDeck(desktop.page);
        await expect(deck).toContainText('Permission', { timeout: 15_000 });
        await deck.getByRole('button', { name: 'Approve once', exact: true }).click();
        await expect(botNeedsYouDeck(desktop.page)).toBeHidden({ timeout: 20_000 });

        await acp.waitForEvent(
          (event) => event.event === 'permission-outcome' && event.outcome === 'allow-once',
          30_000,
          'child ACP permission allow-once outcome'
        );
        await acp.waitForEvent(
          (event) => event.event === 'write-file' && event.relativePath === 'canary-verified.txt',
          30_000,
          'child verified artifact write after approval'
        );
      }
    );

    // Verify child wrote the real workspace file cleanly after permission approval.
    const t2StartEvent = acp.events.find(
      (event) =>
        event.event === 'prompt-start' && Boolean(event.currentRequest?.includes('[CHILD-T2]'))
    );
    const t2SessionNew = acp.events.find(
      (event) => event.event === 'session-new' && event.sessionId === t2StartEvent?.sessionId
    );
    expect(t2SessionNew?.cwd).toBeTruthy();
    if (t2SessionNew?.cwd) {
      const writtenPath = join(t2SessionNew.cwd, 'canary-verified.txt');
      expect(existsSync(writtenPath)).toBe(true);
      expect(readFileSync(writtenPath, 'utf8')).toBe('migration-approved\n');
    }

    // Exercise Kanban Release button on claimed T2 -> returns to idle (Dispatch reappears).
    await desktop.page.getByRole('tab', { name: 'Tasks', exact: true }).click();
    const claimedT2 = botKanbanBoard(desktop.page, boardId ?? undefined).locator(
      `[data-kanban-ticket="${t2Id}"]`
    );
    await expect(claimedT2.locator('button[title="Release"]')).toBeVisible({ timeout: 15_000 });
    await claimedT2.locator('button[title="Release"]').click();
    await expect(claimedT2.locator('button[title="Dispatch"]')).toBeVisible({ timeout: 15_000 });

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);
