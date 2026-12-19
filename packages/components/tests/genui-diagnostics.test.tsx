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

describe('GenuiSurface state store and scope isolation', () => {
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

    caps.openSession('sess-42');
    caps.openSession('lody://session/sess-99?workspace=ws-2');
    caps.openSession('bad session/with spaces');
    expect(sessions).toEqual([
      { sessionId: 'sess-42', workspaceId: 'ws-1' },
      { sessionId: 'sess-99', workspaceId: 'ws-2' },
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
});
