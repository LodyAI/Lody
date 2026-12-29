// @vitest-environment jsdom
import { act } from 'react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bugReportDialogOpenAtom, userAtom } from '@/atoms';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { BugReportDialogContainer } from '../src/components/bug-report/bug-report-dialog-container';
import { toastManager } from '@/lib/toast';
import { click, mount, one, press, step, type Mounted } from '../../ui/test/dom';

vi.mock('@/atoms', async () => {
  const { atom } = await import('jotai');
  return {
    bugReportDialogOpenAtom: atom(true),
    currentWorkspaceIdAtom: atom('workspace'),
    userAtom: atom({ id: 'reporter' }),
  };
});
vi.mock('@/atoms/runtime', async () => {
  const { atom } = await import('jotai');
  return { runtimeAtom: atom(null) };
});
const machineIndex = vi.hoisted(() => ({
  machines: new Map<string, { name: string }>(),
  online: new Set<string>(),
}));
vi.mock('@/hooks/use-visible-machine-metas', () => ({
  useVisibleMachineMetas: () => ({ machines: machineIndex.machines }),
}));
vi.mock('@/hooks/use-machine-online-status', () => ({
  useOnlineMachineIds: () => machineIndex.online,
}));
vi.mock('@/lib/auth-bootstrap', () => ({ readStoredAuthToken: () => 'session' }));
vi.mock('@/lib/chat-landing-defaults', () => ({ readChatLandingDefaults: () => null }));
vi.mock('@/lib/cloud-http-port', () => ({ requireCloudAuthBaseUrl: () => 'https://auth.test' }));
vi.mock('@/lib/client-log', () => ({
  buildClientLogUploadWithin: async () => null,
  recordClientLog: () => {},
}));
vi.mock('@/lib/client-diagnostics', () => ({
  collectClientDiagnostics: async () => 'client environment and errors',
}));
vi.mock('@/lib/electron', () => ({
  isElectronRenderer: () => false,
  isMacOSElectronRenderer: () => false,
  isWindowsElectronRenderer: () => false,
  useElectronFullscreen: () => false,
}));
const ipc = vi.hoisted(() => ({
  native: undefined as undefined | ((workspaceId: string) => Promise<unknown>),
}));
vi.mock('@/lib/electron-ipc-client', () => ({
  getIpcServices: () => (ipc.native ? { app: { collectNativeDiagnostics: ipc.native } } : null),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

let mounted: Mounted | undefined;
type Reported = Parameters<typeof toastManager.add>[0];
let reported: Reported[] = [];
beforeEach(() => {
  reported = [];
  vi.spyOn(toastManager, 'add').mockImplementation((toast) => {
    reported.push(toast);
    return toast.id ?? '';
  });
});
/** Follows the last toast back to the dialog, as its button does. */
const followToast = () =>
  step(() => reported.at(-1)!.actionProps!.onClick!({} as React.MouseEvent<HTMLButtonElement>));
const dialogOpen = () => document.querySelector('[role="dialog"]') !== null;
afterEach(async () => {
  vi.restoreAllMocks();
  await mounted?.unmount();
  mounted = undefined;
  vi.unstubAllGlobals();
  machineIndex.machines.clear();
  machineIndex.online.clear();
  ipc.native = undefined;
});

/** What the desktop's main process reports for an encrypted workspace. */
const NATIVE = {
  version: 1,
  switch: { workspaceMeta: true, encrypted: true, source: 'setting' },
  connection: 'connected',
  events: { hostLaunch: { count: 2, minutesAgo: [40, 3] } },
  workspace: {
    attached: true,
    liveTransport: 'sse',
    remotes: [
      {
        health: 'protection_blocked',
        pendingOutbox: 4,
        unsealedOutbox: 1,
        sealedOutbox: 3,
        blockedRooms: 1,
        blockedOpen: 1,
        blockedSeal: 0,
        openFailures: 2,
      },
    ],
  },
  hostLog: [{ minutesAgo: 40, event: 'start', closedDescriptors: 3 }],
};

function button(label: string) {
  const result = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (node) => node.textContent?.trim() === label
  );
  if (!result) throw new Error(`Missing button: ${label}`);
  return result;
}

async function setup(mode: 'ordinary' | 'e2ee' | 'unknown' = 'ordinary') {
  const requests: Array<{
    body: unknown;
    signal: AbortSignal | null | undefined;
    respond: (response: Response) => void;
  }> = [];
  let created = 0;
  const urls: string[] = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    urls.push(url);
    if (url.endsWith('/create')) {
      created += 1;
      return Promise.resolve(Response.json({ bugReportId: `report-${created}` }));
    }
    if (!url.endsWith('/client-diagnostics') && !url.endsWith('/native-diagnostics'))
      throw new Error(`Unexpected URL: ${url}`);
    // Deliberately ignore abort: a late adapter/server response must stay retired.
    return new Promise<Response>((respond) => {
      requests.push({ body: JSON.parse(String(init.body)), signal: init.signal, respond });
    });
  });
  const store = createStore();
  if (mode !== 'unknown')
    store.set(workspaceContentModeAtom, {
      accountId: 'reporter',
      workspaceSlug: 'workspace',
      workspaceId: 'workspace',
      descriptor: {
        workspaceId: 'workspace',
        contentMode: mode === 'e2ee' ? 'e2ee' : 'plaintext',
        contentModeVersion: 1,
      } as never,
    });
  mounted = await mount(
    <Provider store={store}>
      <button data-outside="">normal application action</button>
      <BugReportDialogContainer />
    </Provider>
  );
  const submit = async () => {
    await step(() => {
      const textarea = one('textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        textarea,
        'broken UI'
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(button('Submit report'));
  };
  return { store, requests, urls, submit, created: () => created };
}

it.each([
  ['e2ee', 'end-to-end encrypted'],
  ['unknown', 'not confirmed yet'],
] as const)(
  'files a %s workspace report as description only, with no machine logs or diagnostics',
  async (mode, notice) => {
    machineIndex.machines.set('machine-1', { name: 'online laptop' });
    machineIndex.online.add('machine-1');
    const { urls, submit } = await setup(mode);
    expect(document.querySelector('#bug-report-machine')).toBeNull();
    expect(document.body.textContent).toContain(notice);
    await submit();
    expect(urls).toEqual(['https://auth.test/api/bug-reports/create']);
    await followToast();
    expect(document.body.textContent).toContain('report-1');
    expect(document.body.textContent).not.toContain('client diagnostics');
    expect(document.body.textContent).not.toContain('Client diagnostics');
  }
);

it.each(['Close', 'cross', 'Escape', 'backdrop'])(
  'shows the saved ID and permits %s while diagnostics never respond',
  async (dismiss) => {
    const { store, requests, submit } = await setup();
    await submit();
    expect(store.get(bugReportDialogOpenAtom)).toBe(false);
    await followToast();
    expect(document.body.textContent).toContain('report-1');
    expect(document.body.textContent).toContain('Client diagnostics are uploading');
    if (dismiss === 'Close') await click(button('Close'));
    else if (dismiss === 'cross') await click(one('[role="dialog"] button[aria-label="Close"]'));
    else if (dismiss === 'Escape') await press('Escape');
    else await click(one('[role="presentation"][data-open]'));
    expect(store.get(bugReportDialogOpenAtom)).toBe(false);
    expect(requests[0]?.signal?.aborted).toBe(true);
    expect(one('[data-outside]').closest('[aria-hidden="true"], [inert]')).toBeNull();
  }
);

it('keeps the ID visible and retries only the same attachment after failure', async () => {
  const { requests, submit, created } = await setup();
  await submit();
  await followToast();
  await act(async () => requests[0]?.respond(new Response(null, { status: 502 })));
  expect(document.body.textContent).toContain('report-1');
  expect(document.body.textContent).toContain('Your report is saved');
  await click(button('Retry diagnostics'));
  expect(document.body.textContent).toContain('report-1');
  expect(requests.map((request) => request.body)).toEqual([
    {
      workspaceId: 'workspace',
      bugReportId: 'report-1',
      diagnostics: 'client environment and errors',
    },
    {
      workspaceId: 'workspace',
      bugReportId: 'report-1',
      diagnostics: 'client environment and errors',
    },
  ]);
  expect(created()).toBe(1);
  await act(async () => requests[1]?.respond(Response.json({ attached: true })));
  expect(document.body.textContent).toContain('Client diagnostics were uploaded.');
});

it('ignores a closed upload response after another report starts', async () => {
  const { store, requests, submit } = await setup();
  await submit();
  await act(async () => store.set(bugReportDialogOpenAtom, true));
  expect(one<HTMLTextAreaElement>('textarea').value).toBe('');
  await submit();
  await followToast();
  expect(document.body.textContent).toContain('report-2');
  await act(async () => requests[0]?.respond(Response.json({ attached: true })));
  expect(document.body.textContent).toContain('report-2');
  expect(document.body.textContent).not.toContain('report-1');
  expect(document.body.textContent).toContain('Client diagnostics are uploading');
});

it.each(['account loss', 'unmount'])('cancels and retires diagnostics on %s', async (retire) => {
  const { store, requests, submit } = await setup();
  await submit();
  if (retire === 'account loss') await act(async () => store.set(userAtom, null));
  else {
    await mounted?.unmount();
    mounted = undefined;
  }
  expect(requests[0]?.signal?.aborted).toBe(true);
  await act(async () => requests[0]?.respond(Response.json({ attached: true })));
  expect(document.body.textContent).not.toContain('report-1');
});

it('closes on submit and brings the typed report back when it fails', async () => {
  const { store, submit } = await setup('e2ee');
  let answer!: (response: Response) => void;
  vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => (answer = resolve)));
  await submit();
  expect(dialogOpen()).toBe(false);
  expect(store.get(bugReportDialogOpenAtom)).toBe(false);
  await act(async () => answer(Response.json({ error: 'offline' }, { status: 503 })));
  await followToast();
  expect(one<HTMLTextAreaElement>('textarea').value).toBe('broken UI');
  expect(button('Submit report').disabled).toBe(false);
});

describe('encrypted workspace native diagnostics', () => {
  const preview = async () => {
    await step(() => {});
    return document.querySelector('[data-native-diagnostics-preview]')?.textContent ?? null;
  };

  it('sends exactly the previewed diagnostics and never machine logs or client diagnostics', async () => {
    machineIndex.machines.set('machine-1', { name: 'online laptop' });
    machineIndex.online.add('machine-1');
    const asked: string[] = [];
    ipc.native = async (workspaceId) => {
      asked.push(workspaceId);
      return NATIVE;
    };
    const { urls, requests, submit } = await setup('e2ee');
    const shown = await preview();
    expect(asked).toEqual(['workspace']);
    expect(JSON.parse(shown!)).toEqual(NATIVE);
    expect(document.querySelector('#bug-report-machine')).toBeNull();
    await submit();
    expect(urls).toEqual([
      'https://auth.test/api/bug-reports/create',
      'https://auth.test/api/bug-reports/native-diagnostics',
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body).toEqual({
      workspaceId: 'workspace',
      bugReportId: 'report-1',
      diagnostics: shown,
    });
    requests[0]!.respond(Response.json({ attached: true }));
    await followToast();
    expect(document.body.textContent).toContain('Native engine diagnostics were uploaded.');
  });

  it('sends nothing but the description once the user unticks it', async () => {
    ipc.native = async () => NATIVE;
    const { urls, submit } = await setup('e2ee');
    expect(await preview()).not.toBeNull();
    await click(one('[role="checkbox"]'));
    await submit();
    expect(urls).toEqual(['https://auth.test/api/bug-reports/create']);
    await followToast();
    expect(document.body.textContent).toContain('report-1');
  });

  it('offers nothing for a workspace this desktop does not run on the engine', async () => {
    ipc.native = async () => ({
      ...NATIVE,
      switch: { workspaceMeta: false, encrypted: false, source: 'default' },
      workspace: { attached: false, remotes: [] },
    });
    const { urls, submit } = await setup('e2ee');
    expect(await preview()).toBeNull();
    await submit();
    expect(urls).toEqual(['https://auth.test/api/bug-reports/create']);
  });

  it('offers nothing when the diagnostics fall outside the protocol', async () => {
    ipc.native = async () => ({ ...NATIVE, workspaceId: 'ws-leaked-id' });
    const { urls, submit } = await setup('e2ee');
    expect(await preview()).toBeNull();
    await submit();
    expect(urls).toEqual(['https://auth.test/api/bug-reports/create']);
  });
});
