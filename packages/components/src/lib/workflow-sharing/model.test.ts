import { expect, it } from 'vitest';
import {
  classify,
  migrateReceipt,
  originKey,
  resolveRow,
  roleContent,
  scheduleContent,
  triggerContent,
  type PlanRow,
} from './model';
import type { AgentRole, ScheduleDefinition } from '@lody/shared';

const role = (overrides: Partial<AgentRole>): AgentRole =>
  ({
    v: 1,
    id: 'role-1',
    ownerUserId: 'owner',
    visibility: 'private',
    name: 'Reviewer',
    machineId: 'machine',
    agentConfigId: 'agent',
    runConfig: { modelId: 'm' },
    promptPrefix: 'Review.',
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }) as AgentRole;

it('compares only the content a workflow authored', () => {
  expect(roleContent(role({ revision: 2, updatedAt: 99 }))).toEqual(
    roleContent(role({ revision: 9, updatedAt: 1234 }))
  );
  expect(roleContent(role({ promptPrefix: 'Other.' }))).not.toEqual(roleContent(role({})));
});

it('keeps a Schedule anchor out of its content', () => {
  expect(
    triggerContent({ kind: 'interval', everyMs: 60000, anchorAt: '2026-01-01T00:00:00Z' })
  ).toEqual(triggerContent({ kind: 'interval', everyMs: 60000, anchorAt: '2026-05-05T00:00:00Z' }));
  expect(triggerContent({ kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' })).not.toEqual(
    triggerContent({ kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Tokyo' })
  );
});

const schedule = (overrides: Partial<ScheduleDefinition>): ScheduleDefinition => ({
  scheduleId: 'schedule-1',
  title: 'Daily',
  ownerId: 'owner',
  machineId: 'machine',
  enabled: false,
  activationId: 'activation',
  activeFrom: 1,
  trigger: { kind: 'cron', expression: '0 9 * * 1-5', timeZone: 'UTC' },
  misfirePolicy: { kind: 'skip' },
  overlapPolicy: 'skip',
  agent: { agentConfigId: 'agent' },
  destination: { kind: 'new_session' },
  retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86400000 },
  createdAt: 1,
  updatedAt: 1,
  createdBy: 'owner',
  ...overrides,
});

it('ignores enabling a Schedule when comparing content', () => {
  expect(scheduleContent({ definition: schedule({ enabled: true }), prompt: 'Go.' })).toEqual(
    scheduleContent({ definition: schedule({}), prompt: 'Go.' })
  );
  expect(scheduleContent({ definition: schedule({ title: 'Other' }), prompt: 'Go.' })).not.toEqual(
    scheduleContent({ definition: schedule({}), prompt: 'Go.' })
  );
});

it('decides a row from what each side still looks like', () => {
  const remote = 'r';
  expect(classify({ exists: false, remote })).toBe('add');
  expect(classify({ exists: true, remote })).toBe('restore');
  expect(classify({ exists: true, baseline: 'b', local: 'b', remote: 'b' })).toBe('unchanged');
  expect(classify({ exists: true, baseline: 'b', local: 'b', remote })).toBe('update');
  expect(classify({ exists: true, baseline: 'b', local: 'edited', remote: 'b' })).toBe('keep');
  expect(classify({ exists: true, baseline: 'b', local: 'edited', remote })).toBe('conflict');
  expect(classify({ exists: true, local: 'anything', remote })).toBe('keep');
  expect(classify({ exists: true, baseline: 'b', local: 'r', remote })).toBe('unchanged');
});

it('keeps an unreadable baseline out of a migrated receipt', () => {
  const migrated = migrateReceipt({
    id: 'receipt',
    title: 'Review',
    source: 'review',
    fingerprint: 'f'.repeat(64),
    machineId: 'machine',
    agentConfigId: 'agent',
    timeZone: 'UTC',
    rows: [
      {
        path: 'prompt.yaml',
        id: 'prompt',
        kind: 'prompt',
        baseline: 'whole-object-hash',
        state: 'created',
      },
    ],
  });
  expect(migrated.v).toBe(2);
  expect(migrated.rows[0]).toMatchObject({ id: 'prompt', state: 'created' });
  expect(migrated.rows[0]?.baseline).toBeUndefined();
  expect(migrated.settings).toEqual({ timeZone: 'UTC', applyRecommendations: false });
});

it('deserializes persisted v2 receipts with or without optional adopted provenance', () => {
  const persisted = migrateReceipt({
    v: 2,
    id: 'receipt-v2',
    title: 'Review',
    source: 'review',
    originKey: 'origin-1',
    origin: { kind: 'declared-source', url: 'https://example.com/review' },
    machineId: 'machine',
    agentConfigId: 'agent',
    settings: { timeZone: 'UTC', applyRecommendations: false },
    revision: 'rev-1',
    history: [{ revision: 'rev-1', at: 100 }],
    rows: [
      { path: 'created.yaml', id: 'p-1', kind: 'prompt', baseline: 'b1', state: 'created' },
      {
        path: 'adopted.yaml',
        id: 'p-2',
        kind: 'prompt',
        baseline: 'b2',
        adopted: true,
        state: 'created',
      },
    ],
  });
  expect(persisted.rows).toEqual([
    { path: 'created.yaml', id: 'p-1', kind: 'prompt', baseline: 'b1', state: 'created' },
    {
      path: 'adopted.yaml',
      id: 'p-2',
      kind: 'prompt',
      baseline: 'b2',
      adopted: true,
      state: 'created',
    },
  ]);
});

it('separates a declared upstream URL from the folder a person picked', async () => {
  const declared = await originKey({ kind: 'declared-source', url: 'https://example.com/review' });
  const folder = await originKey({
    kind: 'folder-entry',
    folder: 'review',
    title: 'Review',
    authors: ['Example'],
  });
  const otherFolder = await originKey({
    kind: 'folder-entry',
    folder: 'review-copy',
    title: 'Review',
    authors: ['Example'],
  });
  expect(new Set([declared, folder, otherFolder]).size).toBe(3);
  expect(
    await originKey({
      kind: 'folder-entry',
      folder: 'review',
      title: 'Review',
      authors: ['Example'],
    })
  ).toBe(folder);
});

it('promises the same row outcome the service will execute', () => {
  const row = (action: PlanRow['action']): PlanRow => ({
    path: 'prompt.yaml',
    kind: 'prompt',
    name: 'Review',
    action,
    remote: 'r',
  });

  expect(resolveRow(row('conflict'))).toMatchObject({ writes: false });
  expect(resolveRow(row('conflict'), { takeUpstream: true })).toMatchObject({ writes: true });
  expect(resolveRow(row('slug-taken'))).toMatchObject({ writes: false });
  expect(resolveRow(row('slug-taken'), {}, 'Not A Slug')).toMatchObject({ writes: false });
  expect(resolveRow(row('slug-taken'), {}, 'review-mine')).toMatchObject({
    writes: true,
    slug: 'review-mine',
  });
  expect(resolveRow(row('name-taken'))).toMatchObject({ writes: false });
  expect(resolveRow(row('name-taken'), { createNew: true })).toMatchObject({ writes: true });
  expect(resolveRow(row('adopt'))).toMatchObject({ writes: false, adopt: true });
  expect(resolveRow(row('upstream-removed'))).toMatchObject({ removes: false });
  expect(resolveRow(row('upstream-removed'), { remove: true })).toMatchObject({ removes: true });
});
