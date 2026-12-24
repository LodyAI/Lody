/**
 * Compile a surface source into a program, and hold one program's runtime
 * state. `compileSurface` is pure; `createSurface` installs `{@state}`
 * declarations into a `SurfaceState` and hands the renderer a scope of
 * current values plus setters.
 */
import { Parser } from 'acorn';
import jsx from 'acorn-jsx';
import {
  splitDirectives,
  splitDirectivesPartial,
  splitLeadingDeclarations,
  type SurfaceDirective,
  type TopLevelStatement,
} from './directives.js';
import { diagnosticOf, type GenuiDiagnostic } from './errors.js';
import { evaluate, type AstNode } from './evaluate.js';
import { parseView, type UiElement, type UiNode } from './jsx.js';
import { parseViewPartial } from './jsx-partial.js';
import {
  parseStateDirective,
  parseTopLevelDeclaration,
  SurfaceState,
  type DerivedDeclaration,
  type IntervalDeclaration,
  type StateDeclaration,
} from './state.js';

const DirectiveParser = Parser.extend(jsx());
const parseDirectiveAst = (src: string) =>
  DirectiveParser.parse(src, { ecmaVersion: 'latest', sourceType: 'module' });

export interface SurfaceProgram {
  readonly declarations: StateDeclaration[];
  readonly derived: DerivedDeclaration[];
  readonly intervals: IntervalDeclaration[];
  readonly view: UiNode;
  readonly diagnostics: GenuiDiagnostic[];
}

function compileDirectivesAndPrelude(
  directives: readonly SurfaceDirective[],
  prelude: readonly TopLevelStatement[]
): {
  declarations: StateDeclaration[];
  derived: DerivedDeclaration[];
  intervals: IntervalDeclaration[];
  diagnostics: GenuiDiagnostic[];
} {
  const diagnostics: GenuiDiagnostic[] = [];
  const declarations: StateDeclaration[] = [];
  const derived: DerivedDeclaration[] = [];
  const intervals: IntervalDeclaration[] = [];
  for (const directive of directives) {
    if (directive.name !== 'state') {
      diagnostics.push({ phase: 'directives', message: `unknown directive '@${directive.name}'` });
      continue;
    }
    try {
      declarations.push(
        ...parseStateDirective(directive.code, parseDirectiveAst, directive.offset)
      );
    } catch (error) {
      diagnostics.push({ ...diagnosticOf(error, 'state'), offset: directive.offset });
    }
  }
  for (const stmt of prelude) {
    try {
      const parsed = parseTopLevelDeclaration(stmt.code, parseDirectiveAst, stmt.offset);
      declarations.push(...parsed.states);
      derived.push(...parsed.derived);
      intervals.push(...parsed.intervals);
    } catch (error) {
      diagnostics.push({ ...diagnosticOf(error, 'state'), offset: stmt.offset });
    }
  }
  return { declarations, derived, intervals, diagnostics };
}

const CHANGE_PROP_NAMES = new Set(['onChange', 'onValueChange', 'onCheckedChange']);

function literalAst(value: unknown): AstNode {
  return { type: 'Literal', value, start: 0, end: 0 };
}

function firstOptionLiteral(node: UiElement): AstNode | null {
  const listProp = node.props.find(
    (p) => !p.spread && (p.name === 'options' || p.name === 'items')
  );
  if (
    listProp &&
    listProp.value.kind === 'expr' &&
    listProp.value.node.type === 'ArrayExpression'
  ) {
    const first = (listProp.value.node.elements as (AstNode | null)[] | undefined)?.[0];
    if (first?.type === 'Literal') return first;
    if (first?.type === 'ObjectExpression') {
      const props = first.properties as AstNode[];
      const valueProp = props.find(
        (prop) =>
          prop.type === 'Property' &&
          !prop.computed &&
          ((prop.key as AstNode).name === 'value' || (prop.key as AstNode).value === 'value')
      );
      if (valueProp && (valueProp.value as AstNode).type === 'Literal') {
        return valueProp.value as AstNode;
      }
    }
  }
  if (node.tag === 'RadioGroup' || node.tag === 'Tabs') {
    const childTag = node.tag === 'RadioGroup' ? 'Radio' : 'Tabs:Panel';
    const child = node.children.find(
      (c): c is UiElement => c.kind === 'element' && c.tag === childTag
    );
    const valProp = child?.props.find((p) => !p.spread && p.name === 'value');
    if (valProp?.value.kind === 'literal') return literalAst(valProp.value.value);
  }
  return null;
}

function inferImplicitInit(node: UiElement): AstNode {
  if (node.tag === 'Checkbox' || node.tag === 'Switch') return literalAst(false);
  if (node.tag === 'Slider') {
    const minProp = node.props.find((p) => !p.spread && p.name === 'min');
    if (minProp?.value.kind === 'literal' && typeof minProp.value.value === 'number') {
      return literalAst(minProp.value.value);
    }
    if (
      minProp?.value.kind === 'expr' &&
      minProp.value.node.type === 'Literal' &&
      typeof minProp.value.node.value === 'number'
    ) {
      return minProp.value.node;
    }
    return literalAst(0);
  }
  const opt = firstOptionLiteral(node);
  if (opt) return opt;
  return literalAst('');
}

/**
 * Auto-declare missing state slots when a controlled element pairs
 * `value={x}` / `checked={x}` with `onChange={setX}` (or legacy aliases) and
 * neither `x` nor `setX` was declared at the top of the surface.
 */
function repairImplicitStateDeclarations(
  view: UiNode,
  declarations: StateDeclaration[],
  derived: DerivedDeclaration[]
): void {
  const known = new Set<string>();
  for (const d of declarations) {
    known.add(d.name);
    known.add(d.setter);
  }
  for (const d of derived) known.add(d.name);

  const visit = (node: UiNode) => {
    if (node.kind !== 'element') return;
    const valProp = node.props.find(
      (p) => !p.spread && (p.name === 'value' || p.name === 'checked') && p.value.kind === 'expr'
    );
    const changeProp = node.props.find(
      (p) => !p.spread && CHANGE_PROP_NAMES.has(p.name) && p.value.kind === 'expr'
    );
    if (
      valProp?.value.kind === 'expr' &&
      changeProp?.value.kind === 'expr' &&
      valProp.value.node.type === 'Identifier' &&
      changeProp.value.node.type === 'Identifier'
    ) {
      const name = valProp.value.node.name as string;
      const setter = changeProp.value.node.name as string;
      const expectedSetter = `set${name.charAt(0).toUpperCase()}${name.slice(1)}`;
      if (setter === expectedSetter && !known.has(name) && !known.has(setter)) {
        known.add(name);
        known.add(setter);
        declarations.push({ name, setter, init: inferImplicitInit(node) });
      }
    }
    for (const child of node.children) visit(child);
  };
  visit(view);
}

export function compileSurface(source: string): SurfaceProgram {
  let rawView: string;
  let directives: SurfaceDirective[];
  try {
    ({ view: rawView, directives } = splitDirectives(source));
  } catch (error) {
    return {
      declarations: [],
      derived: [],
      intervals: [],
      view: { kind: 'text', parts: [] },
      diagnostics: [diagnosticOf(error, 'directives')],
    };
  }
  const { statements, view } = splitLeadingDeclarations(rawView, false);
  const { declarations, derived, intervals, diagnostics } = compileDirectivesAndPrelude(
    directives,
    statements
  );
  let tree: UiNode;
  try {
    tree = parseView(view);
  } catch (error) {
    diagnostics.push(diagnosticOf(error, 'jsx'));
    tree = { kind: 'text', parts: [] };
  }
  repairImplicitStateDeclarations(tree, declarations, derived);
  return { declarations, derived, intervals, view: tree, diagnostics };
}

/**
 * Streaming counterpart: the source may end mid-construct. Committed directives,
 * top-level declarations, and view nodes compile as usual; the truncated tail
 * comes back as `pending` with no diagnostics, so a fence still being written
 * renders its prefix.
 */
export interface PartialSurfaceProgram extends SurfaceProgram {
  readonly pending: string;
}

export function compileSurfacePartial(source: string): PartialSurfaceProgram {
  const { view: rawView, directives, pending: directivePending } = splitDirectivesPartial(source);
  const { statements, view, pending: preludePending } = splitLeadingDeclarations(rawView, true);
  const { declarations, derived, intervals, diagnostics } = compileDirectivesAndPrelude(
    directives,
    statements
  );
  const partial = parseViewPartial(view);
  repairImplicitStateDeclarations(partial.node, declarations, derived);
  return {
    declarations,
    derived,
    intervals,
    view: partial.node,
    diagnostics: [...diagnostics, ...partial.diagnostics],
    pending: partial.pending + preludePending + directivePending,
  };
}

export interface Surface {
  readonly id: string;
  readonly program: SurfaceProgram;
  readonly state: SurfaceState;
  readonly diagnostics: GenuiDiagnostic[];
}

/**
 * A host may pass a long-lived `state` store: re-declared slots keep committed
 * values across program revisions, which is the Revision contract.
 */
export function createSurface(
  id: string,
  program: SurfaceProgram,
  options: { maxSteps?: number; state?: SurfaceState } = {}
): Surface {
  const state = options.state ?? new SurfaceState(id);
  const diagnostics = [...program.diagnostics];
  const scope: Record<string, unknown> = {};
  const ordered = [
    ...program.declarations.map((decl, index) => ({
      kind: 'state' as const,
      offset: decl.offset ?? Number.MAX_SAFE_INTEGER - program.declarations.length + index,
      index,
      decl,
    })),
    ...(program.derived ?? []).map((decl, index) => ({
      kind: 'derived' as const,
      offset: decl.offset ?? Number.MAX_SAFE_INTEGER,
      index,
      decl,
    })),
  ].sort((a, b) => a.offset - b.offset || a.index - b.index);

  for (const item of ordered) {
    if (item.kind === 'derived') {
      if (Object.hasOwn(scope, item.decl.name)) continue;
      // Pre-evaluate static derived bindings that appear before state initializers
      // so `const PLANS = [...]; const [p, setP] = useState(PLANS[0].value)` works.
      try {
        scope[item.decl.name] = evaluate(item.decl.expr, scope, { maxSteps: options.maxSteps });
      } catch {
        // Derived values that depend on later state slots will evaluate cleanly during render.
      }
      continue;
    }
    const declaration = item.decl;
    if (Object.hasOwn(scope, declaration.name)) {
      diagnostics.push({ phase: 'state', message: `duplicate state '${declaration.name}'` });
      continue;
    }
    try {
      const initial = evaluate(declaration.init, scope, { maxSteps: options.maxSteps });
      state.declare(declaration.name, initial);
      scope[declaration.name] = state.get(declaration.name);
      scope[declaration.setter] = state.makeSetter(declaration.name);
    } catch (error) {
      diagnostics.push(diagnosticOf(error, 'state'));
    }
  }
  return { id, program, state, diagnostics };
}

/**
 * The scope expressions evaluate against: host globals, committed state values
 * plus setters, and top-level derived declarations evaluated in declaration
 * order. Errors in one derived binding are isolated to that binding.
 */
export function surfaceScope(
  surface: Surface,
  globals?: Record<string, unknown>,
  diagnostics?: GenuiDiagnostic[]
): Record<string, unknown> {
  const scope: Record<string, unknown> = { ...globals };
  for (const declaration of surface.program.declarations) {
    if (!(declaration.name in scope)) scope[declaration.name] = surface.state.get(declaration.name);
    if (!(declaration.setter in scope))
      scope[declaration.setter] = surface.state.makeSetter(declaration.name);
  }
  for (const derived of surface.program.derived ?? []) {
    if (Object.hasOwn(scope, derived.name)) {
      diagnostics?.push({
        phase: 'directives',
        message: `duplicate binding '${derived.name}'`,
        offset: derived.offset,
      });
      continue;
    }
    try {
      scope[derived.name] = evaluate(derived.expr, scope);
    } catch (error) {
      diagnostics?.push({ ...diagnosticOf(error, 'eval'), offset: derived.offset });
      scope[derived.name] = undefined;
    }
  }
  return scope;
}

/** Evaluate one `UiValue` prop against the current scope; errors surface as diagnostics. */
export function evalValue(
  value: import('./jsx.js').UiValue,
  scope: Record<string, unknown>
): unknown {
  if (value.kind === 'literal') return value.value;
  return evaluate(value.node as AstNode, scope);
}
