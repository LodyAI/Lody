import { describe, expect, it } from 'vitest';
import {
  CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
  CODE_COLLAB_V3_MAX_DIFF_BLOB_BYTES,
  CODE_COLLAB_V3_MAX_FILE_READ_BYTES,
  CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
  CODE_COLLAB_V3_MAX_TEXT_BYTES,
  CodeCollabV3ContextRequestSchema,
  CodeCollabV3ContextResponseSchema,
  CodeCollabV3DiffReadRequestSchema,
  CodeCollabV3DiffRequestSchema,
  CodeCollabV3DiffResponseSchema,
  CodeCollabV3QueryRequestSchema,
  CodeCollabV3QueryResponseSchema,
  CodeCollabV3ReadRequestSchema,
  CodeCollabV3SaveRequestSchema,
  decodeCodeCollabV3Base64,
  encodeCodeCollabV3Base64,
  encodeCodeCollabV3Bitmap,
  exceedsCodeCollabV3MessageLimit,
  isCodeCollabV3BitmapBitSet,
  measureCodeCollabV3MessageBytes,
  resolveSupportedCodeCollabV3LocalCapabilities,
  safeParseCodeCollabV3DiffReadResponseForRequest,
  CodeCollabV3StreamsRequestProofSchema,
  CodeCollabV3TrustedRemoteContextSchema,
  canonicalCodeCollabV3Json,
  isCodeCollabV3RemoteMethod,
  resolveSupportedCodeCollabV3StreamsCapabilities,
  safeParseCodeCollabV3DiffResponseForRequest,
  safeParseCodeCollabV3QueryResponseForRequest,
  safeParseCodeCollabV3ReadResponseForRequest,
  safeParseCodeCollabV3SaveResponseForRequest,
  validateCodeCollabV3ReceivedBitmap,
  codeCollabV3Utf8ByteLength,
} from '@lody/shared/code-collab-v3';
import {
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  machineSupportsCodeCollabV3StreamsBrowse,
  machineSupportsCodeCollabV3StreamsDiff,
  machineSupportsCodeCollabV3StreamsDiffList,
  machineSupportsCodeCollabV3StreamsFiles,
  machineSupportsCodeCollabV3StreamsSave,
} from '@lody/shared';

const HOST_INSTANCE = '0123456789abcdef0123456789abcdef';

describe('code-collab v3 shared schemas and byte budgets', () => {
  it('validates strict context request and response shapes', () => {
    expect(CodeCollabV3ContextRequestSchema.parse({ sessionId: 'session-1' })).toEqual({
      sessionId: 'session-1',
    });
    expect(
      CodeCollabV3ContextRequestSchema.safeParse({
        sessionId: 'session-1',
        ownerSessionId: 'owner-1',
      }).success
    ).toBe(false);
    expect(CodeCollabV3ContextRequestSchema.safeParse({ sessionId: '   ' }).success).toBe(false);

    const okResponse = {
      status: 'ok' as const,
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      capabilities: {
        codeCollabV3LocalBrowse: 1 as const,
        codeCollabV3LocalDiffList: 1 as const,
      },
    };
    expect(CodeCollabV3ContextResponseSchema.parse(okResponse)).toEqual(okResponse);

    expect(
      CodeCollabV3ContextResponseSchema.safeParse({
        ...okResponse,
        hostInstance: HOST_INSTANCE.toUpperCase(),
      }).success
    ).toBe(false);
    expect(
      CodeCollabV3ContextResponseSchema.safeParse({
        ...okResponse,
        capabilityGeneration: 0,
      }).success
    ).toBe(false);
    const forwardCompat = CodeCollabV3ContextResponseSchema.parse({
      ...okResponse,
      capabilities: {
        codeCollabV3LocalBrowse: 2,
        codeCollabV3LocalDiffList: 1,
        codeCollabV3LocalFiles: 1,
        codeCollabV3FutureThing: 1,
      },
    });
    expect(forwardCompat.status).toBe('ok');
    if (forwardCompat.status === 'ok') {
      expect(resolveSupportedCodeCollabV3LocalCapabilities(forwardCompat.capabilities)).toEqual({
        codeCollabV3LocalDiffList: 1,
        codeCollabV3LocalFiles: 1,
      });
    }
    expect(
      CodeCollabV3ContextResponseSchema.safeParse({
        status: 'error',
        code: 'context_mismatch',
        hostInstance: HOST_INSTANCE,
        capabilityGeneration: 2,
        capabilities: { codeCollabV3LocalFiles: 1 },
      }).success
    ).toBe(true);
    for (const badCaps of [
      { codeCollabV3LocalBrowse: 0 },
      { codeCollabV3LocalFiles: -1 },
      { codeCollabV3LocalFiles: 1.5 },
      { codeCollabV3LocalFiles: '1' },
      JSON.parse('{"__proto__":1}'),
    ]) {
      expect(
        CodeCollabV3ContextResponseSchema.safeParse({
          ...okResponse,
          capabilities: badCaps,
        }).success
      ).toBe(false);
    }
    expect(
      CodeCollabV3ContextResponseSchema.safeParse({
        status: 'error',
        code: 'unavailable',
      }).success
    ).toBe(true);
  });

  it('enforces UTF-8 byte limits for paths and queries, ASCII tokens, limit, and ifRevision+cursor exclusion', () => {
    const baseQuery = {
      sessionId: 'session-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
    };

    expect(
      CodeCollabV3QueryRequestSchema.safeParse({ ...baseQuery, kind: 'dir', path: '' }).success
    ).toBe(true);
    for (const [id, valid] of [
      ['界'.repeat(85) + 'a', true],
      ['界'.repeat(86), false],
      ['\nturn', false],
    ] as const) {
      expect(CodeCollabV3ContextRequestSchema.safeParse({ sessionId: id }).success).toBe(valid);
      expect(
        CodeCollabV3DiffRequestSchema.safeParse({
          ...baseQuery,
          source: { kind: 'turn', turnId: id },
        }).success
      ).toBe(valid);
    }
    for (const length of [249, 250]) {
      const rootId = 'member:' + 'a'.repeat(length);
      expect(
        CodeCollabV3QueryRequestSchema.safeParse({ ...baseQuery, rootId, kind: 'dir', path: '' })
          .success
      ).toBe(length === 249);
      expect(
        CodeCollabV3DiffRequestSchema.safeParse({
          ...baseQuery,
          rootId,
          source: { kind: 'current' },
        }).success
      ).toBe(length === 249);
    }
    expect(
      CodeCollabV3QueryRequestSchema.safeParse({
        ...baseQuery,
        kind: 'dir',
        path: '',
        cursor: 'cur 1',
      }).success
    ).toBe(false);
    const exact4096Path = `${'a'.repeat(4093)}中`;
    expect(codeCollabV3Utf8ByteLength(exact4096Path)).toBe(4096);
    expect(
      CodeCollabV3QueryRequestSchema.safeParse({
        ...baseQuery,
        kind: 'dir',
        path: exact4096Path,
        limit: 128,
      }).success
    ).toBe(true);
    const over4096Path = `${'a'.repeat(4094)}中`;
    expect(over4096Path.length).toBeLessThan(4096);
    expect(codeCollabV3Utf8ByteLength(over4096Path)).toBe(4097);
    expect(
      CodeCollabV3QueryRequestSchema.safeParse({
        ...baseQuery,
        kind: 'dir',
        path: over4096Path,
      }).success
    ).toBe(false);

    for (const badPath of [
      'src/',
      'bad\npath',
      '../secret',
      '/abs',
      'C:\\win',
      'a//b',
      'a/./b',
      'a\0b',
    ]) {
      expect(
        CodeCollabV3QueryRequestSchema.safeParse({
          ...baseQuery,
          kind: 'dir',
          path: badPath,
        }).success
      ).toBe(false);
      expect(
        CodeCollabV3QueryRequestSchema.safeParse({
          ...baseQuery,
          kind: 'check',
          paths: ['src', badPath],
        }).success
      ).toBe(false);
    }

    const exact512Q = `${'q'.repeat(509)}中`;
    expect(codeCollabV3Utf8ByteLength(exact512Q)).toBe(512);
    expect(
      CodeCollabV3QueryRequestSchema.safeParse({ ...baseQuery, kind: 'search', q: exact512Q })
        .success
    ).toBe(true);
    expect(
      CodeCollabV3QueryRequestSchema.safeParse({
        ...baseQuery,
        kind: 'search',
        q: `${'q'.repeat(510)}中`,
      }).success
    ).toBe(false);

    expect(
      CodeCollabV3QueryRequestSchema.safeParse({ ...baseQuery, kind: 'check', paths: [] }).success
    ).toBe(false);
    expect(
      CodeCollabV3QueryRequestSchema.safeParse({
        ...baseQuery,
        kind: 'check',
        paths: Array.from({ length: 128 }, (_, i) => `file-${i}.ts`),
      }).success
    ).toBe(true);
    expect(
      CodeCollabV3QueryRequestSchema.safeParse({
        ...baseQuery,
        kind: 'check',
        paths: Array.from({ length: 129 }, (_, i) => `file-${i}.ts`),
      }).success
    ).toBe(false);

    expect(
      CodeCollabV3QueryRequestSchema.safeParse({ ...baseQuery, kind: 'dir', path: '', limit: 0 })
        .success
    ).toBe(false);
    expect(
      CodeCollabV3QueryRequestSchema.safeParse({ ...baseQuery, kind: 'dir', path: '', limit: 129 })
        .success
    ).toBe(false);
    expect(
      CodeCollabV3QueryRequestSchema.safeParse({
        ...baseQuery,
        kind: 'dir',
        path: '',
        cursor: 'c'.repeat(256),
      }).success
    ).toBe(true);
    expect(
      CodeCollabV3QueryRequestSchema.safeParse({
        ...baseQuery,
        kind: 'dir',
        path: '',
        cursor: 'c'.repeat(257),
      }).success
    ).toBe(false);
    expect(
      CodeCollabV3QueryRequestSchema.safeParse({
        ...baseQuery,
        kind: 'dir',
        path: '',
        cursor: '游标',
      }).success
    ).toBe(false);

    expect(
      CodeCollabV3QueryRequestSchema.safeParse({
        ...baseQuery,
        kind: 'dir',
        path: '',
        cursor: 'cur-1',
        ifRevision: 'rev-1',
      }).success
    ).toBe(false);
    expect(
      CodeCollabV3DiffRequestSchema.safeParse({
        ...baseQuery,
        rootId: 'member:docs',
        source: { kind: 'current', scope: 'branch' },
        cursor: 'cur-1',
        ifRevision: 'rev-1',
      }).success
    ).toBe(false);
  });

  it('validates query and diff responses including unchanged, item_too_large, and context_mismatch', () => {
    const dirRequest = CodeCollabV3QueryRequestSchema.parse({
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      kind: 'dir',
      path: 'src',
    });
    const dirOk = {
      status: 'ok' as const,
      revision: 'rev-1',
      entries: [
        { name: 'app.ts', kind: 'file' as const },
        { error: 'item_too_large' as const, itemId: 'item-1' },
      ],
      nextCursor: 'cur-2',
      coverage: 'limited' as const,
      limitedReason: 'budget_exceeded',
      consistency: 'live' as const,
    };
    expect(CodeCollabV3QueryResponseSchema.parse(dirOk)).toEqual(dirOk);
    expect(safeParseCodeCollabV3QueryResponseForRequest(dirRequest, dirOk).success).toBe(true);

    const searchOk = {
      status: 'ok' as const,
      revision: 'rev-2',
      entries: [{ path: 'src/app.ts', score: 42 }],
      nextCursor: null,
      coverage: 'complete' as const,
      consistency: 'snapshot' as const,
      order: 'ranked' as const,
      rankProfile: 'path-bm25-v1',
    };
    expect(CodeCollabV3QueryResponseSchema.parse(searchOk)).toEqual(searchOk);
    expect(safeParseCodeCollabV3QueryResponseForRequest(dirRequest, searchOk).success).toBe(false);

    const checkRequest = CodeCollabV3QueryRequestSchema.parse({
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      kind: 'check',
      paths: ['a.ts'],
    });
    expect(
      safeParseCodeCollabV3QueryResponseForRequest(checkRequest, {
        status: 'ok',
        revision: 'rev-3',
        entries: [{ index: 0, kind: 'file' }],
        nextCursor: null,
        coverage: 'complete',
        consistency: 'live',
      }).success
    ).toBe(true);
    expect(
      safeParseCodeCollabV3QueryResponseForRequest(checkRequest, {
        status: 'ok',
        revision: 'rev-3',
        entries: [{ index: 1, kind: 'file' }],
        nextCursor: null,
        coverage: 'complete',
        consistency: 'live',
      }).success
    ).toBe(false);

    const diffOk = {
      status: 'ok' as const,
      revision: 'rev-diff-1',
      comparisonId: 'cmp-1',
      base: 'main',
      entries: [
        {
          path: 'src/new.ts',
          previousPath: 'src/old.ts',
          status: 'ok' as const,
          add: 10,
          del: 2,
          version: 'git:0123456789abcdef0123456789abcdef01234567',
        },
        { error: 'item_too_large' as const, itemId: 'diff-item-2' },
      ],
      nextCursor: null,
      coverage: 'limited' as const,
      limitedReason: 'budget_exceeded',
      consistency: 'snapshot' as const,
    };
    expect(CodeCollabV3DiffResponseSchema.parse(diffOk)).toEqual(diffOk);
    expect(
      CodeCollabV3DiffResponseSchema.parse({ status: 'unchanged', revision: 'rev-diff-1' })
    ).toEqual({ status: 'unchanged', revision: 'rev-diff-1' });

    const diffRequestNoIfRevision = CodeCollabV3DiffRequestSchema.parse({
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      source: { kind: 'current', scope: 'branch' },
    });
    const diffRequestWithIfRevision = CodeCollabV3DiffRequestSchema.parse({
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      source: { kind: 'current', scope: 'branch' },
      ifRevision: 'rev-diff-1',
    });
    expect(
      safeParseCodeCollabV3DiffResponseForRequest(diffRequestNoIfRevision, diffOk).success
    ).toBe(true);
    expect(
      safeParseCodeCollabV3DiffResponseForRequest(diffRequestNoIfRevision, {
        status: 'unchanged',
        revision: 'rev-diff-1',
      }).success
    ).toBe(false);
    expect(
      safeParseCodeCollabV3DiffResponseForRequest(diffRequestWithIfRevision, {
        status: 'unchanged',
        revision: 'rev-diff-other',
      }).success
    ).toBe(false);
    expect(
      safeParseCodeCollabV3DiffResponseForRequest(diffRequestWithIfRevision, {
        status: 'unchanged',
        revision: 'rev-diff-1',
      }).success
    ).toBe(true);

    const queryCursorRequest = CodeCollabV3QueryRequestSchema.parse({
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      kind: 'dir',
      path: 'src',
      cursor: 'cur-1',
    });
    const queryIfRevisionRequest = CodeCollabV3QueryRequestSchema.parse({
      sessionId: 's-1',
      rootId: 'main',
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
      kind: 'dir',
      path: 'src',
      ifRevision: 'rev-1',
    });
    expect(
      safeParseCodeCollabV3QueryResponseForRequest(dirRequest, {
        status: 'unchanged',
        revision: 'rev-1',
      }).success
    ).toBe(false);
    expect(
      safeParseCodeCollabV3QueryResponseForRequest(queryCursorRequest, {
        status: 'unchanged',
        revision: 'rev-1',
      }).success
    ).toBe(false);
    expect(
      safeParseCodeCollabV3QueryResponseForRequest(queryIfRevisionRequest, {
        status: 'unchanged',
        revision: 'rev-other',
      }).success
    ).toBe(false);
    expect(
      safeParseCodeCollabV3QueryResponseForRequest(queryIfRevisionRequest, {
        status: 'unchanged',
        revision: 'rev-1',
      }).success
    ).toBe(true);

    for (const badQueryPage of [
      {
        status: 'ok',
        revision: 'rev-1',
        entries: [{ error: 'item_too_large', itemId: 'item-1' }],
        nextCursor: 'cur-2',
        coverage: 'partial',
        consistency: 'live',
      },
      {
        status: 'ok',
        revision: 'rev-1',
        entries: [{ name: 'a.ts', kind: 'file' }],
        nextCursor: 'cur-2',
        coverage: 'complete',
        consistency: 'live',
      },
      {
        status: 'ok',
        revision: 'rev-1',
        entries: [{ name: 'a.ts', kind: 'file' }],
        nextCursor: null,
        coverage: 'partial',
        consistency: 'live',
      },
      {
        status: 'ok',
        revision: 'rev-1',
        entries: [{ name: 'a.ts', kind: 'file' }],
        nextCursor: 'cur-2',
        coverage: 'limited',
        consistency: 'live',
      },
      {
        status: 'ok',
        revision: 'rev-1',
        entries: [{ error: 'item_too_large', itemId: 'item-1' }],
        nextCursor: null,
        coverage: 'complete',
        consistency: 'live',
      },
      {
        status: 'ok',
        revision: 'rev-1',
        entries: [{ name: 'a.ts', kind: 'file' }],
        nextCursor: null,
        coverage: 'complete',
        limitedReason: 'budget_exceeded',
        consistency: 'live',
      },
    ]) {
      expect(CodeCollabV3QueryResponseSchema.safeParse(badQueryPage).success).toBe(false);
    }

    for (const badSearchOrCheckPage of [
      {
        status: 'ok',
        revision: 'rev-2',
        entries: [{ error: 'item_too_large', itemId: 'search-item-1' }],
        nextCursor: null,
        coverage: 'complete',
        consistency: 'snapshot',
        order: 'ranked',
        rankProfile: 'path-bm25-v1',
      },
      {
        status: 'ok',
        revision: 'rev-3',
        entries: [{ index: 0, kind: 'file' }],
        nextCursor: null,
        coverage: 'partial',
        consistency: 'live',
      },
    ]) {
      expect(CodeCollabV3QueryResponseSchema.safeParse(badSearchOrCheckPage).success).toBe(false);
    }

    for (const badDiffPage of [
      {
        status: 'ok',
        revision: 'rev-diff-1',
        comparisonId: 'cmp-1',
        entries: [{ path: 'a.ts', status: 'ok' }],
        nextCursor: null,
        coverage: 'complete',
        consistency: 'live',
      },
      {
        status: 'ok',
        revision: 'rev-diff-1',
        comparisonId: 'cmp-1',
        entries: [{ path: 'a.ts', status: 'ok' }],
        nextCursor: 'cur-2',
        coverage: 'complete',
        consistency: 'snapshot',
      },
      {
        status: 'ok',
        revision: 'rev-diff-1',
        comparisonId: 'cmp-1',
        entries: [{ path: 'a.ts', status: 'ok' }],
        nextCursor: null,
        coverage: 'partial',
        consistency: 'snapshot',
      },
      {
        status: 'ok',
        revision: 'rev-diff-1',
        comparisonId: 'cmp-1',
        entries: [{ path: 'a.ts', status: 'ok' }],
        nextCursor: null,
        coverage: 'limited',
        consistency: 'snapshot',
      },
      {
        status: 'ok',
        revision: 'rev-diff-1',
        comparisonId: 'cmp-1',
        entries: [{ error: 'item_too_large', itemId: 'diff-item-1' }],
        nextCursor: null,
        coverage: 'complete',
        consistency: 'snapshot',
      },
    ]) {
      expect(CodeCollabV3DiffResponseSchema.safeParse(badDiffPage).success).toBe(false);
    }

    const mismatch = {
      status: 'error' as const,
      code: 'context_mismatch' as const,
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 2,
      capabilities: { codeCollabV3LocalBrowse: 1 as const },
    };
    expect(CodeCollabV3DiffResponseSchema.parse(mismatch)).toEqual(mismatch);
    expect(
      CodeCollabV3DiffResponseSchema.safeParse({
        status: 'error',
        code: 'stale',
        hostInstance: HOST_INSTANCE,
      }).success
    ).toBe(false);
    expect(
      CodeCollabV3DiffResponseSchema.safeParse({
        status: 'error',
        code: 'turn_unavailable',
      }).success
    ).toBe(true);
  });

  it('measures serialized UTF-8 message bytes accurately around the 262,144 byte limit', () => {
    const template = {
      machineId: 'm-1',
      workspaceId: 'w-1',
      ownerSessionId: 'owner-1',
      method: 'code-collab/v3-query',
      params: {
        sessionId: 's-1',
        rootId: 'main',
        hostInstance: HOST_INSTANCE,
        capabilityGeneration: 1,
        kind: 'search',
        q: '',
      },
    };
    const overhead = measureCodeCollabV3MessageBytes(template);
    const remaining = CODE_COLLAB_V3_MAX_MESSAGE_BYTES - overhead;
    const fillerCount = Math.floor(remaining / 3);
    const remainder = remaining - fillerCount * 3;
    const exactPayload = {
      ...template,
      params: {
        ...template.params,
        q: '中'.repeat(fillerCount) + 'a'.repeat(remainder),
      },
    };
    expect(measureCodeCollabV3MessageBytes(exactPayload)).toBe(CODE_COLLAB_V3_MAX_MESSAGE_BYTES);
    expect(exceedsCodeCollabV3MessageLimit(exactPayload)).toBe(false);

    const overPayload = {
      ...template,
      params: {
        ...template.params,
        q: exactPayload.params.q + 'b',
      },
    };
    expect(measureCodeCollabV3MessageBytes(overPayload)).toBe(CODE_COLLAB_V3_MAX_MESSAGE_BYTES + 1);
    expect(exceedsCodeCollabV3MessageLimit(overPayload)).toBe(true);
  });

  it('validates Stage 2 file query, read, diff detail/batch, diff-read, and save contracts', () => {
    const common = {
      sessionId: 'session-1',
      rootId: 'main' as const,
      hostInstance: HOST_INSTANCE,
      capabilityGeneration: 1,
    };
    const digestA = `sha256:${'a'.repeat(64)}`;
    const digestB = `sha256:${'b'.repeat(64)}`;
    const saveId = '0123456789abcdef0123456789abcdef';
    const rawBlockData = encodeCodeCollabV3Base64(new TextEncoder().encode('hello'));
    const validBlock = {
      version: 'v1',
      offset: 0,
      rawLength: 5,
      totalBytes: 5,
      encoding: 'raw' as const,
      encodedLength: 5,
      blockDigest: digestA,
      data: rawBlockData,
    };

    const fileReq = CodeCollabV3QueryRequestSchema.parse({
      ...common,
      kind: 'file',
      path: 'src/app.ts',
      knownDigest: digestA,
      requireDigest: true,
      acceptEncodings: ['raw', 'gzip'],
      inlineBudgetBytes: 65536,
    });
    expect(
      safeParseCodeCollabV3QueryResponseForRequest(fileReq, {
        status: 'unchanged',
        version: 'v1',
      }).success
    ).toBe(true);
    expect(
      safeParseCodeCollabV3QueryResponseForRequest(fileReq, {
        status: 'ok',
        file: {
          handle: 'h-1',
          version: 'v1',
          rawBytes: 5,
          kind: 'text',
          format: { encoding: 'utf8', eol: 'lf', bom: false },
          digest: digestA,
          blockBytes: 65536,
        },
        inlineBlocks: [validBlock],
        nextOffset: null,
      }).success
    ).toBe(true);
    expect(
      safeParseCodeCollabV3QueryResponseForRequest(fileReq, {
        status: 'ok',
        file: {
          handle: 'h-1',
          version: 'v1',
          rawBytes: 5,
          kind: 'text',
          blockBytes: 65536,
        },
      }).success
    ).toBe(false);
    expect(
      CodeCollabV3QueryRequestSchema.safeParse({
        ...common,
        kind: 'file',
        path: 'src/app.ts',
        deltaFrom: 'old-handle',
      }).success
    ).toBe(false);
    expect(
      CodeCollabV3QueryRequestSchema.safeParse({
        ...common,
        kind: 'file',
        path: 'src/app.ts',
        locateLine: 10,
        knownDigest: digestA,
      }).success
    ).toBe(false);

    const readReq = CodeCollabV3ReadRequestSchema.parse({
      ...common,
      handle: 'h-1',
      offset: 0,
      length: 5,
      acceptEncodings: ['raw'],
    });
    expect(
      safeParseCodeCollabV3ReadResponseForRequest(readReq, {
        status: 'ok',
        blocks: [validBlock],
        nextOffset: null,
      }).success
    ).toBe(true);
    expect(
      safeParseCodeCollabV3ReadResponseForRequest(readReq, {
        status: 'ok',
        blocks: [{ ...validBlock, encoding: 'gzip' }],
        nextOffset: null,
      }).success
    ).toBe(false);

    expect(
      CodeCollabV3DiffRequestSchema.safeParse({
        ...common,
        source: { kind: 'current' },
        path: 'src/app.ts',
        deltaFrom: 'prev',
      }).success
    ).toBe(false);
    const diffDetailReq = CodeCollabV3DiffRequestSchema.parse({
      ...common,
      source: { kind: 'turn', turnId: 'turn-1' },
      path: 'src/app.ts',
      inlineBudgetBytes: 32768,
      acceptEncodings: ['raw', 'gzip'],
    });
    expect(
      safeParseCodeCollabV3DiffResponseForRequest(diffDetailReq, {
        status: 'ok',
        comparisonId: 'cmp-1',
        details: [
          {
            path: 'src/app.ts',
            base: {
              handle: 'h-base',
              version: 'v1',
              rawBytes: 5,
              digest: digestA,
              blockBytes: 65536,
            },
            head: {
              handle: 'h-head',
              version: 'v2',
              rawBytes: 5,
              digest: digestB,
              blockBytes: 65536,
            },
          },
        ],
        nextCursor: null,
      }).success
    ).toBe(true);
    expect(
      safeParseCodeCollabV3DiffResponseForRequest(diffDetailReq, {
        status: 'ok',
        comparisonId: 'cmp-1',
        details: [{ path: 'other.ts', base: null, head: null }],
        nextCursor: null,
      }).success
    ).toBe(false);

    const diffReadReq = CodeCollabV3DiffReadRequestSchema.parse({
      ...common,
      comparisonId: 'cmp-1',
      reads: [
        { handle: 'h-base', offset: 0, length: 10 },
        { handle: 'h-head', offset: 0, length: 5 },
      ],
    });
    expect(
      safeParseCodeCollabV3DiffReadResponseForRequest(diffReadReq, {
        status: 'ok',
        results: [
          {
            index: 0,
            blocks: [{ ...validBlock, totalBytes: 10 }],
            nextOffset: 5,
          },
        ],
        nextIndex: 0,
      }).success
    ).toBe(true);
    expect(
      safeParseCodeCollabV3DiffReadResponseForRequest(diffReadReq, {
        status: 'ok',
        results: [
          {
            index: 0,
            blocks: [{ ...validBlock, totalBytes: 10 }],
            nextOffset: 5,
          },
        ],
        nextIndex: 1,
      }).success
    ).toBe(false);

    const singleSaveReq = CodeCollabV3SaveRequestSchema.parse({
      ...common,
      op: 'single',
      saveId,
      path: 'src/app.ts',
      baseVersion: 'v1',
      baseDigest: digestA,
      newDigest: digestB,
      rawBytes: 5,
      format: { encoding: 'utf8', eol: 'lf', bom: false },
      data: rawBlockData,
    });
    expect(
      safeParseCodeCollabV3SaveResponseForRequest(singleSaveReq, {
        status: 'ok',
        version: 'v2',
        digest: digestB,
        rawBytes: 5,
      }).success
    ).toBe(true);
    expect(
      safeParseCodeCollabV3SaveResponseForRequest(singleSaveReq, {
        status: 'conflict',
        reason: 'digest_mismatch',
        baseDigest: digestA,
        diskDigest: digestB,
        diskState: 'readable',
        diskRef: {
          handle: 'h-disk',
          version: 'v-disk',
          rawBytes: 5,
          digest: digestB,
          blockBytes: 65536,
        },
      }).success
    ).toBe(true);
    expect(
      safeParseCodeCollabV3SaveResponseForRequest(singleSaveReq, {
        status: 'conflict',
        reason: 'file_deleted',
        baseDigest: digestA,
        diskState: 'deleted',
        diskRef: {
          handle: 'h-disk',
          version: 'v-disk',
          rawBytes: 5,
          blockBytes: 65536,
        },
      }).success
    ).toBe(false);

    const encodedBitmap = encodeCodeCollabV3Bitmap(10, [0, 2, 9]);
    const decodedBitmap = decodeCodeCollabV3Base64(encodedBitmap);
    expect(isCodeCollabV3BitmapBitSet(decodedBitmap, 0)).toBe(true);
    expect(isCodeCollabV3BitmapBitSet(decodedBitmap, 1)).toBe(false);
    expect(isCodeCollabV3BitmapBitSet(decodedBitmap, 2)).toBe(true);
    expect(isCodeCollabV3BitmapBitSet(decodedBitmap, 9)).toBe(true);
    const statusReq = CodeCollabV3SaveRequestSchema.parse({
      ...common,
      op: 'status',
      saveId,
    });
    expect(
      safeParseCodeCollabV3SaveResponseForRequest(statusReq, {
        status: 'uploading',
        uploadId: 'up-1',
        blockBytes: 65536,
        expiresAt: 1_700_000_000_000,
        receivedBitmap: encodedBitmap,
      }).success
    ).toBe(true);

    expect(validateCodeCollabV3ReceivedBitmap(decodedBitmap, 10)).toBe(true);
    expect(validateCodeCollabV3ReceivedBitmap(decodedBitmap, 8)).toBe(false);
    expect(validateCodeCollabV3ReceivedBitmap(new Uint8Array([0x01, 0x04]), 10)).toBe(false);
    expect(validateCodeCollabV3ReceivedBitmap(new Uint8Array([0x01, 0x02]), 10)).toBe(true);

    expect(
      safeParseCodeCollabV3QueryResponseForRequest(fileReq, {
        status: 'ok',
        file: {
          handle: 'h-huge-text',
          version: 'v1',
          rawBytes: CODE_COLLAB_V3_MAX_TEXT_BYTES + 1,
          kind: 'text',
          blockBytes: 65536,
        },
      }).success
    ).toBe(false);
    expect(
      safeParseCodeCollabV3QueryResponseForRequest(fileReq, {
        status: 'ok',
        file: {
          handle: 'h-huge-bin',
          version: 'v1',
          rawBytes: CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES + 1,
          kind: 'binary',
          blockBytes: 65536,
        },
      }).success
    ).toBe(false);

    // Chunked read (`requireDigest: false`) permits binary handles up to 100 MiB while keeping
    // text capped at 10 MiB and rejecting > 100 MiB.
    const chunkedFileReq = CodeCollabV3QueryRequestSchema.parse({
      ...common,
      kind: 'file',
      path: 'media/clip.mp4',
      requireDigest: false,
    });
    expect(
      safeParseCodeCollabV3QueryResponseForRequest(chunkedFileReq, {
        status: 'ok',
        file: {
          handle: 'h-chunked-bin',
          version: 'v1',
          rawBytes: CODE_COLLAB_V3_MAX_FILE_READ_BYTES,
          kind: 'binary',
          blockBytes: 65536,
        },
      }).success
    ).toBe(true);
    expect(
      safeParseCodeCollabV3QueryResponseForRequest(chunkedFileReq, {
        status: 'ok',
        file: {
          handle: 'h-over-100m-bin',
          version: 'v1',
          rawBytes: CODE_COLLAB_V3_MAX_FILE_READ_BYTES + 1,
          kind: 'binary',
          blockBytes: 65536,
        },
      }).success
    ).toBe(false);
    expect(
      safeParseCodeCollabV3QueryResponseForRequest(chunkedFileReq, {
        status: 'ok',
        file: {
          handle: 'h-over-10m-text',
          version: 'v1',
          rawBytes: CODE_COLLAB_V3_MAX_TEXT_BYTES + 1,
          kind: 'text',
          blockBytes: 65536,
        },
      }).success
    ).toBe(false);
    const largeReadReq = CodeCollabV3ReadRequestSchema.parse({
      ...common,
      handle: 'h-chunked-bin',
      offset: CODE_COLLAB_V3_MAX_FILE_READ_BYTES - 4,
      length: 4,
    });
    const tailBlockData = encodeCodeCollabV3Base64(new Uint8Array([1, 2, 3, 4]));
    expect(
      safeParseCodeCollabV3ReadResponseForRequest(largeReadReq, {
        status: 'ok',
        blocks: [
          {
            version: 'v1',
            offset: CODE_COLLAB_V3_MAX_FILE_READ_BYTES - 4,
            rawLength: 4,
            totalBytes: CODE_COLLAB_V3_MAX_FILE_READ_BYTES,
            encoding: 'raw',
            encodedLength: 4,
            blockDigest: digestA,
            data: tailBlockData,
          },
        ],
        nextOffset: null,
      }).success
    ).toBe(true);
    expect(
      safeParseCodeCollabV3DiffResponseForRequest(diffDetailReq, {
        status: 'ok',
        comparisonId: 'cmp-1',
        details: [
          {
            path: 'src/app.ts',
            base: {
              handle: 'h-huge-diff',
              version: 'v1',
              rawBytes: CODE_COLLAB_V3_MAX_DIFF_BLOB_BYTES + 1,
              digest: digestA,
              blockBytes: 65536,
            },
            head: null,
          },
        ],
        nextCursor: null,
      }).success
    ).toBe(false);

    expect(
      safeParseCodeCollabV3SaveResponseForRequest(singleSaveReq, {
        status: 'conflict',
        reason: 'digest_mismatch',
        baseDigest: digestA,
        diskDigest: digestB,
        diskState: 'readable_text',
        diskRef: {
          handle: 'h-disk',
          version: 'v-disk',
          rawBytes: 5,
          kind: 'text',
          format: { encoding: 'utf8', eol: 'lf', bom: false },
          digest: digestB,
          blockBytes: 65536,
        },
      }).success
    ).toBe(true);
    expect(
      safeParseCodeCollabV3SaveResponseForRequest(statusReq, {
        status: 'aborted',
        uploadId: 'up-1',
      }).success
    ).toBe(true);
    expect(
      safeParseCodeCollabV3DiffResponseForRequest(diffDetailReq, {
        status: 'ok',
        comparisonId: 'cmp-1',
        details: [
          {
            path: 'src/app.ts',
            base: null,
            head: {
              handle: 'h-head',
              version: 'v2',
              rawBytes: 5,
              digest: digestB,
              blockBytes: 65536,
            },
            patch: { status: 'available', segments: [] },
            inlineBlocks: {
              side: 'head',
              blocks: [{ ...validBlock, version: 'v2' }],
              nextOffset: null,
            },
          },
        ],
        nextCursor: null,
      }).success
    ).toBe(true);

    const chunk8k = new Uint8Array(8192).fill(0x61);
    const chunk8kB64 = encodeCodeCollabV3Base64(chunk8k);
    const inlineRangeFileReq = CodeCollabV3QueryRequestSchema.parse({
      ...common,
      kind: 'file',
      path: 'src/large.ts',
      inlineBudgetBytes: 98304,
      inlineRange: { offset: 0, length: 8192 },
      acceptEncodings: ['raw', 'gzip'],
    });
    const rustFileBlock = {
      version: 'v-rust-1',
      offset: 0,
      rawLength: 8192,
      totalBytes: 288003,
      encoding: 'raw' as const,
      encodedLength: 8192,
      blockDigest: digestA,
      data: chunk8kB64,
    };
    const inlineResult = {
      status: 'ok',
      file: {
        handle: 'h-rust-large',
        version: 'v-rust-1',
        rawBytes: rustFileBlock.totalBytes,
        kind: 'text',
        blockBytes: 65536,
      },
      inlineBlocks: [rustFileBlock],
    };
    for (const nextOffset of [null, 4096, 8192, 8193]) {
      const result = safeParseCodeCollabV3QueryResponseForRequest(inlineRangeFileReq, {
        ...inlineResult,
        nextOffset,
      });
      expect(result.success).toBe(nextOffset === null);
    }
    const readRangeReq = CodeCollabV3ReadRequestSchema.parse({
      ...common,
      handle: 'h-rust-large',
      offset: 0,
      length: 8192,
      acceptEncodings: ['raw'],
    });
    expect(
      safeParseCodeCollabV3ReadResponseForRequest(readRangeReq, {
        status: 'ok',
        blocks: [rustFileBlock],
        nextOffset: 8192,
      }).success
    ).toBe(false);
    expect(
      safeParseCodeCollabV3ReadResponseForRequest(readRangeReq, {
        status: 'ok',
        blocks: [rustFileBlock],
        nextOffset: null,
      }).success
    ).toBe(true);
    const diffReadRangeReq = CodeCollabV3DiffReadRequestSchema.parse({
      ...common,
      comparisonId: 'cmp-1',
      reads: [{ handle: 'h-rust-large', offset: 0, length: 8192 }],
      acceptEncodings: ['raw'],
    });
    expect(
      safeParseCodeCollabV3DiffReadResponseForRequest(diffReadRangeReq, {
        status: 'ok',
        results: [{ index: 0, blocks: [rustFileBlock], nextOffset: 8192 }],
        nextIndex: 0,
      }).success
    ).toBe(false);
    expect(
      safeParseCodeCollabV3DiffReadResponseForRequest(diffReadRangeReq, {
        status: 'ok',
        results: [{ index: 0, blocks: [rustFileBlock], nextOffset: null }],
        nextIndex: null,
      }).success
    ).toBe(true);
  });

  it('resolves plain Streams v3 capabilities, remote method classification, and auth proof contracts', () => {
    expect(isCodeCollabV3RemoteMethod('code-collab/v3-context')).toBe(false);
    for (const method of [
      'code-collab/v3-query',
      'code-collab/v3-read',
      'code-collab/v3-diff',
      'code-collab/v3-diff-read',
      'code-collab/v3-save',
    ]) {
      expect(isCodeCollabV3RemoteMethod(method)).toBe(true);
    }

    expect(
      machineSupportsCodeCollabV3StreamsBrowse({
        protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      })
    ).toBe(false);
    expect(
      machineSupportsCodeCollabV3StreamsDiffList({
        protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      })
    ).toBe(false);

    expect(
      resolveSupportedCodeCollabV3StreamsCapabilities({
        codeCollabV3StreamsSave: 1,
        codeCollabV3StreamsBrowse: 2,
      })
    ).toEqual({});
    expect(
      resolveSupportedCodeCollabV3StreamsCapabilities({
        codeCollabV3StreamsFiles: 1,
        codeCollabV3StreamsDiff: 1,
        codeCollabV3StreamsSave: 1,
      })
    ).toEqual({
      codeCollabV3StreamsBrowse: 1,
      codeCollabV3StreamsDiffList: 1,
      codeCollabV3StreamsFiles: 1,
      codeCollabV3StreamsDiff: 1,
      codeCollabV3StreamsSave: 1,
    });
    expect(
      machineSupportsCodeCollabV3StreamsSave({
        protocolCapabilities: { codeCollabV3StreamsSave: 1 },
      })
    ).toBe(false);
    expect(
      machineSupportsCodeCollabV3StreamsSave({
        protocolCapabilities: { codeCollabV3StreamsFiles: 1, codeCollabV3StreamsSave: 1 },
      })
    ).toBe(true);
    expect(
      machineSupportsCodeCollabV3StreamsBrowse({
        protocolCapabilities: { codeCollabV3StreamsFiles: 1 },
      })
    ).toBe(true);
    expect(
      machineSupportsCodeCollabV3StreamsDiffList({
        protocolCapabilities: { codeCollabV3StreamsDiff: 1 },
      })
    ).toBe(true);
    expect(
      machineSupportsCodeCollabV3StreamsFiles({
        protocolCapabilities: { codeCollabV3StreamsBrowse: 1 },
      })
    ).toBe(false);
    expect(
      machineSupportsCodeCollabV3StreamsDiff({
        protocolCapabilities: { codeCollabV3StreamsDiffList: 1 },
      })
    ).toBe(false);

    expect(
      CodeCollabV3TrustedRemoteContextSchema.safeParse({
        hostInstance: HOST_INSTANCE,
        capabilityGeneration: 1,
        capabilities: { codeCollabV3StreamsBrowse: 1 },
      }).success
    ).toBe(true);
    expect(
      CodeCollabV3StreamsRequestProofSchema.safeParse({
        version: 1,
        kind: 'session-read-pop-v1',
        callerDeviceId: 'dev-1',
        authGeneration: 'gen-1',
        requestId: 'req-1',
        replyTo: 'ws-1:rpc:res:nonce-1',
        expiresAt: 1_800_000_060_000,
        intentDigest: `sha256:${'a'.repeat(64)}`,
        grantToken: 'grant-1',
        popSignature: 'abcDEF123_-',
      }).success
    ).toBe(true);
    expect(
      CodeCollabV3StreamsRequestProofSchema.safeParse({
        version: 1,
        kind: 'session-read-pop-v1',
        callerDeviceId: 'dev-1',
        authGeneration: 'gen-1',
        requestId: 'req-1',
        replyTo: 'ws-1:rpc:res:nonce-1',
        expiresAt: 1_800_000_060_000,
        intentDigest: 'not-a-sha256',
        grantToken: 'grant-1',
        popSignature: 'abcDEF123_-',
      }).success
    ).toBe(false);
    expect(canonicalCodeCollabV3Json({ b: 2, a: { d: 4, c: 3 } })).toBe(
      '{"a":{"c":3,"d":4},"b":2}'
    );
  });
});
