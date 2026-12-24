import { describe, expect, it } from 'vitest';
import type { MachineId } from '../src/ids';
import {
  MEMORY_PROVIDERS,
  MemoryBindingSchema,
  isContentMemoryProvider,
  isLocalOnlyMemoryProvider,
} from '../src/memory-provider';
import {
  DEFAULT_BOT_SOUL_TONE,
  DEFAULT_MEMORY_INDEX_CONTENT,
  LODY_MEMORY_PROVIDER_ID,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_INDEX_FILE,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_MAX_PATH_LENGTH,
  MEMORY_REPO_ID_PATTERN,
  MEMORY_REPO_VERSION,
  MEMORY_SOUL_FILE,
  MEMORY_SOUL_MAX_BYTES,
  MachineMemoryRepoRequestSchema,
  MachineMemoryRepoResponseSchema,
  MemoryRepoCommitSchema,
  buildDefaultSoulMarkdown,
  createMemoryRepoDoc,
  createMemoryRepoId,
  extractMemoryWikiLinks,
  formatMemoryPromptContext,
  isLodyMemoryBinding,
  isMemoryRepoAccessibleToUser,
  isValidMemoryRepoId,
  normalizeMemoryRepoDoc,
  normalizeMemoryRepoId,
  parseMemoryEntryMetadata,
  truncateUtf8ByBytes,
  validateMemoryPrefix,
  validateMemoryRelativePath,
} from '../src/memory-repo';

describe('memory-repo contracts', () => {
  it('registers lody-memory as the fourth provider without shifting existing entries', () => {
    expect(MEMORY_PROVIDERS.map((provider) => provider.id)).toEqual([
      'nowledge-mem',
      'everme',
      'powercontext',
      LODY_MEMORY_PROVIDER_ID,
    ]);
    expect(isContentMemoryProvider('lody-memory')).toBe(true);
    expect(isContentMemoryProvider('nowledge-mem')).toBe(false);
    expect(isLocalOnlyMemoryProvider('lody-memory')).toBe(false);
    expect(
      MEMORY_PROVIDERS.find((provider) => provider.id === LODY_MEMORY_PROVIDER_ID)?.scope
    ).toBe('bot');
    expect(
      MemoryBindingSchema.safeParse({ providerId: 'lody-memory', memoryId: 'team-notes' }).success
    ).toBe(true);
    expect(isLodyMemoryBinding({ providerId: 'lody-memory', memoryId: 'team-notes' })).toBe(true);
    expect(isLodyMemoryBinding({ providerId: 'lody-memory', memoryId: '../bad' })).toBe(false);
    expect(isLodyMemoryBinding({ providerId: 'nowledge-mem', memoryId: 'team-notes' })).toBe(false);
    expect(isLodyMemoryBinding(null)).toBe(false);
    expect(MEMORY_REPO_VERSION).toBe(1);
    expect(MEMORY_SOUL_FILE).toBe('SOUL.md');
    expect(MEMORY_INDEX_FILE).toBe('MEMORY.md');
    expect(MEMORY_SOUL_MAX_BYTES).toBe(16_384);
    expect(MEMORY_INDEX_MAX_BYTES).toBe(8_192);
    expect(MEMORY_FILE_MAX_BYTES).toBe(512 * 1024);
    expect(MEMORY_MAX_PATH_LENGTH).toBe(512);
    expect(DEFAULT_MEMORY_INDEX_CONTENT).toBe('# Memory\n\n## Index\n');
  });

  it('validates, normalizes, and deterministically generates memory repo IDs', () => {
    expect(isValidMemoryRepoId('alpha-1.0_beta')).toBe(true);
    expect(isValidMemoryRepoId('.hidden')).toBe(false);
    expect(isValidMemoryRepoId('Upper')).toBe(false);
    expect(isValidMemoryRepoId('')).toBe(false);
    expect(normalizeMemoryRepoId('  My_Repo.1  ')).toBe('my_repo.1');
    expect(normalizeMemoryRepoId('../escape')).toBeNull();

    expect(createMemoryRepoId()).toBe('memory');
    expect(createMemoryRepoId('!!!')).toBe('memory');
    expect(createMemoryRepoId('Release Notes!!')).toBe('release-notes');
    expect(createMemoryRepoId('Release Notes', ['release-notes'])).toBe('release-notes-2');
    expect(createMemoryRepoId('Release Notes', new Set(['release-notes', 'release-notes-2']))).toBe(
      'release-notes-3'
    );
    expect(createMemoryRepoId('Release Notes', undefined, 'Dev')).toBe('release-notes-dev');

    const longId = createMemoryRepoId('a'.repeat(100));
    expect(longId).toHaveLength(64);
    expect(MEMORY_REPO_ID_PATTERN.test(longId)).toBe(true);

    const longCollision = createMemoryRepoId('a'.repeat(100), new Set([longId]));
    expect(longCollision).toHaveLength(64);
    expect(longCollision.endsWith('-2')).toBe(true);
    expect(MEMORY_REPO_ID_PATTERN.test(longCollision)).toBe(true);

    const longSuffixFirst = createMemoryRepoId('repo', undefined, 'x'.repeat(100));
    const longSuffixSecond = createMemoryRepoId('repo', [longSuffixFirst], 'x'.repeat(100));
    expect(longSuffixFirst.length).toBeLessThanOrEqual(64);
    expect(longSuffixSecond.length).toBeLessThanOrEqual(64);
    expect(longSuffixSecond).not.toBe(longSuffixFirst);
    expect(MEMORY_REPO_ID_PATTERN.test(longSuffixSecond)).toBe(true);
  });

  it('validates memory relative paths and rejects traversal, .git, slashes, and control characters', () => {
    expect(validateMemoryRelativePath('MEMORY.md')).toEqual({ ok: true, path: 'MEMORY.md' });
    expect(validateMemoryRelativePath('notes/2026/summary.md')).toEqual({
      ok: true,
      path: 'notes/2026/summary.md',
    });
    expect(validateMemoryRelativePath('a'.repeat(MEMORY_MAX_PATH_LENGTH))).toEqual({
      ok: true,
      path: 'a'.repeat(MEMORY_MAX_PATH_LENGTH),
    });

    const invalidPaths = [
      '',
      'a'.repeat(MEMORY_MAX_PATH_LENGTH + 1),
      '../secret.md',
      'notes/../secret.md',
      './MEMORY.md',
      '.git',
      '.git/config',
      '.GIT/config',
      'nested/.Git/HEAD',
      '.history',
      '.HISTORY/commits/a.json',
      'nested/.history/blob',
      'notes\\file.md',
      '/MEMORY.md',
      'notes/',
      'notes//file.md',
      'notes/\0hidden.md',
      'notes/\nfile.md',
      'notes/\x7ffile.md',
    ];
    for (const candidate of invalidPaths) {
      expect(validateMemoryRelativePath(candidate).ok, candidate).toBe(false);
    }
  });

  it('validates memory prefixes and strips at most one trailing slash', () => {
    expect(validateMemoryPrefix()).toEqual({ ok: true, prefix: '' });
    expect(validateMemoryPrefix('')).toEqual({ ok: true, prefix: '' });
    expect(validateMemoryPrefix('notes')).toEqual({ ok: true, prefix: 'notes' });
    expect(validateMemoryPrefix('notes/')).toEqual({ ok: true, prefix: 'notes' });
    expect(validateMemoryPrefix('notes/sub/')).toEqual({ ok: true, prefix: 'notes/sub' });

    for (const candidate of ['/', 'notes//', '/notes', '../notes', '.git/', '.GIT']) {
      expect(validateMemoryPrefix(candidate).ok, candidate).toBe(false);
    }
  });

  it('truncates UTF-8 text by bytes without splitting multibyte characters or surrogate pairs', () => {
    const encoder = new TextEncoder();
    expect(truncateUtf8ByBytes('hello', 10)).toEqual({ text: 'hello', truncated: false });
    expect(truncateUtf8ByBytes('hello', 5)).toEqual({ text: 'hello', truncated: false });
    expect(truncateUtf8ByBytes('hello', 3)).toEqual({ text: 'hel', truncated: true });
    expect(truncateUtf8ByBytes('hello', 0)).toEqual({ text: '', truncated: true });
    expect(truncateUtf8ByBytes('', 0)).toEqual({ text: '', truncated: false });
    expect(truncateUtf8ByBytes('hello', -5)).toEqual({ text: '', truncated: true });
    expect(truncateUtf8ByBytes('hello', Number.NaN)).toEqual({ text: '', truncated: true });

    const cjk = truncateUtf8ByBytes('你好世界', 7);
    expect(cjk).toEqual({ text: '你好', truncated: true });
    expect(encoder.encode(cjk.text).byteLength).toBeLessThanOrEqual(7);

    const emoji = truncateUtf8ByBytes('a😀b', 4);
    expect(emoji).toEqual({ text: 'a', truncated: true });
    expect(encoder.encode(emoji.text).byteLength).toBe(1);

    const emojiExact = truncateUtf8ByBytes('a😀b', 5);
    expect(emojiExact).toEqual({ text: 'a😀', truncated: true });
    expect(encoder.encode(emojiExact.text).byteLength).toBe(5);
  });

  it('parses trailing entry metadata and extracts unique wiki links', () => {
    expect(
      parseMemoryEntryMetadata('- Decision [Tag: Release; Source: https://example.test]  ')
    ).toEqual({
      tag: 'Release',
      source: 'https://example.test',
    });
    expect(parseMemoryEntryMetadata('- Plain line')).toEqual({});
    expect(parseMemoryEntryMetadata('- Link [[ns:target]]')).toEqual({});
    expect(parseMemoryEntryMetadata('- Empty [key: ; :val; valid: ok]')).toEqual({ valid: 'ok' });

    expect(
      extractMemoryWikiLinks(
        'See [[notes/intro]], [[notes/intro|Intro]], [[  ]], [[|label]], and [[ design/api | API ]].'
      )
    ).toEqual(['notes/intro', 'design/api']);
  });

  it('formats default soul markdown and escaped, bounded prompt context', () => {
    expect(buildDefaultSoulMarkdown()).toBe(
      `# Soul\n\n## Identity & Voice\n\n${DEFAULT_BOT_SOUL_TONE}\n`
    );
    expect(
      buildDefaultSoulMarkdown({
        name: 'Release Bot',
        role: 'Release coordination',
        tone: 'Direct and concise.',
        instructions: 'Summarize breaking changes first.',
      })
    ).toBe(
      '# Release Bot\n\n## Identity & Voice\n\n- Role: Release coordination\nDirect and concise.\n\n## Instructions\n\nSummarize breaking changes first.\n'
    );

    expect(formatMemoryPromptContext({})).toBeUndefined();
    expect(formatMemoryPromptContext({ indexMarkdown: '   \n\t ' })).toBeUndefined();
    expect(
      formatMemoryPromptContext({
        indexMarkdown: '  Hello <memory_context> and </MEMORY_CONTEXT>  ',
      })
    ).toBe(
      '<memory_context untrusted_data="true">\nHello &lt;memory_context> and &lt;/MEMORY_CONTEXT>\n</memory_context>'
    );
    expect(
      formatMemoryPromptContext({
        indexMarkdown: '你好世界',
        maxBytes: 6,
      })
    ).toBe('<memory_context untrusted_data="true">\n你好\n</memory_context>');
  });

  it('normalizes, creates, and checks visibility for memory repo docs', () => {
    const localDoc = createMemoryRepoDoc({
      id: 'ops-memory',
      name: '  Ops Memory  ',
      description: '  Shared runbooks  ',
      ownerUserId: 'user-1',
      storage: { kind: 'local', machineId: 'machine-1' as MachineId },
      createdAt: 100,
    });
    expect(localDoc).toEqual({
      v: 1,
      id: 'ops-memory',
      name: 'Ops Memory',
      description: 'Shared runbooks',
      ownerUserId: 'user-1',
      visibility: 'private',
      storage: { kind: 'local', machineId: 'machine-1' },
      createdAt: 100,
      updatedAt: 100,
      revision: 1,
    });

    expect(
      normalizeMemoryRepoDoc({
        v: 1,
        id: 'cloud-notes',
        name: 'Cloud Notes',
        ownerUserId: 'user-1',
        visibility: 'workspace',
        storage: { kind: 'cloud' },
        isArchived: false,
        createdAt: 10,
        updatedAt: 20,
        revision: 0,
        unknownField: 'ignored',
      })
    ).toEqual({
      v: 1,
      id: 'cloud-notes',
      name: 'Cloud Notes',
      ownerUserId: 'user-1',
      visibility: 'workspace',
      storage: { kind: 'cloud' },
      createdAt: 10,
      updatedAt: 20,
      revision: 0,
    });

    expect(normalizeMemoryRepoDoc({ ...localDoc, v: 2 })).toBeNull();
    expect(normalizeMemoryRepoDoc({ ...localDoc, id: '../bad' })).toBeNull();
    expect(normalizeMemoryRepoDoc({ ...localDoc, ownerUserId: '   ' })).toBeNull();
    expect(
      normalizeMemoryRepoDoc({ ...localDoc, storage: { kind: 'local', machineId: '  ' } })
    ).toBeNull();
    expect(normalizeMemoryRepoDoc({ ...localDoc, revision: -1 })).toBeNull();
    expect(normalizeMemoryRepoDoc({ ...localDoc, revision: 1.5 })).toBeNull();

    expect(isMemoryRepoAccessibleToUser(localDoc, 'user-1')).toBe(true);
    expect(isMemoryRepoAccessibleToUser(localDoc, 'user-2')).toBe(false);
    expect(isMemoryRepoAccessibleToUser({ ...localDoc, visibility: 'workspace' }, 'user-2')).toBe(
      true
    );
    expect(isMemoryRepoAccessibleToUser({ ...localDoc, visibility: 'workspace' }, '')).toBe(false);
    expect(isMemoryRepoAccessibleToUser({ ...localDoc, isArchived: true }, 'user-1')).toBe(false);
  });

  it('validates all machine/memory-repo request actions strictly', () => {
    const validRequests = [
      { action: 'cloudStatus', workspaceId: 'ws-1' },
      {
        action: 'createRepo',
        workspaceId: 'ws-1',
        name: 'Team',
        storageKind: 'cloud',
        initialFiles: { 'notes/a.md': 'hi' },
      },
      { action: 'updateRepo', workspaceId: 'ws-1', memoryId: 'team', isArchived: true },
      { action: 'migrateStorage', workspaceId: 'ws-1', memoryId: 'team', targetKind: 'local' },
      { action: 'listFiles', workspaceId: 'ws-1', memoryId: 'team', prefix: 'notes/' },
      { action: 'readFile', workspaceId: 'ws-1', memoryId: 'team', path: 'MEMORY.md' },
      {
        action: 'writeFile',
        workspaceId: 'ws-1',
        memoryId: 'team',
        path: 'MEMORY.md',
        content: '# Memory',
        mode: 'replace',
        expectedRevision: -1,
        tags: ['index'],
      },
      {
        action: 'moveFile',
        workspaceId: 'ws-1',
        memoryId: 'team',
        fromPath: 'a.md',
        toPath: 'b.md',
        overwrite: true,
        expectedRevision: 2,
      },
      {
        action: 'deleteFile',
        workspaceId: 'ws-1',
        memoryId: 'team',
        path: 'b.md',
        expectedRevision: 0,
      },
      { action: 'search', workspaceId: 'ws-1', memoryId: 'team', query: 'release', limit: 10 },
      { action: 'searchAll', workspaceId: 'ws-1', query: 'release' },
      { action: 'getRepoInfo', workspaceId: 'ws-1', memoryId: 'team' },
      {
        action: 'listHistory',
        workspaceId: 'ws-1',
        memoryId: 'team',
        path: 'MEMORY.md',
        limit: 50,
      },
      {
        action: 'revertCommit',
        workspaceId: 'ws-1',
        memoryId: 'team',
        sha: 'a1b2c3d',
        path: 'MEMORY.md',
      },
      {
        action: 'revertCommit',
        workspaceId: 'ws-1',
        memoryId: 'team',
        sha: '0123456789abcdefABCDEF0123456789abcdef01',
      },
      {
        action: 'revertCommit',
        workspaceId: 'ws-1',
        memoryId: 'team',
        sha: 'snap_01JXYZ1234567890',
        path: 'SOUL.md',
      },
      {
        action: 'revertCommit',
        workspaceId: 'ws-1',
        memoryId: 'team',
        sha: '20261224T110000Z-01JXYZ1234567890',
      },
      { action: 'deleteRepo', workspaceId: 'ws-1', memoryId: 'team', deleteLocalFiles: true },
    ];
    for (const request of validRequests) {
      expect(MachineMemoryRepoRequestSchema.safeParse(request).success, request.action).toBe(true);
    }

    for (const badSha of ['--exec=id', 'abc', 'zzzzzzz', 'HEAD', 'a'.repeat(41), '']) {
      expect(
        MachineMemoryRepoRequestSchema.safeParse({
          action: 'revertCommit',
          workspaceId: 'ws-1',
          memoryId: 'team',
          sha: badSha,
        }).success,
        badSha
      ).toBe(false);
    }
    expect(
      MachineMemoryRepoRequestSchema.safeParse({
        action: 'listHistory',
        workspaceId: 'ws-1',
        memoryId: 'team',
        limit: 0,
      }).success
    ).toBe(false);
    expect(
      MachineMemoryRepoRequestSchema.safeParse({
        action: 'listHistory',
        workspaceId: 'ws-1',
        memoryId: 'team',
        limit: 51,
      }).success
    ).toBe(false);
    expect(
      MemoryRepoCommitSchema.safeParse({
        sha: 'a1b2c3d4',
        shortSha: 'a1b2c3d',
        message: 'Update MEMORY.md',
        authorName: 'Lody Memory',
        authorEmail: 'memory@lody.local',
        timestamp: '2026-12-17T09:00:00Z',
      }).success
    ).toBe(true);

    expect(
      MachineMemoryRepoRequestSchema.safeParse({
        action: 'cloudStatus',
        workspaceId: 'ws-1',
        unexpected: true,
      }).success
    ).toBe(false);
    expect(
      MachineMemoryRepoRequestSchema.safeParse({
        action: 'readFile',
        workspaceId: 'ws-1',
        memoryId: 'BAD',
        path: 'MEMORY.md',
      }).success
    ).toBe(false);
    expect(
      MachineMemoryRepoRequestSchema.safeParse({
        action: 'writeFile',
        workspaceId: 'ws-1',
        memoryId: 'team',
        path: 'MEMORY.md',
        content: 'x',
        expectedRevision: -2,
      }).success
    ).toBe(false);
    expect(
      MachineMemoryRepoResponseSchema.safeParse({
        type: 'machine/memory-repo',
        ok: true,
        cloudStatus: { available: true, provisioned: false, reason: 'not_provisioned' },
        migratedFiles: 3,
        localPath: '/tmp/lody/memories/team',
        commits: [],
        restoredFiles: 2,
      }).success
    ).toBe(true);
  });
});
