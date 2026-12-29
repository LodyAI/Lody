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
import { todayAssetPath } from './today-asset-store';
import type { Logger } from '@/utils/logger';
import { bindTestPresenceApplication } from '../../../tests/presence-application-fixture';
import {
  addToTodayPage,
  collectTodayExportPages,
  editTodayImage,
  editTodayNode,
  getTodayImage,
  listTodayPages,
  moveTodayNodes,
  readTodayPage,
  removeTodayImage,
  removeTodayNodes,
  resolveTodayTargetRef,
  setTodayTableNodeCell,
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
    const ctx = makeCtx({
      workspace: { id: workspaceId, slug: 'team', name: 'Team', role: 'member' },
      webOrigin: 'https://app.example.test',
      assets: { transport: 'local', machineId: 'mach_1' },
      baseDir: tempDir,
    });

    const added = await addToTodayPage(ctx, {
      date: day,
      markdown: true,
      text: '# Release\n\n```ts\nconst a = 1;\n```',
    });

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
    const stored = todayAssetPath({ workspaceId, assetId: uploaded.node.image!.assetId });
    expect(readFileSync(stored)).toEqual(Buffer.from(png));

    const withImage = await readTodayPage(ctx, { date: day });
    expect(withImage.markdown.split('\n')[1]).toBe(`  ![shot.png](${withImage.nodes[0]!.webUrl})`);

    // A "Convert to task" prompt links an image by its node's https address, or
    // its lody:// link in local-only workspaces; getImage takes either as is.
    for (const ref of [withImage.nodes[0]!.webUrl!, added.createdLinks[0]!]) {
      const viaLink = await getTodayImage(ctx, { ref, out: 'via-link.png' });
      expect(viaLink.link).toBe(added.createdLinks[0]);
      expect(readFileSync(viaLink.path)).toEqual(Buffer.from(png));
    }
    const fetched = await getTodayImage(ctx, { ref: heading!.id, date: day, out: 'copy.png' });
    expect(fetched.path).toBe(path.join(tempDir, 'copy.png'));
    expect(readFileSync(fetched.path)).toEqual(Buffer.from(png));
    await expect(
      getTodayImage(makeCtx({ ...ctx, assets: { transport: 'local', machineId: 'mach_2' } }), {
        ref: heading!.id,
        date: day,
      })
    ).rejects.toThrow(/stored on machine mach_1/);

    new DataView(png.buffer).setUint32(16, 5000);
    new DataView(png.buffer).setUint32(20, 4000);
    writeFileSync(path.join(tempDir, 'wide.png'), png);
    await expect(
      uploadTodayImage(ctx, { ref: heading!.id, date: day, path: 'wide.png' })
    ).rejects.toThrow(/5000×4000 px.*the Rust daemon compresses them/s);
    writeFileSync(path.join(tempDir, 'notes.txt'), 'hello');
    await expect(
      uploadTodayImage(ctx, { ref: heading!.id, date: day, path: 'notes.txt' })
    ).rejects.toThrow(/not a PNG, JPEG, WebP or GIF/);

    // editImage changes alt and width in place: same asset, nothing uploaded.
    const assetId = uploaded.node.image!.assetId;
    const relabelled = await editTodayImage(ctx, {
      ref: heading!.id,
      date: day,
      alt: '  Release screen ',
      displayWidth: null,
    });
    expect(relabelled.node.image).toEqual({
      assetId,
      mime: 'image/png',
      width: 320,
      height: 200,
      alt: 'Release screen',
    });
    const narrowed = await editTodayImage(ctx, { ref: heading!.id, date: day, displayWidth: 120 });
    expect(narrowed.node.image).toMatchObject({ displayWidth: 120, alt: 'Release screen' });
    const unlabelled = await editTodayImage(ctx, { ref: heading!.id, date: day, alt: '' });
    expect(unlabelled.node.image).not.toHaveProperty('alt');
    expect(unlabelled.node.image).toMatchObject({ assetId, displayWidth: 120 });
    await expect(editTodayImage(ctx, { ref: heading!.id, date: day })).rejects.toThrow(
      /alt and\/or displayWidth/
    );

    const removed = await removeTodayImage(ctx, { ref: heading!.id, date: day });
    expect(removed.removed).toBe(true);
    expect(removed.node).not.toHaveProperty('image');
    expect(existsSync(stored)).toBe(true);

    const local = await readTodayPage(makeCtx({ ...ctx, webOrigin: undefined }), { date: day });
    expect(local.nodes[0]).not.toHaveProperty('webUrl');

    const exported = await collectTodayExportPages(ctx, { date: day });
    expect(exported.pages[0]!.markdown).toContain('- Release\n  ```ts\n  const b = 2;\n  ```');
  });

  it('writes structured tables: Markdown add, GFM replace on edit, single cells, and table JSON', async () => {
    const day = '2026-12-10' as TodayDate;
    const ctx = makeCtx({ workspace: { ...makeCtx().workspace, contentMode: 'plaintext' } });
    const added = await addToTodayPage(ctx, {
      date: day,
      markdown: true,
      text: '| task | owner |\n| :-- | --- |\n| ship | bob |',
    });
    const ref = added.createdLinks[0]!;

    const cell = await setTodayTableNodeCell(ctx, { ref, row: 1, col: 1, text: 'alice' });
    expect(cell.node).toMatchObject({
      kind: 'table',
      table: { header: ['task', 'owner'], align: ['left', null], rows: [['ship', 'alice']] },
    });
    await expect(setTodayTableNodeCell(ctx, { ref, row: 2, col: 0, text: 'x' })).rejects.toThrow(
      /row must be an integer from 0 \(header\) to 1/
    );

    const edited = await editTodayNode(ctx, {
      ref,
      text: '| task | owner | due |\n| --- | --- | --- |\n| ship | alice | fri |',
    });
    expect(edited.node.table).toEqual({
      header: ['task', 'owner', 'due'],
      align: [null, null, null],
      rows: [['ship', 'alice', 'fri']],
    });

    const read = await readTodayPage(ctx, { date: day });
    expect(read.nodes[0]).toMatchObject({ kind: 'table', table: edited.node.table });
    const exported = await collectTodayExportPages(ctx, { date: day });
    expect(exported.pages[0]!.markdown).toContain(
      '| task | owner | due |\n| --- | --- | --- |\n| ship | alice | fri |'
    );
  });

  it('follows a node moved to another day and reports moved with its current link', async () => {
    const ctx = makeCtx({ workspace: { ...makeCtx().workspace, contentMode: 'plaintext' } });
    const from = '2026-12-11' as TodayDate;
    const to = '2026-12-12' as TodayDate;
    const old = await addToTodayPage(ctx, { date: from, text: 'moving' });
    await addToTodayPage(ctx, { date: from, text: 'stays' });
    const moved = await addToTodayPage(ctx, { date: to, text: 'moving' });
    await removeTodayNodes(ctx, { refs: [old.createdLinks[0]!] });
    const { doc } = await manager.repo.openPersistedDoc(getTodayDocId('alice', from));
    doc.getMap('redirects').set(old.createdIds[0]!, moved.createdLinks[0]!);
    doc.commit();
    await manager.repo.flush();

    const edited = await editTodayNode(ctx, { ref: old.createdLinks[0]!, text: 'moved here' });
    expect(edited).toMatchObject({
      moved: true,
      node: { link: moved.createdLinks[0]!, date: to, text: 'moved here' },
    });
    const direct = await editTodayNode(ctx, { ref: moved.createdLinks[0]!, text: 'again' });
    expect(direct).not.toHaveProperty('moved');

    const oldRef = old.createdLinks[0]!;
    const current = moved.createdLinks[0]!;
    const under = await readTodayPage(ctx, { under: oldRef });
    expect(under).toMatchObject({ moved: true, link: current, date: to });

    const child = await addToTodayPage(ctx, { under: oldRef, text: 'child' });
    expect(child).toMatchObject({ date: to, movedRefs: [{ ref: oldRef, link: current }] });

    const other = await addToTodayPage(ctx, { date: to, text: 'other' });
    const stays = (await readTodayPage(ctx, { date: from })).nodes[0]!.link;
    const todo = await updateTodayTodos(ctx, { refs: [oldRef, stays], mode: 'done' });
    expect(todo.updated.map((node) => node.link)).toEqual([current, stays]);
    expect(todo.movedRefs).toEqual([{ ref: oldRef, link: current }]);

    const reordered = await moveTodayNodes(ctx, { refs: [oldRef], after: other.createdLinks[0]! });
    expect(reordered).toMatchObject({
      movedLinks: [current],
      movedRefs: [{ ref: oldRef, link: current }],
    });
    await expect(moveTodayNodes(ctx, { refs: [oldRef], after: stays })).rejects.toThrow(
      /Cross-day or cross-member Today move is not supported/
    );

    const removed = await removeTodayNodes(ctx, { refs: [oldRef], recursive: true });
    expect(removed).toMatchObject({
      removedLinks: [current],
      movedRefs: [{ ref: oldRef, link: current }],
    });
    await expect(
      editTodayNode(ctx, {
        ref: `lody://today/alice/${from}?workspace=${workspaceId}&focus=77%4077`,
        text: 'x',
      })
    ).rejects.toThrow(/Node not found/);
  });

  it('uploads and reads images of an encrypted workspace in the §3 encrypted format', async () => {
    const day = '2026-12-13' as TodayDate;
    const plaintextUploads: unknown[] = [];
    const chunks = new Map<string, Uint8Array>();
    const ctx = makeCtx({
      assets: {
        transport: 'cloud',
        encrypted: true,
        assets: {
          upload: async (args) => {
            plaintextUploads.push(args);
          },
          download: async () => new Response(null, { status: 404 }),
          putChunk: async ({ assetId, index, bytes }) => {
            chunks.set(`${assetId}/${index}`, bytes);
          },
          getChunk: async ({ assetId, index }) => {
            const bytes = chunks.get(`${assetId}/${index}`);
            return bytes ? new Response(bytes) : new Response(null, { status: 404 });
          },
        },
      },
      baseDir: tempDir,
    });
    const added = await addToTodayPage(ctx, { date: day, text: 'secret diagram' });
    const png = new Uint8Array(64);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(png.buffer).setUint32(16, 40);
    new DataView(png.buffer).setUint32(20, 30);
    png.set(new TextEncoder().encode('PLAINTEXT-MARKER'), 40);
    writeFileSync(path.join(tempDir, 'secret.png'), png);

    const uploaded = await uploadTodayImage(ctx, {
      ref: added.createdLinks[0]!,
      path: 'secret.png',
    });
    expect(plaintextUploads).toEqual([]);
    expect(chunks.size).toBe(1);
    const [stored] = [...chunks.values()];
    expect(Buffer.from(stored!).includes(Buffer.from('PLAINTEXT-MARKER'))).toBe(false);
    expect(uploaded.node.image).not.toHaveProperty('encryption');

    const fetched = await getTodayImage(ctx, { ref: added.createdLinks[0]!, out: 'copy.png' });
    expect(readFileSync(fetched.path)).toEqual(Buffer.from(png));
    if (process.platform !== 'win32') {
      expect(statSync(fetched.path).mode & 0o777).toBe(0o600);
    }
  });
});
