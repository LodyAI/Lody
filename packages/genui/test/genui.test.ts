import { describe, expect, it } from 'vitest';
import {
  callValue,
  compileSurface,
  compileSurfacePartial,
  createSurface,
  evaluate,
  evalValue,
  isEvaluatedElement,
  surfaceScope,
} from '../src/index.js';
import type { EvaluatedElement, UiElement, UiText } from '../src/index.js';
import { Parser } from 'acorn';
import jsx from 'acorn-jsx';

const JsxParser = Parser.extend(jsx());

const expr = (src: string) =>
  JsxParser.parseExpressionAt(src, 0, {
    ecmaVersion: 'latest',
  }) as never as import('../src/index.js').AstNode;

const run = (src: string, scope: Record<string, unknown> = {}, globals?: Record<string, unknown>) =>
  evaluate(expr(src), scope, { globals });

describe('evaluate', () => {
  it('evaluates arithmetic, ternaries and templates', () => {
    expect(run('1 + 2 * 3')).toBe(7);
    expect(run('enabled ? "On" : "Off"', { enabled: false })).toBe('Off');
    expect(run('`进度：${value}%`', { value: 42 })).toBe('进度：42%');
  });

  it('evaluates arrow functions, calls and array methods', () => {
    const fn = run('(next) => next + 1');
    expect(typeof fn).toBe('object');
    expect(run('[1,2,3].map(x => x * 2)')).toEqual([2, 4, 6]);
    expect(run('items.filter(i => i.ok).length', { items: [{ ok: true }, { ok: false }] })).toBe(1);
    expect(run('(a, ...rest) => rest', {})).toBeTruthy();
  });

  it('supports closures over scope and local statements in block bodies', () => {
    const handler = run('(v) => { const d = v * 2; setValue(d); }', {
      setValue: (v: number) => {
        captured = v;
      },
    });
    let captured = -1;
    void handler;
    run('handler(21)', { handler, setValue: (v: number) => (captured = v) });
    expect(captured).toBe(42);
  });

  it('denies ambient and reflection access', () => {
    expect(() => run('window.fetch("x")')).toThrow();
    expect(() => run('({}).constructor.constructor')).toThrow();
    expect(() => run('[].__proto__')).toThrow();
    expect(() => run('process.env')).toThrow();
    expect(() => run('(async () => 1)()')).toThrow();
  });

  it('enforces a step budget on runaway programs', () => {
    expect(() => run('(() => { while (true) {} })()')).toThrow(/budget/);
  });

  it('evaluates JSX elements and fragments inside conditionals and map arrows', () => {
    const active = run('ok ? <Badge tone="success">Ready</Badge> : <Badge>Idle</Badge>', {
      ok: true,
    });
    expect(isEvaluatedElement(active)).toBe(true);
    expect(active).toEqual({
      kind: 'genui-element',
      tag: 'Badge',
      props: { tone: 'success' },
      children: ['Ready'],
    });

    const frag = run('show && <><Badge>A</Badge><Badge>B</Badge></>', { show: true });
    expect(isEvaluatedElement(frag)).toBe(true);
    expect((frag as EvaluatedElement).tag).toBe('#fragment');
    expect((frag as EvaluatedElement).children).toHaveLength(2);

    const clicked: string[] = [];
    const buttons = run(
      'items.map((item) => <Button key={item} onClick={() => pick(item)}>Run {item}</Button>)',
      {
        items: ['lint', 'test'],
        pick: (name: string) => clicked.push(name),
      }
    ) as EvaluatedElement[];
    expect(buttons).toHaveLength(2);
    expect(buttons[0].children).toEqual(['Run ', 'lint']);
    expect(buttons[1].children).toEqual(['Run ', 'test']);
    callValue(buttons[1].props.onClick, undefined, []);
    callValue(buttons[0].props.onClick, undefined, []);
    expect(clicked).toEqual(['test', 'lint']);
  });
});

describe('compileSurface', () => {
  it('splits {@state} directives from the view', () => {
    const program = compileSurface(
      '{@state const [v, setV] = useState(65)}\n<Card><Text>{v}%</Text></Card>'
    );
    expect(program.diagnostics).toEqual([]);
    expect(program.declarations).toHaveLength(1);
    expect(program.declarations[0].name).toBe('v');
    expect(program.declarations[0].setter).toBe('setV');
    expect(program.view.kind).toBe('element');
  });

  it('reports malformed markup instead of throwing', () => {
    const program = compileSurface('<Card><oops');
    expect(program.diagnostics.length).toBeGreaterThan(0);
  });

  it('reports unclosed directives as diagnostics instead of throwing and mounts safely', () => {
    const program = compileSurface('{@state const [a, setA] = useState(1)');
    expect(program.declarations).toEqual([]);
    expect(program.derived).toEqual([]);
    expect(program.intervals).toEqual([]);
    expect(program.view).toEqual({ kind: 'text', parts: [] });
    expect(program.diagnostics).toHaveLength(1);
    expect(program.diagnostics[0].phase).toBe('directives');

    const surface = createSurface('unclosed', program);
    expect(surface.diagnostics).toHaveLength(1);
    expect(surface.diagnostics[0].phase).toBe('directives');
    expect(surfaceScope(surface)).toEqual({});
  });

  it('mounts legacy SurfaceProgram shapes without optional derived/intervals fields', () => {
    const legacyProgram = {
      declarations: [],
      view: { kind: 'text', parts: [] },
      diagnostics: [{ phase: 'directives', message: 'unclosed' }],
    } as unknown as import('../src/index.js').SurfaceProgram;
    const surface = createSurface('legacy', legacyProgram);
    expect(surface.diagnostics).toEqual([{ phase: 'directives', message: 'unclosed' }]);
    expect(surfaceScope(surface)).toEqual({});
  });

  it('preserves standard JSX inline spaces around {expr} while dropping inter-tag indentation', () => {
    const program = compileSurface(
      '<Card>\n  <Text>Count: {n} items</Text>\n  <Text>{first} {last}</Text>\n</Card>'
    );
    expect(program.diagnostics).toEqual([]);
    const card = (program.view as UiElement).children[0] as UiElement;
    expect(card.children).toHaveLength(2);
    const firstText = card.children[0] as UiElement;
    expect((firstText.children[0] as UiText).parts).toEqual(['Count: ']);
    expect((firstText.children[2] as UiText).parts).toEqual([' items']);
    const secondText = card.children[1] as UiElement;
    expect((secondText.children[1] as UiText).parts).toEqual([' ']);
  });
});

describe('compileSurfacePartial', () => {
  const kids = (node: UiElement) => node.children;

  it('compiles a complete source identically to compileSurface', () => {
    const source = '{@state const [v, setV] = useState(65)}\n<Card><Text>{v}%</Text></Card>';
    const partial = compileSurfacePartial(source);
    expect(partial.pending).toBe('');
    expect(partial.declarations).toHaveLength(1);
    expect((kids(partial.view as UiElement)[0] as UiElement).tag).toBe('Card');
  });

  it('mounts an element once its open tag closes and streams children in', () => {
    const partial = compileSurfacePartial('<Card><Text>hello</Text>');
    expect(partial.pending).toBe('');
    const card = kids(partial.view as UiElement)[0] as UiElement;
    expect(card.tag).toBe('Card');
    expect((card.children[0] as UiElement).tag).toBe('Text');
  });

  it('holds a truncated open tag as pending instead of mounting it', () => {
    const partial = compileSurfacePartial('<Card>done</Card><Slider value={v');
    const card = kids(partial.view as UiElement)[0] as UiElement;
    expect(card.tag).toBe('Card');
    expect(kids(partial.view as UiElement)).toHaveLength(1);
    expect(partial.pending).toContain('<Slider');
  });

  it('holds an unterminated attribute string and an unclosed {@state} as pending', () => {
    const attr = compileSurfacePartial('<Text label="abc');
    expect(attr.pending).toContain('<Text');
    const directive = compileSurfacePartial('<Text>ok</Text>{@state const [v, setV] = useState(');
    expect(directive.pending).toContain('{@state');
    expect(directive.diagnostics).toEqual([]);
    expect((kids(directive.view as UiElement)[0] as UiElement).tag).toBe('Text');
  });

  it('holds a half-written {expr} hole but commits the closed ones', () => {
    const partial = compileSurfacePartial('<Text>{value * 2}</Text>{valu');
    expect(partial.pending).toBe('{valu');
    const text = kids(partial.view as UiElement)[0] as UiElement;
    const parts = (text.children[0] as UiText).parts;
    expect(parts[0]).toMatchObject({ kind: 'expr' });
  });

  it('holds a half-written close tag as pending, never as text', () => {
    for (const tail of ['</', '</b', '</bad']) {
      const partial = compileSurfacePartial(`<Badge>live${tail}`);
      expect(partial.pending).toBe(tail);
      const badge = kids(partial.view as UiElement)[0] as UiElement;
      expect((badge.children[0] as UiText).parts).toEqual(['live']);
    }
  });

  it('auto-closes inner elements when an outer close tag arrives', () => {
    const partial = compileSurfacePartial('<Card><Text>hi</Card>');
    const card = kids(partial.view as UiElement)[0] as UiElement;
    expect((card.children[0] as UiElement).tag).toBe('Text');
  });

  it('parses expression props and event arrows inside braces', () => {
    const partial = compileSurfacePartial('<Slider value={v} onChange={(n) => setV(n + 1)} />');
    const slider = kids(partial.view as UiElement)[0] as UiElement;
    expect(slider.tag).toBe('Slider');
    expect(slider.props.map((p) => p.name)).toEqual(['value', 'onChange']);
    expect(slider.props[1].value).toMatchObject({ kind: 'expr' });
  });

  it('keeps state already declared usable across partial recompiles', () => {
    const early = compileSurfacePartial('{@state const [v, setV] = useState(1)}\n<te');
    expect(early.declarations).toHaveLength(1);
    const later = compileSurfacePartial('{@state const [v, setV] = useState(1)}\n<Text>{v}</Text>');
    const surface = createSurface('s', later);
    expect(surfaceScope(surface).v).toBe(1);
  });

  it('parses JSX inside expression holes during streaming and holds incomplete holes as pending', () => {
    const waiting = compileSurfacePartial('<Row>{ok ? <Badge>Yes</Badge');
    expect(waiting.diagnostics).toEqual([]);
    expect(waiting.pending).toBe('{ok ? <Badge>Yes</Badge');

    const committed = compileSurfacePartial(
      '<Row>{ok ? <Badge>Yes</Badge> : <Badge>No</Badge>}</Row>'
    );
    expect(committed.diagnostics).toEqual([]);
    expect(committed.pending).toBe('');
    const row = kids(committed.view as UiElement)[0] as UiElement;
    const hole = (row.children[0] as UiText).parts[0];
    expect(hole).toMatchObject({ kind: 'expr' });
  });
});

describe('createSurface', () => {
  const source =
    '{@state const [value, setValue] = useState(65)}\n' +
    '{@state const [enabled, setEnabled] = useState(true)}\n' +
    '<Card><Slider value={value} disabled={!enabled} /><Button onClick={() => setValue(65)}>reset</Button></Card>';

  it('installs state and setters, evaluates props live', () => {
    const surface = createSurface('test', compileSurface(source));
    const scope = surfaceScope(surface);
    expect(scope.value).toBe(65);
    const card = (surface.program.view as import('../src/index.js').UiElement)
      .children[0] as import('../src/index.js').UiElement;
    const slider = card.children[0] as import('../src/index.js').UiElement;
    const disabled = slider.props.find((p) => p.name === 'disabled')!.value;
    expect(evalValue(disabled, scope)).toBe(false);
    (scope.setEnabled as (v: boolean) => void)(false);
    expect(evalValue(disabled, surfaceScope(surface))).toBe(true);
  });

  it('notifies subscribers and supports updater arrows', () => {
    const surface = createSurface('test', compileSurface(source));
    let notified = 0;
    surface.state.subscribe(() => (notified += 1));
    const setValue = surfaceScope(surface).setValue as (v: unknown) => void;
    setValue(10);
    setValue((c: number) => c + 5);
    expect(surface.state.get('value')).toBe(15);
    expect(notified).toBe(2);
  });

  it('reaches host capabilities under lody, and absent members abort', () => {
    const capSource = '<Card><Button onClick={() => lody.sendPrompt("go")}>send</Button></Card>';
    const surface = createSurface('test', compileSurface(capSource));
    const sent: string[] = [];
    const scope = surfaceScope(surface, {
      lody: { sendPrompt: (text: string) => sent.push(text) },
    });
    const card = (surface.program.view as UiElement).children[0] as UiElement;
    const button = card.children[0] as UiElement;
    const onClick = button.props.find((p) => p.name === 'onClick')!.value;
    const fn = evalValue(onClick, scope);
    callValue(fn, undefined, []);
    expect(sent).toEqual(['go']);

    const emptyScope = surfaceScope(surface, { lody: {} });
    expect(() => callValue(evalValue(onClick, emptyScope), undefined, [])).toThrow();
  });

  it('evaluates standard top-level JS state, derived values, data tables, Array.from, and helper functions live', () => {
    const derivedSource = `const PLANS = [
  { value: 'plus', price: 20 },
  { value: 'pro', price: 200 },
]
const [plan, setPlan] = useState(PLANS[1].value)
const [seats, setSeats] = useState(3)
const active = PLANS.find((p) => p.value === plan) ?? PLANS[0]
const total = active.price * seats
const series = Array.from({ length: 3 }, (_, i) => ({ step: i + 1, cost: active.price * (i + 1) }))
function fmt(v) { return '$' + v }
const doubleTotal = total * 2

<Card><Text>{fmt(total)}</Text></Card>`;
    const program = compileSurface(derivedSource);
    expect(program.diagnostics).toEqual([]);
    const surface = createSurface('derived', program);
    const scope1 = surfaceScope(surface);
    expect(scope1.plan).toBe('pro');
    expect(scope1.total).toBe(600);
    expect(scope1.doubleTotal).toBe(1200);
    expect(scope1.series).toEqual([
      { step: 1, cost: 200 },
      { step: 2, cost: 400 },
      { step: 3, cost: 600 },
    ]);
    expect(callValue(scope1.fmt, undefined, [scope1.total])).toBe('$600');

    (scope1.setPlan as (v: string) => void)('plus');
    const scope2 = surfaceScope(surface);
    expect(scope2.total).toBe(60);
    expect(scope2.doubleTotal).toBe(120);
  });

  it('holds incomplete streaming top-level JS declarations in pending without diagnostics', () => {
    const streaming = `const [seats, setSeats] = useState(4)
const total = seats * 10
const label = 'still typing`;
    const partial = compileSurfacePartial(streaming);
    expect(partial.diagnostics).toEqual([]);
    expect(partial.declarations).toHaveLength(1);
    expect(partial.derived).toHaveLength(1);
    expect(partial.pending).toBe("const label = 'still typing");
  });

  it('rejects invented directive names like {@const} or {@body}', () => {
    const withConst = compileSurface('{@const x = 1}\n<Text>{x}</Text>');
    expect(withConst.diagnostics[0]?.phase).toBe('directives');
    const withBody = compileSurface('{@body const x = 1}\n<Text>{x}</Text>');
    expect(withBody.diagnostics[0]?.phase).toBe('directives');
  });

  it('isolates errors inside one derived binding without breaking siblings', () => {
    const brokenDerived = `const [n, setN] = useState(2)
const bad = nope.prop
const good = n * 10
<Text>{good}</Text>`;
    const surface = createSurface('iso', compileSurface(brokenDerived));
    const diags: import('../src/index.js').GenuiDiagnostic[] = [];
    const scope = surfaceScope(surface, undefined, diags);
    expect(scope.bad).toBeUndefined();
    expect(scope.good).toBe(20);
    expect(diags).toHaveLength(1);
    expect(diags[0].phase).toBe('eval');
  });

  it('auto-declares missing controlled state pairs seeded from control props', () => {
    const implicit = `<Card>
  <SegmentedControl value={tier} onChange={setTier} options={[{ value: 'free', label: 'Free' }, { value: 'pro', label: 'Pro' }]} />
  <Slider value={seats} onChange={setSeats} min={5} max={50} />
  <Checkbox checked={annual} onChange={setAnnual}>Annual</Checkbox>
  <Input value={query} onChange={setQuery} />
</Card>`;
    const program = compileSurface(implicit);
    expect(program.diagnostics).toEqual([]);
    const surface = createSurface('implicit', program);
    const scope = surfaceScope(surface);
    expect(scope.tier).toBe('free');
    expect(scope.seats).toBe(5);
    expect(scope.annual).toBe(false);
    expect(scope.query).toBe('');
    (scope.setSeats as (v: number) => void)(12);
    expect(surface.state.get('seats')).toBe(12);
  });

  it('tracks dirty state snapshots separately from untouched defaults', () => {
    const surface = createSurface('dirty', compileSurface(source));
    expect(surface.state.isDirty).toBe(false);
    expect(surface.state.dirtySnapshot()).toEqual({});
    const setValue = surfaceScope(surface).setValue as (v: number) => void;
    setValue(80);
    expect(surface.state.isDirty).toBe(true);
    expect(surface.state.dirtySnapshot()).toEqual({ value: 80 });
    expect(surface.state.snapshot()).toEqual({ value: 80, enabled: true });
  });

  it('supports allowlisted pure built-in constructors (RegExp, Date, Map, Set, Intl) and blocks unsafe constructors', () => {
    expect(run("new RegExp('^foo\\\\d+$', 'i').test('FOO42')")).toBe(true);
    expect(run("new Set(['a', 'b', 'a']).size")).toBe(2);
    expect(run("new Map([['k', 7]]).get('k')")).toBe(7);
    expect(run('new Date(Date.UTC(2026, 0, 15)).getUTCFullYear()')).toBe(2026);
    expect(run("new Intl.NumberFormat('en-US').format(12345)")).toBe('12,345');
    expect(() => run("new Function('return 1')")).toThrow();
    expect(() => run(`new RegExp('${'a'.repeat(600)}')`)).toThrow(/512/);
  });

  it('parses top-level useInterval declarations for both full and partial compiles', () => {
    const src = `const [tick, setTick] = useState(0)
const [running, setRunning] = useState(true)
useInterval(() => setTick((t) => t + 1), running ? 250 : null)
<Text>{tick}</Text>`;
    const program = compileSurface(src);
    expect(program.diagnostics).toEqual([]);
    expect(program.intervals).toHaveLength(1);
    const partial = compileSurfacePartial(
      'const [n, setN] = useState(0)\nuseInterval(() => setN(n + 1'
    );
    expect(partial.diagnostics).toEqual([]);
    expect(partial.pending).toContain('useInterval');
  });
});
