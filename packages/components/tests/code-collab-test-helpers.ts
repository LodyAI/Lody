import type {
  CodeCollabV2FileDigest,
  CodeCollabV2OpenTextOk,
  CodeCollabV2RefreshTextResponse,
  FilePreviewV3Ok,
  FilePreviewV3Response,
  SessionId,
} from '@lody/shared';
import { vi } from 'vitest';
import type { CodeCollabSessionFileProviderRuntime } from '../src/lib/code-collab-session-file-provider';

export const TEST_SESSION_ID = 'session-v2' as SessionId;
export const TEST_DIGEST_1 = `sha256:${'1'.repeat(64)}` as CodeCollabV2FileDigest;
export const TEST_DIGEST_2 = `sha256:${'2'.repeat(64)}` as CodeCollabV2FileDigest;

export function textResult(
  status: 'ok',
  text: string,
  digest: CodeCollabV2FileDigest,
  path?: string
): CodeCollabV2OpenTextOk;
export function textResult(
  status: 'updated',
  text: string,
  digest: CodeCollabV2FileDigest,
  path?: string
): Extract<CodeCollabV2RefreshTextResponse, { status: 'updated' }>;
export function textResult(
  status: 'ok' | 'updated',
  text: string,
  digest: CodeCollabV2FileDigest,
  path = 'src/app.ts'
): CodeCollabV2OpenTextOk | Extract<CodeCollabV2RefreshTextResponse, { status: 'updated' }> {
  return {
    status,
    path,
    digest,
    text: {
      encoding: 'plain',
      text,
      rawBytes: new TextEncoder().encode(text).byteLength,
    },
    format: {
      encoding: 'utf8',
      eol: 'lf',
    },
  };
}

export function previewOk(
  text: string,
  digest: CodeCollabV2FileDigest,
  path = 'src/app.ts'
): FilePreviewV3Ok {
  return {
    status: 'ok',
    v: 3,
    path,
    digest,
    kind: 'text',
    content: {
      encoding: 'utf8-plain',
      text,
      rawBytes: new TextEncoder().encode(text).byteLength,
    },
    format: { eol: 'lf' },
    sizeBytes: new TextEncoder().encode(text).byteLength,
    readonly: true,
  };
}

export function createCodeCollabRuntime(
  overrides: Partial<CodeCollabSessionFileProviderRuntime> = {}
): CodeCollabSessionFileProviderRuntime {
  return {
    sessionId: TEST_SESSION_ID,
    previewFile: vi.fn<CodeCollabSessionFileProviderRuntime['previewFile']>(
      async (path, knownDigest) =>
        knownDigest === TEST_DIGEST_1
          ? ({
              status: 'unchanged',
              v: 3,
              path,
              digest: TEST_DIGEST_1,
              sizeBytes: 4,
            } satisfies FilePreviewV3Response)
          : previewOk('one\n', TEST_DIGEST_1, path)
    ),
    openText: vi.fn<CodeCollabSessionFileProviderRuntime['openText']>(async () =>
      textResult('ok', 'one\n', TEST_DIGEST_1)
    ),
    refreshText: vi.fn<CodeCollabSessionFileProviderRuntime['refreshText']>(async () => ({
      status: 'up_to_date',
      path: 'src/app.ts',
      digest: TEST_DIGEST_1,
    })),
    saveText: vi.fn<CodeCollabSessionFileProviderRuntime['saveText']>(async () => ({
      status: 'ok',
      path: 'src/app.ts',
      digest: TEST_DIGEST_2,
      rawBytes: 0,
    })),
    openCurrentDiff: vi.fn<CodeCollabSessionFileProviderRuntime['openCurrentDiff']>(async () => ({
      status: 'ok',
      path: 'src/app.ts',
      oldSnapshot: {
        kind: 'text',
        text: { encoding: 'plain', text: 'one\n', rawBytes: 4 },
      },
      newSnapshot: {
        kind: 'text',
        text: { encoding: 'plain', text: 'one\ntwo\n', rawBytes: 8 },
      },
      add: 1,
      del: 0,
    })),
    openAllChangesDiff: vi.fn<CodeCollabSessionFileProviderRuntime['openAllChangesDiff']>(
      async () => ({
        status: 'ok',
        base: 'base',
        entries: [],
        truncated: false,
      })
    ),
    openTurnDiff: vi.fn<CodeCollabSessionFileProviderRuntime['openTurnDiff']>(async () => ({
      status: 'ok',
      path: 'src/app.ts',
      turnId: 'turn-1',
      oldSnapshot: {
        kind: 'text',
        text: { encoding: 'plain', text: 'turn old\n', rawBytes: 9 },
      },
      newSnapshot: {
        kind: 'text',
        text: { encoding: 'plain', text: 'turn new\n', rawBytes: 9 },
      },
      add: 1,
      del: 1,
    })),
    initDirectory: vi.fn<CodeCollabSessionFileProviderRuntime['initDirectory']>(async () => ({
      status: 'ok',
    })),
    lspDefinition: vi.fn<CodeCollabSessionFileProviderRuntime['lspDefinition']>(async () => ({
      status: 'unsupported',
      code: 'lsp_not_wired',
    })),
    lspReferences: vi.fn<CodeCollabSessionFileProviderRuntime['lspReferences']>(async () => ({
      status: 'unsupported',
      code: 'lsp_not_wired',
    })),
    ...overrides,
  };
}
