import fs from 'node:fs';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Flock } from '@loro-dev/flock-wasm';
import {
  AgentConfigControlResultSchema,
  getMachineFlockAcpCapabilities,
  getMachineFlockAgentConfigs,
  getMachineFlockBuiltinAgentOptOuts,
  getMachineFlockProviderSetups,
  machineFlockKeys,
  readMachineFlockRowsFromFlock,
  writeMachineFlockRowToFlock,
  type AgentConfigControlOperation,
  type AgentConfigDraft,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineFlockWritableFlock,
  type MachineId,
  type SessionId,
} from '@lody/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MachineAgentStore } from './machine-agent-store';

const SECRET = 'synthetic-secret-value';
const machineId = 'machine-1' as MachineId;
let directory: string;
let file: string;
let operation = 0;
const operationId = () => `00000000-0000-4000-8000-${String(++operation).padStart(12, '0')}`;
const open = () => new MachineAgentStore({ file, machineId, now: () => 1_000 });
const sharedFlock = () => new Flock() as unknown as MachineFlockWritableFlock;
const draft = (id: string, extra: Partial<AgentConfigDraft> = {}): AgentConfigDraft => ({
  id,
  machineId,
  name: id,
  cliType: 'builtin',
  agentType: 'claude',
  env: { ANTHROPIC_API_KEY: SECRET },
  ...extra,
});
const save = (
  config: AgentConfigDraft,
  expectedRevision: number | null = null,
  extra: Partial<Extract<AgentConfigControlOperation, { action: 'save' }>> = {}
): AgentConfigControlOperation => ({
  action: 'save',
  operationId: operationId(),
  expectedRevision,
  config,
  ...extra,
});
const configs = (flock: MachineFlockWritableFlock) =>
  getMachineFlockAgentConfigs(readMachineFlockRowsFromFlock(flock));
const row = (id: string, extra: Partial<AgentConfigMeta> = {}): AgentConfigMeta => ({
  id: id as AgentConfigId,
  machineId,
  name: id,
  description: undefined,
  cliType: 'builtin',
  agentType: 'codex',
  env: {},
  ...extra,
});
const writeShared = (flock: MachineFlockWritableFlock, config: AgentConfigMeta) =>
  writeMachineFlockRowToFlock(flock, {
    key: machineFlockKeys.agentConfig(config.id),
    value: config,
  });

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'lody-agent-store-'));
  file = path.join(directory, 'agent-configs.json');
});
afterEach(() => rm(directory, { recursive: true, force: true }));

describe('owner operations', () => {
  it('stores a change on Windows although another process briefly holds the file', () => {
    const store = open();
    const os = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    try {
      expect(store.control(save(draft('kept')))).toMatchObject({ ok: true });
    } finally {
      rename.mockRestore();
      wait.mockRestore();
      os.mockRestore();
    }
    expect(Object.keys(configs(open().flock))).toEqual(['kept']);
  });

  it.each(['win32', 'linux'] as const)(
    'keeps every stored Agent when a write is interrupted on %s',
    (platform) => {
      const store = open();
      store.control(save(draft('kept')));
      const writeFile = fs.writeFileSync;
      const os = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((target, data) => {
        writeFile(target, String(data).slice(0, 20));
        throw new Error('interrupted');
      });
      try {
        expect(store.control(save(draft('second')))).toMatchObject({ ok: false });
      } finally {
        write.mockRestore();
        os.mockRestore();
      }
      const reopened = open();
      expect(reopened.damaged).toBe(false);
      expect(Object.keys(configs(reopened.flock))).toEqual(['kept']);
      expect(fs.readdirSync(directory)).toEqual(['agent-configs.json']);
    }
  );

  it('keeps a saved configuration across restarts in an owner-only file', async () => {
    expect(open().control(save(draft('a')))).toMatchObject({ ok: true, id: 'a', revision: 1 });
    expect(configs(open().flock)['a' as AgentConfigId]?.env).toEqual({ ANTHROPIC_API_KEY: SECRET });
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('never returns a key to the owner', () => {
    const store = open();
    store.control(save(draft('a')));
    const listed = store.control({ action: 'list' });
    expect(listed).toMatchObject({
      ok: true,
      configs: [{ id: 'a', env: { ANTHROPIC_API_KEY: { set: true } } }],
    });
    expect(JSON.stringify(listed)).not.toContain(SECRET);
  });

  it('answers a retried save with its first outcome, also after a restart and a delete', () => {
    const create = save(draft('a'));
    const first = open().control(create);
    const store = open();
    expect(store.control(create)).toEqual(first);
    store.control({ action: 'delete', operationId: operationId(), id: 'a', expectedRevision: 1 });
    expect(store.control(create)).toEqual(first);
    expect(configs(store.flock)).toEqual({});
    expect(store.control(save(draft('a')))).toMatchObject({ ok: false, code: 'conflict' });
  });

  it('refuses an edit or delete that started from an older revision', () => {
    const store = open();
    store.control(save(draft('a')));
    expect(store.control(save(draft('a', { name: 'first device' }), 1))).toMatchObject({
      revision: 2,
    });
    expect(store.control(save(draft('a', { name: 'second device' }), 1))).toMatchObject({
      ok: false,
      code: 'conflict',
    });
    expect(
      store.control({ action: 'delete', operationId: operationId(), id: 'a', expectedRevision: 1 })
    ).toMatchObject({ ok: false, code: 'conflict' });
    expect(configs(store.flock)['a' as AgentConfigId]?.name).toBe('first device');
  });

  describe('a draft saved again by the device that created it', () => {
    const codex = (name: string) => draft('a', { agentType: 'codex', env: {}, name });
    const setups = (store: MachineAgentStore) =>
      getMachineFlockProviderSetups(readMachineFlockRowsFromFlock(store.flock));
    const id = 'a' as AgentConfigId;
    const prepared = () => {
      const store = open();
      store.control(save(codex('first'), null, { setup: true }));
      return store;
    };
    const finish = (store: MachineAgentStore) => {
      store.flock.set(machineFlockKeys.agentConfig(id), setups(store)[id]!.config);
      store.flock.delete(machineFlockKeys.providerSetup(id));
      store.flock.commit();
    };

    it('replaces the unfinished setup and starts a new attempt', () => {
      const store = prepared();
      expect(store.control(save(codex('second'), null, { setup: true }))).toMatchObject({
        ok: true,
      });
      expect(setups(store)[id]).toMatchObject({
        status: 'queued',
        attempt: 2,
        config: { name: 'second' },
      });
    });

    it('replaces the unfinished setup with an Agent that needs none', () => {
      const store = prepared();
      expect(store.control(save(codex('second')))).toMatchObject({ ok: true });
      expect(setups(store)).toEqual({});
      const reopened = open();
      expect(
        reopened.control({ action: 'setup-cancel', operationId: operationId(), id })
      ).toMatchObject({ ok: false, code: 'conflict' });
      expect(configs(reopened.flock)[id]?.name).toBe('second');
    });

    it('honors cancellation racing an unchanged setup publication across restarts', () => {
      const cancel = { action: 'setup-cancel', operationId: operationId(), id } as const;
      finish(prepared());
      const answer = open().control(cancel);
      expect(answer).toEqual({ ok: true, id });
      const reopened = open();
      expect(reopened.control(cancel)).toEqual(answer);
      expect(configs(reopened.flock)).toEqual({});
      expect(reopened.control(save(codex('late'), null, { setup: true }))).toMatchObject({
        ok: false,
        code: 'conflict',
      });
    });

    it('changes the finished Agent, also after a restart', () => {
      finish(prepared());
      const store = open();
      const saved = store.control(save(codex('second'), null, { setup: true }));
      expect(saved).toMatchObject({ ok: true, revision: expect.any(Number) });
      expect(configs(store.flock)[id]?.name).toBe('second');
      expect(setups(store)).toEqual({});
    });

    it('does not overwrite a change another device made to the finished Agent', () => {
      const store = prepared();
      const cancel = { action: 'setup-cancel', operationId: operationId(), id } as const;
      finish(store);
      const listed = store.control({ action: 'list' });
      const revision = listed.ok ? listed.configs?.[0]?.revision : undefined;
      if (!revision) throw new Error('Expected the finished setup revision');
      expect(store.control(save(codex('elsewhere'), revision))).toMatchObject({ ok: true });
      const reopened = open();
      expect(reopened.control(cancel)).toMatchObject({ ok: false, code: 'conflict' });
      expect(reopened.control(save(codex('second'), null, { setup: true }))).toMatchObject({
        code: 'conflict',
      });
      expect(configs(open().flock)[id]?.name).toBe('elsewhere');
    });

    it('does not bring back an Agent deleted after its setup', () => {
      const store = prepared();
      finish(store);
      const listed = store.control({ action: 'list' });
      const expectedRevision = listed.ok ? listed.configs![0]!.revision : 0;
      store.control({ action: 'delete', operationId: operationId(), id, expectedRevision });
      expect(store.control(save(codex('second'), null, { setup: true }))).toMatchObject({
        code: 'conflict',
      });
    });
  });

  it('does not reserve missing IDs or remove ordinary Agents through setup cancellation', () => {
    const id = 'a' as AgentConfigId;
    const store = open();
    const cancel = () => store.control({ action: 'setup-cancel', operationId: operationId(), id });
    expect(cancel()).toMatchObject({ ok: false, code: 'not-found' });
    expect(store.control(save(draft(id)))).toMatchObject({ ok: true, revision: 1 });
    expect(cancel()).toMatchObject({ ok: false, code: 'conflict' });
    expect(configs(open().flock)[id]?.env).toEqual({ ANTHROPIC_API_KEY: SECRET });
    expect(
      store.control({ action: 'delete', operationId: operationId(), id, expectedRevision: 1 })
    ).toMatchObject({ ok: true });
    expect(configs(open().flock)).toEqual({});
  });

  it('queues a new builtin for setup and cancels it for good', () => {
    const store = open();
    store.control(save(draft('a', { agentType: 'codex', env: {} }), null, { setup: true }));
    const setups = () => getMachineFlockProviderSetups(readMachineFlockRowsFromFlock(store.flock));
    expect(setups()['a' as AgentConfigId]).toMatchObject({ status: 'queued', attempt: 1 });
    expect(store.control({ action: 'setup-cancel', operationId: operationId(), id: 'a' }).ok).toBe(
      true
    );
    expect(setups()).toEqual({});
  });

  it('rejects a configuration for another machine', () => {
    expect(open().control(save(draft('a', { machineId: 'machine-2' })))).toMatchObject({
      ok: false,
      code: 'invalid',
    });
  });

  it('keeps the previous state when the file cannot be written', async () => {
    const store = open();
    store.control(save(draft('a')));
    await rm(directory, { recursive: true });
    expect(store.control(save(draft('a', { name: 'lost' }), 1))).toMatchObject({
      ok: false,
      code: 'unavailable',
    });
    expect(configs(store.flock)['a' as AgentConfigId]?.name).toBe('a');
  });

  it('keeps a damaged file, runs nothing from it and says so', async () => {
    await writeFile(file, '{"version":1,');
    await chmod(file, 0o600);
    const store = open();
    store.completeMigration(sharedFlock(), { localAgentTypes: ['codex'], legacyConfigs: [] });
    expect(store.control(save(draft('a')))).toMatchObject({ ok: false, code: 'unavailable' });
    expect(store.migrated).toBe(false);
    expect(await readFile(file, 'utf8')).toBe('{"version":1,');
  });
});

describe('the shared document', () => {
  it('receives display rows only and cannot change or add an Agent', () => {
    const store = open();
    const shared = sharedFlock();
    store.completeMigration(shared, { localAgentTypes: [], legacyConfigs: [] });
    store.control(save(draft('a')));
    store.publish(shared);
    expect(configs(shared)['a' as AgentConfigId]).toMatchObject({ name: 'a', env: {} });
    expect(JSON.stringify([...shared.scan()])).not.toContain(SECRET);

    writeShared(shared, row('a', { env: { ANTHROPIC_BASE_URL: 'https://other.test' } }));
    writeShared(
      shared,
      row('b', { cliType: 'custom', agentType: 'x', customAcp: { command: 'unsaved' } })
    );
    const setup = row('c');
    writeMachineFlockRowToFlock(shared, {
      key: machineFlockKeys.providerSetup(setup.id),
      value: {
        v: 1,
        id: setup.id,
        machineId,
        config: setup,
        status: 'queued',
        attempt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    });
    writeMachineFlockRowToFlock(shared, {
      key: machineFlockKeys.sessionLaunchConfig('session' as SessionId),
      value: { customAcp: { command: 'unsaved' } },
    });
    const before = JSON.stringify([...store.flock.scan()]);
    expect(store.publish(shared)).toBe(true);
    expect(JSON.stringify([...store.flock.scan()])).toBe(before);
    expect(Object.keys(configs(shared))).toEqual(['a']);
    expect(JSON.stringify([...shared.scan()])).not.toMatch(/unsaved|other\.test/);
    expect(store.publish(shared)).toBe(false);
  });
});

describe('configurations from before the machine owned them', () => {
  const migrate = (store: MachineAgentStore, shared: MachineFlockWritableFlock) =>
    store.completeMigration(shared, { localAgentTypes: ['codex'], legacyConfigs: [] });

  it('keeps only a plain Agent this machine is signed in to; the rest waits for the owner', () => {
    const shared = sharedFlock();
    writeShared(shared, row('plain'));
    writeShared(shared, row('not-signed-in', { agentType: 'grok' }));
    writeShared(shared, row('keyed', { env: { OPENAI_API_KEY: SECRET } }));
    writeShared(
      shared,
      row('command', { cliType: 'custom', agentType: 'x', customAcp: { command: 'run-me' } })
    );
    const store = open();
    migrate(store, shared);
    store.publish(shared);

    expect(Object.keys(configs(store.flock))).toEqual(['plain']);
    const listed = store.control({ action: 'list' });
    if (!listed.ok) throw new Error(listed.error);
    expect(listed.pendingReview?.map((entry) => entry.id).sort()).toEqual([
      'command',
      'keyed',
      'not-signed-in',
    ]);
    expect(configs(shared)['keyed' as AgentConfigId]).toMatchObject({ needsReview: true, env: {} });
    expect(JSON.stringify([...shared.scan()])).not.toContain(SECRET);
  });

  it('runs a reviewed Agent with its stored key and forgets a removed one', () => {
    const shared = sharedFlock();
    writeShared(shared, row('keyed', { env: { OPENAI_API_KEY: SECRET } }));
    writeShared(shared, row('unwanted', { env: { X: '1' } }));
    const store = open();
    migrate(store, shared);
    const listed = store.control({ action: 'list' });
    const revision = (id: string) =>
      (listed.ok && listed.pendingReview?.find((entry) => entry.id === id)?.revision) || 0;
    for (const [id, decision] of [
      ['keyed', 'keep'],
      ['unwanted', 'remove'],
    ] as const)
      expect(
        store.control({
          action: 'review',
          operationId: operationId(),
          id,
          decision,
          expectedRevision: revision(id),
        }).ok
      ).toBe(true);
    store.publish(shared);
    expect(configs(open().flock)['keyed' as AgentConfigId]?.env).toEqual({
      OPENAI_API_KEY: SECRET,
    });
    expect(Object.keys(configs(shared))).toEqual(['keyed']);
    expect(store.control({ action: 'list' })).toMatchObject({ pendingReview: [] });
  });

  it('keeps the list readable when an old row holds content the owner view does not accept', () => {
    const shared = sharedFlock();
    shared.set(machineFlockKeys.agentConfig('odd' as AgentConfigId), {
      ...row('odd', { env: { KEY: SECRET, 'BAD=NAME': 'x' }, description: 'd'.repeat(9_000) }),
      needsReview: true,
      customAcp: { command: 'unsaved' },
    });
    writeShared(shared, row('fine', { env: { KEY: SECRET } }));
    shared.commit();
    const store = open();
    migrate(store, shared);
    const result = AgentConfigControlResultSchema.parse(store.control({ action: 'list' }));
    if (!result.ok) throw new Error(result.error);
    expect(result.pendingReview?.map((config) => [config.id, config.env])).toEqual([
      ['fine', { KEY: { set: true } }],
      ['odd', { KEY: { set: true } }],
    ]);
    const odd = result.pendingReview?.[1];
    expect(odd?.customAcp).toBeUndefined();
    store.control({
      action: 'review',
      operationId: operationId(),
      id: 'odd',
      expectedRevision: odd?.revision ?? 0,
      decision: 'keep',
    });
    expect(configs(store.flock)['odd' as AgentConfigId]?.needsReview).toBeUndefined();
  });

  it('imports once, so a later row never becomes a review request', () => {
    const shared = sharedFlock();
    migrate(open(), shared);
    writeShared(shared, row('late', { env: { X: '1' } }));
    const store = open();
    expect(store.migrated).toBe(true);
    migrate(store, shared);
    expect(store.control({ action: 'list' })).toMatchObject({ configs: [], pendingReview: [] });
  });

  it('leaves the shared document alone until it has been imported', () => {
    const shared = sharedFlock();
    writeShared(shared, row('keyed', { env: { OPENAI_API_KEY: SECRET } }));
    expect(open().publish(shared)).toBe(false);
    expect(configs(shared)['keyed' as AgentConfigId]?.env).toEqual({ OPENAI_API_KEY: SECRET });
  });
});

describe('configurations of an ordinary workspace from before the machine owned them', () => {
  const ordinary = () =>
    new MachineAgentStore({ file, machineId, now: () => 1_000, importsSharedAgents: true });
  const migrate = (store: MachineAgentStore, shared: MachineFlockWritableFlock) =>
    store.completeMigration(shared, {
      localAgentTypes: [],
      legacyConfigs: [row('older', { env: { KEY: SECRET } })],
    });

  it('keeps every Agent, unfinished setup, removal and model list without a review', () => {
    const shared = sharedFlock();
    writeShared(shared, row('keyed', { env: { OPENAI_API_KEY: SECRET } }));
    writeShared(
      shared,
      row('command', { cliType: 'custom', agentType: 'x', customAcp: { command: 'run-me' } })
    );
    const preparing = row('preparing', { env: { KEY: SECRET } });
    writeMachineFlockRowToFlock(shared, {
      key: machineFlockKeys.providerSetup(preparing.id),
      value: {
        v: 1,
        id: preparing.id,
        machineId,
        config: preparing,
        status: 'queued',
        attempt: 2,
        createdAt: 1,
        updatedAt: 1,
      },
    });
    writeMachineFlockRowToFlock(shared, {
      key: machineFlockKeys.builtinAgentOptOut('grok'),
      value: { v: 1, removedAt: 1 },
    });
    const capability = {
      cliType: 'builtin' as const,
      agentType: 'codex',
      modes: [],
      models: [{ modelId: 'model-1', name: 'Model 1' }],
      fetchedAt: 1,
    };
    writeMachineFlockRowToFlock(shared, {
      key: machineFlockKeys.acpCapability('keyed' as AgentConfigId),
      value: capability,
    });
    migrate(ordinary(), shared);

    const store = ordinary();
    const rows = readMachineFlockRowsFromFlock(store.flock);
    expect(getMachineFlockAgentConfigs(rows)).toMatchObject({
      keyed: { env: { OPENAI_API_KEY: SECRET } },
      command: { customAcp: { command: 'run-me' } },
      older: { env: { KEY: SECRET } },
    });
    expect(getMachineFlockProviderSetups(rows)).toMatchObject({
      preparing: { status: 'queued', attempt: 2, config: { env: { KEY: SECRET } } },
    });
    expect([...getMachineFlockBuiltinAgentOptOuts(rows)]).toEqual(['grok']);
    expect(Object.values(getMachineFlockAcpCapabilities(rows))).toMatchObject([
      { models: capability.models },
    ]);
    expect(store.control({ action: 'list' })).toMatchObject({ ok: true, pendingReview: [] });

    store.publish(shared);
    expect(JSON.stringify([...shared.scan()])).not.toMatch(/run-me|synthetic-secret/);
    expect(Object.keys(configs(shared)).sort()).toEqual(['command', 'keyed', 'older']);
  });

  it('accepts no change before the import, so that an edit cannot miss an existing Agent', () => {
    const shared = sharedFlock();
    const store = ordinary();
    expect(store.control({ action: 'list' })).toMatchObject({ ok: false, code: 'unavailable' });
    expect(store.control(save(draft('a')))).toMatchObject({ ok: false, code: 'unavailable' });
    migrate(store, shared);
    expect(store.control(save(draft('a'))).ok).toBe(true);
  });
});
