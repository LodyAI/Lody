/**
 * Host-owned interaction state for one surface. The model's program declares
 * slots through `{@state const [value, setValue] = useState(init)}`; the store
 * owns the values, the host owns the lifecycle, and writes bump a version the
 * renderer subscribes to. Setters accept a literal or an updater arrow, so
 * `setValue(v => v + 1)` reads the committed value, never a stale closure.
 */
import { callValue, isInterpretedFunction, type AstNode } from './evaluate.js';
import { GenuiError } from './errors.js';

export interface StateDeclaration {
  /** The binding name expressions read (`value`). */
  readonly name: string;
  /** The setter name expressions call (`setValue`). */
  readonly setter: string;
  /** Parsed initializer expression. */
  readonly init: AstNode;
  readonly offset?: number;
}

export interface DerivedDeclaration {
  /** The declared binding name (`total`, `PLANS`, `fmt`). */
  readonly name: string;
  /** Expression evaluated per render in declaration order. */
  readonly expr: AstNode;
  readonly offset?: number;
}

export interface IntervalDeclaration {
  /** Callback expression invoked on each host-managed tick. */
  readonly callback: AstNode;
  /** Delay expression in milliseconds (null/false/<=0 pauses the interval). */
  readonly delay: AstNode;
  readonly offset?: number;
}

export class SurfaceState {
  private readonly slots = new Map<string, unknown>();
  private readonly initialValues = new Map<string, unknown>();
  private readonly touched = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private changeVersion = 0;

  constructor(private readonly surfaceId: string) {}

  get version() {
    return this.changeVersion;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Declare a slot once; a re-declare keeps the committed value (Revision semantics). */
  declare(name: string, initial: unknown) {
    if (!this.slots.has(name)) {
      this.slots.set(name, initial);
      this.initialValues.set(name, initial);
    }
  }

  get(name: string): unknown {
    return this.slots.get(name);
  }

  keys(): string[] {
    return [...this.slots.keys()];
  }

  snapshot(): Record<string, unknown> {
    return Object.fromEntries(this.slots);
  }

  /** State slots modified by interaction since initial mount. */
  dirtySnapshot(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of this.touched) {
      if (this.slots.has(key)) out[key] = this.slots.get(key);
    }
    return out;
  }

  get isDirty(): boolean {
    return this.touched.size > 0;
  }

  initialSnapshot(): Record<string, unknown> {
    return Object.fromEntries(this.initialValues);
  }

  set(name: string, next: unknown | ((current: unknown) => unknown)) {
    if (!this.slots.has(name)) {
      throw new GenuiError('state', `unknown state '${name}' for ${this.surfaceId}`);
    }
    const current = this.slots.get(name);
    const value = typeof next === 'function' ? (next as (c: unknown) => unknown)(current) : next;
    this.slots.set(name, value);
    this.touched.add(name);
    this.changeVersion += 1;
    for (const listener of this.listeners) listener();
  }

  /** Build the setter a `{@state}` declaration installs in the program scope. */
  makeSetter(name: string): (next: unknown) => void {
    return (next: unknown) => {
      this.set(
        name,
        isInterpretedFunction(next)
          ? (current: unknown) => callValue(next, undefined, [current])
          : next
      );
    };
  }
}

/**
 * Parse one legacy `{@state ...}` directive body: `const [x, setX] = useState(init)`.
 */
export function parseStateDirective(
  code: string,
  parser: (src: string) => unknown,
  offset?: number
): StateDeclaration[] {
  const program = parser(code) as { body: AstNodeLike[] };
  const declarations: StateDeclaration[] = [];
  for (const statement of program.body) {
    if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') {
      throw new GenuiError('state', '{@state} accepts only `const [x, setX] = useState(init)`');
    }
    for (const declaration of statement.declarations as AstNodeLike[]) {
      declarations.push(parseStateDeclarator(declaration, offset));
    }
  }
  return declarations;
}

/**
 * Parse a standard top-level JavaScript declaration (`const [x, setX] = useState(init)`,
 * `const name = expr`, or `function name(...) { ... }`) placed above JSX markup.
 */
export function parseTopLevelDeclaration(
  code: string,
  parser: (src: string) => unknown,
  offset?: number
): {
  states: StateDeclaration[];
  derived: DerivedDeclaration[];
  intervals: IntervalDeclaration[];
} {
  const program = parser(code) as { body: AstNodeLike[] };
  const states: StateDeclaration[] = [];
  const derived: DerivedDeclaration[] = [];
  const intervals: IntervalDeclaration[] = [];
  for (const statement of program.body) {
    if (statement.type === 'VariableDeclaration') {
      for (const declaration of statement.declarations as AstNodeLike[]) {
        if (statement.kind === 'const' && isUseStateDeclarator(declaration)) {
          states.push(parseStateDeclarator(declaration, offset));
        } else {
          derived.push(...parseDerivedDeclarator(declaration, offset));
        }
      }
      continue;
    }
    if (statement.type === 'FunctionDeclaration') {
      derived.push(...parseFunctionDeclaration(statement, offset));
      continue;
    }
    if (statement.type === 'ExpressionStatement') {
      const expr = statement.expression as AstNodeLike;
      if (
        expr.type === 'CallExpression' &&
        (expr.callee as AstNodeLike).type === 'Identifier' &&
        (expr.callee as AstNodeLike).name === 'useInterval'
      ) {
        const args = expr.arguments as AstNode[];
        if (args.length < 2) {
          throw new GenuiError('state', 'useInterval requires `(callback, delayMs)`');
        }
        intervals.push({
          callback: args[0],
          delay: args[1],
          ...(offset !== undefined ? { offset } : {}),
        });
        continue;
      }
    }
    throw new GenuiError(
      'state',
      'top-level declarations support only `const`, `let`, `function`, or `useInterval`'
    );
  }
  return { states, derived, intervals };
}

interface AstNodeLike {
  type: string;
  [key: string]: unknown;
}

function isUseStateCall(init: AstNodeLike | null): boolean {
  if (init?.type !== 'CallExpression') return false;
  const callee = init.callee as AstNodeLike;
  return callee.type === 'Identifier' && callee.name === 'useState';
}

function isUseStateDeclarator(declaration: AstNodeLike): boolean {
  const id = declaration.id as AstNodeLike;
  const init = declaration.init as AstNodeLike | null;
  return id.type === 'ArrayPattern' && isUseStateCall(init);
}

function parseStateDeclarator(declaration: AstNodeLike, offset?: number): StateDeclaration {
  const id = declaration.id as AstNodeLike;
  const init = declaration.init as AstNodeLike | null;
  if (id.type !== 'ArrayPattern' || !isUseStateCall(init)) {
    throw new GenuiError('state', 'state must be declared as `const [x, setX] = useState(init)`');
  }
  const [nameEl, setterEl] = id.elements as (AstNodeLike | null)[];
  if (nameEl?.type !== 'Identifier' || setterEl?.type !== 'Identifier') {
    throw new GenuiError('state', 'useState must destructure `[name, setName]`');
  }
  const args = (init as AstNodeLike).arguments as AstNodeLike[];
  return {
    name: nameEl.name as string,
    setter: setterEl.name as string,
    init: (args[0] ?? { type: 'Literal', value: undefined, start: 0, end: 0 }) as AstNode,
    ...(offset !== undefined ? { offset } : {}),
  };
}

function parseFunctionDeclaration(statement: AstNodeLike, offset?: number): DerivedDeclaration[] {
  const id = statement.id as AstNodeLike | null;
  if (id?.type !== 'Identifier') {
    throw new GenuiError('state', 'top-level helper function must have a name');
  }
  const fnExpr: AstNode = {
    type: 'FunctionExpression',
    id,
    params: statement.params,
    body: statement.body,
    async: statement.async ?? false,
    generator: statement.generator ?? false,
    start: (statement.start as number | undefined) ?? 0,
    end: (statement.end as number | undefined) ?? 0,
  };
  return [
    {
      name: id.name as string,
      expr: fnExpr,
      ...(offset !== undefined ? { offset } : {}),
    },
  ];
}

function parseDerivedDeclarator(declaration: AstNodeLike, offset?: number): DerivedDeclaration[] {
  const id = declaration.id as AstNodeLike;
  const init = declaration.init as AstNodeLike | null;
  if (!init) {
    throw new GenuiError('state', 'top-level declaration requires an initializer');
  }
  if (id.type !== 'Identifier') {
    throw new GenuiError('state', 'top-level declaration must bind a simple identifier');
  }
  return [
    {
      name: id.name as string,
      expr: init as AstNode,
      ...(offset !== undefined ? { offset } : {}),
    },
  ];
}
