import assert from 'node:assert/strict';
import { test } from 'vitest';
import { costOf, priceOf } from './prices';

const million = { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 };
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

test('a price is found whatever is hung on the name of the model', () => {
  for (const id of [
    'claude-opus-5-5',
    'claude-opus-5-5-20260301',
    'anthropic/claude-opus-5-5',
    'claude-opus-5-5[1m]',
  ])
    assert.equal(priceOf(id)?.output, 20, id);
  assert.equal(priceOf('gpt-5.4')?.input, 2.5);
  assert.equal(priceOf('some-local-model'), undefined);
  // A cousin with another price is not the same model.
  assert.equal(priceOf('gpt-5.4-unheard-of'), undefined);
});

test('each kind of token has its own price, and an hour in the cache costs more than five minutes', () => {
  const { cost } = costOf('claude-opus-5-5', million, { hour: 0, prompt: 1000 })!;
  assert.deepEqual(cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  near(costOf('claude-opus-5-5', million, { hour: 1e6, prompt: 1000 })!.cost.cacheWrite, 8);
  near(costOf('claude-opus-5-5', million, { hour: 5e5, prompt: 1000 })!.cost.cacheWrite, 6.5);
});

test('without a cache everything read or written would have been fresh input', () => {
  near(costOf('claude-opus-5-5', million, { hour: 0, prompt: 1000 })!.uncached, 4 * 3 + 20);
});

test('long prompts cost more where the price list says so', () => {
  near(costOf('claude-haiku-5-5', million, { hour: 0, prompt: 100_000 })!.cost.output, 0.5);
  near(costOf('claude-haiku-5-5', million, { hour: 0, prompt: 100_001 })!.cost.output, 2.5);
  near(costOf('gpt-5.5', million, { hour: 0, prompt: 300_000 })!.cost.output, 45);
});

test('DeepSeek and other synced native models use official list prices', () => {
  for (const id of [
    'deepseek-flash',
    'deepseek-v4.1-flash',
    'opencode-go/deepseek-v4.1-flash',
    'deepseek-v4.1-flash-1214',
    'deepseek-v4.1-flash-1017',
  ]) {
    const p = priceOf(id);
    assert.ok(p, id);
    near(p.input, 0.3);
    near(p.read, 0.006);
    near(p.output, 1.2);
  }
  const pro = priceOf('opencode-go/deepseek-v4-pro');
  assert.ok(pro);
  near(pro.input, 1.32);
  near(pro.read, 0.044);
  near(pro.output, 3.96);
  // Reasoning-effort suffixes fall back to the base model price.
  const neon = priceOf('gemini-4-neon-high');
  assert.ok(neon);
  near(neon.input, 3);
  near(neon.output, 15);
  // Case-insensitive lookup for MiniMax.
  const mm = priceOf('minimax-m3.1-flash');
  assert.ok(mm);
  near(mm.input, 0.15);
  near(mm.output, 0.6);
});
