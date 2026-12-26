import { unexpectedE2eeWorkspaceOperation } from './fixtures/e2ee-workspaces';
import { afterEach, expect, it, vi } from 'vitest';
import { createStore, type PlatformSessionState } from '@lody/platform';
import {
  formatAttachmentWorkspaceAccessError,
  installAttachmentWorkspaceAccess,
  type AttachmentWorkspaceAccessOptions,
} from '../src/lib/attachment-workspace-access';
import {
  compressSessionImage,
  type CanonicalSessionImageFile,
} from '../src/lib/session-image-compression';
import { uploadSessionImage } from '../src/lib/session-image-upload';
import { uploadSessionFile } from '../src/lib/session-file-upload';
import {
  retainHostEncryptedEvidence,
  retainWorkspaceModeProof,
} from '../src/lib/e2ee-workspace-storage';
import { WorkspaceModeAdmissionTimeoutError } from '../src/providers/workspace-mode-admission';
import type { WorkspaceAdmissionDescriptor } from '@lody/cloud-api';
import type { WorkspaceId, SessionId } from '@lody/shared';

const workspaceId = 'workspace' as WorkspaceId;
const sessionId = 'session' as SessionId;
let remove: (() => void) | undefined;
afterEach(() => {
  remove?.();
  remove = undefined;
  localStorage.clear();
  vi.unstubAllGlobals();
});
const plain = { workspaceId, contentMode: 'plaintext', contentModeVersion: 1 } as const;
const encrypted = {
  workspaceId,
  contentMode: 'e2ee',
  contentModeVersion: 1,
  activation: 'control-only',
  genesisHash: 'a'.repeat(64),
  cryptoOrgId: 'a'.repeat(64),
} as const;
const authenticated = (id: string): PlatformSessionState => ({
  status: 'authenticated',
  user: { id } as never,
});

function fixture(
  describe: () => Promise<WorkspaceAdmissionDescriptor> = async () => plain,
  initialSession: PlatformSessionState = authenticated('account'),
  options?: AttachmentWorkspaceAccessOptions
) {
  const session = createStore(initialSession);
  remove = installAttachmentWorkspaceAccess(
    {
      identity: { session, signOut: async () => {} },
      e2eeWorkspaces: {
        describe,
        create: unexpectedE2eeWorkspaceOperation,
        deleteWorkspace: unexpectedE2eeWorkspaceOperation,
        history: unexpectedE2eeWorkspaceOperation,
      },
      workspaces: {
        state: createStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
        setActive: async () => {},
      },
    },
    options
  );
  const bodies: unknown[] = [];
  class Xhr {
    upload = {};
    responseType = '';
    response: unknown;
    status = 200;
    onload?: () => void;
    open() {}
    setRequestHeader() {}
    abort() {}
    send(body: unknown) {
      bodies.push(body);
      this.response = {
        image: {
          type: 'image',
          imageId: 'image',
          fileName: 'secret.png',
          mimeType: 'image/png',
          sizeBytes: 6,
        },
        file: {
          type: 'file',
          fileId: 'file',
          fileName: 'secret.txt',
          mimeType: 'text/plain',
          sizeBytes: 6,
          sha256: 'a'.repeat(64),
          textPreview: true,
          transport: 'r2',
          uploadedAt: 1,
        },
      };
      this.onload?.();
    }
  }
  vi.stubGlobal('XMLHttpRequest', Xhr);
  vi.stubGlobal('fetch', async (_input: unknown, init: RequestInit) => {
    bodies.push(init?.body);
    return new Response('', { status: 403 });
  });
  return { bodies, session };
}
const upload = (kind: 'image' | 'file', accountId?: string) =>
  kind === 'image'
    ? uploadSessionImage({
        accountId,
        content: { mode: 'plaintext' },
        workspaceId,
        sessionId,
        token: 'token',
        file: new File(['secret'], 'secret.png', {
          type: 'image/png',
        }) as CanonicalSessionImageFile,
      })
    : uploadSessionFile({
        accountId,
        content: { mode: 'plaintext' },
        workspaceId,
        sessionId,
        token: 'token',
        file: new File(['secret'], 'secret.txt', { type: 'text/plain' }),
        sha256: 'a'.repeat(64),
        textPreview: true,
      });

it.each(['image', 'file'] as const)(
  'withholds the %s body until an unknown mode is confirmed, then preserves ordinary uploads',
  async (kind) => {
    const started = Promise.withResolvers<void>();
    const result = Promise.withResolvers<WorkspaceAdmissionDescriptor>();
    const f = fixture(() => {
      started.resolve();
      return result.promise;
    });
    const sending = upload(kind);
    await started.promise;
    expect(f.bodies).toEqual([]);
    result.resolve(plain);
    const ready = await sending;
    expect('encryption' in ready).toBe(false);
    expect(f.bodies).toHaveLength(1);
    const body = f.bodies[0];
    const file = body instanceof FormData ? (body.get('file') as File) : (body as File);
    expect(await file.text()).toBe('secret');
  }
);

it.each(['image', 'file'] as const)(
  'sends no %s request body on encrypted or unconfirmed mode, including retry',
  async (kind) => {
    let result: WorkspaceAdmissionDescriptor | Error = new Error('offline');
    const f = fixture(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    await expect(upload(kind)).rejects.toThrow('offline');
    expect(f.bodies).toEqual([]);
    result = encrypted;
    await expect(upload(kind)).rejects.toThrow('e2ee_attachment_unprotected');
    expect(f.bodies).toEqual([]);
    result = plain;
    await expect(upload(kind)).rejects.toThrow();
    expect(f.bodies).toEqual([]);
  }
);

it.each(['account', 'other-account', 'other-workspace'] as const)(
  'uses only a matching retained plaintext proof (%s)',
  async (proof) => {
    const f = fixture(async () => {
      throw new Error('no live mode');
    });
    retainWorkspaceModeProof(
      localStorage,
      proof === 'other-account' ? 'other-account' : 'account',
      'slug',
      { ...plain, workspaceId: proof === 'other-workspace' ? 'elsewhere' : workspaceId }
    );
    if (proof === 'account')
      await expect(upload('image')).resolves.toMatchObject({ imageId: 'image' });
    else await expect(upload('image')).rejects.toThrow('no live mode');
    expect(f.bodies).toHaveLength(proof === 'account' ? 1 : 0);
  }
);

it('rejects a mode answer completing after account replacement without sending a body', async () => {
  const started = Promise.withResolvers<void>();
  const result = Promise.withResolvers<WorkspaceAdmissionDescriptor>();
  const f = fixture(() => {
    started.resolve();
    return result.promise;
  });
  const sending = upload('image');
  const rejected = expect(sending).rejects.toThrow();
  await started.promise;
  f.session.set(authenticated('other-account'));
  result.resolve(plain);
  await rejected;
  expect(f.bodies).toEqual([]);
});

it.each(['image', 'file'] as const)(
  'refuses an old-account %s draft even with a current plaintext proof',
  async (kind) => {
    const f = fixture();
    retainWorkspaceModeProof(localStorage, 'account', 'slug', plain);
    await expect(upload(kind, 'old-account')).rejects.toThrow('attachment_account_changed');
    expect(f.bodies).toEqual([]);
  }
);

it('keeps retained legacy admission usable without another mode request', async () => {
  const f = fixture(async () => {
    throw new Error('offline');
  });
  retainWorkspaceModeProof(localStorage, 'account', 'slug', {
    workspaceId,
    admission: 'legacy-unclassified',
  });
  await expect(upload('image')).resolves.toMatchObject({ imageId: 'image' });
  expect(await ((f.bodies[0] as FormData).get('file') as File).text()).toBe('secret');
});

it.each(['image', 'file'] as const)(
  'admits %s uploads from a retained proof while the session is loading for the same account',
  async (kind) => {
    const f = fixture(
      async () => {
        throw new Error('offline');
      },
      { status: 'loading' },
      { pendingAccountId: () => 'account' }
    );
    retainWorkspaceModeProof(localStorage, 'account', 'slug', plain);
    await expect(upload(kind, 'account')).resolves.toMatchObject(
      kind === 'image' ? { imageId: 'image' } : { fileId: 'file' }
    );
    expect(f.bodies).toHaveLength(1);
  }
);

it('rejects a retained plaintext proof while loading when another account has encrypted evidence', async () => {
  const f = fixture(
    async () => plain,
    { status: 'loading' },
    { pendingAccountId: () => 'account' }
  );
  retainWorkspaceModeProof(localStorage, 'account', 'slug', plain);
  retainHostEncryptedEvidence(localStorage, 'other-account', workspaceId, 'b'.repeat(64));
  await expect(upload('image', 'account')).rejects.toThrow('e2ee_attachment_unprotected');
  expect(f.bodies).toEqual([]);
});

it('waits for a loading session to authenticate before describing an unknown workspace', async () => {
  const described = Promise.withResolvers<WorkspaceAdmissionDescriptor>();
  const describeStarted = Promise.withResolvers<void>();
  let refreshTriggered = false;
  const f = fixture(
    () => {
      describeStarted.resolve();
      return described.promise;
    },
    { status: 'loading' },
    {
      pendingAccountId: () => 'account',
      refreshSession: () => {
        refreshTriggered = true;
      },
    }
  );
  const sending = upload('image', 'account');
  expect(refreshTriggered).toBe(true);
  expect(f.bodies).toEqual([]);
  f.session.set(authenticated('account'));
  await describeStarted.promise;
  expect(f.bodies).toEqual([]);
  described.resolve(plain);
  await expect(sending).resolves.toMatchObject({ imageId: 'image' });
  expect(f.bodies).toHaveLength(1);
});

it.each([
  [
    'unauthenticated',
    { status: 'unauthenticated' } as PlatformSessionState,
    'attachment_workspace_mode_unverified',
  ],
  ['other-account', authenticated('other-account'), 'attachment_account_changed'],
] as const)(
  'aborts an unknown-workspace wait without sending bytes when a loading session resolves to %s',
  async (_label, nextState, expectedError) => {
    const f = fixture(async () => plain, { status: 'loading' });
    const sending = upload('image', 'account');
    const rejected = expect(sending).rejects.toThrow(expectedError);
    f.session.set(nextState);
    await rejected;
    expect(f.bodies).toEqual([]);
  }
);

it('refuses an old-account draft immediately when loading preserves a different account', async () => {
  const f = fixture(
    async () => plain,
    { status: 'loading' },
    { pendingAccountId: () => 'new-account' }
  );
  retainWorkspaceModeProof(localStorage, 'old-account', 'slug', plain);
  await expect(upload('image', 'old-account')).rejects.toThrow('attachment_account_changed');
  expect(f.bodies).toEqual([]);
});

it.each(['image', 'file'] as const)(
  'admits %s uploads immediately from a retained proof during an uncertain unauthenticated session for the same account',
  async (kind) => {
    const f = fixture(
      async () => {
        throw new Error('offline');
      },
      { status: 'unauthenticated', uncertain: true },
      { pendingAccountId: () => 'account' }
    );
    retainWorkspaceModeProof(localStorage, 'account', 'slug', plain);
    await expect(upload(kind, 'account')).resolves.toMatchObject(
      kind === 'image' ? { imageId: 'image' } : { fileId: 'file' }
    );
    expect(f.bodies).toHaveLength(1);
  }
);

it('rejects a retained plaintext proof during an uncertain unauthenticated session when any account has encrypted evidence', async () => {
  const f = fixture(
    async () => plain,
    { status: 'unauthenticated', uncertain: true },
    { pendingAccountId: () => 'account' }
  );
  retainWorkspaceModeProof(localStorage, 'account', 'slug', plain);
  retainHostEncryptedEvidence(localStorage, 'other-account', workspaceId, 'b'.repeat(64));
  await expect(upload('image', 'account')).rejects.toThrow('e2ee_attachment_unprotected');
  expect(f.bodies).toEqual([]);
});

it('rejects a confirmed unauthenticated session immediately even with a retained plaintext proof', async () => {
  const f = fixture(
    async () => plain,
    { status: 'unauthenticated' },
    { pendingAccountId: () => 'account' }
  );
  retainWorkspaceModeProof(localStorage, 'account', 'slug', plain);
  await expect(upload('image', 'account')).rejects.toThrow('attachment_workspace_mode_unverified');
  expect(f.bodies).toEqual([]);
});

it('recovers from an uncertain unauthenticated session once refresh authenticates', async () => {
  let refreshed = false;
  const f = fixture(
    async () => plain,
    { status: 'unauthenticated', uncertain: true },
    {
      refreshSession: () => {
        refreshed = true;
      },
    }
  );
  const sending = upload('image', 'account');
  expect(refreshed).toBe(true);
  expect(f.bodies).toEqual([]);
  f.session.set(authenticated('account'));
  await expect(sending).resolves.toMatchObject({ imageId: 'image' });
  expect(f.bodies).toHaveLength(1);
});

it('aborts an uncertain unauthenticated wait immediately on confirmed sign-out', async () => {
  const f = fixture(async () => plain, { status: 'unauthenticated', uncertain: true });
  const sending = upload('image', 'account');
  const rejected = expect(sending).rejects.toThrow('attachment_workspace_mode_unverified');
  f.session.set({ status: 'unauthenticated' });
  await rejected;
  expect(f.bodies).toEqual([]);
});

it('canonicalizes mislabeled JPEG-as-PNG bytes in FormData and rejects disguised non-images before upload', async () => {
  const f = fixture();
  const jpegBytes = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  ]);
  const prepared = await compressSessionImage(
    new File([jpegBytes], 'qq.png', { type: 'image/png' })
  );
  expect(prepared.kind).toBe('kept');
  if (prepared.kind !== 'kept') throw new Error('expected kept');
  await uploadSessionImage({
    content: { mode: 'plaintext' },
    workspaceId,
    sessionId,
    token: 'token',
    file: prepared.file,
  });
  expect(f.bodies).toHaveLength(1);
  const sent = (f.bodies[0] as FormData).get('file') as File;
  expect(sent.name).toBe('qq.jpg');
  expect(sent.type).toBe('image/jpeg');

  f.bodies.length = 0;
  const disguised = await compressSessionImage(
    new File(['%PDF-1.7 fake'], 'evil.png', { type: 'image/png' })
  );
  expect(disguised).toMatchObject({ kind: 'fallback-file', reason: 'unsupported-type' });
  expect(f.bodies).toEqual([]);
});

it('maps attachment workspace access failures to localized copy without leaking raw codes', () => {
  const translate = (key: string) => `translated:${key}`;
  expect(
    formatAttachmentWorkspaceAccessError(
      new Error('attachment_workspace_mode_unverified'),
      translate
    )
  ).toBe('translated:sessions.sendError.attachmentConnectionRequired');
  expect(
    formatAttachmentWorkspaceAccessError(new WorkspaceModeAdmissionTimeoutError(), translate)
  ).toBe('translated:sessions.sendError.attachmentConnectionRequired');
  expect(
    formatAttachmentWorkspaceAccessError(new Error('attachment_account_changed'), translate)
  ).toBe('translated:sessions.sendError.attachmentAccountChanged');
  expect(formatAttachmentWorkspaceAccessError(new Error('other_failure'), translate)).toBeNull();
});
