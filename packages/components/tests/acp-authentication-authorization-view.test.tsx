// @vitest-environment jsdom

import { act } from 'react';
import { Provider, createStore } from 'jotai';
import { localProbeAttemptedAtom, localProbeResultAtom } from '../src/atoms/local-probe';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getMachineRoomId,
  type AgentConfigId,
  type ClientToServer,
  type MachineAcpAuthenticationProgressMessage,
  type MachineAcpAuthenticateResponse,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom } from '../src/atoms/workspace-context';
import * as authenticationHook from '../src/hooks/use-machine-acp-authentication';
import * as machineFlock from '../src/hooks/use-machine-flock-rows';

import {
  AcpAuthenticationPanel,
  AcpAuthenticationAuthorizationView,
  AcpAuthenticationInteractionView,
  isAllowedAcpAuthorizationUrl,
} from '../src/components/settings/acp-authentication-panel';
import { initI18n } from '../src/i18n';

describe('AcpAuthenticationAuthorizationView', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('shows remote guidance only for remote builtin Sorbet', async () => {
    const store = createStore();
    store.set(localProbeAttemptedAtom, true);
    store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
    Object.defineProperty(window, '__LODY_ELECTRON__', { configurable: true, value: true });
    const renderPanel = async (machineId: string, agentType: string) => {
      await act(async () => {
        root.render(
          <Provider store={store}>
            <AcpAuthenticationPanel
              machineId={machineId as MachineId}
              cliType="builtin"
              agentType={agentType}
            />
          </Provider>
        );
      });
    };
    try {
      await renderPanel('remote', 'sorbet');
      expect(container.textContent).toContain('choose device sign-in');
      expect(container.textContent).toContain('localhost callback points to the remote machine');
      expect(container.textContent).not.toContain('Radius');
      await renderPanel('local', 'sorbet');
      expect(container.textContent).not.toContain('choose device sign-in');
      await renderPanel('remote', 'codex');
      expect(container.textContent).not.toContain('choose device sign-in');
    } finally {
      Reflect.deleteProperty(window, '__LODY_ELECTRON__');
    }
  });

  it.each([false, true])('recovers Google sign-in with unknown receipt=%s', async (unknown) => {
    const signInUrl = 'https://accounts.google.com/o/oauth2/auth?state=synthetic';
    let canOpen = true;
    const browser = vi.spyOn(window, 'open').mockImplementation((url) => {
      if (canOpen && url === signInUrl) return { opener: null } as Window;
      return null;
    });
    const store = createStore();
    const machineId = 'remote' as MachineId;
    const workspaceId = 'workspace' as WorkspaceId;
    const configId = 'provider-agy' as AgentConfigId;
    const redirect = 'https://antigravity.google/oauth-callback?code=synthetic';
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        protocolCapabilities: { acpAuthenticationInteractions: 2 },
      } as never,
    });
    let onProgress: ((progress: MachineAcpAuthenticationProgressMessage) => void) | undefined;
    const waiters = new Map<string, (value: MachineAcpAuthenticateResponse | null) => void>();
    let startRequestId: string | undefined;
    const submitted: string[] = [];
    const requestBase = { machineId, agentType: 'antigravity' };
    const respond = (
      requestId: string,
      disposition: MachineAcpAuthenticateResponse['disposition'],
      error?: string
    ) =>
      waiters.get(requestId)?.({
        type: 'machine/acp-authenticate_response',
        ...requestBase,
        requestId,
        success: disposition !== 'error',
        disposition,
        error,
      });
    const runtime = {
      workspaceId,
      subscribeMachineAcpAuthenticationProgress: (
        _machine: MachineId,
        _requestId: string,
        listener: typeof onProgress
      ) => {
        onProgress = listener;
        return () => {
          onProgress = undefined;
        };
      },
      waitForMachineAcpAuthenticateResponse: (_machine: MachineId, requestId: string) =>
        new Promise<MachineAcpAuthenticateResponse | null>((resolve) =>
          waiters.set(requestId, resolve)
        ),
      sendControl: (message: ClientToServer) => {
        expect(message).toMatchObject({ type: 'machine/acp-authenticate', machineId, workspaceId });
        if (message.type !== 'machine/acp-authenticate') return;
        if (message.action === 'start') {
          expect(message.configId).toBe(configId);
          startRequestId = message.requestId;
          queueMicrotask(() =>
            onProgress?.({
              type: 'machine/acp-authentication-progress',
              ...requestBase,
              requestId: message.requestId,
              status: 'authorization',
              authorizationUrl: signInUrl,
              acceptsAuthorizationCode: true,
            })
          );
        } else if (message.action === 'submit-code') {
          expect(message.authorizationCode).toBe(redirect);
          expect(message.authenticationRequestId).toBe(startRequestId);
          submitted.push(message.requestId);
        }
      },
    } as unknown as WorkspaceRuntime;
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(runtimeAtom, runtime);
    vi.spyOn(machineFlock, 'resyncMachineFlockRows').mockResolvedValue(undefined as never);
    await act(async () => {
      root.render(
        <Provider store={store}>
          <AcpAuthenticationPanel
            machineId={machineId}
            configId={configId}
            cliType="builtin"
            agentType="antigravity"
          />
        </Provider>
      );
    });
    const button = (label: string) =>
      Array.from(container.querySelectorAll('button')).find(
        (item) => item.textContent?.trim() === label
      );
    const signIn = button('Sign in with Google');
    expect(signIn?.disabled).toBe(false);
    await act(async () => signIn?.click());
    expect(browser.mock.calls.filter(([url]) => url === signInUrl)).toHaveLength(1);
    const reopen = button('Open authorization page');
    expect(reopen?.disabled).toBe(false);
    canOpen = false;
    await act(async () => reopen?.click());
    expect(browser.mock.calls.filter(([url]) => url === signInUrl)).toHaveLength(2);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not open the authorization page'
    );
    canOpen = true;
    await act(async () => reopen?.click());
    expect(browser.mock.calls.filter(([url]) => url === signInUrl)).toHaveLength(3);
    expect(container.querySelector('[role="alert"]')).toBeNull();

    const input = container.querySelector('input');
    expect(input?.type).toBe('password');
    expect(input?.placeholder).toBe('Paste the code or final redirect URL');
    expect(container.textContent).toContain(
      'After signing in, paste the authorization code or final URL here.'
    );
    expect(container.textContent).not.toContain('Only needed if');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        input,
        redirect
      );
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submit = button('Continue');
    expect(submit?.disabled).toBe(false);
    const pressEnter = (isComposing = false) =>
      input?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing })
      );
    await act(async () => pressEnter(true));
    expect(submitted).toHaveLength(0);
    await act(async () => {
      pressEnter();
      pressEnter();
    });
    expect(submitted).toHaveLength(1);
    expect(input?.readOnly).toBe(true);
    expect(submit?.disabled).toBe(true);
    await act(async () => pressEnter());
    expect(submitted).toHaveLength(1);

    const [submitRequestId] = submitted;
    if (!submitRequestId || !startRequestId) throw new Error('Missing sign-in requests');
    await act(async () => respond(submitRequestId, 'error', 'Could not send the result'));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not send the result'
    );
    expect(input?.readOnly).toBe(false);
    expect(input?.value).toBe(redirect);
    await act(async () => submit?.click());
    const [, retryRequestId] = submitted;
    if (!retryRequestId) throw new Error('Missing retry');
    if (unknown) {
      await act(async () => waiters.get(retryRequestId)?.(null));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'The response may have been received'
      );
      expect(button('Cancel')?.disabled).toBe(false);
      expect(button('Open authorization page')).toBeUndefined();
    } else {
      await act(async () => respond(retryRequestId, 'input-accepted'));
      expect(container.textContent).toContain('Submitted');
    }
    expect(container.textContent).not.toContain('Google sign-in completed');
    expect(container.querySelector('input')).toBeNull();
    await act(async () => respond(startRequestId, 'authenticated'));
    expect(container.textContent).toContain('Google sign-in completed');
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('ignores an old authenticated result after machine and config change', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    const store = createStore();
    store.set(
      machineMetaCacheAtom,
      Object.fromEntries(
        ['old', 'new'].map((id) => [
          getMachineRoomId(id as MachineId),
          {
            id,
            protocolCapabilities: { acpAuthenticationInteractions: 2 },
          },
        ])
      ) as never
    );
    let settle!: (value: MachineAcpAuthenticateResponse) => void;
    const promise = new Promise<MachineAcpAuthenticateResponse>((resolve) => {
      settle = resolve;
    });
    vi.spyOn(authenticationHook, 'useMachineAcpAuthentication').mockReturnValue({
      startAuthentication: () => ({ requestId: 'old-auth', promise }),
      cancelAuthentication: vi.fn(),
      submitAuthorizationCode: vi.fn(),
      submitAuthenticationInput: vi.fn(),
    });
    vi.spyOn(machineFlock, 'resyncMachineFlockRows').mockResolvedValue(undefined as never);
    const reconciled: string[] = [];
    const renderTarget = async (target: string) => {
      await act(async () => {
        root.render(
          <Provider store={store}>
            <AcpAuthenticationPanel
              machineId={target as MachineId}
              configId={`${target}-config` as AgentConfigId}
              cliType="builtin"
              agentType="codex"
              onAuthenticated={() => {
                reconciled.push(target);
              }}
              onAuthenticatedWithoutCapabilities={() => {
                reconciled.push(target);
              }}
            />
          </Provider>
        );
      });
    };
    await renderTarget('old');
    const start = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Sign in with')
    );
    expect(start?.disabled).toBe(false);
    await act(async () => {
      start?.click();
    });
    await renderTarget('new');
    await act(async () => {
      settle({
        type: 'machine/acp-authenticate_response',
        machineId: 'old' as MachineId,
        requestId: 'old-auth',
        agentType: 'codex',
        success: true,
        disposition: 'authenticated',
        capabilitiesRefreshed: false,
        error: 'Old verification failed',
      });
      await promise;
    });
    expect(reconciled).toEqual([]);
    expect(container.textContent).not.toContain('Old verification failed');
    expect(container.textContent).not.toContain('sign-in completed');
    expect(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Sign in with')
      )?.disabled
    ).toBe(false);
  });

  it.each([
    { progress: true, verified: true },
    { progress: true, verified: false },
    { progress: false, verified: true },
  ])(
    'handles authentication progress=$progress and verification=$verified',
    async ({ progress, verified }) => {
      vi.spyOn(window, 'open').mockReturnValue(null);
      const store = createStore();
      const machineId = 'local' as MachineId;
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(machineId)]: {
          id: machineId,
          protocolCapabilities: { acpAuthenticationInteractions: 2 },
        } as never,
      });
      let onProgress:
        | NonNullable<authenticationHook.MachineAcpAuthenticationArgs['onProgress']>
        | undefined;
      let resolveResponse!: (response: MachineAcpAuthenticateResponse) => void;
      const promise = new Promise<MachineAcpAuthenticateResponse>((resolve) => {
        resolveResponse = resolve;
      });
      vi.spyOn(authenticationHook, 'useMachineAcpAuthentication').mockReturnValue({
        startAuthentication: (args) => {
          onProgress = args.onProgress;
          return { requestId: 'auth-1', promise };
        },
        cancelAuthentication: vi.fn(),
        submitAuthorizationCode: vi.fn(),
        submitAuthenticationInput: vi.fn(),
      });
      vi.spyOn(machineFlock, 'resyncMachineFlockRows').mockResolvedValue(undefined as never);
      const onAuthenticated = vi.fn();
      let credentialsReconciled = false;
      await act(async () => {
        root.render(
          <Provider store={store}>
            <AcpAuthenticationPanel
              machineId={machineId}
              configId={'provider-1' as AgentConfigId}
              cliType="builtin"
              agentType="codex"
              onAuthenticated={onAuthenticated}
              onAuthenticatedWithoutCapabilities={() => {
                credentialsReconciled = true;
              }}
            />
          </Provider>
        );
      });
      const start = Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Sign in with')
      );
      expect(start?.disabled).toBe(false);
      await act(async () => {
        start?.click();
      });
      const base = {
        type: 'machine/acp-authentication-progress' as const,
        machineId,
        requestId: 'auth-1',
        agentType: 'codex',
      };
      await act(async () => {
        onProgress?.({
          ...base,
          status: 'authorization',
          authorizationUrl: 'https://example.test',
          requiresAuthorizationConsent: true,
          interactionId: 'consent-1',
        });
      });
      expect(container.textContent).toContain('Finish signing in');
      if (progress) {
        await act(async () => {
          onProgress?.({ ...base, status: 'authenticated' });
        });
        expect(container.textContent).toContain('Sign-in completed. Verifying provider');
        expect(container.textContent).not.toContain('Waiting for');
        expect(container.textContent).not.toContain('Finish signing in');
        expect(container.textContent).toContain('Cancel');
      } else {
        expect(container.textContent).toContain('Waiting for');
      }
      expect(onAuthenticated).not.toHaveBeenCalled();
      await act(async () => {
        resolveResponse({
          type: 'machine/acp-authenticate_response',
          machineId,
          requestId: 'auth-1',
          agentType: 'codex',
          success: true,
          disposition: 'authenticated',
          capabilitiesRefreshed: verified,
          ...(!verified ? { authRequired: true, error: 'Authentication required' } : {}),
        });
        await promise;
      });
      expect(container.textContent).not.toContain('Verifying provider');
      if (verified) {
        expect(container.textContent).toContain('sign-in completed');
        expect(onAuthenticated).toHaveBeenCalledOnce();
      } else {
        expect(credentialsReconciled).toBe(true);
        expect(container.textContent).toContain('Authentication required');
        expect(onAuthenticated).not.toHaveBeenCalled();
      }
    }
  );

  it('names the waiting step with the time spent so far', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-11-05T10:00:00Z'));
    try {
      vi.spyOn(window, 'open').mockReturnValue(null);
      const store = createStore();
      const machineId = 'local' as MachineId;
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(machineId)]: {
          id: machineId,
          protocolCapabilities: { acpAuthenticationInteractions: 2 },
        } as never,
      });
      vi.spyOn(authenticationHook, 'useMachineAcpAuthentication').mockReturnValue({
        startAuthentication: () => ({
          requestId: 'auth-1',
          promise: new Promise<MachineAcpAuthenticateResponse>(() => {}),
        }),
        cancelAuthentication: vi.fn(),
        submitAuthorizationCode: vi.fn(),
        submitAuthenticationInput: vi.fn(),
      });
      await act(async () => {
        root.render(
          <Provider store={store}>
            <AcpAuthenticationPanel
              machineId={machineId}
              configId={'provider-1' as AgentConfigId}
              cliType="builtin"
              agentType="codex"
            />
          </Provider>
        );
      });
      const start = () =>
        Array.from(container.querySelectorAll('button')).find((button) =>
          button.textContent?.includes('Sign in with')
        );
      await act(async () => {
        start()?.click();
      });
      const status = () => container.querySelector('[role="status"]');
      expect(status()?.textContent).toContain('Waiting for');
      expect(status()?.textContent).toContain('0:00');
      await act(async () => {
        vi.advanceTimersByTime(67_000);
      });
      expect(status()?.textContent).toContain('1:07');
      // Waiting is not an action, so it is not drawn as a button.
      expect(
        Array.from(container.querySelectorAll('button')).some((button) =>
          button.textContent?.includes('Waiting for')
        )
      ).toBe(false);

      expect(
        Array.from(container.querySelectorAll('button')).some(
          (button) => button.textContent?.trim() === 'Cancel'
        )
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lays sign-in methods out as rows and waits in the row that was chosen', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    const store = createStore();
    const machineId = 'local' as MachineId;
    const configId = 'lody-agent' as AgentConfigId;
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        protocolCapabilities: {
          acpAuthenticationInteractions: 2,
          acpAuthenticationMethodSelection: 1,
        },
        acpCapabilities: {
          [configId]: {
            cliType: 'builtin',
            agentType: 'sorbet',
            cacheVersion: 12,
            modes: [],
            models: [],
            fetchedAt: 1,
            authMethods: [
              {
                id: 'anthropic:oauth',
                name: 'Claude',
                description: 'Use your Claude subscription',
                type: 'agent',
              },
              { id: 'openai:oauth', name: 'ChatGPT', type: 'agent' },
            ],
          },
        },
      } as never,
    });
    const started: (string | undefined)[] = [];
    let onProgress: authenticationHook.MachineAcpAuthenticationArgs['onProgress'];
    vi.spyOn(authenticationHook, 'useMachineAcpAuthentication').mockReturnValue({
      startAuthentication: (args) => {
        started.push(args.methodId);
        onProgress = args.onProgress;
        return {
          requestId: 'auth-1',
          promise: new Promise<MachineAcpAuthenticateResponse>(() => {}),
        };
      },
      cancelAuthentication: vi.fn(),
      submitAuthorizationCode: vi.fn(),
      submitAuthenticationInput: vi.fn(),
    });
    await act(async () => {
      root.render(
        <Provider store={store}>
          <AcpAuthenticationPanel
            machineId={machineId}
            configId={configId}
            cliType="builtin"
            agentType="sorbet"
            layout="rows"
          />
        </Provider>
      );
    });
    const row = (name: string) =>
      Array.from(container.querySelectorAll('[data-auth-method-id]')).find((item) =>
        item.textContent?.includes(name)
      )!;
    const signIn = (name: string) =>
      Array.from(row(name).querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Sign in'
      );
    expect(row('Claude').textContent).toContain('Use your Claude subscription');
    expect(container.textContent).not.toContain('Choose a sign-in method');

    await act(async () => {
      signIn('ChatGPT')?.click();
    });
    expect(started).toEqual(['openai:oauth']);
    // The wait replaces the button the person pressed, in that row.
    expect(row('ChatGPT').querySelector('[role="status"]')?.textContent).toContain('0:00');
    expect(signIn('ChatGPT')).toBeUndefined();
    expect(
      Array.from(row('ChatGPT').querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Cancel'
      )
    ).toBe(true);
    expect(signIn('Claude')?.disabled).toBe(true);
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('ChatGPT');
    await act(async () =>
      onProgress?.({
        type: 'machine/acp-authentication-progress',
        machineId,
        requestId: 'auth-1',
        agentType: 'sorbet',
        status: 'input-required',
        interactionId: 'login-form',
        form: { fields: [{ id: 'key', type: 'secret', label: 'API key', required: true }] },
      })
    );
    expect(document.body.querySelector('[role="dialog"] input[type="password"]')).not.toBeNull();
  });

  it.each([true, false])(
    'starts the custom endpoint API key method with cached methods=%s',
    async (cached) => {
      const store = createStore();
      const machineId = 'local' as MachineId;
      const configId = 'lody-agent' as AgentConfigId;
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(machineId)]: {
          id: machineId,
          protocolCapabilities: {
            acpAuthenticationInteractions: 2,
            acpAuthenticationMethodSelection: 1,
          },
          acpCapabilities: {
            [configId]: {
              cliType: 'builtin',
              agentType: 'sorbet',
              cacheVersion: 12,
              modes: [],
              models: [],
              authMethods: [
                ...(cached
                  ? [{ id: 'sorbet:gateway:api_key', name: 'Gateway API key', type: 'agent' }]
                  : []),
                { id: 'sorbet:other:api_key', name: 'Other API key', type: 'agent' },
              ],
            },
          },
        } as never,
      });
      const started: (string | undefined)[] = [];
      let onProgress: authenticationHook.MachineAcpAuthenticationArgs['onProgress'];
      vi.spyOn(authenticationHook, 'useMachineAcpAuthentication').mockReturnValue({
        startAuthentication: (args) => {
          started.push(args.methodId);
          onProgress = args.onProgress;
          return {
            requestId: 'auth-1',
            promise: new Promise<MachineAcpAuthenticateResponse>(() => {}),
          };
        },
        cancelAuthentication: vi.fn(),
        submitAuthorizationCode: vi.fn(),
        submitAuthenticationInput: vi.fn(),
      });
      await act(async () =>
        root.render(
          <Provider store={store}>
            <AcpAuthenticationPanel
              machineId={machineId}
              configId={configId}
              cliType="builtin"
              agentType="sorbet"
              layout="action"
              onlyMethodId="sorbet:gateway:api_key"
            />
          </Provider>
        )
      );
      const action = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Add API key'
      );
      expect(action?.disabled).toBe(false);
      await act(async () => action?.click());
      expect(action?.getAttribute('aria-busy')).toBe('true');
      expect(action?.querySelector('[data-slot="spinner"]')).not.toBeNull();
      expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(
        'Add sorbet API key'
      );
      expect(started).toEqual(['sorbet:gateway:api_key']);
      expect(document.body.querySelector('[role="dialog"] [role="status"]')).not.toBeNull();
      await act(async () =>
        onProgress?.({
          type: 'machine/acp-authentication-progress',
          machineId,
          requestId: 'auth-1',
          agentType: 'sorbet',
          status: 'input-required',
          interactionId: 'key-form',
          message: 'Enter your API key',
          form: { fields: [{ id: 'key', type: 'secret', label: 'API key', required: true }] },
        })
      );
      expect(document.body.querySelector('[role="dialog"] input[type="password"]')).not.toBeNull();
    }
  );

  it('explains the remote return value when a code can be submitted', async () => {
    await act(async () => {
      root.render(
        <AcpAuthenticationAuthorizationView
          provider="Lody Agent"
          authorization={{
            authorizationUrl: 'https://example.test',
            acceptsAuthorizationCode: true,
          }}
          authorizationCode=""
          authorizationCodeSubmitted={false}
          submittingAuthorizationCode={false}
          userCodeCopied={false}
          onOpenAuthorization={vi.fn()}
          onCopyUserCode={vi.fn()}
          onAuthorizationCodeChange={vi.fn()}
          onSubmitAuthorizationCode={vi.fn()}
          manualAuthorizationResult
        />
      );
    });
    expect(container.textContent).toContain('Authorization code or URL');
    expect(container.querySelector('input')?.placeholder).toBe(
      'Paste the code or final redirect URL'
    );
    expect(container.textContent).toContain(
      'After signing in, paste the authorization code or final URL here.'
    );
    expect(container.textContent).not.toContain('returning automatically');
  });

  it('allows only HTTP(S) authorization pages', () => {
    expect(isAllowedAcpAuthorizationUrl('https://provider.example.test/oauth')).toBe(true);
    expect(isAllowedAcpAuthorizationUrl('http://127.0.0.1:8787/callback')).toBe(true);
    expect(isAllowedAcpAuthorizationUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedAcpAuthorizationUrl('file:///tmp/credential')).toBe(false);
    expect(isAllowedAcpAuthorizationUrl('not a url')).toBe(false);
  });

  it('renders ACP method selection and submits the selected method id', async () => {
    const onSubmit = vi.fn();
    await act(async () => {
      root.render(
        <AcpAuthenticationInteractionView
          interaction={{
            type: 'methods',
            interactionId: 'methods-1',
            methods: [
              { type: 'agent', id: 'oauth', name: 'Browser OAuth' },
              { type: 'terminal', id: 'terminal', name: 'Terminal login' },
            ],
          }}
          values={{}}
          submitting={false}
          onValuesChange={vi.fn()}
          onSubmit={onSubmit}
        />
      );
    });

    const oauth = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Browser OAuth')
    );
    await act(async () => oauth?.click());
    expect(onSubmit).toHaveBeenCalledWith({ action: 'accept', methodId: 'oauth' });
    expect(container.textContent).not.toContain('Terminal login');
  });

  it('renders text, secret, and select authentication fields without exposing secret input', async () => {
    const onSubmit = vi.fn();
    await act(async () => {
      root.render(
        <AcpAuthenticationInteractionView
          interaction={{
            type: 'form',
            interactionId: 'form-1',
            message: 'Complete provider sign-in',
            form: {
              fields: [
                { id: 'email', type: 'text', label: 'Email', required: true },
                { id: 'token', type: 'secret', label: 'Token', required: true },
                {
                  id: 'account',
                  type: 'select',
                  label: 'Account',
                  required: true,
                  options: [{ value: 'work', label: 'Work' }],
                },
              ],
            },
          }}
          values={{ email: 'user@example.com', token: 'hidden', account: 'work' }}
          submitting={false}
          onValuesChange={vi.fn()}
          onSubmit={onSubmit}
        />
      );
    });

    expect(container.querySelectorAll('input')[0]?.type).toBe('text');
    expect(container.querySelectorAll('input')[1]?.type).toBe('password');
    expect(container.querySelector('[role="combobox"]')?.textContent).toBe('Work');
    const continueButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Continue')
    );
    await act(async () => continueButton?.click());
    expect(onSubmit).toHaveBeenCalledWith({
      action: 'accept',
      content: { email: 'user@example.com', token: 'hidden', account: 'work' },
    });
  });

  function setupClipboardAndStore() {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => ({ opener: null }) as Window);
    const copiedTexts: string[] = [];
    Object.defineProperty(window, '__LODY_CLIPBOARD__', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
        readText: async () => copiedTexts.at(-1) ?? null,
      },
    });
    const store = createStore();
    const machineId = 'local-machine' as MachineId;
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        protocolCapabilities: { acpAuthenticationInteractions: 2 },
      } as never,
    });
    vi.spyOn(machineFlock, 'resyncMachineFlockRows').mockResolvedValue(undefined as never);
    const findButton = (label: string) =>
      Array.from(container.querySelectorAll('button')).find(
        (item) => item.textContent?.trim() === label
      );
    return { openSpy, copiedTexts, store, machineId, findButton };
  }

  it('offers Copy link and suppresses automatic browser launch when disableAutoOpenBrowser is true', async () => {
    const signInUrl = 'https://claude.ai/oauth/authorize?state=synthetic';
    const { openSpy, copiedTexts, store, machineId, findButton } = setupClipboardAndStore();
    const workspaceId = 'workspace' as WorkspaceId;
    const configId = 'provider-claude-isolated' as AgentConfigId;
    let onProgress: ((progress: MachineAcpAuthenticationProgressMessage) => void) | undefined;
    const runtime = {
      workspaceId,
      subscribeMachineAcpAuthenticationProgress: (
        _machine: MachineId,
        _requestId: string,
        listener: typeof onProgress
      ) => {
        onProgress = listener;
        return () => {
          onProgress = undefined;
        };
      },
      waitForMachineAcpAuthenticateResponse: () =>
        new Promise<MachineAcpAuthenticateResponse | null>(() => {}),
      sendControl: (message: ClientToServer) => {
        if (message.type !== 'machine/acp-authenticate') {
          throw new Error(`Unexpected message: ${message.type}`);
        }
        if (message.action === 'start') {
          queueMicrotask(() =>
            onProgress?.({
              type: 'machine/acp-authentication-progress',
              machineId,
              agentType: 'claude',
              requestId: message.requestId,
              status: 'authorization',
              authorizationUrl: signInUrl,
              acceptsAuthorizationCode: true,
            })
          );
        }
      },
    } as unknown as WorkspaceRuntime;
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(runtimeAtom, runtime);

    try {
      await act(async () => {
        root.render(
          <Provider store={store}>
            <AcpAuthenticationPanel
              machineId={machineId}
              configId={configId}
              cliType="builtin"
              agentType="claude"
              disableAutoOpenBrowser
            />
          </Provider>
        );
      });

      await act(async () => findButton('Sign in with Claude')?.click());

      expect(openSpy).not.toHaveBeenCalled();
      expect(container.textContent).toContain('Automatic browser launch is paused');

      await act(async () => findButton('Copy link')?.click());
      expect(copiedTexts).toEqual([signInUrl]);
      expect(findButton('Copied link')).toBeDefined();

      await act(async () => findButton('Open authorization page')?.click());
      expect(openSpy).toHaveBeenCalledWith(signInUrl, '_blank', 'noopener,noreferrer');
    } finally {
      Reflect.deleteProperty(window, '__LODY_CLIPBOARD__');
    }
  });

  it('authorizes URL consent and copies the link without opening the browser', async () => {
    const signInUrl = 'https://platform.minimaxi.com/oauth/device?user_code=ABCD1234';
    const { openSpy, copiedTexts, store, machineId, findButton } = setupClipboardAndStore();
    let onProgress: authenticationHook.MachineAcpAuthenticationArgs['onProgress'];
    const submitAuthenticationInput = vi.fn(async () => {});
    vi.spyOn(authenticationHook, 'useMachineAcpAuthentication').mockReturnValue({
      startAuthentication: (args) => {
        onProgress = args.onProgress;
        return {
          requestId: 'auth-minimax-1',
          promise: new Promise<MachineAcpAuthenticateResponse>(() => {}),
        };
      },
      cancelAuthentication: vi.fn(),
      submitAuthorizationCode: vi.fn(),
      submitAuthenticationInput,
    });

    try {
      await act(async () => {
        root.render(
          <Provider store={store}>
            <AcpAuthenticationPanel
              machineId={machineId}
              configId={'provider-minimax' as AgentConfigId}
              cliType="builtin"
              agentType="minimax"
              disableAutoOpenBrowser
            />
          </Provider>
        );
      });

      await act(async () => findButton('Sign in with MiniMax')?.click());
      await act(async () => {
        onProgress?.({
          type: 'machine/acp-authentication-progress',
          machineId,
          agentType: 'minimax',
          requestId: 'auth-minimax-1',
          status: 'authorization',
          authorizationUrl: signInUrl,
          userCode: 'ABCD1234',
          requiresAuthorizationConsent: true,
          interactionId: 'consent-minimax',
        });
      });

      expect(findButton('Authorize and copy link')).toBeDefined();
      expect(findButton('Authorize and open page')).toBeDefined();

      await act(async () => findButton('Authorize and copy link')?.click());
      expect(copiedTexts).toEqual([signInUrl]);
      expect(submitAuthenticationInput).toHaveBeenCalledWith({
        machineId,
        authenticationRequestId: 'auth-minimax-1',
        interactionId: 'consent-minimax',
        input: { action: 'accept' },
      });
      expect(openSpy).not.toHaveBeenCalled();
      expect(findButton('Copied link')).toBeDefined();
      expect(findButton('Open authorization page')).toBeDefined();
    } finally {
      Reflect.deleteProperty(window, '__LODY_CLIPBOARD__');
    }
  });

  it('completes authentication and invokes onAuthenticated without waiting on a stalled Machine Flock remote resync', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    const store = createStore();
    const machineId = 'local-stalled-flock' as MachineId;
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        protocolCapabilities: { acpAuthenticationInteractions: 2 },
      } as never,
    });
    let resolveResponse!: (response: MachineAcpAuthenticateResponse) => void;
    const promise = new Promise<MachineAcpAuthenticateResponse>((resolve) => {
      resolveResponse = resolve;
    });
    vi.spyOn(authenticationHook, 'useMachineAcpAuthentication').mockReturnValue({
      startAuthentication: () => ({ requestId: 'auth-stalled-flock', promise }),
      cancelAuthentication: vi.fn(),
      submitAuthorizationCode: vi.fn(),
      submitAuthenticationInput: vi.fn(),
    });
    // Simulate a stalled Cloud/Loro Streams syncOnce that never settles.
    const resyncSpy = vi
      .spyOn(machineFlock, 'resyncMachineFlockRows')
      .mockReturnValue(new Promise<void>(() => {}));
    const onAuthenticated = vi.fn();

    await act(async () => {
      root.render(
        <Provider store={store}>
          <AcpAuthenticationPanel
            machineId={machineId}
            configId={'provider-deepseek' as AgentConfigId}
            cliType="builtin"
            agentType="sorbet"
            onAuthenticated={onAuthenticated}
          />
        </Provider>
      );
    });

    const start = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Sign in')
    );
    await act(async () => start?.click());
    await act(async () => {
      resolveResponse({
        type: 'machine/acp-authenticate_response',
        machineId,
        requestId: 'auth-stalled-flock',
        agentType: 'sorbet',
        success: true,
        disposition: 'authenticated',
        capabilitiesRefreshed: true,
      });
      await promise;
    });

    expect(resyncSpy).toHaveBeenCalledOnce();
    expect(onAuthenticated).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('sign-in completed');
  });
});
