import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sourceTools } from './source-tools.mjs';

const root = path.resolve(process.argv[2]);
const variant = process.argv[4] ?? 'current';
const { build, require } = await sourceTools(root, path.resolve(process.argv[3]));
const Database = require('better-sqlite3');
const { Effect } = await import(pathToFileURL(require.resolve('effect')).href);
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-turn-settlement-'));
const outfile = path.join(scratch, 'subject.mjs');
let source = await fs.readFile(
  path.join(root, 'apps/cli/src/session/session-execution-service.ts'),
  'utf8'
);

// Keep the execution service's complete method bodies. Only the provider,
// notification, history and rewrite-lease ports are synthetic in this replay.
function span(start, end, sourceText = source) {
  assert.equal(sourceText.split(start).length, 2, 'Unique method start: ' + start);
  const from = sourceText.indexOf(start);
  const to = sourceText.indexOf(end, from + start.length);
  assert.ok(to > from, 'Method moved: ' + start);
  return sourceText.slice(from, to);
}
function mutate(text, before, after) {
  assert.equal(text.split(before).length, 2, 'Mutation target moved: ' + before);
  return text.replace(before, after);
}
if (variant === 'ignore-retained')
  source = mutate(
    source,
    "return typeof result === 'object' ? result.retained : status;",
    'return status;'
  );
let methods = [
  span('  private stopInputs(', '  async acceptInboxHumanInput('),
  span('  getInboxInputCancellationReason(', '  isInboxInputCanceled('),
  span('  private tryPromise<T>(', '  private ignoreWithWarning('),
  span(
    '  private readonly terminalTurnStatusWithoutEntry =',
    '  /** Terminal status recorded for a turn'
  ),
  span('  clearTerminalUserTurnStatusWithoutEntry(', '  /**'),
  span('  private liveTurnId(', '  /**'),
  span('  private async settleDispatch(', '  /**'),
  span('  async cancelSession(', '  async getMachineStatus('),
].join('\n');
if (variant === 'index-stop') {
  methods = mutate(
    methods,
    'const stoppedRuntime = handle.data;',
    'const stoppedRuntime = handle.data; await (await createSessionBackend(stoppedRuntime.sessionDoc)).readDispatchHistory([]);'
  );
}
if (variant === 'index-repair') {
  methods = mutate(
    methods,
    'let projectionPending = false;',
    'let projectionPending = false; await (await createSessionBackend(doc)).readDispatchHistory([]);'
  );
}
if (variant === 'recheck-reply')
  methods = mutate(methods, 'owner ? undefined : targetTurnId', 'targetTurnId');
if (variant === 'ack-absent-reply')
  methods = mutate(methods, "if (typeof result === 'object' && !result.replyPresent) continue;", '');
if (variant === 'ack-failure')
  methods = mutate(
    methods,
    'this.recordTerminalUserTurnStatusWithoutEntry(sessionId, decision.inputId, decision.status);',
    'inbox.acknowledgeTurn(decision);'
  );
if (variant === 'drop-busy') {
  methods = mutate(methods, "if (!release) return 'retry';", "if (!release) return 'unchanged';");
}
await build({
  stdin: {
    resolveDir: root,
    loader: 'ts',
    contents: [
      "import { createHash, randomUUID } from 'node:crypto';",
      "import { Effect } from 'effect';",
      "import { InFlightDedupe } from './packages/shared/src/in-flight-dedupe';",
      "import { getServerNow } from './packages/shared/src/time-sync';",
      "import { SessionStatusFactory } from './packages/shared/src/session-status-machine';",
      "import { formatErrorMessage } from './apps/cli/src/utils/format-error';",
      "import { dispatchAuthority, pendingDispatchPatch, terminalDispatchPatch } from './apps/cli/src/session/turn-settlement';",
      "export { planInputSettlement } from './apps/cli/src/session/turn-settlement';",
      "import { machineTurnInterruptionReason } from './apps/cli/src/session/machine-turn-admission';",
      "import { cancelTurnWorkflow } from './apps/cli/src/session/turn-control';",
      "export { makeTurnRegistry } from './apps/cli/src/session/turn-control';",
      "export { InboxSqlite } from './apps/cli/src/orchestration/inbox/sqlite';",
      "export { operationInboxLegacy } from './apps/cli/src/orchestration/inbox/legacy';",
      'const createSessionBackend = async doc => doc.backend;',
      span(
        'export const getSteerOperationId =',
        'export const queuedInputId =',
        await fs.readFile(path.join(root, 'apps/cli/src/session/session-backend.ts'), 'utf8')
      ),
      span('export function buildChatFailureNotice(', 'const describeReleaseFailure ='),
      'export class SessionExecutionService {',
      methods,
      '}',
    ].join('\n'),
  },
  outfile,
  plugins: [
    {
      name: 'turn-source',
      setup(builder) {
        builder.onResolve({ filter: /^@\/session\/turn-budgets$/ }, () => ({
          path: path.join(root, 'apps/cli/src/session/turn-budgets.ts'),
        }));
        if (variant === 'lose-interrupt') {
          builder.onLoad({ filter: /\/turn-control\.ts$/ }, async ({ path }) => ({
            contents: mutate(
              await fs.readFile(path, 'utf8'),
              'return yield* signal(initialHandle, undefined);',
              'return yield* signal(initialHandle, turnId);'
            ),
            loader: 'ts',
          }));
        }
        if (variant === 'overwrite-terminal' || variant === 'clear-successor') {
          builder.onLoad({ filter: /\/turn-settlement\.ts$/ }, async ({ path }) => {
            const rules = await fs.readFile(path, 'utf8');
            return {
              contents:
                variant === 'overwrite-terminal'
                  ? mutate(rules, 'if (isTerminalInputStatus(input.status))', 'if (false)')
                  : mutate(
                      rules,
                      'if (hasOtherDispatchClaim(current, inputId)) return;',
                      'if (hasOtherDispatchClaim(current, inputId)) return { processingUserMsgId: undefined };'
                    ),
              loader: 'ts',
            };
          });
        }
        const changes = {
          'replace-outcome': ['status=COALESCE(status,@status)', 'status=@status'],
          'no-binding': ['if (binding) this.bindTurn(next.workspaceId, owner, binding, true);', ''],
          'no-edge': ['continued_by=?', 'continued_by=CASE WHEN ? IS NULL THEN NULL END'],
          'lose-tail': ['submitted=1 AND input_id=@inputId', 'submitted=0 AND input_id=@inputId'],
        }[variant];
        if (changes) {
          builder.onLoad({ filter: /\/inbox\/sqlite\.ts$/ }, async ({ path }) => ({
            contents: mutate(await fs.readFile(path, 'utf8'), ...changes),
            loader: 'ts',
          }));
        }
      },
    },
  ],
});

const {
  InboxSqlite,
  operationInboxLegacy,
  makeTurnRegistry,
  SessionExecutionService,
  planInputSettlement,
} = await import(pathToFileURL(outfile).href);
const input = {
  workspaceId: 'w',
  sessionId: 's',
  userId: 'u',
  inputId: 'A',
  kind: 'human',
  config: {},
};
const now = '2026-11-09T00:00:00.000Z';
const logger = {
  debug() {},
  info() {},
  warn() {},
  error(message) {
    assert.fail(message);
  },
};
let cases = 0;
let handoffs = 0;
async function replay(status, order, newer, prior) {
  const filename = path.join(scratch, String(cases + handoffs) + '.sqlite');
  let db, sql, inbox;
  const reports = [];
  function open(owner) {
    db = new Database(filename);
    InboxSqlite.migrate(db);
    sql = new InboxSqlite(db, () => now);
    sql.activate('w', owner);
    inbox = operationInboxLegacy({
      workspaceId: 'w',
      owner,
      sql,
      ownsConnection: false,
      ready: () => true,
      admit: () => true,
      launch: async () => assert.fail('Settled work must not replay'),
      report: (cause) => reports.push(cause),
    });
  }
  open('one');
  try {
    db.exec(
      "CREATE TABLE orchestration_meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO orchestration_meta VALUES('inbox_sequence','0');"
    );
    const projectionRead = Promise.withResolvers();
    const blocked = new Promise(() => {});
    const independent = (work) =>
      Promise.race([
        work,
        projectionRead.promise.then(() =>
          assert.fail('ProjectionIndependent: control waited for dispatch')
        ),
      ]);
    const user = { id: 'A', role: 'user', status: prior ?? 'processing' };
    const settleInput = async (decision) => {
      const { action, result } = planInputSettlement(user, decision);
      if (action) user.status = action.status;
      return result;
    };
    const notices = new Set();
    const meta = { processingUserMsgId: newer ? 'B' : 'A', status: { type: 'running' } };
    let leaseBusy = true;
    let fault = true;
    let replyPresent = false;
    const doc = {
      stopInputIds: () => ['draft'],
      getMetaState: async () => ({ ...meta }),
      backend: {
        readDispatchHistory() {
          projectionRead.resolve();
          return blocked;
        },
        turnSettlement: {
          generation: 'g',
          boundary: { generation: 'g', cursor: '12' },
          settleInput,
          async repair(decision) {
            assert.equal(decision.assistantId, 'reply-A');
            assert.equal(decision.inputId, 'A');
            if (fault) {
              fault = false;
              throw new Error('Injected write failure');
            }
            return { input: await settleInput(decision), replyPresent };
          },
          async ensureFailureNotice(_generation, notice) {
            notices.add(notice.id);
          },
        },
      },
    };
    const registry = await Effect.runPromise(makeTurnRegistry());
    const service = new SessionExecutionService();
    Object.assign(service, {
      operationInbox: inbox,
      turnControl: registry,
      releasedTurnBySession: new Map(),
      pendingGoalTurnBySession: new Map(),
      deps: { workspaceId: 'w', logger },
      tryAcquireSessionRewriteConflictLease: () => (leaseBusy ? null : () => {}),
      getSessionMeta: doc.getMetaState,
      upsertSessionMeta: async (_, patch) => Object.assign(meta, patch),
      withdrawNativeWorkCompletion() {},
      mirrorQueuePause: async () => {},
      ownBookkeeping() {},
      requestAgentCancelInBackground() {},
      drainCancelledPrompt: async () => {},
    });
    assert.equal(await inbox.accept(input), true);
    const owner = await inbox.openExecution(input, 'exec-A');
    const runtime = {
      sessionDoc: doc,
      sessionId: 's',
      turnId: 'reply-A',
      userTurnId: 'A',
      inboxOwner: owner,
      invocation: { requesterUserId: 'u' },
      session: { agentClient: { isCreated: () => true }, acpSessionId: 'run' },
    };
    const handle = await Effect.runPromise(registry.tryRegister('s', 'reply-A', () => runtime));
    await service.bindTurnHistory(runtime);
    await owner.submit(async () => {
      inbox.bindTurn(runtime.settlement.binding, true);
      runtime.promptStarted = true;
    });
    await Effect.runPromise(handle.setPhase('prompting'));
    const stop = async () => {
      const request = { sessionId: 's', turnId: 'reply-A', cancelId: 'exact', pauseInbox: true };
      assert.equal((await independent(service.cancelSession(request))).success, true);
      assert.equal(handle.stopSignal.aborted, true, 'StopSignal: active reply was not signaled');
      assert.equal(inbox.inputCanceled('w', 's', 'draft'), true);
      assert.equal(inbox.stopBoundary('s').cancelId, 'exact');
    };
    if (['handoff', 'interrupt', 'crash'].includes(order)) {
      // A and B are different from the stable execution id. An acknowledged
      // transfer changes the input under admission before output can drain.
      for (const id of ['B', 'C']) {
        const binding = { ...runtime.settlement.binding, inputId: id, assistantId: 'reply-' + id };
        await owner.adopt({ ...input, inputId: id }, () => {}, binding);
        assert.equal(
          sql.pauseTarget('w', 's', binding.assistantId)?.executionId,
          owner.id,
          'DurableTransfer: adopted reply has no binding'
        );
        const publish = async () => {
          await Effect.runPromise(handle.advanceTurn(binding.assistantId));
          runtime.turnId = binding.assistantId;
          runtime.userTurnId = id;
          runtime.settlement = { binding, port: doc.backend.turnSettlement };
        };
        if (id === 'B' || newer) await publish();
        else if (order === 'interrupt') {
          const cancel = inbox.cancelExecution;
          inbox.cancelExecution = async (...args) => {
            const result = await cancel(...args);
            await publish();
            return result;
          };
        }
      }
      if (order === 'crash') {
        // Reopen without cancel, finish, release or any provider callback.
        const previous = inbox;
        const first = db;
        open('replacement');
        try {
          const edge = inbox.pendingTurns('s').at(-1);
          assert.equal(edge.continuedBy, 'C', 'DurableTransfer: missing tail edge');
          const target = { ...edge, inputId: edge.continuedBy };
          assert.equal(previous.interruptTurn(target), undefined, 'Old owner retired the tail');
          assert.equal(inbox.interruptTurn({ ...target, generation: 'other' }), undefined);
          // Only the schedule that published C can inherit A's activation.
          const tail = inbox.interruptTurn(target, newer ? 'A' : null);
          assert.equal(tail?.status, 'canceled', 'InterruptedHandoff: unresolved submitted tail');
          assert.equal(tail.inputId, 'C');
          assert.equal(inbox.inputCanceled('w', 's', 'C'), false, 'Invented a user Stop');
          assert.equal(inbox.interruptTurn(target), undefined);
          assert.equal(sql.begin({ ...input, inputId: 'C' }, 'again', 'replacement'), false);
          await inbox.close();
          db.close();
          open('second-restart');
          const restored = inbox.pendingTurns('s').at(-1);
          assert.deepEqual(restored, tail, 'Second restart lost the interruption receipt');
          assert.equal(restored.resumeAfter, newer ? 'A' : undefined);
          inbox.acknowledgeTurn({ ...restored, resumeAfter: 'unrelated' });
          assert.deepEqual(inbox.pendingTurns('s').map(d => d.status), ['handled', 'handled', 'canceled']);
        } finally {
          await previous.close();
          first.close();
        }
        handoffs++;
        return;
      }
      const request = {
        sessionId: 's',
        turnId: runtime.turnId,
        cancelId: 'during',
        pauseInbox: order !== 'interrupt',
      };
      const result = await independent(service.cancelSession(request));
      assert.equal(result.success, true, 'VisibleStop: exposed reply rejected');
      assert.equal(handle.stopSignal.aborted, true, 'VisibleStop: no signal after ' + order);
      const decisions = () =>
        inbox.pendingTurns('s').map((d) => [d.inputId, d.status, d.continuedBy]);
      assert.deepEqual(
        decisions(),
        [
          ['A', 'handled', 'B'],
          ['B', 'handled', 'C'],
          ['C', 'canceled', undefined],
        ],
        'DurableTransfer: incomplete binding or verdict'
      );
      await owner.finish('user_stop');
      await Effect.runPromise(handle.release());
      const before = decisions();
      await inbox.close();
      db.close();
      open('recovery');
      assert.deepEqual(decisions(), before, 'DurableTransfer: lost committed handoff');
      assert.equal(sql.begin({ ...input, inputId: 'C' }, 'again', 'recovery'), false);
      handoffs++;
      return;
    }
    if (order === 'before') await stop();
    const expected = order === 'before' ? 'canceled' : status;
    const decision = service.decideTurnHistory(runtime, status);
    if (order === 'after') await stop();
    assert.equal(decision.status, expected, 'FirstOutcomeWins: callback replaced Stop');
    assert.deepEqual(
      inbox.pendingTurns('s'),
      [decision],
      'FirstOutcomeWins: Stop replaced callback'
    );
    const effective = prior && prior !== 'processing' ? prior : expected;
    const assertSettlement = () => {
      assert.equal(user.status, effective, 'PreserveTerminal: primary verdict replaced');
      assert.equal(
        meta.processingUserMsgId,
        newer ? 'B' : undefined,
        'PreserveSuccessor: settled an unrelated input'
      );
      assert.equal(meta.lastHandledUserMsgId, newer ? undefined : 'A');
      assert.equal(
        meta.lastFailedUserMsgId,
        !newer && effective === 'failed' ? 'A' : undefined,
        'PointerFollowsPrimary: verdict disagrees with retained primary'
      );
    };
    // Without a live write the original recovery-only schedules still have
    // to produce the terminal primary and retire the matching running claim.
    if (prior) {
      meta.status = { type: newer ? 'running' : 'idle' };
      await independent(service.settleDispatch('s', doc, 'A', status));
      assertSettlement();
    }
    await owner.finish(
      expected === 'handled' ? 'normal' : expected === 'canceled' ? 'user_stop' : 'failed'
    );
    await Effect.runPromise(handle.release());
    assert.equal(sql.activeExecution('w', 's'), undefined);
    assert.equal(
      await independent(service.repairTurnHistory('s', doc)),
      'retry',
      'RetryBusyLease: a contended repair lost its wake'
    );
    assert.deepEqual(inbox.pendingTurns('s'), [decision]);
    leaseBusy = false;
    await independent(
      assert.rejects(service.repairTurnHistory('s', doc), /Injected write failure/)
    );
    assert.deepEqual(
      inbox.pendingTurns('s'),
      [decision],
      'EvidenceRetained: failed repair lost decision'
    );
    await inbox.close();
    db.close();
    open('two');
    service.operationInbox = inbox;
    assert.deepEqual(
      inbox.pendingTurns('s'),
      [decision],
      'EvidenceRetained: decision lost on reopen'
    );
    await independent(service.repairTurnHistory('s', doc));
    assertSettlement();
    assert.deepEqual(inbox.pendingTurns('s'), [decision], 'MissingReply: receipt dropped before the assistant arrived');
    assert.equal(notices.size, 0);
    replyPresent = true;
    await independent(service.repairTurnHistory('s', doc));
    assertSettlement();
    assert.equal(meta.status.type, newer ? 'running' : 'idle');
    assert.equal(
      notices.size,
      effective === expected && ['failed', 'delivery_unknown'].includes(expected) ? 1 : 0
    );
    assert.deepEqual(inbox.pendingTurns('s'), []);
    assert.equal(sql.begin(input, 'replay', 'two'), false, 'Settled input restarted');
    assert.deepEqual(reports, []);
    cases++;
  } finally {
    await inbox.close();
    if (db.open) db.close();
  }
}

try {
  for (const status of ['handled', 'failed', 'delivery_unknown'])
    for (const order of ['before', 'after', 'absent'])
      for (const newer of [false, true])
        for (const prior of [
          undefined,
          'processing',
          'handled',
          'failed',
          'canceled',
          'delivery_unknown',
        ])
          await replay(status, order, newer, prior);
  for (const published of [false, true]) {
    await replay('canceled', 'handoff', published);
    await replay('canceled', 'crash', published);
  }
  await replay('canceled', 'interrupt', false);
  console.log(
    JSON.stringify({
      handoffs: { result: 'PASS', cases: handoffs },
      turnSettlement: { result: 'PASS', cases },
      limits:
        'Production Stop, input and pointer rules, live and recovery methods, TurnControl and native SQLite. The history, provider, metadata and lease ports are synthetic. No Agent or Roost daemon runs.',
    })
  );
} finally {
  await fs.rm(scratch, { recursive: true, force: true });
}
