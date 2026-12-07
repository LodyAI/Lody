import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getSessionRoomId,
  getTodayDocId,
  type SessionId,
  type SessionMeta,
  type TodayDate,
  type WorkspaceId,
} from '@lody/shared';
import { LoroDocumentManager } from '@/lib/loro/doc';
import { loadEnv } from '@/utils/const';
import type { Logger } from '@/utils/logger';
import { bindTestPresenceApplication } from '../../../tests/presence-application-fixture';
import {
  addToTodayPage,
  collectTodayExportPages,
  listTodayPages,
  moveTodayNodes,
  readTodayPage,
  resolveTodayTargetRef,
  writeTodayExportFile,
  writeTodayExportToDirectory,
  type TodayServiceContext,
} from './today-service';

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  setDebug: () => {},
  child: () => createSilentLogger(),
  close: async () => {},
});

describe('today-service real-boundary invariants', () => {
  const workspaceId = 'ws_today_boundary' as WorkspaceId;
  let originalEnv: NodeJS.ProcessEnv;
  let tempDir: string;
  let presence: ReturnType<typeof bindTestPresenceApplication>;
  let manager: LoroDocumentManager;

  beforeEach(async () => {
    originalEnv = { ...process.env };
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'lody-today-service-'));
    process.env.LODY_DATA_DIR = path.join(tempDir, '.lody');
    delete process.env.LODY_NATIVE_WORKSPACE_META;
    loadEnv();
    presence = bindTestPresenceApplication(createSilentLogger());
    manager = await LoroDocumentManager.create(workspaceId, 'alice', createSilentLogger(), {
      keepWorkspaceCatalogJoined: false,
    });
  });

  afterEach(async () => {
    await manager.cleanUp({ fast: true });
    await presence.closeLegacy();
    process.env = originalEnv;
    loadEnv();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const makeCtx = (overrides: Partial<TodayServiceContext> = {}): TodayServiceContext => ({
    manager,
    workspace: { id: workspaceId, slug: 'team', name: 'Team', role: 'member', contentMode: 'e2ee' },
    requesterUserId: 'alice',
    offline: true,
    ...overrides,
  });

  it('keeps empty reads side-effect free, enforces write roles, redacts restricted mentions in reads and exports, and tightens E2EE file modes on overwrite', async () => {
    const ctx = makeCtx();
    const day = '2026-12-07' as TodayDate;
    const docId = getTodayDocId('alice', day);

    // Unregistered day returns exists:false without registering meta in the real LoroRepo.
    const emptyRead = await readTodayPage(ctx, { date: day });
    expect(emptyRead.exists).toBe(false);
    expect(await manager.repo.getDocMeta(docId)).toBeUndefined();

    // Seed two real session metas: one owned by alice (visible), one owned by bob (hidden).
    const aliceSession = 'ses_alice' as SessionId;
    const bobSession = 'ses_bob' as SessionId;
    await manager.repo.upsertDocMeta(getSessionRoomId(aliceSession), {
      id: aliceSession,
      userId: 'alice',
      title: 'Alice OAuth Debug',
      isArchived: false,
      lastMessageAt: Date.now() - 1_000,
      lastReadAt: Date.now() - 5_000,
    } as SessionMeta);
    await manager.repo.upsertDocMeta(getSessionRoomId(bobSession), {
      id: bobSession,
      userId: 'bob',
      title: 'Bob Secret Salary Review',
      isArchived: false,
    } as SessionMeta);

    // Read-only role cannot mutate Today.
    await expect(
      addToTodayPage(makeCtx({ workspace: { ...ctx.workspace, role: 'guest' } }), {
        date: day,
        text: 'Should fail',
      })
    ).rejects.toThrow(/Read-only workspace role/);

    // Authorized member writes a node referencing both sessions.
    const added = await addToTodayPage(ctx, {
      date: day,
      todo: true,
      text: `Pair on [@A](lody://session/${aliceSession}?workspace=${workspaceId}) and [@B](lody://session/${bobSession}?workspace=${workspaceId})`,
    });
    expect(added.sync).toBe('offline');
    expect(await manager.repo.getDocMeta(docId)).toBeDefined();

    const listed = await listTodayPages(ctx, { date: day });
    expect(listed.entries.map((entry) => entry.docId)).toEqual([docId]);

    // Reading back resolves Alice's visible title + status and redacts Bob's hidden session.
    const read = await readTodayPage(ctx, { date: day });
    expect(read.exists).toBe(true);
    expect(read.nodes[0]?.text).toContain('Alice OAuth Debug');
    expect(read.nodes[0]?.text).toContain('(unread)');
    expect(read.nodes[0]?.text).not.toContain('Bob Secret Salary Review');
    expect(read.nodes[0]?.text).toContain(
      `[Unavailable session](lody://session/${bobSession}?workspace=${workspaceId})`
    );
    expect(read.nodes[0]?.mentions).toEqual([
      expect.objectContaining({
        kind: 'session',
        id: aliceSession,
        accessible: true,
        title: 'Alice OAuth Debug',
        status: 'unread',
      }),
      expect.objectContaining({ kind: 'session', id: bobSession, accessible: false }),
    ]);

    // E2EE export redacts restricted titles on disk and enforces 0600 even on overwrite.
    const outDir = path.join(tempDir, 'export');
    const { pages } = await collectTodayExportPages(ctx, { date: day });
    await writeTodayExportToDirectory({
      pages,
      workspaceId,
      outputDir: outDir,
      format: 'md',
      encrypted: true,
    });
    const exportedPath = path.join(outDir, `${day}.md`);
    const exportedText = readFileSync(exportedPath, 'utf8');
    expect(exportedText).toContain('Alice OAuth Debug');
    expect(exportedText).not.toContain('Bob Secret Salary Review');
    expect(exportedText).toContain('[Unavailable session]');

    if (process.platform !== 'win32') {
      expect(statSync(exportedPath).mode & 0o777).toBe(0o600);
      // Pre-existing looser 0644 file must be tightened back to 0600 on E2EE overwrite.
      const overwriteTarget = path.join(tempDir, 'existing-loose.md');
      writeFileSync(overwriteTarget, 'old', { mode: 0o644 });
      chmodSync(overwriteTarget, 0o644);
      await writeTodayExportFile({
        filePath: overwriteTarget,
        content: exportedText,
        encrypted: true,
      });
      expect(statSync(overwriteTarget).mode & 0o777).toBe(0o600);
    }
  });

  it('enforces cross-workspace, page-level focus, conflicting date/range, cross-page add anchor, and v1 cross-day move guards', async () => {
    const ctx = makeCtx();
    const day1 = '2026-12-07' as TodayDate;
    const day2 = '2026-12-08' as TodayDate;

    expect(() =>
      resolveTodayTargetRef(`lody://today/alice/${day1}?workspace=ws_other&focus=0%401`, {
        workspaceId,
        userId: 'alice',
        date: day1,
      })
    ).toThrow(/conflicts with workspace/);

    expect(() =>
      resolveTodayTargetRef(`lody://today/alice/${day1}?workspace=${workspaceId}&focus=day`, {
        workspaceId,
        userId: 'alice',
        date: day1,
      })
    ).toThrow(/does not point to a specific node/);

    await expect(listTodayPages(ctx, { date: day1, last: '7d' })).rejects.toThrow(/not both/);

    const first = await addToTodayPage(ctx, { date: day1, text: 'Day 1 node' });
    const second = await addToTodayPage(ctx, { date: day2, text: 'Day 2 node' });

    await expect(
      addToTodayPage(ctx, {
        text: 'Conflicting anchors',
        under: first.createdLinks[0]!,
        before: second.createdLinks[0]!,
      })
    ).rejects.toThrow(/Conflicting Today pages/);

    await expect(
      moveTodayNodes(ctx, {
        refs: [first.createdLinks[0]!],
        under: second.createdLinks[0]!,
      })
    ).rejects.toThrow(/Cross-day or cross-member Today move is not supported in v1/);
  });
});
