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
import { GenuiDiagnosticsContext } from '../src/components/ai-gui/genui/genui-diagnostics-context';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n();

const { GenuiSurface } = await import('../src/components/ai-gui/genui/genui-surface');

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
