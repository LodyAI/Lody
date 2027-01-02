import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BotLlmSimulator,
  DEFAULT_BOT_SIMULATOR_MODES,
  inferSessionRole,
  parseGroupChatEnvelope,
  parseHandoverEnvelope,
  parsePreflightItems,
} from './bot-llm-simulator.js';
import type { AcpTurnStepContext } from './scripted-acp-server.js';

function baseStepCtx(overrides: Partial<AcpTurnStepContext> = {}): AcpTurnStepContext {
  return {
    pid: 1234,
    variant: 'default',
    sessionId: 'sim-session-1',
    cwd: '/tmp/synthetic-workspace',
    turnIndex: 1,
    stepIndex: 0,
    promptText: 'Hello',
    currentRequest: 'Hello',
    currentModeId: 'ask',
    configOptionValues: {},
    mcpServers: [],
    mcpTools: { lody: ['lody_bot_send_message', 'lody_bot_inbox', 'lody_bot_board'] },
    history: [],
    ...overrides,
  };
}

void describe('BotLlmSimulator', () => {
  void it('parses group chat, handover, and preflight envelopes accurately', () => {
    const group = parseGroupChatEnvelope(
      '<group_chat_members>\nchannel: group_chat\nchat_id: chat-ops-1\nbot_owner: user-1\nmembers: Alice, Bob\njoined_since_last_turn: Bob\nleft_since_last_turn: none\nsender: Alice\n</group_chat_members>\nCheck status'
    );
    assert.deepEqual(group, {
      channel: 'group_chat',
      chatId: 'chat-ops-1',
      botOwner: 'user-1',
      members: ['Alice', 'Bob'],
      joinedSinceLastTurn: ['Bob'],
      leftSinceLastTurn: [],
      sender: 'Alice',
    });

    const handover = parseHandoverEnvelope(
      '<bot_handover>\nsession_id: sess-42\ntitle: Fix retry loop\nwork_item_id: wi-9\n</bot_handover>'
    );
    assert.equal(handover?.sessionId, 'sess-42');
    assert.equal(handover?.title, 'Fix retry loop');
    assert.equal(handover?.workItemId, 'wi-9');

    const items = parsePreflightItems(
      'Event: preflight.item {"id":"inc-1","version":"v2","summary":"Latency spike"}'
    );
    assert.equal(items.length, 1);
    assert.equal(items[0]?.id, 'inc-1');
    assert.equal(items[0]?.version, 'v2');
    assert.equal(items[0]?.summary, 'Latency spike');
  });

  void it('infers coordinator, trigger, group_chat, and child_worker roles from real MCP tools and envelopes', () => {
    assert.equal(
      inferSessionRole(new Set(['lody_bot_send_message', 'lody_bot_board']), 'Plan work'),
      'coordinator'
    );
    assert.equal(
      inferSessionRole(new Set(['lody_bot_send_message', 'lody_bot_inbox']), 'Scheduled run'),
      'trigger'
    );
    assert.equal(
      inferSessionRole(
        new Set(['lody_bot_send_message', 'lody_bot_board']),
        '<group_chat_members>\nchat_id: c1\nmembers: Alice\n</group_chat_members>\nHi'
      ),
      'group_chat'
    );
    assert.equal(inferSessionRole(new Set(['lody_session_history']), 'Edit file'), 'child_worker');
  });

  void it('chains real IDs from tool results and records MCP errors without masking failures', async () => {
    const simulator = new BotLlmSimulator({
      handlers: [
        (ctx) => {
          if (ctx.stepIndex === 0) {
            return {
              op: 'tool_call',
              name: 'lody_bot_send_message',
              arguments: { markdown: 'Working on it...' },
            };
          }
          if (ctx.stepIndex === 1) {
            return {
              op: 'tool_call',
              name: 'lody_bot_inbox',
              arguments: { action: 'update', itemId: 'card-snoozed' },
            };
          }
          if (ctx.stepIndex === 2) {
            const rejected = ctx.toolResults[1];
            return {
              op: 'tool_call',
              name: 'lody_bot_send_message',
              arguments: {
                markdown: rejected?.isError
                  ? `Kept snoozed card intact: ${rejected.text}`
                  : 'Updated.',
                replaces: ctx.session.knownIds.lastMessageId
                  ? [ctx.session.knownIds.lastMessageId]
                  : undefined,
              },
            };
          }
          return { op: 'finish', stopReason: 'end_turn' };
        },
      ],
    });

    const serverOptions = simulator.toServerOptions();
    assert.deepEqual(serverOptions.capabilities?.permissionModes, DEFAULT_BOT_SIMULATOR_MODES);
    const onTurnStep = serverOptions.onTurnStep!;

    const step0 = await onTurnStep(baseStepCtx({ stepIndex: 0 }));
    assert.equal(step0.op, 'tool_call');

    const step1 = await onTurnStep(
      baseStepCtx({
        stepIndex: 1,
        history: [
          {
            op: 'tool_call',
            server: 'lody',
            name: 'lody_bot_send_message',
            arguments: { markdown: 'Working on it...' },
            isError: false,
            text: '{"ok":true,"messageId":"msg-real-77"}',
            parsedJson: { ok: true, messageId: 'msg-real-77' },
            result: {},
          },
        ],
      })
    );
    assert.equal(step1.op, 'tool_call');
    assert.equal(simulator.getSession('sim-session-1')?.knownIds.lastMessageId, 'msg-real-77');

    const step2 = await onTurnStep(
      baseStepCtx({
        stepIndex: 2,
        history: [
          {
            op: 'tool_call',
            server: 'lody',
            name: 'lody_bot_send_message',
            arguments: { markdown: 'Working on it...' },
            isError: false,
            text: '{"ok":true,"messageId":"msg-real-77"}',
            parsedJson: { ok: true, messageId: 'msg-real-77' },
            result: {},
          },
          {
            op: 'tool_call',
            server: 'lody',
            name: 'lody_bot_inbox',
            arguments: { action: 'update', itemId: 'card-snoozed' },
            isError: true,
            text: 'Cannot modify human-snoozed card',
            parsedJson: null,
            result: { isError: true },
          },
        ],
      })
    );
    assert.equal(step2.op, 'tool_call');
    if (step2.op === 'tool_call') {
      assert.deepEqual(step2.arguments?.replaces, ['msg-real-77']);
      assert.match(String(step2.arguments?.markdown), /Cannot modify human-snoozed card/u);
    }
    assert.equal(simulator.observedErrors.length, 1);
    assert.equal(simulator.observedErrors[0]?.toolName, 'lody_bot_inbox');
  });

  void it('enforces realistic Ask vs Bypass child worker behavior including safe abort on rejection', async () => {
    const simulator = new BotLlmSimulator({
      childWorkerPolicy: {
        requestPermissionWhenNotBypass: true,
        permissionTitle: 'Write audit report',
        writeArtifactOnSuccess: { relativePath: 'audit.txt', content: 'ok\n' },
      },
    });
    const onTurnStep = simulator.toServerOptions().onTurnStep!;

    // Under bypass-permissions: writes artifact directly without requesting permission.
    const bypassStep0 = await onTurnStep(
      baseStepCtx({
        sessionId: 'child-bypass',
        currentModeId: 'bypass-permissions',
        mcpTools: { lody: ['lody_session_history'] },
      })
    );
    assert.equal(bypassStep0.op, 'write_file');

    // Under ask mode: requests permission first.
    const askStep0 = await onTurnStep(
      baseStepCtx({
        sessionId: 'child-ask',
        currentModeId: 'ask',
        mcpTools: { lody: ['lody_session_history'] },
      })
    );
    assert.equal(askStep0.op, 'permission');

    // If user rejects permission, aborts without writing the file.
    const askRejectedStep1 = await onTurnStep(
      baseStepCtx({
        sessionId: 'child-ask',
        currentModeId: 'ask',
        stepIndex: 1,
        mcpTools: { lody: ['lody_session_history'] },
        history: [
          { op: 'permission', title: 'Write audit report', outcome: 'reject-once', allowed: false },
        ],
      })
    );
    assert.equal(askRejectedStep1.op, 'text');
    if (askRejectedStep1.op === 'text') {
      assert.match(askRejectedStep1.text ?? '', /aborted/u);
    }

    // If user approves permission, proceeds to write artifact.
    const askApprovedStep1 = await onTurnStep(
      baseStepCtx({
        sessionId: 'child-ask-2',
        currentModeId: 'ask',
        stepIndex: 1,
        mcpTools: { lody: ['lody_session_history'] },
        history: [
          { op: 'permission', title: 'Write audit report', outcome: 'allow-once', allowed: true },
        ],
      })
    );
    assert.equal(askApprovedStep1.op, 'write_file');
  });
});
