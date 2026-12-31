import assert from 'node:assert/strict';
import test from 'node:test';
import { remarkCjkEmphasis } from './remark-cjk-emphasis.ts';

type Node = { type: string; value?: string; children?: Node[] };

function run(children: Node[]): Node[] {
  const tree: Node = { type: 'paragraph', children };
  remarkCjkEmphasis()(tree);
  return tree.children ?? [];
}

await test('pairs CJK bold with fullwidth closing punctuation followed by CJK text', () => {
  const out = run([{ type: 'text', value: '一个**轮次（Round）**指一次回复。' }]);
  assert.deepEqual(out, [
    { type: 'text', value: '一个' },
    { type: 'strong', children: [{ type: 'text', value: '轮次（Round）' }] },
    { type: 'text', value: '指一次回复。' },
  ]);
});

await test('pairs Korean/Japanese bold wrapping inline code before a particle', () => {
  const out = run([
    { type: 'text', value: '입력한 뒤 **' },
    { type: 'inlineCode', value: 'Enter' },
    { type: 'text', value: '**를 누릅니다.' },
  ]);
  assert.deepEqual(out, [
    { type: 'text', value: '입력한 뒤 ' },
    { type: 'strong', children: [{ type: 'inlineCode', value: 'Enter' }] },
    { type: 'text', value: '를 누릅니다.' },
  ]);
});

await test('leaves spaced operators, escaped markers, and code blocks untouched', () => {
  const spaced = run([{ type: 'text', value: 'a ** b ** c' }]);
  assert.deepEqual(spaced, [{ type: 'text', value: 'a ** b ** c' }]);

  const escaped = run([{ type: 'text', value: 'literal \\**not bold\\**' }]);
  assert.deepEqual(escaped, [{ type: 'text', value: 'literal \\**not bold\\**' }]);

  const codeTree: Node = {
    type: 'root',
    children: [{ type: 'code', value: '**keep**' }],
  };
  remarkCjkEmphasis()(codeTree);
  assert.deepEqual(codeTree.children, [{ type: 'code', value: '**keep**' }]);
});
