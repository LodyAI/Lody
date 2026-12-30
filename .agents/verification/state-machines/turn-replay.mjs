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
const source = await fs.readFile(
  path.join(root, 'apps/cli/src/session/session-execution-service.ts'),
  'utf8'
);

// Keep the execution service's complete method bodies. Only the provider,
// notification, history and rewrite-lease ports are synthetic in this replay.
function span(start, end) {
  assert.equal(source.split(start).length, 2, 'Unique method start: ' + start);
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, 'Method moved: ' + start);
  return source.slice(from, to);
}
function mutate(text, before, after) {
  assert.equal(text.split(before).length, 2, 'Mutation target moved: ' + before);
  return text.replace(before, after);
}
let methods = [
  span('  private stopInputs(', '  async acceptInboxHumanInput('),
  span('  getInboxInputCancellationReason(', '  isInboxInputCanceled('),
  span('  private tryPromise<T>(', '  private ignoreWithWarning('),
  span(
    '  private readonly terminalTurnStatusWithoutEntry =',
    '  private async setTerminalUserTurnStatus('
  ),
  span('  clearTerminalUserTurnStatusWithoutEntry(', '  /**'),
  span('  private liveTurnId(', '  /**'),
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
    'let noticePending = false;',
    'let noticePending = false; await (await createSessionBackend(doc)).readDispatchHistory([]);'
  );
}
if (variant === 'drop-busy') {
  methods = mutate(methods, "if (!release) return 'retry';", "if (!release) return 'unchanged';");
}
if (variant === 'clear-successor') {
  methods = mutate(methods, 'meta?.processingUserMsgId === decision.inputId &&', '');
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
      "import { cancelTurnWorkflow } from './apps/cli/src/session/turn-control';",
      "export { makeTurnRegistry } from './apps/cli/src/session/turn-control';",
      "export { InboxSqlite } from './apps/cli/src/orchestration/inbox/sqlite';",
      "export { operationInboxLegacy } from './apps/cli/src/orchestration/inbox/legacy';",
      'const createSessionBackend = async doc => doc.backend;',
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
        if (variant === 'replace-outcome') {
          builder.onLoad({ filter: /\/inbox\/sqlite\.ts$/ }, async ({ path }) => ({
            contents: mutate(
              await fs.readFile(path, 'utf8'),
              'status=COALESCE(status,@status)',
              'status=@status'
            ),
            loader: 'ts',
          }));
        }
      },
    },
  ],
});

const { InboxSqlite, operationInboxLegacy, makeTurnRegistry, SessionExecutionService } =
  await import(pathToFileURL(outfile).href);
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
async function replay(status, order, newer) {
  const filename = path.join(scratch, String(cases) + '.sqlite');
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
    let terminal;
    const notices = new Set();
    const meta = { processingUserMsgId: newer ? 'B' : 'A', status: { type: 'running' } };
    let leaseBusy = true;
    let fault = true;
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
          async repair(decision) {
            assert.equal(decision.assistantId, 'reply-A');
            assert.equal(decision.inputId, 'A');
            if (fault) {
              fault = false;
              throw new Error('Injected write failure');
            }
            terminal = decision.status;
            return 'settled';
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
    assert.equal(terminal, expected);
    assert.equal(
      meta.processingUserMsgId,
      newer ? 'B' : undefined,
      'PreserveSuccessor: old repair cleared new claim'
    );
    assert.equal(meta.status.type, newer ? 'running' : 'idle');
    assert.equal(notices.size, ['failed', 'delivery_unknown'].includes(expected) ? 1 : 0);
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
      for (const newer of [false, true]) await replay(status, order, newer);
  console.log(
    JSON.stringify({
      turnSettlement: { result: 'PASS', cases },
      limits:
        'Production Stop, outcome and repair methods, TurnControl and native SQLite. The history, provider, metadata and lease ports are synthetic. No Agent or Roost daemon runs.',
    })
  );
} finally {
  await fs.rm(scratch, { recursive: true, force: true });
}
