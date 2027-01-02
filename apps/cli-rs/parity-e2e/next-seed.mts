// Synthetic local-workspace seed generator for T1 (LODY_NEXT=1).
// Usage:
//   LODY_PARITY_RUST_BIN=/path/to/lody \
//   LODY_SCRIPTED_ACP_BIN=/path/to/lody-scripted-acp \
//   node --experimental-strip-types apps/cli-rs/parity-e2e/next-seed.mts <empty-data-dir> [--empty|--blank|--large|--many-sessions|--prefs|--find|--legacy-loro]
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
import os from 'node:os';
import path from 'node:path';
import {
  type DaemonHandle,
  Flock,
  LoroDoc,
  LoroList,
  LoroMap,
  LoroText,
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
const LEGACY_LORO_SESSION_ID = 'next-legacy-loro';
const COMPANION_ROOST_SESSION_ID = 'next-roost-companion';
const IS_MANY_SESSIONS = process.argv[3] === '--many-sessions';
const LARGE_MESSAGE_COUNT = process.argv[3] === '--large' ? 10_000 : IS_MANY_SESSIONS ? 24 : 1_000;
const EXTRA_SESSION_COUNT = IS_MANY_SESSIONS ? 10_000 : 60;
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
      'Usage: node --experimental-strip-types apps/cli-rs/parity-e2e/next-seed.mts <empty-data-dir> [--empty|--blank|--large|--many-sessions|--prefs|--find|--legacy-loro]'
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

    if (mode === '--legacy-loro') {
      const dp = await scoped.connectDataPlane();
      const peer = 'next-seed-legacy-loro';
      const loroRoom = { scope: 'doc' as const, docId: `session-${LEGACY_LORO_SESSION_ID}` };
      const loroUserAt = BASE_TIME_MS + 10_000;
      const loroAssistantAt = BASE_TIME_MS + 20_000;
      const companionAt = BASE_TIME_MS + 5_000;
      try {
        await dp.join(scoped.workspaceId, peer, loroRoom);
        const doc = new LoroDoc();
        const sessionMap = doc.getMap('session');
        sessionMap.set('id', LEGACY_LORO_SESSION_ID);
        const historyList = doc.getList('history');

        const userTurn = historyList.pushContainer(new LoroMap());
        userTurn.set('id', 'loro-msg-0000');
        userTurn.set('role', 'user');
        userTurn.set('userId', scoped.userId);
        userTurn.set('timestamp', isoAt(loroUserAt));
        userTurn.set('status', 'handled');
        userTurn.set('finished', true);
        const userItems = userTurn.setContainer('items', new LoroList());
        const userTextItem = userItems.pushContainer(new LoroMap());
        userTextItem.set('type', 'text');
        const userText = userTextItem.setContainer('text', new LoroText());
        userText.insert(0, 'legacy-loro-seed-prompt');
        const userInputCfg = userTurn.setContainer('inputConfig', new LoroMap());
        userInputCfg.set('prompt', 'legacy-loro-seed-prompt');
        userInputCfg.set('cliType', 'custom');
        userInputCfg.set('agentType', 'scripted-conformance');

        const assistantTurn = historyList.pushContainer(new LoroMap());
        assistantTurn.set('id', 'loro-msg-0001');
        assistantTurn.set('role', 'assistant');
        assistantTurn.set('userTurnId', 'loro-msg-0000');
        assistantTurn.set('timestamp', isoAt(loroAssistantAt));
        assistantTurn.set('finished', true);
        const assistantItems = assistantTurn.setContainer('items', new LoroList());
        const assistantTextItem = assistantItems.pushContainer(new LoroMap());
        assistantTextItem.set('type', 'text');
        const assistantText = assistantTextItem.setContainer('text', new LoroText());
        assistantText.insert(0, 'legacy-loro-seed-reply');

        doc.commit();
        dp.sendUpdate(scoped.workspaceId, peer, loroRoom, {
          kind: 'doc-update',
          dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
        });

        await waitUntil(async () => {
          const reader = await scoped.connectDataPlane();
          try {
            const joined = await reader.join(
              scoped.workspaceId,
              `next-seed-loro-reader-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
              loroRoom
            );
            if (!joined.payload?.dataBase64) return false;
            const checkDoc = new LoroDoc();
            checkDoc.import(Buffer.from(joined.payload.dataBase64, 'base64'));
            const rows = (
              checkDoc.toJSON() as { history?: Array<{ items?: Array<{ text?: string }> }> }
            ).history;
            return (
              Array.isArray(rows) &&
              rows.length === 2 &&
              rows[0]?.items?.[0]?.text === 'legacy-loro-seed-prompt' &&
              rows[1]?.items?.[0]?.text === 'legacy-loro-seed-reply'
            );
          } finally {
            reader.close();
          }
        }, 'seeded legacy loro session doc visible on data plane');

        await dp.join(scoped.workspaceId, peer, { scope: 'meta' });
        const meta = new Flock(peer);
        writeSessionMeta(meta, LEGACY_LORO_SESSION_ID, {
          id: LEGACY_LORO_SESSION_ID,
          machineId: scoped.machineId,
          userId: scoped.userId,
          cliType: 'custom',
          agentType: 'scripted-conformance',
          agentConfigId,
          title: 'Legacy Loro history',
          titleSource: 'user',
          isArchived: false,
          createdAt: isoAt(loroUserAt),
          updatedAt: isoAt(loroAssistantAt),
          lastMessageAt: loroAssistantAt,
          lastActivityAt: loroAssistantAt,
          status: { type: 'idle' },
          historyBackend: 'loro',
          latestUserMsgId: 'loro-msg-0000',
          lastHandledUserMsgId: 'loro-msg-0000',
          project: projectMeta,
        });
        writeSessionMeta(meta, COMPANION_ROOST_SESSION_ID, {
          id: COMPANION_ROOST_SESSION_ID,
          machineId: scoped.machineId,
          userId: scoped.userId,
          cliType: 'custom',
          agentType: 'scripted-conformance',
          agentConfigId,
          title: 'Companion Roost',
          titleSource: 'user',
          isArchived: false,
          createdAt: isoAt(companionAt),
          updatedAt: isoAt(companionAt),
          lastMessageAt: companionAt,
          lastActivityAt: companionAt,
          status: { type: 'idle' },
          historyBackend: 'roost',
          latestUserMsgId: 'msg-0000',
          lastHandledUserMsgId: 'msg-0000',
          project: projectMeta,
        });
        dp.sendUpdate(
          scoped.workspaceId,
          peer,
          { scope: 'meta' },
          { kind: 'flock-json', bundle: meta.exportJson() }
        );

        await waitUntil(async () => {
          const reader = await scoped.connectDataPlane();
          try {
            const joined = await reader.join(
              scoped.workspaceId,
              `next-seed-loro-meta-reader-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
              { scope: 'meta' }
            );
            const check = new Flock('next-seed-loro-meta-reader');
            if (joined.payload?.bundle) check.importJson(joined.payload.bundle);
            return (
              check.get(['e', `session-${LEGACY_LORO_SESSION_ID}`]) === true &&
              check.get(['m', `session-${LEGACY_LORO_SESSION_ID}`, 'historyBackend']) === 'loro' &&
              check.get(['e', `session-${COMPANION_ROOST_SESSION_ID}`]) === true &&
              check.get(['m', `session-${COMPANION_ROOST_SESSION_ID}`, 'historyBackend']) ===
                'roost'
            );
          } finally {
            reader.close();
          }
        }, 'seeded legacy loro and companion roost metadata visible in meta flock');
      } finally {
        dp.close();
      }

      await copyHistoryBatch(scoped, COMPANION_ROOST_SESSION_ID, [
        buildTextEntry(
          'msg-0000',
          'user',
          'companion-roost-seed-prompt',
          isoAt(companionAt),
          scoped.userId
        ),
      ]);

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
            legacyLoroSessionId: LEGACY_LORO_SESSION_ID,
            companionRoostSessionId: COMPANION_ROOST_SESSION_ID,
          },
          null,
          2
        )
      );
      return;
    }
    const dp = await scoped.connectDataPlane();
    const metaPeer = 'next-seed-meta';

    // The automatic read receipt must never acknowledge a watermark past the Roost tail.
    const largeMessageAt = (index: number) =>
      BASE_TIME_MS + EXTRA_SESSION_COUNT * 60_000 + index * 1_000;
    const largeLastMessageAt = largeMessageAt(LARGE_MESSAGE_COUNT - 1);
    const extraSessionIds: string[] = [];
    const META_BATCH_SIZE = 500;
    const observer = IS_MANY_SESSIONS ? await scoped.connectDataPlane() : null;
    try {
      await dp.join(scoped.workspaceId, metaPeer, { scope: 'meta' });
      if (observer) {
        await observer.join(scoped.workspaceId, 'next-seed-meta-observer', { scope: 'meta' });
      }

      const hasSentinelInBundle = (bundle: unknown, sentinelDocId: string): boolean => {
        if (!bundle || typeof bundle !== 'object') return false;
        return JSON.stringify(bundle).includes(sentinelDocId);
      };

      const findStorageFiles = (root: string): string[] => {
        const out: string[] = [];
        const walk = (dir: string) => {
          let entries: fs.Dirent[];
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (/\.sqlite3(-wal)?$/.test(entry.name)) out.push(full);
          }
        };
        walk(root);
        return out;
      };

      const snapshotStorage = (files: string[]): string =>
        files
          .map((f) => {
            try {
              const st = fs.statSync(f);
              return `${f}:${st.size}:${st.mtimeMs}`;
            } catch {
              return `${f}:missing`;
            }
          })
          .join('|');

      const storageFiles = IS_MANY_SESSIONS
        ? findStorageFiles(dataDir).flatMap((f) => (f.endsWith('-wal') ? [f] : [f, `${f}-wal`]))
        : [];
      const batchTimings: Array<{
        batch: number;
        sentinel: string;
        bytes: number;
        sendMs: number;
        persistMs: number | null;
        broadcastMs: number;
        metaUpdatesSeen: number;
        load1m: number;
      }> = [];

      const flushMetaBatch = async (
        batchFlock: Flock,
        batchIndex: number,
        sentinelSessionId: string
      ) => {
        const sentinelDocId = `session-${sentinelSessionId}`;
        const dpErrorsBefore = dp.messages.filter((m) => m.type === 'error').length;
        const obsErrorsBefore = observer
          ? observer.messages.filter((m) => m.type === 'error').length
          : 0;
        const beforeCount = observer ? observer.messages.length : 0;
        const bundle = batchFlock.exportJson();
        const bytes = JSON.stringify(bundle).length;
        const storageBefore = snapshotStorage(storageFiles);
        const sendEpochMs = Date.now();
        let persistEpochMs: number | null = null;
        dp.sendUpdate(
          scoped.workspaceId,
          metaPeer,
          { scope: 'meta' },
          { kind: 'flock-json', bundle }
        );
        if (observer) {
          let metaUpdatesSeen = 0;
          try {
            await waitUntil(
              () => {
                if (persistEpochMs === null && snapshotStorage(storageFiles) !== storageBefore) {
                  persistEpochMs = Date.now();
                }
                const newDpErrors = dp.messages
                  .filter((m) => m.type === 'error')
                  .slice(dpErrorsBefore);
                if (newDpErrors.length > 0) {
                  throw new Error(
                    `meta batch ${batchIndex} (${sentinelDocId}) rejected by data plane: ${JSON.stringify(newDpErrors)}`
                  );
                }
                const newObsErrors = observer.messages
                  .filter((m) => m.type === 'error')
                  .slice(obsErrorsBefore);
                if (newObsErrors.length > 0) {
                  throw new Error(
                    `meta batch ${batchIndex} (${sentinelDocId}) observer error: ${JSON.stringify(newObsErrors)}`
                  );
                }
                const newMetaUpdates = observer.messages
                  .slice(beforeCount)
                  .filter((m) => m.type === 'update' && m.room?.scope === 'meta');
                metaUpdatesSeen = newMetaUpdates.length;
                return newMetaUpdates.some(
                  (m) =>
                    m.payload?.kind === 'flock-json' &&
                    hasSentinelInBundle(m.payload.bundle, sentinelDocId)
                );
              },
              `meta batch ${batchIndex} sentinel ${sentinelDocId} persisted and broadcast`,
              30_000,
              10
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const persistMs = persistEpochMs !== null ? persistEpochMs - sendEpochMs : null;
            throw new Error(
              `${msg} (metaUpdatesSeen=${metaUpdatesSeen}, persistMs=${persistMs}, elapsedMs=${Date.now() - sendEpochMs})`
            );
          }
          const broadcastEpochMs = Date.now();
          const entry = {
            batch: batchIndex,
            sentinel: sentinelDocId,
            bytes,
            sendMs: sendEpochMs,
            persistMs: persistEpochMs !== null ? persistEpochMs - sendEpochMs : null,
            broadcastMs: broadcastEpochMs - sendEpochMs,
            metaUpdatesSeen,
            load1m: Number(os.loadavg()[0].toFixed(2)),
          };
          batchTimings.push(entry);
          if (process.env.LODY_SEED_TIMING_LOG === '1') {
            process.stderr.write(`[next-seed-batch] ${JSON.stringify(entry)}\n`);
          }
          observer.messages.length = 0;
        }
      };

      // Seed additional sessions (last one archived) for search, archive, pagination, sort, and group.
      const otherProjectMeta = {
        kind: 'local' as const,
        localProjectId: 'proj-other',
        name: 'beta-repo',
        rootPath: path.join(repoParent, 'beta-repo'),
      };
      const labelPadWidth = EXTRA_SESSION_COUNT >= 1000 ? 4 : 2;
      const errIdxA = EXTRA_SESSION_COUNT - 5;
      const errIdxB = EXTRA_SESSION_COUNT - 4;
      const otherIdxA = EXTRA_SESSION_COUNT - 7;
      const otherIdxB = EXTRA_SESSION_COUNT - 6;
      const swapUpdatedIdx = EXTRA_SESSION_COUNT - 3;
      const swapAnchorIdx = EXTRA_SESSION_COUNT - 2;
      let batch = new Flock(metaPeer);
      let batchCount = 0;
      let batchIndex = 0;
      for (let i = 0; i < EXTRA_SESSION_COUNT; i += 1) {
        const label = String(i).padStart(labelPadWidth, '0');
        const sessionId = `next-session-${label}`;
        const archived = i === EXTRA_SESSION_COUNT - 1;
        const isError = i === errIdxA || i === errIdxB;
        const otherProject = i === otherIdxA || i === otherIdxB;
        const createdAt = isoAt(BASE_TIME_MS + i * 60_000);
        // Make swapUpdatedIdx updated after swapAnchorIdx (still before large) so created vs updated sorts differ.
        const updatedAt = isoAt(
          i === swapUpdatedIdx
            ? BASE_TIME_MS + swapAnchorIdx * 60_000 + 45_000
            : BASE_TIME_MS + i * 60_000 + 30_000
        );
        extraSessionIds.push(sessionId);
        writeSessionMeta(batch, sessionId, {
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
        batchCount += 1;
        if (IS_MANY_SESSIONS && batchCount >= META_BATCH_SIZE) {
          await flushMetaBatch(batch, batchIndex, sessionId);
          batchIndex += 1;
          batch = new Flock(`${metaPeer}-${batchIndex}`);
          batchCount = 0;
        }
      }

      // Seed the primary resumable Roost session with newest timestamps.
      const lastUserId = `msg-${String(LARGE_MESSAGE_COUNT - 2).padStart(4, '0')}`;
      writeSessionMeta(batch, LARGE_SESSION_ID, {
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

      await flushMetaBatch(batch, batchIndex, LARGE_SESSION_ID);

      if (!IS_MANY_SESSIONS) {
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
              check.get(['m', `session-${LARGE_SESSION_ID}`, 'lastMessageAt']) ===
                largeLastMessageAt &&
              check.get(['m', `session-${extraSessionIds.at(-1)}`, 'isArchived']) === true
            );
          } finally {
            reader.close();
          }
        }, 'seeded session metadata visible in meta flock');
      }
    } finally {
      observer?.close();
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

    // Seed one minimal Roost entry for each extra session (or top/bottom window in --many-sessions mode).
    const labelPadWidth = EXTRA_SESSION_COUNT >= 1000 ? 4 : 2;
    for (let i = 0; i < extraSessionIds.length; i += 1) {
      if (IS_MANY_SESSIONS && i >= 2 && i < extraSessionIds.length - 12) {
        continue;
      }
      const sid = extraSessionIds[i]!;
      const label = String(i).padStart(labelPadWidth, '0');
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
      if (sid === 'next-session-57') {
        const tsUser = isoAt(BASE_TIME_MS + i * 60_000 + 10_000);
        const tsAsst = isoAt(BASE_TIME_MS + i * 60_000 + 20_000);
        await copyHistoryBatch(scoped, sid, [
          {
            ...buildTextEntry(
              'msg-0000',
              'user',
              'Run full UI parity audit',
              tsUser,
              scoped.userId
            ),
            author: {
              v: 1,
              kind: 'external',
              source: 'github',
              label: 'ParityBot',
            },
          },
          {
            id: 'msg-0001',
            role: 'assistant',
            userTurnId: 'msg-0000',
            timestamp: tsAsst,
            finished: true,
            status: 'handled',
            modelInfo: { modelId: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
            tokenUsage: {
              inputTokens: 1200,
              outputTokens: 350,
              cacheReadInputTokens: 900,
              cacheCreationInputTokens: 180,
              reasoningOutputTokens: 140,
            },
            fileDiff: [{ filePath: 'src/parity.rs', add: 5, del: 1, status: 'modified' }],
            items: [
              {
                type: 'tool_call',
                toolCallId: 'tc-parity-exec',
                title: 'Run parity check',
                kind: 'execute',
                status: 'completed',
                toolName: 'Bash',
                rawInput: { command: 'cargo test --parity' },
                rawOutput: { exitCode: 0, stdout: 'PARITY_STDOUT_OK' },
                locations: [{ path: 'src/parity.rs', line: 7 }],
                content: [
                  { type: 'terminal_command', command: 'cargo', args: ['test', '--parity'] },
                  {
                    type: 'terminal_output',
                    output: 'PARITY_STDOUT_OK',
                    exitStatus: { exitCode: 0 },
                  },
                ],
                permissionRequest: {
                  requestId: 'req-parity-resolved',
                  options: [
                    { optionId: 'allow_once', name: 'Allow Parity Once', kind: 'allow_once' },
                  ],
                  outcome: { outcome: 'selected', optionId: 'allow_once' },
                },
              },
              {
                type: 'subagent_task',
                taskId: 'task-parity-1',
                status: 'completed',
                description: 'Audit parity diff',
                summary: 'Parity subagent clean',
                run: {
                  sessionId: 's-sub-parity',
                  snapshot: { status: 'completed' },
                  items: [{ type: 'text', text: 'Subagent check passed' }],
                },
              },
              {
                type: 'text',
                text: 'Parity reply text',
                messagePhase: 'final_answer',
              },
            ],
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
