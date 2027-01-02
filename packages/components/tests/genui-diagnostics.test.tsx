// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenuiDiagnostic } from '@lody/genui';
import {
  buildSessionTurnInputConfig,
  compactRedundantUserTurnInputBlocks,
  resolveSessionAuthoredText,
  resolveSessionExecutionInputBlocks,
  type SessionInputBlock,
} from '@lody/shared';
import {
  appendGenuiDiagnosticsNote,
  createGenuiDiagnosticsQueue,
  createStoredGenuiFingerprintStore,
  type GenuiSurfaceReport,
} from '../src/components/ai-gui/genui/genui-diagnostics';
import {
  createGenuiCapabilities,
  resolveGenuiDownloadMimeType,
  resolveGenuiOpenFileTarget,
  sanitizeGenuiDownloadFilename,
} from '../src/components/ai-gui/genui/genui-capabilities';
import { GenuiCapabilitiesContext } from '../src/components/ai-gui/genui/genui-capabilities-context';
import { GenuiDiagnosticsContext } from '../src/components/ai-gui/genui/genui-diagnostics-context';
import { GenuiStateContext } from '../src/components/ai-gui/genui/genui-state-context';
import {
  GENUI_HTML_CHANNEL,
  buildGenuiHtmlDocument,
  createGenuiHtmlActiveRegistry,
} from '../src/components/ai-gui/genui/genui-html-document';
import { GenuiHtmlSurface } from '../src/components/ai-gui/genui/genui-html-surface';
import {
  appendGenuiStateNote,
  createGenuiStateTracker,
} from '../src/components/ai-gui/genui/genui-state-feedback';
import { GenuiSurfaceScopeContext } from '../src/components/ai-gui/genui/genui-surface-scope-context';
import { MarkdownRenderer } from '../src/components/ai-gui/markdown-renderer';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n();

const { createGenuiSurfaceStateStore, defaultGenuiSurfaceStateStore, GenuiSurface } =
  await import('../src/components/ai-gui/genui/genui-surface');

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const diagnostic = (phase: GenuiDiagnostic['phase'], message: string): GenuiDiagnostic => ({
  phase,
  message,
});

describe('createGenuiDiagnosticsQueue', () => {
  it('queues nothing for a surface without diagnostics', () => {
    const queue = createGenuiDiagnosticsQueue();
    expect(queue.record({ surfaceKey: 'genui@1', code: '<Card />', diagnostics: [] })).toBe(false);
    expect(queue.formatNote()).toBeNull();
    expect(queue.pendingSurfaces).toBe(0);
  });

  it('deduplicates the same broken surface across repeated reports', () => {
    const queue = createGenuiDiagnosticsQueue();
    const report: GenuiSurfaceReport = {
      surfaceKey: 'genui@10',
      code: '<Card><Progres /></Card>',
      diagnostics: [diagnostic('catalog', "unknown component 'Progres'")],
    };
    expect(queue.record(report)).toBe(true);
    expect(queue.record(report)).toBe(false);
    expect(queue.record({ ...report, diagnostics: [...report.diagnostics] })).toBe(false);
    expect(queue.pendingSurfaces).toBe(1);
    const note = queue.formatNote() ?? '';
    expect(note.match(/unknown component 'Progres'/g)).toHaveLength(1);
  });

  it('treats new diagnostics or a changed fence body as a new failure', () => {
    const queue = createGenuiDiagnosticsQueue();
    queue.record({
      surfaceKey: 'genui@10',
      code: '<Card><Progres /></Card>',
      diagnostics: [diagnostic('catalog', "unknown component 'Progres'")],
    });
    expect(
      queue.record({
        surfaceKey: 'genui@10',
        code: '<Card><Progress /></Card>',
        diagnostics: [diagnostic('catalog', "unknown component 'Progress'")],
      })
    ).toBe(true);
    expect(
      queue.record({
        surfaceKey: 'genui@10',
        code: '<Card><Progres /></Card>',
        diagnostics: [
          diagnostic('catalog', "unknown component 'Progres'"),
          diagnostic('eval', 'boom'),
        ],
      })
    ).toBe(true);
    expect(queue.pendingSurfaces).toBe(3);
  });

  it('bounds diagnostics per surface and surfaces per note', () => {
    const queue = createGenuiDiagnosticsQueue({
      maxSurfaces: 2,
      maxDiagnosticsPerSurface: 2,
      maxMessageChars: 24,
      maxExcerptChars: 20,
    });
    expect(
      queue.record({
        surfaceKey: 'genui@1',
        code: `<Card>${'x'.repeat(80)}</Card>`,
        diagnostics: [
          diagnostic('catalog', "unknown component 'Alpha'"),
          diagnostic('catalog', "unknown component 'Beta'"),
          diagnostic('catalog', "unknown component 'Gamma'"),
        ],
      })
    ).toBe(true);
    queue.record({
      surfaceKey: 'genui@2',
      code: '<Card><Beta /></Card>',
      diagnostics: [diagnostic('catalog', "unknown component 'Beta'")],
    });
    queue.record({
      surfaceKey: 'genui@3',
      code: '<Card><Gamma /></Card>',
      diagnostics: [diagnostic('catalog', "unknown component 'Gamma'")],
    });
    const note = queue.formatNote() ?? '';
    expect(queue.pendingSurfaces).toBe(2);
    expect(note).not.toContain("unknown component 'Gamma'");
    expect(note).toContain('(1 more failed fence omitted.)');
    expect(note).toContain('…');
  });

  it('truncates the whole note to the prompt budget', () => {
    const queue = createGenuiDiagnosticsQueue({ maxPromptChars: 120 });
    queue.record({
      surfaceKey: 'genui@1',
      code: '<Card><Alpha /><Beta /><Gamma /></Card>',
      diagnostics: [
        diagnostic('catalog', "unknown component 'Alpha'"),
        diagnostic('catalog', "unknown component 'Beta'"),
      ],
    });
    const note = queue.formatNote() ?? '';
    expect(note.length).toBeLessThanOrEqual(120);
    expect(note.endsWith('…')).toBe(true);
  });

  it('formats an actionable note naming the fence, phase, error and source', () => {
    const queue = createGenuiDiagnosticsQueue();
    queue.record({
      surfaceKey: 'genui@1284',
      code: '<Card>\n  <Progress value={missing} />\n</Card>',
      diagnostics: [diagnostic('eval', 'Unknown identifier missing')],
    });
    const note = queue.formatNote() ?? '';
    expect(note).toContain('genui@1284');
    expect(note).toContain('eval: Unknown identifier missing');
    expect(note).toContain('<Progress value={missing} />');
    expect(note).toContain('host-generated, not from the user');
  });

  it('clears pending failures without forgetting the dedupe fingerprints', () => {
    const queue = createGenuiDiagnosticsQueue();
    const report: GenuiSurfaceReport = {
      surfaceKey: 'genui@10',
      code: '<Card><Text>{missing}</Text></Card>',
      diagnostics: [diagnostic('eval', 'Unknown identifier missing')],
    };
    queue.record(report);
    queue.clear();
    expect(queue.formatNote()).toBeNull();
    expect(queue.pendingSurfaces).toBe(0);
    expect(queue.record(report)).toBe(false);
    expect(queue.formatNote()).toBeNull();
  });
});

describe('appendGenuiDiagnosticsNote', () => {
  it('leaves the prompt alone without a note', () => {
    expect(appendGenuiDiagnosticsNote('hello', null)).toBe('hello');
  });

  it('appends the note after the user text under a separator', () => {
    expect(appendGenuiDiagnosticsNote('hello', 'Lody render feedback')).toBe(
      'hello\n\n---\nLody render feedback'
    );
    expect(appendGenuiDiagnosticsNote('  ', 'Lody render feedback')).toBe('Lody render feedback');
  });
});

describe('next-turn execution prompt', () => {
  it('delivers the note to the agent while the user sees only their authored text', () => {
    const inputBlocks: SessionInputBlock[] = [{ type: 'text', text: 'Build a counter' }];
    const note = 'Lody render feedback: fence genui@10 failed.';
    const config = buildSessionTurnInputConfig({
      inputBlocks,
      prompt: appendGenuiDiagnosticsNote('Build a counter', note),
      cliType: 'builtin',
      agentType: 'claude',
    });
    // Authored text (display, copy, title, edit-and-resend) is untouched.
    expect(resolveSessionAuthoredText(config)).toBe('Build a counter');
    expect(compactRedundantUserTurnInputBlocks(config, inputBlocks)?.inputBlocks).toEqual(
      inputBlocks
    );
    // Execution keeps the user's text and carries the host note.
    const executionText = resolveSessionExecutionInputBlocks(config)
      .filter(
        (block): block is Extract<SessionInputBlock, { type: 'text' }> => block.type === 'text'
      )
      .map((block) => block.text)
      .join('\n\n');
    expect(executionText).toBe(`Build a counter\n\n---\n${note}`);
  });
});

describe('createStoredGenuiFingerprintStore', () => {
  const createStorage = () => {
    const values = new Map<string, string>();
    return {
      values,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
  };

  it('keeps fingerprints across a reload and bounds the stored set', () => {
    const storage = createStorage();
    const first = createStoredGenuiFingerprintStore('lody:test', {
      storage,
      maxFingerprints: 2,
    });
    first.add('a');
    first.add('b');
    first.add('c');
    const reloaded = createStoredGenuiFingerprintStore('lody:test', {
      storage,
      maxFingerprints: 2,
    });
    expect(reloaded.has('a')).toBe(false);
    expect(reloaded.has('b')).toBe(true);
    expect(reloaded.has('c')).toBe(true);
    expect(JSON.parse(storage.values.get('lody:test') ?? '[]')).toEqual(['b', 'c']);
  });

  it('falls back to memory when storage is unavailable or corrupt', () => {
    const broken = {
      getItem: () => '{not json',
      setItem: () => {
        throw new Error('quota');
      },
    };
    const store = createStoredGenuiFingerprintStore('lody:test', { storage: broken });
    expect(store.has('x')).toBe(false);
    expect(() => store.add('x')).not.toThrow();
    expect(store.has('x')).toBe(true);
  });
});

describe('GenuiSurface diagnostics reporting', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  const mount = async (
    code: string,
    options: {
      surfaceId?: string;
      streaming?: boolean;
      report?: (r: GenuiSurfaceReport) => void;
    } = {}
  ) => {
    const reports: GenuiSurfaceReport[] = [];
    const report = options.report ?? ((entry: GenuiSurfaceReport) => void reports.push(entry));
    const element = withTestI18n(
      createElement(GenuiSurface, {
        code,
        surfaceId: options.surfaceId ?? 'genui@10',
        streaming: options.streaming ?? false,
        fallback: createElement('pre', null, code),
      }),
      testI18n
    );
    await act(async () => {
      root?.render(createElement(GenuiDiagnosticsContext.Provider, { value: report }, element));
    });
    return { reports, element, report };
  };

  const remount = async (
    element: ReturnType<typeof createElement>,
    report: (r: GenuiSurfaceReport) => void
  ) => {
    await act(async () => root?.unmount());
    root = createRoot(container!);
    await act(async () => {
      root?.render(createElement(GenuiDiagnosticsContext.Provider, { value: report }, element));
    });
  };

  it('reports an unknown catalog tag with the offending tag', async () => {
    const { reports } = await mount('<Card><Progres value={1} /></Card>');
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      surfaceKey: 'genui@10',
      code: '<Card><Progres value={1} /></Card>',
    });
    expect(reports[0]!.diagnostics).toEqual([
      { phase: 'catalog', message: "unknown component 'Progres'" },
    ]);
  });

  it('reports a JSX parse error', async () => {
    const { reports } = await mount('<Card><Row></Card>');
    expect(reports).toHaveLength(1);
    expect(reports[0]!.diagnostics.some((item) => item.phase === 'jsx')).toBe(true);
  });

  it('reports a malformed {@state} directive', async () => {
    const { reports } = await mount('{@state const [value] = useState(1)}\n<Card />');
    expect(reports).toHaveLength(1);
    expect(reports[0]!.diagnostics.some((item) => item.phase === 'state')).toBe(true);
  });

  it('reports an expression evaluation error', async () => {
    const { reports } = await mount('<Card><Text>{missingValue + 1}</Text></Card>');
    expect(reports).toHaveLength(1);
    expect(reports[0]!.diagnostics.some((item) => item.phase === 'eval')).toBe(true);
  });

  it('never reports while the fence is still streaming, then reports once it settles', async () => {
    const code = '<Card><Progres /></Card>';
    const { reports, element, report } = await mount(code, { streaming: true });
    expect(reports).toHaveLength(0);
    // Per-chunk partial compiles keep streaming; nothing is reported until commit.
    await act(async () => {
      root?.render(
        createElement(
          GenuiDiagnosticsContext.Provider,
          { value: report },
          withTestI18n(
            createElement(GenuiSurface, {
              code: '<Card><Progres />',
              surfaceId: 'genui@10',
              streaming: true,
              fallback: createElement('pre'),
            }),
            testI18n
          )
        )
      );
    });
    expect(reports).toHaveLength(0);
    await act(async () => {
      root?.render(
        createElement(
          GenuiDiagnosticsContext.Provider,
          { value: report },
          withTestI18n(
            createElement(GenuiSurface, {
              code,
              surfaceId: 'genui@10',
              streaming: false,
              fallback: createElement('pre'),
            }),
            testI18n
          )
        )
      );
    });
    expect(reports).toHaveLength(1);
    void element;
  });

  it('does not report a healthy surface', async () => {
    const { reports } = await mount('<Card><Text>Hello</Text></Card>');
    expect(reports).toHaveLength(0);
  });

  it('renders an accessible GenuiErrorView with heading icon and diagnostic lines when no fallback is provided', async () => {
    await act(async () => {
      root?.render(
        withTestI18n(
          createElement(GenuiSurface, {
            code: '<Card><Progres /></Card>',
            surfaceId: 'genui@error-view',
          }),
          testI18n
        )
      );
    });

    const alert = container?.querySelector('[data-genui-error][role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(alert?.textContent).toContain('This block could not be rendered.');
    expect(alert?.textContent).toContain("catalog: unknown component 'Progres'");
  });

  it('deduplicates a remounted broken surface through the queue', async () => {
    const queue = createGenuiDiagnosticsQueue();
    const code = '<Card><Progres /></Card>';
    const { element } = await mount(code, { report: queue.record });
    expect(queue.pendingSurfaces).toBe(1);
    await remount(element, queue.record);
    expect(queue.pendingSurfaces).toBe(1);
    const note = queue.formatNote() ?? '';
    expect(note.match(/unknown component 'Progres'/g)).toHaveLength(1);
  });
});

describe('GenuiSurface rendering and scope isolation', () => {
  const COUNTER_CODE = [
    '{@state const [count, setCount] = useState(0)}',
    '<Card>',
    '  <Text>Count: {count}</Text>',
    '  <Button onClick={() => setCount((c) => c + 1)}>Increment</Button>',
    '</Card>',
  ].join('\n');
  const COUNTER_MARKDOWN = `\`\`\`genui\n${COUNTER_CODE}\n\`\`\``;

  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    defaultGenuiSurfaceStateStore.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    defaultGenuiSurfaceStateStore.clear();
  });

  const marker =
    '\uE200genui\uE202{"display_automation":{"automation_id":"Automation_demo"}}\uE201';

  it('renders a Codex automation marker as a label without its payload or task ID', async () => {
    const text = `Scheduled.\n\n${marker}\n\n**Next**: ${marker}.`;
    await act(async () => {
      root?.render(withTestI18n(createElement(MarkdownRenderer, { text }), testI18n));
    });

    expect([...container!.querySelectorAll('p')].map((paragraph) => paragraph.textContent)).toEqual(
      ['Scheduled.', 'Scheduled task', 'Next: Scheduled task.']
    );
    expect(container!.querySelector('strong')?.textContent).toBe('Next');
  });

  it('leaves Codex automation examples in code and unrelated markers literal', async () => {
    const unknown = marker.replace('display_automation', 'display_other');
    const text = `\`${marker}\`\n\n\`\`\`text\n${marker}\n\`\`\`\n\n${unknown}`;
    await act(async () => {
      root?.render(withTestI18n(createElement(MarkdownRenderer, { text }), testI18n));
    });

    expect(container!.textContent?.split(marker)).toHaveLength(3);
    expect(container!.textContent).toContain(unknown);
  });

  it('bounds unmounted surface state with LRU eviction while pinning mounted surfaces', () => {
    const store = createGenuiSurfaceStateStore({ maxEntries: 2 });
    const a = store.get('a');
    a.declare('count', 1);
    const releaseA = store.retain('a');

    const b = store.get('b');
    b.declare('count', 2);
    const releaseB = store.retain('b');

    // Both A and B are mounted, so adding C must not evict either active surface.
    const c = store.get('c');
    c.declare('count', 3);
    const releaseC = store.retain('c');
    expect(store.size).toBe(3);
    expect(store.has('a')).toBe(true);
    expect(store.has('b')).toBe(true);
    expect(store.has('c')).toBe(true);

    // Unmounting A makes it eligible; size drops back to the cap.
    releaseA();
    expect(store.size).toBe(2);
    expect(store.has('a')).toBe(false);
    expect(store.has('b')).toBe(true);
    expect(store.has('c')).toBe(true);

    // Unmount B and C, touch B so C becomes LRU, then insert D: C is evicted, B stays.
    releaseB();
    releaseC();
    expect(store.get('b')).toBe(b);
    store.get('d');
    expect(store.size).toBe(2);
    expect(store.has('b')).toBe(true);
    expect(store.has('c')).toBe(false);
    expect(store.has('d')).toBe(true);
  });

  it('preserves state across remount within cap and resets once evicted past cap', async () => {
    const store = createGenuiSurfaceStateStore({ maxEntries: 1 });
    const renderSurface = async (surfaceId: string) => {
      await act(async () => {
        root?.render(
          withTestI18n(
            createElement(GenuiSurface, {
              code: COUNTER_CODE,
              surfaceId,
              stateStore: store,
            }),
            testI18n
          )
        );
      });
    };

    await renderSurface('s1');
    const inc = container!.querySelector('button')!;
    await act(async () => inc.click());
    expect(container!.textContent).toContain('Count: 1');

    // Unmount and remount the same surface while within cap: state survives.
    await act(async () => root?.unmount());
    root = createRoot(container!);
    await renderSurface('s1');
    expect(container!.textContent).toContain('Count: 1');

    // Mounting a different surface after s1 unmounts evicts s1 (maxEntries=1).
    await renderSurface('s2');
    expect(container!.textContent).toContain('Count: 0');
    expect(store.has('s1')).toBe(false);

    // Returning to s1 starts fresh from its initializer.
    await renderSurface('s1');
    expect(container!.textContent).toContain('Count: 0');
  });

  it('isolates genui surfaces across messages, sessions, and standalone renderers while preserving virtualized remount state', async () => {
    await act(async () => {
      root?.render(
        withTestI18n(
          createElement(
            'div',
            null,
            createElement(
              GenuiSurfaceScopeContext.Provider,
              { value: 'session:alpha' },
              createElement(
                'section',
                { 'data-testid': 'alpha-m1' },
                createElement(MarkdownRenderer, {
                  text: COUNTER_MARKDOWN,
                  searchBlockId: 'message:m1:item:0:text',
                })
              ),
              createElement(
                'section',
                { 'data-testid': 'alpha-m2' },
                createElement(MarkdownRenderer, {
                  text: COUNTER_MARKDOWN,
                  searchBlockId: 'message:m2:item:0:text',
                })
              )
            ),
            createElement(
              GenuiSurfaceScopeContext.Provider,
              { value: 'session:beta' },
              createElement(
                'section',
                { 'data-testid': 'beta-m1' },
                createElement(MarkdownRenderer, {
                  text: COUNTER_MARKDOWN,
                  searchBlockId: 'message:m1:item:0:text',
                })
              )
            ),
            createElement(
              'section',
              { 'data-testid': 'standalone-a' },
              createElement(MarkdownRenderer, { text: COUNTER_MARKDOWN })
            ),
            createElement(
              'section',
              { 'data-testid': 'standalone-b' },
              createElement(MarkdownRenderer, { text: COUNTER_MARKDOWN })
            )
          ),
          testI18n
        )
      );
    });

    const section = (id: string) => container!.querySelector(`[data-testid="${id}"]`)!;

    // Click inside alpha-m1 only; other messages in same session, same messageId in another
    // session, and standalone renderers must stay at 0.
    await act(async () => section('alpha-m1').querySelector('button')!.click());
    expect(section('alpha-m1').textContent).toContain('Count: 1');
    expect(section('alpha-m2').textContent).toContain('Count: 0');
    expect(section('beta-m1').textContent).toContain('Count: 0');

    // Click inside standalone-a only; standalone-b stays isolated at 0.
    await act(async () => section('standalone-a').querySelector('button')!.click());
    expect(section('standalone-a').textContent).toContain('Count: 1');
    expect(section('standalone-b').textContent).toContain('Count: 0');

    // Simulate virtualized row unmount + remount for alpha-m1: its committed state survives.
    await act(async () => root?.unmount());
    root = createRoot(container!);
    await act(async () => {
      root?.render(
        withTestI18n(
          createElement(
            GenuiSurfaceScopeContext.Provider,
            { value: 'session:alpha' },
            createElement(MarkdownRenderer, {
              text: COUNTER_MARKDOWN,
              searchBlockId: 'message:m1:item:0:text',
            })
          ),
          testI18n
        )
      );
    });
    expect(container!.textContent).toContain('Count: 1');
  });
});

describe('createGenuiCapabilities and event-only guard', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    defaultGenuiSurfaceStateStore.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    defaultGenuiSurfaceStateStore.clear();
  });

  it('wires sendPrompt, fillPrompt, copy, openFile, openSession, openToday, downloadText, and toast with validation', async () => {
    const prompts: string[] = [];
    const drafts: string[] = [];
    const copied: string[] = [];
    const files: string[] = [];
    const sessions: Array<{ sessionId: string; workspaceId?: string }> = [];
    const todays: Array<{ workspaceId: string; userId: string; date: string; focus?: string }> = [];
    const connectorSetups: Array<{ pluginId: string; mode: string; connectionId?: string }> = [];
    const downloads: Array<{ filename: string; content: string; mimeType: string }> = [];
    const toasts: Array<{ message: string; tone: string }> = [];
    let failCopy = false;

    const caps = createGenuiCapabilities({
      workspaceId: 'ws-1',
      currentUserId: 'user-1',
      getTodayDate: () => '2026-12-19',
      sendPrompt: (p) => void prompts.push(p),
      fillPrompt: (t) => void drafts.push(t),
      copyText: async (t) => {
        if (failCopy) throw new Error('clipboard denied');
        copied.push(t);
      },
      openFile: (f) => void files.push(f),
      openSession: (s) => void sessions.push(s),
      openToday: (t) => void todays.push(t),
      openConnectorSetup: (req) => void connectorSetups.push(req),
      downloadFile: (filename, content, mimeType) =>
        void downloads.push({ filename, content, mimeType }),
      showToast: (message, tone) => void toasts.push({ message, tone }),
    });

    caps.sendPrompt('  run tests  ');
    caps.sendPrompt('   ');
    expect(prompts).toEqual(['run tests']);

    caps.fillPrompt('draft message');
    expect(drafts).toEqual(['draft message']);

    caps.copy('hello');
    await Promise.resolve();
    failCopy = true;
    caps.copy('nope');
    await Promise.resolve();
    await Promise.resolve();
    expect(copied).toEqual(['hello']);
    expect(toasts).toEqual([
      { message: 'Copied', tone: 'success' },
      { message: 'Unable to copy', tone: 'danger' },
    ]);

    caps.openFile('src/app.ts', { line: 12, endLine: 20 });
    caps.openFile('src/app.ts:42', { line: 99 });
    caps.openFile('https://evil.example/a.ts');
    caps.openFile('javascript:alert(1)');
    expect(files).toEqual(['src/app.ts:12-20', 'src/app.ts:42']);
    expect(resolveGenuiOpenFileTarget('C:\\repo\\main.ts', { line: 5 })).toBe(
      'C:\\repo\\main.ts:5'
    );

    toasts.length = 0;
    caps.openSession('sess-42');
    caps.openSession('lody://session/sess-99?workspace=ws-2');
    caps.openSession('lody://session/sess-88');
    caps.openSession('bad session/with spaces');
    caps.openSession('');
    caps.openSession(null);
    expect(sessions).toEqual([
      { sessionId: 'sess-42', workspaceId: 'ws-1' },
      { sessionId: 'sess-99', workspaceId: 'ws-2' },
      { sessionId: 'sess-88', workspaceId: 'ws-1' },
    ]);
    expect(toasts).toEqual([
      { message: 'Unable to open this conversation.', tone: 'danger' },
      { message: 'Unable to open this conversation.', tone: 'danger' },
      { message: 'Unable to open this conversation.', tone: 'danger' },
    ]);

    const unsupportedToasts: Array<{ message: string; tone: string }> = [];
    const unsupportedCaps = createGenuiCapabilities({
      workspaceId: 'ws-1',
      sendPrompt: () => {},
      showToast: (message, tone) => void unsupportedToasts.push({ message, tone }),
    });
    unsupportedCaps.openSession('sess-42');
    expect(unsupportedToasts).toEqual([
      { message: 'Unable to open this conversation.', tone: 'danger' },
    ]);

    caps.openToday();
    caps.openToday('2026-12-20');
    caps.openToday('lody://today/user-2/2026-12-21?workspace=ws-2');
    caps.openToday({ date: '2026-12-22', userId: 'user-3' });
    caps.openToday({ date: 'not-a-date' });
    expect(todays).toEqual([
      { workspaceId: 'ws-1', userId: 'user-1', date: '2026-12-19' },
      { workspaceId: 'ws-1', userId: 'user-1', date: '2026-12-20' },
      { workspaceId: 'ws-2', userId: 'user-2', date: '2026-12-21' },
      { workspaceId: 'ws-1', userId: 'user-3', date: '2026-12-22' },
    ]);

    caps.openConnectorSetup('discord');
    caps.openConnectorSetup({ pluginId: 'feishu' });
    caps.openConnectorSetup({ pluginId: 'discord', mode: 'pairing', connectionId: 'conn_1' });
    caps.openConnectorSetup({
      pluginId: 'discord',
      mode: 'credentials',
      botId: 'bot:specialist:u1:abc',
    });
    caps.openConnectorSetup({ pluginId: '../etc/passwd', mode: 'credentials' });
    caps.openConnectorSetup({ pluginId: 'discord', mode: 'invalid_mode' });
    caps.openConnectorSetup(null);
    expect(connectorSetups).toEqual([
      { pluginId: 'discord', mode: 'credentials' },
      { pluginId: 'feishu', mode: 'credentials' },
      { pluginId: 'discord', mode: 'pairing', connectionId: 'conn_1' },
      { pluginId: 'discord', mode: 'credentials', botId: 'bot:specialist:u1:abc' },
    ]);

    caps.downloadText('../report:2026.csv', 'a,b\n1,2');
    caps.downloadText('payload.html', '<script>alert(1)</script>');
    expect(downloads).toEqual([
      { filename: '-report-2026.csv', content: 'a,b\n1,2', mimeType: 'text/csv;charset=utf-8' },
      {
        filename: 'payload.html',
        content: '<script>alert(1)</script>',
        mimeType: 'text/plain;charset=utf-8',
      },
    ]);
    expect(sanitizeGenuiDownloadFilename('...')).toBe('download.txt');
    expect(resolveGenuiDownloadMimeType('data.json')).toBe('application/json;charset=utf-8');

    toasts.length = 0;
    caps.toast('Done', 'success');
    caps.toast('Careful', 'warning');
    caps.toast('Boom', 'error');
    caps.toast('Heads up', 'info');
    caps.toast('x'.repeat(300), 'neutral');
    expect(toasts.slice(0, 4)).toEqual([
      { message: 'Done', tone: 'success' },
      { message: 'Careful', tone: 'warning' },
      { message: 'Boom', tone: 'danger' },
      { message: 'Heads up', tone: 'neutral' },
    ]);
    expect(toasts[4]!.message.length).toBeLessThanOrEqual(240);
    expect(toasts[4]!.message.endsWith('…')).toBe(true);
  });

  it('blocks passive render-time calls to lody.* while allowing event-triggered calls', async () => {
    const called: string[] = [];
    const reports: GenuiSurfaceReport[] = [];
    const capabilities = {
      copy: (text: unknown) => void called.push(`copy:${String(text)}`),
      sendPrompt: (text: unknown) => void called.push(`send:${String(text)}`),
    };

    // Passive render call must fail with an eval diagnostic and never run the host action.
    await act(async () => {
      root?.render(
        createElement(
          GenuiDiagnosticsContext.Provider,
          { value: (report) => void reports.push(report) },
          createElement(
            GenuiCapabilitiesContext.Provider,
            { value: capabilities },
            withTestI18n(
              createElement(GenuiSurface, {
                code: "<Card><Text>{lody.sendPrompt('passive')}</Text><Button onClick={() => lody.copy('clicked')}>Copy</Button></Card>",
                surfaceId: 'guard-test',
              }),
              testI18n
            )
          )
        )
      );
    });

    expect(called).toEqual([]);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.diagnostics).toEqual([
      { phase: 'eval', message: 'lody.sendPrompt can only be called from an event handler' },
    ]);

    // User click on the button runs the host action normally.
    await act(async () => container!.querySelector('button')!.click());
    expect(called).toEqual(['copy:clicked']);
  });

  it('tracks dirty surface state once per change and leaves untouched defaults silent', async () => {
    const tracker = createGenuiStateTracker({ maxSurfaces: 2, maxPromptChars: 300 });
    expect(tracker.formatNote()).toBeNull();

    const code = `{@state const [plan, setPlan] = useState('starter')}
{@state const [annual, setAnnual] = useState(false)}
<Card>
  <SegmentedControl value={plan} onChange={setPlan} options={[{ value: 'starter', label: 'Starter' }, { value: 'pro', label: 'Pro' }]} />
  <Checkbox checked={annual} onChange={setAnnual}>Annual billing</Checkbox>
</Card>`;

    await act(async () => {
      root?.render(
        createElement(
          GenuiStateContext.Provider,
          { value: tracker.record },
          withTestI18n(createElement(GenuiSurface, { code, surfaceId: 'msg-1/genui@42' }), testI18n)
        )
      );
    });

    // Untouched initial defaults must never be sent.
    expect(tracker.formatNote()).toBeNull();

    // Clicking "Pro" mutates `plan` only; `annual` stays untouched and omitted.
    const proBtn = Array.from(container!.querySelectorAll('button')).find(
      (b) => b.textContent === 'Pro'
    );
    expect(proBtn).toBeDefined();
    await act(async () => proBtn!.click());

    const note1 = tracker.formatNote();
    expect(note1).toContain('msg-1/genui@42');
    expect(note1).toContain('"plan":"pro"');
    expect(note1).not.toContain('annual');

    // Authored user text stays clean while execution prompt receives the note.
    const authoredBlocks: SessionInputBlock[] = [
      { type: 'text', text: 'Apply my current settings' },
    ];
    const executionPrompt = appendGenuiStateNote('Apply my current settings', note1);
    const config = buildSessionTurnInputConfig({
      inputBlocks: authoredBlocks,
      prompt: executionPrompt,
      cliType: 'builtin',
      agentType: 'claude',
    });
    expect(resolveSessionAuthoredText(config)).toBe('Apply my current settings');
    expect(config.prompt).toContain('"plan":"pro"');

    // Once accepted, identical state is not repeated on the next turn.
    tracker.markSent();
    expect(tracker.formatNote()).toBeNull();

    // Clicking the checkbox label toggles `annual`, producing a fresh state note.
    const checkboxLabel = Array.from(container!.querySelectorAll('label')).find((l) =>
      l.textContent?.includes('Annual billing')
    );
    expect(checkboxLabel).toBeDefined();
    await act(async () => checkboxLabel!.click());

    const note2 = tracker.formatNote();
    expect(note2).toContain('"plan":"pro"');
    expect(note2).toContain('"annual":true');
  });

  it('supports unified onChange and legacy onValueChange/onCheckedChange/items aliases side by side', async () => {
    const code = `{@state const [v, setV] = useState(false)}
{@state const [text, setText] = useState('')}
<Column>
  <Switch checked={v} onCheckedChange={setV}>Legacy switch</Switch>
  <Input value={text} onValueChange={setText} placeholder="legacy-input" />
  <Text data-out>{v ? 'ON' : 'OFF'}:{text}</Text>
</Column>`;
    await act(async () => {
      root?.render(
        withTestI18n(createElement(GenuiSurface, { code, surfaceId: 'legacy-compat' }), testI18n)
      );
    });
    expect(container!.textContent).toContain('OFF:');
    const sw = container!.querySelector('button[role="switch"]') as HTMLButtonElement | null;
    expect(sw).toBeTruthy();
    await act(async () => sw!.click());
    expect(container!.textContent).toContain('ON:');
  });

  it('runs host-managed useInterval, clickable Box/SVG shapes, and interactive Chart onSelect', async () => {
    vi.useFakeTimers();
    try {
      const code = `const [step, setStep] = useState(0)
const [running, setRunning] = useState(true)
const [picked, setPicked] = useState('none')
useInterval(() => setStep((s) => s + 1), running ? 200 : null)
<Column gap={8}>
  <Text>step={step};picked={picked}</Text>
  <Box onClick={() => setRunning(!running)}>Toggle</Box>
  <svg viewBox="0 0 40 40" width="40" height="40">
    <circle cx="20" cy="20" r="12" onClick={() => setPicked('svg-node')} />
  </svg>
  <Chart
    type="bar"
    xKey="name"
    series={[{ dataKey: 'v', label: 'Score' }]}
    data={[{ name: 'Run1', v: 10 }, { name: 'Run2', v: 25 }]}
    onSelect={(row) => setPicked(row.name)}
  />
</Column>`;
      await act(async () => {
        root?.render(
          withTestI18n(
            createElement(GenuiSurface, { code, surfaceId: 'expressive-live' }),
            testI18n
          )
        );
      });
      expect(container!.textContent).toContain('step=0;picked=none');

      // Advance fake timers -> useInterval ticks twice.
      await act(async () => {
        vi.advanceTimersByTime(450);
      });
      expect(container!.textContent).toContain('step=2;picked=none');

      // Clicking the interactive Box pauses the timer.
      const toggleBox = Array.from(container!.querySelectorAll('[role="button"]')).find(
        (el) => el.textContent === 'Toggle'
      ) as HTMLElement | undefined;
      expect(toggleBox).toBeDefined();
      await act(async () => toggleBox!.click());
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      expect(container!.textContent).toContain('step=2;picked=none');

      // Clicking the SVG circle triggers its onClick handler.
      const circle = container!.querySelector('circle') as SVGCircleElement | null;
      expect(circle).toBeTruthy();
      await act(async () => {
        circle!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(container!.textContent).toContain('picked=svg-node');

      // Clicking a Chart bar triggers onSelect(row).
      const bars = container!.querySelectorAll('[data-genui-chart="bar"] rect');
      expect(bars.length).toBeGreaterThanOrEqual(2);
      await act(async () => {
        bars[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(container!.textContent).toContain('picked=Run2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles SVG viewBox pointer dragging, Input Enter onSubmit, and NumberField steppers', async () => {
    const code = `const [pt, setPt] = useState({ x: 0, y: 0, pressed: false })
const [draft, setDraft] = useState('add-me')
const [submitted, setSubmitted] = useState('')
const [qty, setQty] = useState(3)
<Column gap={8}>
  <Text>pt={pt.x},{pt.y},{String(pt.pressed)};sub={submitted};qty={qty}</Text>
  <svg
    viewBox="0 0 200 100"
    width="200"
    height="100"
    onPointerDown={(p) => setPt(p)}
    onPointerMove={(p) => setPt(p)}
    onPointerUp={(p) => setPt(p)}
  >
    <rect x="0" y="0" width="200" height="100" fill="none" />
  </svg>
  <Input value={draft} onChange={setDraft} onSubmit={(v) => setSubmitted(String(v))} />
  <NumberField label="Servings" value={qty} min={1} max={10} step={2} onChange={setQty} />
</Column>`;
    await act(async () => {
      root?.render(
        withTestI18n(
          createElement(GenuiSurface, { code, surfaceId: 'pointer-submit-stepper' }),
          testI18n
        )
      );
    });
    expect(container!.textContent).toContain('pt=0,0,false;sub=;qty=3');

    // Mock bounding box (400x200 -> 2x scale over 200x100 viewBox) and dispatch pointer sequence.
    const svg = container!.querySelector('svg') as SVGSVGElement | null;
    expect(svg).toBeTruthy();
    svg!.getBoundingClientRect = () =>
      ({
        left: 10,
        top: 20,
        width: 400,
        height: 200,
        right: 410,
        bottom: 220,
        x: 10,
        y: 20,
        toJSON: () => {},
      }) as DOMRect;

    const makePointer = (type: string, clientX: number, clientY: number, buttons: number) => {
      const ev = new MouseEvent(type, { bubbles: true, clientX, clientY, buttons });
      return ev;
    };

    await act(async () => {
      svg!.dispatchEvent(makePointer('pointerdown', 110, 120, 1));
    });
    expect(container!.textContent).toContain('pt=50,50,true');

    await act(async () => {
      svg!.dispatchEvent(makePointer('pointermove', 310, 170, 1));
    });
    expect(container!.textContent).toContain('pt=150,75,true');

    await act(async () => {
      svg!.dispatchEvent(makePointer('pointerup', 310, 170, 0));
    });
    expect(container!.textContent).toContain('pt=150,75,false');

    // Pressing Enter inside Input fires onSubmit with current value.
    const textInput = container!.querySelector('input[type="text"]') as HTMLInputElement | null;
    expect(textInput).toBeTruthy();
    await act(async () => {
      textInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(container!.textContent).toContain('sub=add-me');

    // Clicking NumberField increment button advances qty by step=2 (3 -> 5).
    const incBtn = container!.querySelector(
      'button[aria-label="Increase Servings"]'
    ) as HTMLButtonElement | null;
    expect(incBtn).toBeTruthy();
    await act(async () => {
      incBtn!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      incBtn!.click();
    });
    expect(container!.textContent).toContain('qty=5');
  });

  it('dispatches host navigation from FileRef, SessionRef, and TodayRef chips and supports custom Image onClick', async () => {
    const openedFiles: string[] = [];
    const openedSessions: Array<{ sessionId: string; workspaceId?: string }> = [];
    const openedToday: Array<{ workspaceId: string; userId: string; date: string; focus?: string }> =
      [];
    const capabilities = createGenuiCapabilities({
      workspaceId: 'ws_alpha',
      currentUserId: 'user_1',
      sendPrompt: () => {},
      openFile: (filePath) => void openedFiles.push(filePath),
      openSession: (target) => void openedSessions.push(target),
      openToday: (target) => void openedToday.push(target),
    });

    const DATA_PNG =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    const code = `const [clickedShot, setClickedShot] = useState('none')
<Column gap={8}>
  <Text>shot={clickedShot}</Text>
  <Carousel title="Options" itemWidth={180} gap={10}>
    <Image
      src="${DATA_PNG}"
      alt="Option A"
      aspectRatio="16/9"
    />
    <Image
      src="${DATA_PNG}"
      alt="Option B"
      aspectRatio="16/9"
      onClick={() => setClickedShot('b')}
    />
  </Carousel>
  <Row gap={6}>
    <FileRef path="packages/genui/src/jsx.ts" line={18} endLine={26} />
    <SessionRef id="sess_audit_01">@Security Audit</SessionRef>
    <TodayRef date="2027-01-01" focus="day">Release Checklist</TodayRef>
    <FileRef path="javascript:alert(1)" label="BadFile" />
    <TodayRef date="not-a-date" label="BadToday" />
  </Row>
</Column>`;

    await act(async () => {
      root?.render(
        withTestI18n(
          createElement(GenuiSurface, {
            code,
            surfaceId: 'media-carousel-refs',
            capabilities,
          }),
          testI18n
        )
      );
    });

    expect(container!.textContent).toContain('shot=none');
    expect(container!.querySelectorAll('[data-genui-carousel-slide]')).toHaveLength(2);

    // Invalid targets render inert spans, not clickable buttons.
    expect(container!.querySelector('button[data-genui-file-ref*="javascript"]')).toBeNull();
    expect(container!.querySelector('span[data-genui-today-ref]')).toBeTruthy();

    // Clicking selectable Image updates surface state instead of opening lightbox.
    const imageButtons = container!.querySelectorAll('[data-genui-image]');
    expect(imageButtons.length).toBe(2);
    await act(async () => {
      (imageButtons[1] as HTMLElement).click();
    });
    expect(container!.textContent).toContain('shot=b');

    // Clicking valid ref chips dispatches host capabilities with validated targets.
    const fileChip = container!.querySelector(
      'button[data-genui-file-ref]'
    ) as HTMLButtonElement | null;
    const sessionChip = container!.querySelector(
      'button[data-genui-session-ref]'
    ) as HTMLButtonElement | null;
    const todayChip = container!.querySelector(
      'button[data-genui-today-ref]'
    ) as HTMLButtonElement | null;
    expect(fileChip?.textContent).toContain('jsx.ts:18–26');
    expect(sessionChip?.textContent).toBe('Security Audit');
    expect(todayChip?.textContent).toBe('Release Checklist');

    await act(async () => {
      fileChip!.click();
      sessionChip!.click();
      todayChip!.click();
    });

    expect(openedFiles).toEqual(['packages/genui/src/jsx.ts:18-26']);
    expect(openedSessions).toEqual([{ sessionId: 'sess_audit_01', workspaceId: 'ws_alpha' }]);
    expect(openedToday).toEqual([
      { workspaceId: 'ws_alpha', userId: 'user_1', date: '2027-01-01', focus: 'day' },
    ]);
  });
});

describe('genui-html sandboxed escape hatch', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    document.documentElement.classList.remove('dark', 'light');
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    document.documentElement.classList.remove('dark', 'light');
  });

  it('strips author CSP/base/refresh overrides and injects zero-network CSP, theme vars, and bridge', () => {
    const html = buildGenuiHtmlDocument(
      `<!doctype html><html><head>
        <meta http-equiv="Content-Security-Policy" content="default-src *">
        <meta http-equiv="refresh" content="0;url=https://evil.example">
        <base href="https://evil.example/">
        <title>Pendulum</title>
      </head><body><canvas id="c"></canvas><script>console.log("</script>")</script></body></html>`,
      {
        nonce: 'abc123',
        theme: {
          colorScheme: 'dark',
          vars: { '--lody-accent': 'hsl(27 100% 80%)', '--lody-text': 'hsl(0 0% 100%)' },
        },
      }
    );
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("connect-src 'none'");
    expect(html).not.toContain('default-src *');
    expect(html).not.toContain('evil.example');
    expect(html).toContain('https://html-file-preview.invalid/');
    expect(html).toContain('color-scheme: dark;');
    expect(html).toContain('--lody-accent: hsl(27 100% 80%);');
    expect(html).toContain('data-lody-genui-bridge="true"');
  });

  it('withholds iframe while streaming, auto-mounts credentialless sandbox on automatic engines, and gates opt-in/unsupported engines', async () => {
    const sample = '<title>Synth</title><canvas id="c"></canvas>';

    // Streaming never mounts an iframe.
    await act(async () => {
      root?.render(
        withTestI18n(
          createElement(GenuiHtmlSurface, {
            code: sample,
            streaming: true,
            supportOverride: 'automatic',
          }),
          testI18n
        )
      );
    });
    expect(container!.querySelector('iframe')).toBeNull();
    expect(container!.querySelector('[data-lody-genui-html-streaming]')).toBeTruthy();

    // Unsupported engine renders fallback without mounting an iframe.
    await act(async () => {
      root?.render(
        withTestI18n(
          createElement(GenuiHtmlSurface, {
            code: sample,
            supportOverride: 'unsupported',
            fallback: createElement('pre', { 'data-fallback': '1' }, sample),
          }),
          testI18n
        )
      );
    });
    expect(container!.querySelector('iframe')).toBeNull();
    expect(container!.querySelector('[data-fallback="1"]')).toBeTruthy();

    // Opt-in engine (WebKit) requires clicking Run before mounting.
    await act(async () => {
      root?.render(
        withTestI18n(
          createElement(GenuiHtmlSurface, {
            code: sample,
            supportOverride: 'opt-in',
            registry: createGenuiHtmlActiveRegistry(3),
          }),
          testI18n
        )
      );
    });
    expect(container!.querySelector('iframe')).toBeNull();
    const runBtn = Array.from(container!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Run')
    );
    expect(runBtn).toBeDefined();
    await act(async () => runBtn!.click());
    const iframe = container!.querySelector('iframe') as HTMLIFrameElement | null;
    expect(iframe).toBeTruthy();
    expect(iframe!.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe!.hasAttribute('credentialless')).toBe(true);
    expect(iframe!.referrerPolicy).toBe('no-referrer');
    expect(iframe!.srcdoc).toContain("connect-src 'none'");
  });

  it('verifies message source + nonce for resize/capabilities, preserves iframe on expand, syncs theme live, and enforces LRU cap', async () => {
    const registry = createGenuiHtmlActiveRegistry(2);
    const copied: string[] = [];
    const opened: string[] = [];
    const caps = {
      copy: (text: string) => void copied.push(text),
      openFile: (path: string) => void opened.push(path),
    };

    const renderList = async (ids: string[]) => {
      await act(async () => {
        root?.render(
          createElement(
            GenuiCapabilitiesContext.Provider,
            { value: caps },
            withTestI18n(
              createElement(
                'div',
                null,
                ...ids.map((id) =>
                  createElement(GenuiHtmlSurface, {
                    key: id,
                    surfaceId: id,
                    code: `<title>${id}</title><canvas></canvas>`,
                    supportOverride: 'automatic',
                    registry,
                  })
                )
              ),
              testI18n
            )
          )
        );
      });
    };

    await renderList(['w1']);
    const iframe = container!.querySelector('iframe') as HTMLIFrameElement;
    expect(iframe).toBeTruthy();
    const nonceMatch = /var NONCE = "([^"]+)"/.exec(iframe.srcdoc);
    expect(nonceMatch).toBeTruthy();
    const nonce = nonceMatch![1];

    // Mock contentWindow identity and spy on postMessage for live theme updates.
    const posted: unknown[] = [];
    const fakeWin = { postMessage: (msg: unknown) => void posted.push(msg) } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: fakeWin, configurable: true });

    // Wrong nonce and wrong source are ignored.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWin,
          data: { channel: GENUI_HTML_CHANNEL, nonce: 'wrong', type: 'resize', height: 500 },
        })
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          source: window,
          data: { channel: GENUI_HTML_CHANNEL, nonce, type: 'resize', height: 500 },
        })
      );
    });
    const hostDiv = iframe.parentElement as HTMLDivElement;
    expect(hostDiv.style.height).toBe('280px');

    // Valid resize clamps to max 720px; toggling Expand increases clamp without recreating iframe.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWin,
          data: { channel: GENUI_HTML_CHANNEL, nonce, type: 'resize', height: 850 },
        })
      );
    });
    expect(hostDiv.style.height).toBe('720px');

    const expandBtn = container!.querySelector('button[aria-label="Expand"]') as HTMLButtonElement;
    expect(expandBtn).toBeTruthy();
    await act(async () => expandBtn.click());
    expect(container!.querySelector('iframe')).toBe(iframe);
    expect(hostDiv.style.height).toBe('850px');

    // Capability bridge rejects passive calls and disallowed actions, allows user-activated copy.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWin,
          data: {
            channel: GENUI_HTML_CHANNEL,
            nonce,
            type: 'capability',
            action: 'copy',
            args: ['passive'],
            userActivated: false,
          },
        })
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWin,
          data: {
            channel: GENUI_HTML_CHANNEL,
            nonce,
            type: 'capability',
            action: 'openFile',
            args: ['/etc/passwd'],
            userActivated: true,
          },
        })
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWin,
          data: {
            channel: GENUI_HTML_CHANNEL,
            nonce,
            type: 'capability',
            action: 'copy',
            args: ['chord-Cmaj7'],
            userActivated: true,
          },
        })
      );
    });
    expect(opened).toEqual([]);
    expect(copied).toEqual(['chord-Cmaj7']);

    // Switching root class to dark posts a live theme update without reloading the iframe.
    await act(async () => {
      document.documentElement.classList.add('dark');
      await Promise.resolve();
    });
    expect(
      posted.some(
        (m) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string; colorScheme?: string }).type === 'theme' &&
          (m as { colorScheme?: string }).colorScheme === 'dark'
      )
    ).toBe(true);
    expect(container!.querySelector('iframe')).toBe(iframe);

    // LRU cap (maxActive = 2): adding w2 and w3 sleeps w1, keeping only 2 live iframes.
    await renderList(['w1', 'w2', 'w3']);
    expect(container!.querySelectorAll('iframe')).toHaveLength(2);
    expect(container!.querySelectorAll('[data-lody-genui-html-paused]')).toHaveLength(1);

    // Clicking Resume on w1 reactivates it and sleeps w2 (still 2 live iframes).
    const resumeBtn = Array.from(container!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Resume')
    );
    expect(resumeBtn).toBeDefined();
    await act(async () => resumeBtn!.click());
    expect(container!.querySelectorAll('iframe')).toHaveLength(2);
    expect(container!.querySelectorAll('[data-lody-genui-html-paused]')).toHaveLength(1);
  });

  it('commits ordered DateRangePicker selections, dispatches ScheduleGrid event clicks, and renders JSX prop triggers', async () => {
    const tracker = createGenuiStateTracker();
    const store = createGenuiSurfaceStateStore();
    const code = `const [trip, setTrip] = useState({ start: '2027-01-02', end: '2027-01-03', days: 2 })
const [pickedEvent, setPickedEvent] = useState('none')
<Column gap={10}>
  <DateRangePicker inline start={trip.start} end={trip.end} defaultMonth="2027-01" onChange={setTrip} />
  <ScheduleGrid
    days={[{ key: 'sat', label: 'Sat Jan 2' }]}
    events={[
      { id: 'flight', day: 'sat', title: 'Flight Arrival', start: '10:00', end: '11:30', status: 'confirmed' },
      { id: 'hotel', day: 'sat', title: 'Early Check-in', start: '11:00', end: '12:00', status: 'proposed' }
    ]}
    selectedId={pickedEvent}
    onSelect={(ev) => setPickedEvent(ev.id + ':' + ev.status)}
  />
  <Popover trigger={<Badge tone="neutral">Trigger Badge</Badge>} title="Range Debug">
    <Text>{trip.start}..{trip.end} ({trip.days}d) / {pickedEvent}</Text>
  </Popover>
</Column>`;

    await act(async () => {
      root!.render(
        createElement(
          GenuiStateContext.Provider,
          { value: tracker.record },
          withTestI18n(
            createElement(GenuiSurface, { code, surfaceId: 'schedule@1', stateStore: store }),
            testI18n
          )
        )
      );
    });

    // Click end date first (Jan 9), then earlier start date (Jan 6) -> normalizes to 2027-01-06..2027-01-09 (4 days)
    const jan9 = container!.querySelector<HTMLButtonElement>('[data-genui-date-cell="2027-01-09"]');
    const jan6 = container!.querySelector<HTMLButtonElement>('[data-genui-date-cell="2027-01-06"]');
    expect(jan9).not.toBeNull();
    expect(jan6).not.toBeNull();
    await act(async () => jan9!.click());
    await act(async () => jan6!.click());

    // Click the overlapping proposed event -> status reports 'conflict'
    const hotelBtn = container!.querySelector<HTMLButtonElement>(
      '[data-genui-schedule-event="hotel"]'
    );
    expect(hotelBtn).not.toBeNull();
    expect(hotelBtn!.getAttribute('data-genui-schedule-status')).toBe('conflict');
    await act(async () => hotelBtn!.click());

    // JSX passed in `trigger={<Badge>...}` rendered inside the Popover trigger button
    const popTrigger = container!.querySelector<HTMLButtonElement>('[data-genui-popover-trigger]');
    expect(popTrigger?.textContent).toContain('Trigger Badge');

    const note = tracker.formatNote() ?? '';
    expect(note).toContain('"trip":{"start":"2027-01-06","end":"2027-01-09","days":4}');
    expect(note).toContain('"pickedEvent":"hotel:conflict"');
  });
});
