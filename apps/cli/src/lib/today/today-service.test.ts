import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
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
import { todayLocalAssetPath } from './today-assets';
import type { Logger } from '@/utils/logger';
import { bindTestPresenceApplication } from '../../../tests/presence-application-fixture';
import {
  addToTodayPage,
  collectTodayExportPages,
  editTodayNode,
  getTodayImage,
  listTodayPages,
  moveTodayNodes,
  readTodayPage,
  removeTodayImage,
  resolveTodayTargetRef,
  updateTodayTodos,
  uploadTodayImage,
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

    const emptyRead = await readTodayPage(ctx, { date: day });
    expect(emptyRead.exists).toBe(false);
    expect(await manager.repo.getDocMeta(docId)).toBeUndefined();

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

    await expect(
      addToTodayPage(makeCtx({ workspace: { ...ctx.workspace, role: 'guest' } }), {
        date: day,
        text: 'Should fail',
      })
    ).rejects.toThrow(/Read-only workspace role/);

    const added = await addToTodayPage(ctx, {
      date: day,
      todo: true,
      text: `Pair on [@A](lody://session/${aliceSession}?workspace=${workspaceId}) and [@B](lody://session/${bobSession}?workspace=${workspaceId})`,
    });
    expect(added.sync).toBe('offline');
    expect(await manager.repo.getDocMeta(docId)).toBeDefined();

    const listed = await listTodayPages(ctx, { date: day });
    expect(listed.entries.map((entry) => entry.docId)).toEqual([docId]);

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
      const overwriteTarget = path.join(tempDir, 'existing-loose.md');
      writeFileSync(overwriteTarget, 'old', { mode: 0o644 });
      chmodSync(overwriteTarget, 0o644);
      const originalInode = statSync(overwriteTarget).ino;
      await writeTodayExportFile({
        filePath: overwriteTarget,
        content: exportedText,
        encrypted: true,
      });
      const replacedStat = statSync(overwriteTarget);
      expect(replacedStat.mode & 0o777).toBe(0o600);
      expect(replacedStat.ino).not.toBe(originalInode);
    }

    const traversalOutDir = path.join(tempDir, 'multi-export', 'nested');
    const traversalExport = await writeTodayExportToDirectory({
      pages: [
        pages[0]!,
        {
          ...pages[0]!,
          userId: '..',
          docId: getTodayDocId('..', day),
        },
      ],
      workspaceId,
      outputDir: traversalOutDir,
      format: 'md',
      encrypted: true,
    });
    expect(existsSync(path.join(tempDir, 'multi-export', `${day}.md`))).toBe(false);
    expect(traversalExport.files).toEqual([
      path.join('alice', `${day}.md`),
      path.join('%2E%2E', `${day}.md`),
    ]);
    expect(existsSync(path.join(traversalOutDir, '%2E%2E', `${day}.md`))).toBe(true);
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

    await expect(
      addToTodayPage(ctx, { date: day1, member: '..', text: 'Dot segment member' })
    ).rejects.toThrow(/Invalid Today member id/);

    const first = await addToTodayPage(ctx, { date: day1, todo: true, text: 'Day 1 node' });
    const second = await addToTodayPage(ctx, { date: day2, todo: true, text: 'Day 2 node' });

    await expect(
      updateTodayTodos(ctx, {
        refs: [
          first.createdLinks[0]!,
          `lody://today/alice/${day2}?workspace=${workspaceId}&focus=999%40999`,
        ],
        mode: 'toggle',
      })
    ).rejects.toThrow(/Node not found/);
    const day1AfterFailedBatch = await readTodayPage(ctx, { date: day1 });
    expect(day1AfterFailedBatch.nodes[0]?.todo).toBe('open');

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

  it('reads and writes rich nodes: code, Markdown, https refs, and local-store images', async () => {
    const day = '2026-12-09' as TodayDate;
    const dataDir = path.join(tempDir, 'store');
    const ctx = makeCtx({
      workspace: { id: workspaceId, slug: 'team', name: 'Team', role: 'member' },
      webOrigin: 'https://app.example.test',
      assets: { transport: 'local', machineId: 'mach_1', dataDir },
      baseDir: tempDir,
    });

    const added = await addToTodayPage(ctx, {
      date: day,
      markdown: true,
      text: '# Release\n\n```ts\nconst a = 1;\n```',
    });
    await expect(
      addToTodayPage(ctx, { date: day, markdown: true, text: '| a |\n| - |\n| 1 |' })
    ).rejects.toThrow(/tables is not available yet/);

    const read = await readTodayPage(ctx, { date: day });
    const [heading, code] = read.nodes;
    expect(heading).toMatchObject({ kind: 'text', text: 'Release' });
    expect(heading).not.toHaveProperty('lang');
    expect(code).toMatchObject({ kind: 'code', lang: 'ts', text: 'const a = 1;', depth: 1 });
    expect(code!.webUrl).toBe(
      `https://app.example.test/team/today?member=alice&date=${day}&workspace=${workspaceId}&focus=${encodeURIComponent(code!.id)}`
    );
    expect(read.markdown).toBe(
      [
        `- Release  [${heading!.id}]`,
        `  - [${code!.id}]`,
        '    ```ts',
        '    const a = 1;',
        '    ```',
      ].join('\n')
    );

    // The https form addresses the node; an untrusted origin does not.
    const edited = await editTodayNode(ctx, { ref: code!.webUrl!, text: 'const b = 2;' });
    expect(edited.node).toMatchObject({ kind: 'code', lang: 'ts', text: 'const b = 2;' });
    await expect(
      editTodayNode(ctx, { ref: code!.webUrl!.replace('app.example.test', 'evil.test'), text: 'x' })
    ).rejects.toThrow(/Not a Today URL/);

    const png = new Uint8Array(40);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(png.buffer).setUint32(16, 320);
    new DataView(png.buffer).setUint32(20, 200);
    writeFileSync(path.join(tempDir, 'shot.png'), png);
    const uploaded = await uploadTodayImage(ctx, {
      ref: added.createdLinks[0]!,
      path: 'shot.png',
      displayWidth: 160,
    });
    expect(uploaded.node.image).toEqual({
      assetId: expect.stringMatching(/^ta_[0-9A-Z]{26}$/),
      mime: 'image/png',
      width: 320,
      height: 200,
      displayWidth: 160,
      alt: 'shot.png',
    });
    const assetId = uploaded.node.image!.assetId as Parameters<typeof todayLocalAssetPath>[2];
    const stored = todayLocalAssetPath(dataDir, workspaceId, assetId);
    expect(readFileSync(stored)).toEqual(Buffer.from(png));

    const withImage = await readTodayPage(ctx, { date: day });
    expect(withImage.markdown.split('\n')[1]).toBe(`  ![shot.png](${withImage.nodes[0]!.webUrl})`);

    const fetched = await getTodayImage(ctx, { ref: heading!.id, date: day, out: 'copy.png' });
    expect(fetched.path).toBe(path.join(tempDir, 'copy.png'));
    expect(readFileSync(fetched.path)).toEqual(Buffer.from(png));
    await expect(
      getTodayImage(
        makeCtx({ ...ctx, assets: { transport: 'local', machineId: 'mach_2', dataDir } }),
        { ref: heading!.id, date: day }
      )
    ).rejects.toThrow(/stored on machine mach_1/);

    // Still images over 4096 px are refused: the CLI carries no encoder.
    new DataView(png.buffer).setUint32(16, 5000);
    writeFileSync(path.join(tempDir, 'wide.png'), png);
    await expect(
      uploadTodayImage(ctx, { ref: heading!.id, date: day, path: 'wide.png' })
    ).rejects.toThrow(/cannot re-encode images/);
    writeFileSync(path.join(tempDir, 'notes.txt'), 'hello');
    await expect(
      uploadTodayImage(ctx, { ref: heading!.id, date: day, path: 'notes.txt' })
    ).rejects.toThrow(/not a PNG, JPEG, WebP or GIF/);

    const removed = await removeTodayImage(ctx, { ref: heading!.id, date: day });
    expect(removed.removed).toBe(true);
    expect(removed.node).not.toHaveProperty('image');
    expect(existsSync(stored)).toBe(true);

    const local = await readTodayPage(makeCtx({ ...ctx, webOrigin: undefined }), { date: day });
    expect(local.nodes[0]).not.toHaveProperty('webUrl');

    const exported = await collectTodayExportPages(ctx, { date: day });
    expect(exported.pages[0]!.markdown).toContain(
      '- Release\n  - ```ts\n    const b = 2;\n    ```'
    );
  });
});
