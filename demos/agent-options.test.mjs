import assert from 'node:assert/strict';
import test from 'node:test';
import { demoAgentOptions } from './agent-options.mjs';

const get = (options, id) => options.find((option) => option.id === id);

test('Codex offers nine models, with Persistent only on 6.3 Astra and speed tiers on 6.2 Sol', () => {
  const codex = demoAgentOptions('demo-codex');
  const source = codex.create([
    { configId: 'reasoning_effort', value: 'persistent' },
    { configId: 'plan_mode', type: 'boolean', value: true },
    { configId: 'mode', value: 'read-only' },
  ]);
  const session = codex.describe(source, { session: true });
  assert.equal(session.models.currentModelId, 'gpt-6.3-astra[persistent]');
  assert.equal(get(session.configOptions, 'model').options.length, 9);
  assert.equal(get(session.configOptions, 'fast-mode').type, 'boolean');
  assert.equal(session.modes.currentModeId, 'read-only');
  assert.equal(get(session.configOptions, 'plan_mode').currentValue, true);

  const sol = codex.set(source, { configId: 'model', value: 'gpt-6.2-sol' });
  assert.equal(get(sol, 'reasoning_effort').currentValue, 'low');
  assert.equal(codex.set(sol, { configId: 'reasoning_effort', value: 'persistent' }), null);
  assert.deepEqual(
    get(sol, 'fast-mode').options.map((o) => o.value),
    ['off', 'fast', 'ultrafast']
  );
  const fastSol = codex.set(sol, { configId: 'fast-mode', value: 'ultrafast' });
  const astra = codex.set(fastSol, { configId: 'model', value: 'gpt-6.3-astra' });
  assert.equal(get(astra, 'fast-mode').currentValue, false);
  assert.equal(get(astra, 'plan_mode').currentValue, true);
  assert.equal(get(astra, 'mode').currentValue, 'read-only');
});

test('Claude planning is a permission mode and changing a fork leaves the parent and new chats alone', () => {
  const claude = demoAgentOptions('demo-claude');
  const parent = claude.create([{ configId: 'effort', value: 'max' }]);
  const fork = claude.create([{ configId: 'mode', value: 'plan' }], parent);
  assert.equal(claude.describe(fork).modes.currentModeId, 'plan');
  assert.equal(get(fork, 'plan_mode'), undefined);
  assert.equal(get(fork, 'effort').currentValue, 'max');
  assert.equal(claude.describe(parent).modes.currentModeId, 'auto');
  assert.equal(get(claude.create(), 'effort').currentValue, 'xhigh');
});

test('Antigravity drops thinking levels on Orchestrator, including in the catalog before the first turn', () => {
  const agy = demoAgentOptions('demo-antigravity');
  const neon = agy.create([{ configId: 'thought_level', value: 'xhigh' }]);
  const initial = agy.describe(neon, { session: true });
  assert.equal(initial.models.currentModelId, 'gemini-4-neon-xhigh');
  assert.equal(get(initial.configOptions, 'model').options.length, 8);
  const model = 'gemini-pro-orchestrator-neon';
  const preview = initial._meta.lody.modelConfigOptions[model];
  assert.equal(get(preview, 'thought_level'), undefined);
  const switched = agy.set(neon, { configId: 'model', value: model });
  assert.equal(agy.describe(switched, { session: true }).models.currentModelId, model);
  assert.equal(get(switched, 'thought_level'), undefined);
  const restored = agy.set(switched, { configId: 'model', value: 'gemini-4-neon' });
  assert.equal(get(restored, 'thought_level').currentValue, 'high');
});
