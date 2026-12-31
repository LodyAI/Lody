// Synthetic local-workspace seed generator for T1 (LODY_NEXT=1).
// Usage:
//   LODY_PARITY_RUST_BIN=/path/to/lody \
//   LODY_SCRIPTED_ACP_BIN=/path/to/lody-scripted-acp \
//   node --experimental-strip-types apps/cli-rs/parity-e2e/next-seed.mts <empty-data-dir> [--empty|--blank|--large|--prefs|--find]
//
// Starts the real Rust daemon in local-only mode, seeds:
// - one local git project
// - one custom ACP AgentConfig backed by LODY_SCRIPTED_ACP_BIN (supports [SCRIPTED:HOLD:...])
// - one resumable Roost session "next-large" ("Large history") with 1,000 ordered plain-text
//   entries (10,000 with --large) written in a single batched copy_history RPC
// - 60 additional Roost sessions ("Session 00" .. "Session 59", last one archived)
// Then shuts the daemon down cleanly while preserving dataDir, homeDir, repoDir and event log.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  type DaemonHandle,
  Flock,
  createGitFixtureRepo,
  startDaemon,
  waitUntil,
} from './harness.mts';
import { history } from './local-workspace-lib.mts';
import {
  buildTextEntry,
  copyHistoryBatch,
  requireExecutableEnv,
  resolveOwnerUserId,
  saveScriptedAgentConfig,
  writeSessionMeta,
} from './next-seed-helpers.mts';

const LARGE_SESSION_ID = 'next-large';
const LARGE_MESSAGE_COUNT = process.argv[3] === '--large' ? 10_000 : 1_000;
const EXTRA_SESSION_COUNT = 60;
const BASE_TIME_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

function ensureEmptyOrMissingDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    return;
  }
  const stat = fs.statSync(dir);
  if (!stat.isDirectory()) {
    throw new Error(`Target path is not a directory: ${dir}`);
  }
  const entries = fs.readdirSync(dir);
  if (entries.length > 0) {
    throw new Error(`Target data directory must be empty: ${dir}`);
  }
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

// Register a synthetic wait through the existing local control plane. Finish
// the first check before shutdown so either UI window sees the same snapshot.
async function seedAutomationWait(daemon: DaemonHandle): Promise<string> {
  const request = (command: Record<string, unknown>) =>
    daemon.controlPost('/automation-control', {
      workspaceId: daemon.workspaceId,
      machineId: daemon.machineId,
      command,
    });
  const registered = await request({
    type: 'register',
    sessionId: LARGE_SESSION_ID,
    key: 'next-test-wait',
    program: 'async () => false',
    intervalMs: 86_400_000,
    reason: 'Synthetic waiting condition',
  });
  assert.equal(registered.json?.ok, true, JSON.stringify(registered.json));
  const id = registered.json.result.id;
  assert.equal(typeof id, 'string');
  await waitUntil(async () => {
    const shown = await request({ type: 'show', id });
    const wait = shown.json?.result;
    return (
      shown.json?.ok === true &&
      wait?.state === 'waiting' &&
      wait.checks > 0 &&
      wait.consecutiveErrors === 0 &&
      wait.nextCheckAt > wait.updatedAt
    );
  }, 'first automation check settled');
  return id;
}

async function main(): Promise<void> {
  const mode = process.argv[3];
  const isBlank = mode === '--blank';
  // Only the branch/edit fixture contains an intentionally unconfigured
  // builtin Session. Exercise durable local admission without provider access.
  const editSessionId = mode === '--find' ? 'next-session-58' : null;
  const rawDataDir = process.argv[2]?.trim();
  if (!rawDataDir) {
    throw new Error(
      'Usage: node --experimental-strip-types apps/cli-rs/parity-e2e/next-seed.mts <empty-data-dir> [--empty|--blank|--large|--prefs|--find]'
    );
  }
  const rustBin = requireExecutableEnv('LODY_PARITY_RUST_BIN');
  const scriptedBin = isBlank ? null : requireExecutableEnv('LODY_SCRIPTED_ACP_BIN');
  const dataDir = path.resolve(rawDataDir);
  ensureEmptyOrMissingDir(dataDir);

  // Keep auxiliary fixtures outside LODY_DATA_DIR so dataDir remains a clean daemon store.
  const auxDir = path.join(path.dirname(dataDir), `${path.basename(dataDir)}-aux`);
  ensureEmptyOrMissingDir(auxDir);
  const homeDir = path.join(auxDir, 'home');
  const repoParent = path.join(auxDir, 'project');
  const acpEventLog = path.join(auxDir, 'scripted-acp-events.jsonl');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoParent, { recursive: true });
  if (!isBlank) {
    fs.writeFileSync(acpEventLog, '', 'utf8');
  }
  const repoDir = createGitFixtureRepo(repoParent);

  const daemon = await startDaemon({
    target: 'rust',
    platform: 'local',
    tmpRoot: auxDir,
    homeDir,
    dataDir,
    rustBin,
  });

  let cleanStop = false;
  try {
    const userId = await resolveOwnerUserId(daemon);
    const scoped = { ...daemon, userId } as DaemonHandle;

    if (isBlank) {
      await scoped.stop({ preserveTmp: true });
      cleanStop = true;
      console.log(
        JSON.stringify({
          ok: true,
          dataDir,
          auxDir,
          homeDir,
          repoDir,
          workspaceId: scoped.workspaceId,
          machineId: scoped.machineId,
          userId: scoped.userId,
        })
      );
      return;
    }

    const added = await scoped.projectControl({
      type: 'local-project/add',
      machineId: scoped.machineId,
      rootPath: repoDir,
      workspace: scoped.workspaceId,
    });
    assert.equal(added.status, 200, JSON.stringify(added.json));
    assert.equal(added.json?.ok, true, JSON.stringify(added.json));
    const projectId = added.json.result.localProjectId as string;
    const projectMeta = {
      kind: 'local' as const,
      localProjectId: projectId,
      name: path.basename(repoDir),
      rootPath: repoDir,
    };

    const agentConfigId = await saveScriptedAgentConfig(scoped, scriptedBin!, acpEventLog, {
      agentConfigId: 'cfg-next-scripted-acp',
      description: 'Local scripted ACP agent for T1 parity seeding',
      extraArgs: process.env.LODY_SCRIPTED_NEXT_OPTIONS === '1' ? ['--behave', 'next-options'] : [],
      peer: 'next-seed-agent-reader',
    });

    if (mode === '--empty') {
      await scoped.stop({ preserveTmp: true });
      cleanStop = true;
      console.log(JSON.stringify({ workspaceId: scoped.workspaceId, projectId, agentConfigId }));
      return;
    }
    const dp = await scoped.connectDataPlane();
    const metaPeer = 'next-seed-meta';
    const meta = new Flock(metaPeer);
    const setSessionMeta = (sessionId: string, fields: Record<string, unknown>) =>
      writeSessionMeta(meta, sessionId, fields);

    // The automatic read receipt must never acknowledge a watermark past the Roost tail.
    const largeMessageAt = (index: number) =>
      BASE_TIME_MS + EXTRA_SESSION_COUNT * 60_000 + index * 1_000;
    const largeLastMessageAt = largeMessageAt(LARGE_MESSAGE_COUNT - 1);
    const extraSessionIds: string[] = [];
    try {
      await dp.join(scoped.workspaceId, metaPeer, { scope: 'meta' });

      // Seed 60 additional sessions (last one archived) for search, archive, pagination, sort, and group.
      const otherProjectMeta = {
        kind: 'local' as const,
        localProjectId: 'proj-other',
        name: 'beta-repo',
        rootPath: path.join(repoParent, 'beta-repo'),
      };
      for (let i = 0; i < EXTRA_SESSION_COUNT; i += 1) {
        const label = String(i).padStart(2, '0');
        const sessionId = `next-session-${label}`;
        const archived = i === EXTRA_SESSION_COUNT - 1;
        const isError = i === 55 || i === 56;
        const otherProject = i === 53 || i === 54;
        const createdAt = isoAt(BASE_TIME_MS + i * 60_000);
        // Make #57 updated after #58 (still before large) so created vs updated sorts differ.
        const updatedAt = isoAt(
          i === 57 ? BASE_TIME_MS + 58 * 60_000 + 45_000 : BASE_TIME_MS + i * 60_000 + 30_000
        );
        extraSessionIds.push(sessionId);
        setSessionMeta(sessionId, {
          id: sessionId,
          machineId: scoped.machineId,
          userId: scoped.userId,
          cliType: sessionId === editSessionId ? 'builtin' : 'custom',
          agentType: sessionId === editSessionId ? 'claude' : 'scripted-conformance',
          agentConfigId: sessionId === editSessionId ? 'cfg-next-unconfigured' : agentConfigId,
          title: `Session ${label}`,
          titleSource: 'user',
          isArchived: archived,
          createdAt,
          updatedAt,
          lastMessageAt: Date.parse(updatedAt),
          lastActivityAt: Date.parse(updatedAt),
          status: { type: archived ? 'archived' : isError ? 'error' : 'idle' },
          historyBackend: 'roost',
          latestUserMsgId: 'msg-0000',
          lastHandledUserMsgId: 'msg-0000',
          project: otherProject ? otherProjectMeta : projectMeta,
        });
      }

      // Seed the primary resumable Roost session with newest timestamps.
      const lastUserId = `msg-${String(LARGE_MESSAGE_COUNT - 2).padStart(4, '0')}`;
      setSessionMeta(LARGE_SESSION_ID, {
        id: LARGE_SESSION_ID,
        machineId: scoped.machineId,
        userId: scoped.userId,
        cliType: 'custom',
        agentType: 'scripted-conformance',
        agentConfigId,
        title: 'Large history',
        titleSource: 'user',
        isArchived: false,
        createdAt: isoAt(largeMessageAt(0)),
        updatedAt: isoAt(largeLastMessageAt),
        lastMessageAt: largeLastMessageAt,
        lastActivityAt: largeLastMessageAt,
        status: { type: 'idle' },
        historyBackend: 'roost',
        latestUserMsgId: lastUserId,
        lastHandledUserMsgId: lastUserId,
        ...(mode === '--find' ? { unreadMessageAt: null } : {}),
        project: projectMeta,
      });

      dp.sendUpdate(
        scoped.workspaceId,
        metaPeer,
        { scope: 'meta' },
        { kind: 'flock-json', bundle: meta.exportJson() }
      );

      await waitUntil(async () => {
        const reader = await scoped.connectDataPlane();
        try {
          const joined = await reader.join(
            scoped.workspaceId,
            `next-seed-meta-reader-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
            { scope: 'meta' }
          );
          const check = new Flock('next-seed-meta-reader');
          if (joined.payload?.bundle) check.importJson(joined.payload.bundle);
          return (
            check.get(['e', `session-${LARGE_SESSION_ID}`]) === true &&
            check.get(['m', `session-${LARGE_SESSION_ID}`, 'historyBackend']) === 'roost' &&
            check.get(['m', `session-${LARGE_SESSION_ID}`, 'lastMessageAt']) === largeLastMessageAt &&
            check.get(['m', `session-${extraSessionIds.at(-1)}`, 'isArchived']) === true
          );
        } finally {
          reader.close();
        }
      }, 'seeded session metadata visible in meta flock');
    } finally {
      dp.close();
    }

    // Batch-write ordered plain-text entries into "next-large" without invoking the Agent.
    const largeEntries: Array<Record<string, unknown>> = [];
    for (let i = 0; i < LARGE_MESSAGE_COUNT; i += 1) {
      const idx = String(i).padStart(4, '0');
      const role = i % 2 === 0 ? 'user' : 'assistant';
      const userTurnId = role === 'assistant' ? `msg-${String(i - 1).padStart(4, '0')}` : undefined;
      largeEntries.push(
        buildTextEntry(
          `msg-${idx}`,
          role,
          `history-${idx}`,
          isoAt(largeMessageAt(i)),
          scoped.userId,
          userTurnId
        )
      );
    }
    await copyHistoryBatch(scoped, LARGE_SESSION_ID, largeEntries);

    const verifiedLarge = await history(scoped, LARGE_SESSION_ID);
    assert.ok(verifiedLarge && verifiedLarge.length === LARGE_MESSAGE_COUNT);
    assert.equal(verifiedLarge[0]?.items?.[0]?.text, 'history-0000');
    assert.equal(Date.parse(verifiedLarge.at(-1)?.timestamp), largeLastMessageAt);
    assert.equal(
      verifiedLarge.at(-1)?.items?.[0]?.text,
      'history-' + String(LARGE_MESSAGE_COUNT - 1).padStart(4, '0')
    );

    // Seed one minimal Roost entry for each extra session so opening any list item works.
    for (let i = 0; i < extraSessionIds.length; i += 1) {
      const sid = extraSessionIds[i]!;
      const label = String(i).padStart(2, '0');
      if (sid === editSessionId) {
        const dir = path.join(dataDir, 'session-files', sid, 'attachments');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'report.data');
        const content = 'Retained text in the original attachment.';
        fs.writeFileSync(file, content, 'utf8');
        const prose = 'Original rich message';
        const quote = 'Quoted observation';
        const prompt =
          prose +
          '\n\n<message-quote>\nQuoted message (context):\n> ' +
          quote +
          '\n</message-quote>';
        const blocks = [
          {
            type: 'text',
            text: prompt,
            spans: [
              {
                start: prose.length + 2,
                end: prompt.length,
                kind: 'message_quote',
                label: quote,
                target: 'quote-1',
                quoteVersion: 1,
              },
            ],
          },
          {
            type: 'local_attachment',
            machineId: scoped.machineId,
            kind: 'file',
            path: fs.realpathSync(file),
            fileName: 'report.txt',
            mimeType: 'text/plain',
            sizeBytes: Buffer.byteLength(content),
          },
        ];
        await copyHistoryBatch(scoped, sid, [
          {
            ...buildTextEntry(
              'msg-0000',
              'user',
              prompt,
              isoAt(BASE_TIME_MS + i * 60_000 + 10_000),
              scoped.userId
            ),
            inputConfig: { prompt, inputBlocks: blocks },
            items: blocks,
          },
        ]);
        continue;
      }
      await copyHistoryBatch(scoped, sid, [
        buildTextEntry(
          'msg-0000',
          'user',
          i === 2
            ? 'long-preview-' + '墨🙂"'.repeat(6500) + '-long-end'
            : 'Seeded message for Session ' + label,
          isoAt(BASE_TIME_MS + i * 60_000 + 10_000),
          scoped.userId
        ),
      ]);
    }

    const automationWaitId = mode === '--prefs' ? await seedAutomationWait(scoped) : undefined;
    await scoped.stop({ preserveTmp: true });
    cleanStop = true;

    console.log(
      JSON.stringify(
        {
          ok: true,
          dataDir,
          auxDir,
          homeDir,
          repoDir,
          acpEventLog,
          workspaceId: scoped.workspaceId,
          machineId: scoped.machineId,
          userId: scoped.userId,
          projectId,
          agentConfigId,
          largeSessionId: LARGE_SESSION_ID,
          automationWaitId,
          largeMessageCount: LARGE_MESSAGE_COUNT,
          extraSessionCount: EXTRA_SESSION_COUNT,
          archivedSessionId: extraSessionIds.at(-1),
        },
        null,
        2
      )
    );
  } finally {
    if (!cleanStop) {
      await daemon.stop({ preserveTmp: true }).catch(() => {});
    }
  }
}

await main();
