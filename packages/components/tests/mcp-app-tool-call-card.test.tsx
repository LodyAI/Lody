/** @vitest-environment jsdom */

import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { MessageContent, SessionId } from '@lody/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildAssistantTurnRenderLayout } from '../src/components/ai-gui/assistant-turn-render-blocks';
import { buildChatStreamItems } from '../src/components/ai-gui/build-chat-stream-items';
import { McpAppHostContext, type McpAppHost } from '../src/components/ai-gui/mcp-app/mcp-app-host';
import { McpAppToolCallCard } from '../src/components/ai-gui/mcp-app/mcp-app-tool-call-card';
import { SessionReadonlyContext } from '../src/components/ai-gui/session-readonly-context';
import { SessionChatStreamView } from '../src/components/ai-gui/view';
import { initI18n } from '../src/i18n';
import { createConversationViewFromHistory } from '../src/lib/conversation-view';
import { clearSavedScrollStates } from '../src/lib/conversation-scroll/saved-state';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type ToolCall = Extract<MessageContent, { type: 'tool_call' }>;

const appToolCall = (status: ToolCall['status'] = 'completed'): ToolCall => ({
  type: 'tool_call',
  toolCallId: 'call-1',
  title: 'mcp.synthetic.show_board',
  kind: 'execute',
  status,
  mcpApp: {
    server: 'synthetic',
    tool: 'show_board',
    resourceUri: 'ui://synthetic/board.html',
    appName: 'Synthetic Board',
  },
});

const fakeHost = (overrides: Partial<McpAppHost> = {}): McpAppHost => ({
  sandboxUrl: 'lody-mcp-app://sandbox/',
  load: vi.fn(async () => ({ toolInput: {}, toolResult: { content: [] } })),
  readResource: vi.fn(async (_toolCallId: string, uri: string) => ({
    contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: '<p>board</p>' }],
  })),
  callTool: vi.fn(async () => ({ content: [] })),
  ...overrides,
});

describe('MCP App tool call layout', () => {
  it('keeps a completed app call out of the work region but folds a failed one', () => {
    const completed = buildAssistantTurnRenderLayout(
      'turn',
      [{ type: 'text', text: 'Opening.' }, appToolCall(), { type: 'text', text: 'Here it is.' }],
      true
    );
    const appBlock = completed.blocks.find(
      (block) => block.kind === 'content' && block.entry.content.type === 'tool_call'
    );
    expect(appBlock).toBeDefined();
    expect(completed.workBlockKeys.has(appBlock!.key)).toBe(false);
    const failed = buildAssistantTurnRenderLayout(
      'turn',
      [appToolCall('failed'), { type: 'text', text: 'It failed.' }],
      true
    );
    expect(failed.blocks[0]?.kind).toBe('activity_group');
  });
});

type FakeResizeObserver = { callback: () => void; targets: Set<Element> };

describe('McpAppToolCallCard', () => {
  let root: Root;
  let container: HTMLDivElement;
  let resizeObservers: FakeResizeObserver[];

  beforeEach(async () => {
    await initI18n('en');
    resizeObservers = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly entry: FakeResizeObserver;
        constructor(callback: () => void) {
          this.entry = { callback, targets: new Set() };
          resizeObservers.push(this.entry);
        }
        observe(target: Element) {
          this.entry.targets.add(target);
        }
        unobserve(target: Element) {
          this.entry.targets.delete(target);
        }
        disconnect() {
          this.entry.targets.clear();
        }
      }
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    clearSavedScrollStates();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const render = async (node: ReactNode) => {
    await act(async () => root.render(node));
  };
  const withHost = (host: McpAppHost | null, child: ReactNode) =>
    createElement(McpAppHostContext.Provider, { value: host }, child);
  const card = (toolCall: ToolCall = appToolCall()) =>
    createElement(McpAppToolCallCard, { toolCall, app: toolCall.mcpApp! });
  const frame = () => container.querySelector('iframe');

  const expandTrigger = () => container.querySelector<HTMLButtonElement>('button[aria-expanded]');
  const fullscreenButton = () =>
    container.querySelector<HTMLButtonElement>('button[aria-label="Open full screen"]');
  const fullscreenDialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
  const expectUnavailable = () => {
    expect(container.textContent).toContain('App unavailable');
    expect(frame()).toBeNull();
    expect(fullscreenButton()).toBeNull();
  };

  it('shows the unavailable placeholder without a host, in read-only replay, or when loading fails', async () => {
    await render(withHost(null, card()));
    expectUnavailable();

    const readonlyHost = fakeHost();
    await render(
      createElement(
        SessionReadonlyContext.Provider,
        { value: { renderImage: () => null, renderFiles: () => null } },
        withHost(readonlyHost, card())
      )
    );
    expectUnavailable();
    expect(readonlyHost.load).not.toHaveBeenCalled();

    await render(
      withHost(fakeHost({ load: vi.fn(async () => Promise.reject(new Error('offline'))) }), card())
    );
    expectUnavailable();

    await render(
      withHost(
        fakeHost({
          readResource: vi.fn(async () => ({ contents: [{ uri: 'ui://x', text: '{}' }] })),
        }),
        card()
      )
    );
    expectUnavailable();
  });

  it('runs the app in an opaque-origin, permissionless sandbox served from the proxy', async () => {
    const host = fakeHost();
    await render(withHost(host, card()));
    const iframe = frame();
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe!.hasAttribute('credentialless')).toBe(true);
    expect(iframe!.getAttribute('allow')).toBe(
      "accelerometer 'none'; autoplay 'none'; camera 'none'; clipboard-read 'none'; " +
        "clipboard-write 'none'; display-capture 'none'; encrypted-media 'none'; " +
        "fullscreen 'none'; geolocation 'none'; gyroscope 'none'; microphone 'none'; midi 'none'"
    );
    expect(iframe!.getAttribute('src')).toBe('lody-mcp-app://sandbox/');
    expect(iframe!.getAttribute('title')).toBe('Synthetic Board');
    expect(iframe!.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(iframe!.getAttribute('data-testid')).toBe('mcp-app-frame');
    expect(host.readResource).toHaveBeenCalledWith('call-1', 'ui://synthetic/board.html');
  });

  it('loads the proxy only once the frame color scheme is in place, and holds it while mounted', async () => {
    let settle: () => void = () => {};
    let released = false;
    const host = fakeHost({
      acquireFrameColorScheme: () => ({
        ready: new Promise<void>((resolve) => {
          settle = resolve;
        }),
        release: () => {
          released = true;
        },
      }),
    });
    await render(withHost(host, card()));
    expect(frame()).toBeNull();
    await act(async () => settle());
    expect(frame()?.getAttribute('src')).toBe('lody-mcp-app://sandbox/');
    expect(released).toBe(false);
    await render(null);
    expect(released).toBe(true);
  });

  it('offers full screen only while a completed, loaded app is expanded', async () => {
    const runningHost = fakeHost();
    await render(withHost(runningHost, card(appToolCall('in_progress'))));
    expect(container.textContent).toContain('Opened Synthetic Board');
    expect(frame()).toBeNull();
    expect(fullscreenButton()).toBeNull();
    expect(runningHost.load).not.toHaveBeenCalled();

    let finishLoad: (value: Awaited<ReturnType<McpAppHost['load']>>) => void = () => {};
    const slowHost = fakeHost({
      load: vi.fn(
        () =>
          new Promise<Awaited<ReturnType<McpAppHost['load']>>>((resolve) => {
            finishLoad = resolve;
          })
      ),
    });
    await render(withHost(slowHost, card()));
    expect(fullscreenButton()).toBeNull();
    await act(async () => finishLoad({ toolInput: {}, toolResult: { content: [] } }));
    expect(fullscreenButton()).not.toBeNull();

    const running = frame();
    await act(async () => expandTrigger()!.click());
    expect(expandTrigger()!.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).toContain('Opened Synthetic Board');
    expect(frame()).toBe(running);
    expect(fullscreenButton()).toBeNull();
    await act(async () => expandTrigger()!.click());
    expect(frame()).toBe(running);
    expect(slowHost.load).toHaveBeenCalledTimes(1);
  });

  it('moves the app into full screen and reports its measured size, on resize too', async () => {
    let inlineWidth = 640.4;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function (this: HTMLElement) {
        if (this.closest('[role="dialog"]')) return { width: 1200.4, height: 800.6 } as DOMRect;
        return { width: inlineWidth, height: 0 } as DOMRect;
      }
    );
    await render(withHost(fakeHost(), card()));
    const iframe = frame()!;
    const received: Array<Record<string, unknown>> = [];
    const appWindow = { postMessage: (message: Record<string, unknown>) => received.push(message) };
    Object.defineProperty(iframe, 'contentWindow', { value: appWindow });
    const fromApp = (data: Record<string, unknown>) =>
      act(async () => {
        const event = new Event('message');
        Object.defineProperties(event, {
          data: { value: { jsonrpc: '2.0', ...data } },
          source: { value: appWindow },
          origin: { value: 'null' },
        });
        window.dispatchEvent(event);
        await Promise.resolve();
      });
    const contextChanges = () =>
      received
        .filter((message) => message.method === 'ui/notifications/host-context-changed')
        .map((message) => message.params);
    const resize = (target: Element) =>
      act(async () => {
        for (const observer of resizeObservers) {
          if (observer.targets.has(target)) observer.callback();
        }
      });

    await fromApp({ method: 'ui/notifications/sandbox-proxy-ready' });
    await fromApp({ id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26' } });
    const initialize = received.find((message) => message.id === 1)?.result as {
      hostContext: Record<string, unknown>;
    };
    expect(initialize.hostContext.containerDimensions).toEqual({ width: 640, maxHeight: 900 });
    await fromApp({ method: 'ui/notifications/initialized' });

    inlineWidth = 480;
    await resize(iframe.parentElement!);
    expect(contextChanges()).toEqual([{ containerDimensions: { width: 480, maxHeight: 900 } }]);

    await act(async () => fullscreenButton()!.click());
    expect(fullscreenDialog()!.contains(iframe)).toBe(true);
    expect(expandTrigger()!.getAttribute('aria-expanded')).toBe('true');
    expect(contextChanges().at(-1)).toEqual({
      displayMode: 'fullscreen',
      containerDimensions: { width: 1200, height: 801 },
    });

    await act(async () =>
      document.body
        .querySelector<HTMLButtonElement>('button[aria-label="Exit full screen"]')!
        .click()
    );
    expect(fullscreenDialog()).toBeNull();
    expect(contextChanges().at(-1)).toEqual({
      displayMode: 'inline',
      containerDimensions: { width: 480, maxHeight: 900 },
    });
  });

  it('renders the app card in place of the "Ran" row', async () => {
    const sessionId = 'mcp-app-session' as SessionId;
    const history = [
      {
        id: 'u',
        role: 'user',
        timestamp: '2026-09-30T00:00:00Z',
        items: [{ type: 'text', text: 'Show it' }],
      },
      {
        id: 'a',
        role: 'assistant',
        timestamp: '2026-09-30T00:00:01Z',
        items: [appToolCall(), { type: 'text', text: 'Board opened.' }],
        fileDiff: [],
        finished: true,
      },
    ];
    const view = createConversationViewFromHistory({
      sessionId,
      getHistory: () => history as never,
      subscribe: () => () => {},
    });
    const { items } = buildChatStreamItems(view, sessionId);
    view.dispose();
    await render(
      createElement(SessionChatStreamView, {
        items,
        sessionId,
        renderMessageRow: () => null,
        lastAssistantMessageId: 'a',
      })
    );
    expect(container.querySelector('[data-testid="mcp-app-tool-call"]')?.textContent).toContain(
      'Opened Synthetic Board'
    );
    expect(container.textContent).not.toContain('mcp.synthetic.show_board');
  });
});
