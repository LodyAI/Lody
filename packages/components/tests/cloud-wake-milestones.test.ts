import { createStore } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import {
  getLodyMachinePresenceKey,
  getServerNow,
  type LodyPresenceInstanceId,
  type MachineId,
  type SessionHistory,
  type WorkspaceId,
} from '@lody/shared';
import { userAtom } from '../src/atoms';
import { setLodyPresenceStatesAtom } from '../src/atoms/presence';
import { currentWorkspaceIdAtom } from '../src/atoms/workspace-context';
import {
  observeCloudWake,
  observeWakeTurn,
  registerCloudWakeReporter,
  type CloudWakeTurn,
} from '../src/hooks/use-cloud-wake-milestones';

const workspaceId = 'ws-test' as WorkspaceId;
const machineId = 'machine-test' as MachineId;
const instanceId = 'instance-test' as LodyPresenceInstanceId;

function fixture(turn?: CloudWakeTurn, hasCachedHeartbeat = false) {
  const store = createStore();
  store.set(currentWorkspaceIdAtom, workspaceId);
  store.set(userAtom, { id: 'user-1', name: 'User 1', email: 'user@example.test' });
  const report = vi.fn<Parameters<typeof registerCloudWakeReporter>[1]>(async () => null);
  const releaseReporter = registerCloudWakeReporter(store, report);
  const heartbeat = () =>
    store.set(setLodyPresenceStatesAtom, {
      [getLodyMachinePresenceKey(machineId, instanceId)]: {
        kind: 'machine',
        machineId,
        instanceId,
        updatedAt: getServerNow(),
      },
    });
  if (hasCachedHeartbeat) heartbeat();
  const trace = observeCloudWake({ store, workspaceId, machineId, turn })!;
  return { store, report, releaseReporter, trace, heartbeat };
}

afterEach(() => vi.useRealTimers());

it('buffers real presence before the wake reply and ignores replies to other turns', async () => {
  vi.useFakeTimers();
  const turn: CloudWakeTurn = { sessionId: 'session-id', userTurnId: 'matching-input' };
  const { store, report, trace, heartbeat } = fixture(turn);
  vi.advanceTimersByTime(15);
  heartbeat();
  expect(report).not.toHaveBeenCalled();
  vi.advanceTimersByTime(10);
  trace.received('test-receipt');
  await Promise.resolve();
  expect(report.mock.calls.map(([input]) => input)).toEqual([
    { receipt: 'test-receipt', milestone: 'daemon_online', elapsedMs: 15 },
    { receipt: 'test-receipt', milestone: 'ensure_awake_returned', elapsedMs: 25 },
  ]);

  const unrelated = {
    id: 'assistant-old',
    role: 'assistant',
    userTurnId: 'other-input',
    items: [{ type: 'text', text: 'unrelated' }],
  } as SessionHistory;
  const matched = {
    ...unrelated,
    userTurnId: turn.userTurnId,
    items: [{ type: 'thought', text: 'not visible assistant text' }],
  } as SessionHistory;
  const processing = { id: turn.userTurnId, role: 'user', status: 'processing' } as SessionHistory;
  observeWakeTurn(store, 'other-session', [processing, matched]);
  observeWakeTurn(store, turn.sessionId, [unrelated]);
  await Promise.resolve();
  expect(report).toHaveBeenCalledTimes(2);

  vi.advanceTimersByTime(10);
  observeWakeTurn(store, turn.sessionId, [processing, matched]);
  vi.advanceTimersByTime(20);
  const firstText = {
    ...matched,
    items: [{ type: 'text', text: 'first visible text' }],
  } as SessionHistory;
  observeWakeTurn(store, turn.sessionId, [processing, firstText]);
  observeWakeTurn(store, turn.sessionId, [processing, firstText]);
  await Promise.resolve();
  expect(report.mock.calls.slice(2).map(([input]) => input)).toEqual([
    { receipt: 'test-receipt', milestone: 'turn_processing', elapsedMs: 35 },
    { receipt: 'test-receipt', milestone: 'first_assistant_content', elapsedMs: 55 },
  ]);
});

it('drops pending wake observations when the account changes before the reply', async () => {
  vi.useFakeTimers();
  const { store, report, trace, heartbeat } = fixture();
  heartbeat();
  store.set(userAtom, null);
  trace.received('test-receipt');
  await Promise.resolve();
  expect(report).not.toHaveBeenCalled();
});

it('does not send an old trace through a remounted host in the same account and workspace', async () => {
  vi.useFakeTimers();
  const { store, report, releaseReporter, trace, heartbeat } = fixture();
  const queued = observeCloudWake({ store, workspaceId, machineId });
  queued?.received('queued-receipt');
  releaseReporter();
  const replacement = vi.fn<Parameters<typeof registerCloudWakeReporter>[1]>(async () => null);
  const dispose = registerCloudWakeReporter(store, replacement);
  const newTrace = observeCloudWake({ store, workspaceId, machineId });
  trace.received('old-receipt');
  newTrace?.received('new-receipt');
  await Promise.resolve();
  expect(report).not.toHaveBeenCalled();
  expect(replacement.mock.calls.map(([entry]) => entry.receipt)).toEqual(['new-receipt']);
  dispose();
});

it('records a cold wake even when a cached heartbeat still looks online, but only reports the next heartbeat', async () => {
  vi.useFakeTimers();
  const { report, trace, heartbeat } = fixture(undefined, true);
  vi.advanceTimersByTime(10);
  trace.received('test-receipt');
  await Promise.resolve();
  expect(report.mock.calls.map(([input]) => input)).toEqual([
    { receipt: 'test-receipt', milestone: 'ensure_awake_returned', elapsedMs: 10 },
  ]);
  vi.advanceTimersByTime(10);
  heartbeat();
  await Promise.resolve();
  expect(report.mock.calls.at(-1)?.[0]).toEqual({
    receipt: 'test-receipt',
    milestone: 'daemon_online',
    elapsedMs: 20,
  });
});
