/**
 * Parse the view part of a surface source into a UI tree. The view is a JSX
 * fragment: elements map to catalog components, `{expr}` holes become
 * `Expr` values evaluated per render, text stays literal.
 */
import { Parser } from 'acorn';
import jsx from 'acorn-jsx';
import { GenuiError } from './errors.js';
import type { AstNode } from './evaluate.js';

export type UiValue = { kind: 'literal'; value: unknown } | { kind: 'expr'; node: AstNode };

export type UiNode = UiElement | UiText;

export interface UiElement {
  kind: 'element';
  tag: string;
  /** Ordered props; `name === '…'` is a `{...expr}` spread attribute. */
  props: { name: string; value: UiValue; spread?: boolean }[];
  children: UiNode[];
}

export interface UiText {
  kind: 'text';
  /** Literal chunks and `{expr}` holes, in order. */
  parts: (string | UiValue)[];
}

const JsxParser = Parser.extend(jsx());

export function parseView(view: string): UiNode {
  const source = `<>${view}</>`;
  let program: AstNode;
  try {
    program = JsxParser.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
    }) as unknown as AstNode;
  } catch (error) {
    throw new GenuiError(
      'jsx',
      `invalid surface markup: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const statement = (program as unknown as { body: AstNode[] }).body[0];
  const fragment = statement?.type === 'ExpressionStatement' ? statement.expression : undefined;
  if (!fragment || (fragment as AstNode).type !== 'JSXFragment') {
    throw new GenuiError('jsx', 'surface view must be a JSX fragment');
  }
  const node = convertFragment(fragment as AstNode);
  if (node.kind !== 'element') return node;
  return node;
}

function convertFragment(node: AstNode): UiNode {
  const children = convertChildren((node as { children?: AstNode[] }).children ?? []);
  return { kind: 'element', tag: '#fragment', props: [], children };
}

function convertChildren(children: AstNode[]): UiNode[] {
  const out: UiNode[] = [];
  for (const child of children) {
    const converted = convertNode(child);
    if (converted) out.push(converted);
  }
  return out;
}

function convertNode(node: AstNode): UiNode | undefined {
  switch (node.type) {
    case 'JSXText':
      return convertText(node.value as string);
    case 'JSXElement':
      return convertElement(node);
    case 'JSXFragment':
      return convertFragment(node);
    case 'JSXExpressionContainer': {
      const expr = node.expression as AstNode;
      if (expr.type === 'JSXEmptyExpression') return undefined;
      return { kind: 'text', parts: [{ kind: 'expr', node: expr }] };
    }
    case 'JSXSpreadChild': {
      const expr = node.expression as AstNode;
      return { kind: 'text', parts: [{ kind: 'expr', node: expr }] };
    }
    default:
      return undefined;
  }
}

/**
 * Standard JSX literal child whitespace normalization (React/Babel
 * `cleanJSXElementLiteralChild`): tabs become spaces, leading spaces on lines
 * after a newline and trailing spaces on lines before a newline are trimmed,
 * empty lines drop, and remaining lines join with a single space. Inline
 * spaces on a single line (e.g. around `{expr}`) are preserved.
 */
export function cleanJsxText(raw: string): string | undefined {
  const lines = raw.split(/\r\n|\n|\r/);
  let lastNonEmptyLine = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/[^ \t]/.test(lines[i])) {
      lastNonEmptyLine = i;
    }
  }
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/\t/g, ' ');
    if (i > 0) line = line.replace(/^ +/, '');
    if (i < lines.length - 1) line = line.replace(/ +$/, '');
    if (line) {
      if (i !== lastNonEmptyLine) line += ' ';
      out += line;
    }
  }
  return out === '' ? undefined : out;
}

export function convertText(raw: string): UiText | undefined {
  const text = cleanJsxText(raw);
  if (text === undefined) return undefined;
  return { kind: 'text', parts: [text] };
}

export function jsxName(node: AstNode): string {
  switch (node.type) {
    case 'JSXIdentifier':
      return node.name as string;
    case 'JSXMemberExpression':
      return `${jsxName(node.object as AstNode)}.${jsxName(node.property as AstNode)}`;
    case 'JSXNamespacedName':
      return `${jsxName(node.namespace as AstNode)}:${jsxName(node.name as AstNode)}`;
    default:
      return 'unknown';
  }
}

function convertElement(node: AstNode): UiElement {
  const opening = node.openingElement as AstNode;
  const props: UiElement['props'] = [];
  for (const attr of (opening.attributes as AstNode[]) ?? []) {
    if (attr.type === 'JSXSpreadAttribute') {
      props.push({
        name: '…',
        value: { kind: 'expr', node: attr.argument as AstNode },
        spread: true,
      });
      continue;
    }
    const name = jsxName(attr.name as AstNode);
    const value = attr.value as AstNode | null;
    if (value === null) {
      props.push({ name, value: { kind: 'literal', value: true } });
    } else if (value.type === 'Literal') {
      props.push({ name, value: { kind: 'literal', value: value.value } });
    } else if (value.type === 'JSXExpressionContainer') {
      const expr = value.expression as AstNode;
      if (expr.type === 'JSXEmptyExpression') {
        props.push({ name, value: { kind: 'literal', value: true } });
      } else {
        props.push({ name, value: { kind: 'expr', node: expr } });
      }
    } else if (value.type === 'JSXElement' || value.type === 'JSXFragment') {
      props.push({ name, value: { kind: 'expr', node: value } });
    } else {
      throw new GenuiError('jsx', `unsupported attribute value on '${name}'`, value.start);
    }
  }
  const children = convertChildren((node.children as AstNode[]) ?? []);
  return { kind: 'element', tag: jsxName(opening.name as AstNode), props, children };
}
