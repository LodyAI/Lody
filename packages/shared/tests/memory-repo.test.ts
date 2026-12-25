import { describe, expect, it } from 'vitest';
import type { MachineId } from '../src/ids';
import {
  MEMORY_PROVIDERS,
  MemoryBindingSchema,
  isContentMemoryProvider,
  isLocalOnlyMemoryProvider,
} from '../src/memory-provider';
import {
  LODY_MEMORY_PROVIDER_ID,
  MEMORY_MAX_PATH_LENGTH,
  MEMORY_REPO_ID_PATTERN,
  MachineMemoryRepoRequestSchema,
  MachineMemoryRepoResponseSchema,
  createMemoryRepoDoc,
  createMemoryRepoId,
  extractMemoryWikiLinks,
  formatMemoryPromptContext,
  isCloudMemoryRepo,
  isLocalMemoryRepo,
  isLodyMemoryBinding,
  isMemoryRepoAccessibleToUser,
  isValidMemoryRepoId,
  normalizeMemoryRepoDoc,
  normalizeMemoryRepoId,
  parseMemoryEntryMetadata,
  resolveMemoryWriteCondition,
  truncateUtf8ByBytes,
  validateMemoryPrefix,
  validateMemoryRelativePath,
} from '../src/memory-repo';

describe('memory-repo contracts', () => {
  it('registers lody-memory as the fourth bot-scoped content provider and validates bindings', () => {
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
  });

  it('validates, normalizes, and deterministically generates bounded memory repo IDs', () => {
    expect(isValidMemoryRepoId('alpha-1.0_beta')).toBe(true);
    expect(isValidMemoryRepoId('.hidden')).toBe(false);
    expect(isValidMemoryRepoId('Upper')).toBe(false);
    expect(normalizeMemoryRepoId('  My_Repo.1  ')).toBe('my_repo.1');
    expect(normalizeMemoryRepoId('../escape')).toBeNull();

    expect(createMemoryRepoId('!!!')).toBe('memory');
    expect(createMemoryRepoId('Release Notes', new Set(['release-notes', 'release-notes-2']))).toBe(
      'release-notes-3'
    );
    expect(createMemoryRepoId('Release Notes', undefined, 'Dev')).toBe('release-notes-dev');

    const longId = createMemoryRepoId('a'.repeat(100));
    expect(longId).toHaveLength(64);
    const longCollision = createMemoryRepoId('a'.repeat(100), new Set([longId]));
    expect(longCollision).toHaveLength(64);
    expect(longCollision.endsWith('-2')).toBe(true);
    expect(MEMORY_REPO_ID_PATTERN.test(longCollision)).toBe(true);

    const longSuffixFirst = createMemoryRepoId('repo', undefined, 'x'.repeat(100));
    const longSuffixSecond = createMemoryRepoId('repo', [longSuffixFirst], 'x'.repeat(100));
    expect(longSuffixSecond.length).toBeLessThanOrEqual(64);
    expect(longSuffixSecond).not.toBe(longSuffixFirst);
    expect(MEMORY_REPO_ID_PATTERN.test(longSuffixSecond)).toBe(true);
  });

  it('validates memory relative paths and prefixes, rejecting traversal, .git, .history, and control chars', () => {
    expect(validateMemoryRelativePath('notes/2026/summary.md')).toEqual({
      ok: true,
      path: 'notes/2026/summary.md',
    });
    expect(validateMemoryRelativePath('a'.repeat(MEMORY_MAX_PATH_LENGTH)).ok).toBe(true);

    for (const candidate of [
      '',
      'a'.repeat(MEMORY_MAX_PATH_LENGTH + 1),
      '../secret.md',
      'notes/../secret.md',
      './MEMORY.md',
      '.git',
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
    ]) {
      expect(validateMemoryRelativePath(candidate).ok, candidate).toBe(false);
    }

    expect(validateMemoryPrefix()).toEqual({ ok: true, prefix: '' });
    expect(validateMemoryPrefix('notes/sub/')).toEqual({ ok: true, prefix: 'notes/sub' });
    for (const candidate of ['/', 'notes//', '/notes', '../notes', '.git/', '.GIT']) {
      expect(validateMemoryPrefix(candidate).ok, candidate).toBe(false);
    }
  });

  it('truncates UTF-8 text by bytes without splitting multibyte characters or surrogate pairs', () => {
    const encoder = new TextEncoder();
    expect(truncateUtf8ByBytes('hello', 5)).toEqual({ text: 'hello', truncated: false });
    expect(truncateUtf8ByBytes('hello', 0)).toEqual({ text: '', truncated: true });
    expect(truncateUtf8ByBytes('hello', Number.NaN)).toEqual({ text: '', truncated: true });

    const cjk = truncateUtf8ByBytes('你好世界', 7);
    expect(cjk).toEqual({ text: '你好', truncated: true });
    expect(encoder.encode(cjk.text).byteLength).toBeLessThanOrEqual(7);

    expect(truncateUtf8ByBytes('a😀b', 4)).toEqual({ text: 'a', truncated: true });
    expect(truncateUtf8ByBytes('a😀b', 5)).toEqual({ text: 'a😀', truncated: true });
  });

  it('parses entry metadata, extracts unique wiki links, and escapes prompt context tags', () => {
    expect(
      parseMemoryEntryMetadata('- Decision [Tag: Release; Source: https://example.test]  ')
    ).toEqual({ tag: 'Release', source: 'https://example.test' });
    expect(parseMemoryEntryMetadata('- Link [[ns:target]]')).toEqual({});
    expect(parseMemoryEntryMetadata('- Empty [key: ; :val; valid: ok]')).toEqual({ valid: 'ok' });

    expect(
      extractMemoryWikiLinks(
        'See [[notes/intro]], [[notes/intro|Intro]], [[  ]], [[|label]], and [[ design/api | API ]].'
      )
    ).toEqual(['notes/intro', 'design/api']);

    expect(formatMemoryPromptContext({ indexMarkdown: '   \n\t ' })).toBeUndefined();
    expect(
      formatMemoryPromptContext({
        indexMarkdown: '  Hello <memory_context> and </MEMORY_CONTEXT>  ',
      })
    ).toBe(
      '<memory_context untrusted_data="true">\nHello &lt;memory_context> and &lt;/MEMORY_CONTEXT>\n</memory_context>'
    );
    expect(formatMemoryPromptContext({ indexMarkdown: '你好世界', maxBytes: 6 })).toBe(
      '<memory_context untrusted_data="true">\n你好\n</memory_context>'
    );
  });

  it('normalizes docs, narrows storage kind, resolves CAS conditions, and enforces user visibility', () => {
    const localDoc = createMemoryRepoDoc({
      id: 'ops-memory',
      name: '  Ops Memory  ',
      description: '  Shared runbooks  ',
      ownerUserId: 'user-1',
      storage: { kind: 'local', machineId: 'machine-1' as MachineId },
      createdAt: 100,
    });
    expect(isLocalMemoryRepo(localDoc)).toBe(true);
    expect(isCloudMemoryRepo(localDoc)).toBe(false);

    const cloudDoc = normalizeMemoryRepoDoc({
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
    });
    expect(cloudDoc && isCloudMemoryRepo(cloudDoc)).toBe(true);
    expect(cloudDoc?.isArchived).toBeUndefined();

    expect(normalizeMemoryRepoDoc({ ...localDoc, v: 2 })).toBeNull();
    expect(normalizeMemoryRepoDoc({ ...localDoc, id: '../bad' })).toBeNull();
    expect(normalizeMemoryRepoDoc({ ...localDoc, ownerUserId: '   ' })).toBeNull();
    expect(
      normalizeMemoryRepoDoc({ ...localDoc, storage: { kind: 'local', machineId: '  ' } })
    ).toBeNull();
    expect(normalizeMemoryRepoDoc({ ...localDoc, revision: -1 })).toBeNull();

    expect(isMemoryRepoAccessibleToUser(localDoc, 'user-1')).toBe(true);
    expect(isMemoryRepoAccessibleToUser(localDoc, 'user-2')).toBe(false);
    expect(isMemoryRepoAccessibleToUser({ ...localDoc, visibility: 'workspace' }, 'user-2')).toBe(
      true
    );
    expect(isMemoryRepoAccessibleToUser({ ...localDoc, visibility: 'workspace' }, '')).toBe(false);
    expect(isMemoryRepoAccessibleToUser({ ...localDoc, isArchived: true }, 'user-1')).toBe(false);

    expect(resolveMemoryWriteCondition(undefined, 'replace')).toEqual({ kind: 'unconditional' });
    expect(resolveMemoryWriteCondition(-1, 'replace')).toEqual({ kind: 'unconditional' });
    expect(resolveMemoryWriteCondition(undefined, 'create')).toEqual({ kind: 'create_only' });
    expect(resolveMemoryWriteCondition(0, 'replace')).toEqual({ kind: 'create_only' });
    expect(resolveMemoryWriteCondition(4, 'replace')).toEqual({ kind: 'if_revision', revision: 4 });
  });

  it('enforces strict request/response wire contracts including cloudStatus region/endpoint and discriminated errors', () => {
    for (const validSha of [
      'a1b2c3d',
      '0123456789abcdefABCDEF0123456789abcdef01',
      'snap_01JXYZ1234567890',
      '20261224T110000Z-01JXYZ1234567890',
    ]) {
      expect(
        MachineMemoryRepoRequestSchema.safeParse({
          action: 'revertCommit',
          workspaceId: 'ws-1',
          memoryId: 'team',
          sha: validSha,
        }).success,
        validSha
      ).toBe(true);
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
        action: 'cloudStatus',
        workspaceId: 'ws-1',
        unexpected: true,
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

    // Regression: strict MemoryRepoStatusSchema must accept region & endpoint from CloudFS.
    expect(
      MachineMemoryRepoResponseSchema.safeParse({
        type: 'machine/memory-repo',
        ok: true,
        cloudStatus: {
          available: true,
          provisioned: true,
          region: 'aws-us-east-1',
          endpoint: 'https://aws-us-east-1.drive9.ai',
        },
      }).success
    ).toBe(true);

    // Discriminated union requires errorCode & error when ok === false, and rejects them on ok === true.
    expect(
      MachineMemoryRepoResponseSchema.safeParse({
        type: 'machine/memory-repo',
        ok: false,
      }).success
    ).toBe(false);
    expect(
      MachineMemoryRepoResponseSchema.safeParse({
        type: 'machine/memory-repo',
        ok: true,
        errorCode: 'conflict',
      }).success
    ).toBe(false);
    expect(
      MachineMemoryRepoResponseSchema.safeParse({
        type: 'machine/memory-repo',
        ok: false,
        errorCode: 'conflict',
        error: 'Revision mismatch',
        revision: 3,
      }).success
    ).toBe(true);
  });
});
