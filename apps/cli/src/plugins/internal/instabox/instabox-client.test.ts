import { describe, expect, it } from 'vitest';
import { InstaboxApiError, InstaboxClient, type InstaboxMachine } from './instabox-client';

type Call = { url: string; init: RequestInit };

function recorder(responses: Array<{ status?: number; body?: unknown; empty?: boolean }>) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request to ${url}`);
    const status = next.status ?? 200;
    const body = next.empty ? '' : JSON.stringify(next.body ?? {});
    return new Response(status === 204 ? null : body, {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return { calls, fetchImpl };
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`missing recorded call ${index}`);
  return item;
}

function headersOf(call: Call): Record<string, string> {
  return (call.init.headers ?? {}) as Record<string, string>;
}

const runningMachine: InstaboxMachine = {
  id: 'm_0123456789abcdefghjkmnpqrs',
  name: 'lody-box',
  state: 'running',
  runtime: { ready: true, processesPreserved: true },
};

const noSleep = async () => {};

describe('InstaboxClient', () => {
  it('sends the API key and an idempotency key on lifecycle calls only', async () => {
    const { calls, fetchImpl } = recorder([
      { body: { id: 'op_1', state: 'succeeded' } },
      { body: { id: 'op_2', state: 'queued' } },
      { body: { exitCode: 0, stdout: 'ok' } },
    ]);
    const client = new InstaboxClient({ apiKey: 'ibk_test', fetch: fetchImpl, sleep: noSleep });

    await client.start('m_1');
    await client.resume('m_1');
    await client.exec('m_1', { cmd: 'lody daemon status', envs: { FOO: 'bar' } });

    const startCall = at(calls, 0);
    const resumeCall = at(calls, 1);
    const execCall = at(calls, 2);
    expect(startCall.url).toBe('https://api.instabox.sh/v1/machines/m_1/start');
    expect(headersOf(startCall)['X-API-Key']).toBe('ibk_test');
    expect(headersOf(startCall)['Content-Type']).toBe('application/json');
    expect(headersOf(startCall)['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/u);
    expect(resumeCall.url).toBe('https://api.instabox.sh/v1/machines/m_1/resume');
    expect(headersOf(resumeCall)['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/u);
    expect(execCall.url).toBe('https://api.instabox.sh/v1/machines/m_1/exec');
    expect(headersOf(execCall)['Idempotency-Key']).toBeUndefined();
    expect(JSON.parse(String(execCall.init.body))).toEqual({
      cmd: 'lody daemon status',
      envs: { FOO: 'bar' },
    });
  });

  it('confirms a delete with the machine id, treats 204 as done, and surfaces empty error responses', async () => {
    const { calls, fetchImpl } = recorder([
      { status: 204, empty: true },
      { status: 502, empty: true },
    ]);
    const client = new InstaboxClient({ apiKey: 'ibk_test', fetch: fetchImpl, sleep: noSleep });

    expect(await client.deleteMachine('m_1')).toBeNull();
    const call = at(calls, 0);
    expect(call.init.method).toBe('DELETE');
    expect(headersOf(call)['X-Confirm-Delete']).toBe('m_1');

    await expect(client.deleteMachine('m_1')).rejects.toMatchObject({
      status: 502,
      retryable: true,
    });
  });

  it('surfaces the documented error code instead of the message', async () => {
    const { fetchImpl } = recorder([
      {
        status: 409,
        body: {
          error: {
            code: 'delete_confirmation_required',
            message: 'send X-Confirm-Delete',
            retryable: false,
          },
        },
      },
    ]);
    const client = new InstaboxClient({ apiKey: 'ibk_test', fetch: fetchImpl, sleep: noSleep });

    const failure = await client.deleteMachine('m_1').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InstaboxApiError);
    expect(failure).toMatchObject({
      status: 409,
      code: 'delete_confirmation_required',
      retryable: false,
    });
  });

  it('keeps waiting while a running machine is unreachable or not yet ready for exec', async () => {
    const { fetchImpl } = recorder([
      { body: { ...runningMachine, runtime: { ready: false } } },
      { body: { ...runningMachine, runtime: { ready: false, hostUnreachable: true } } },
      { body: runningMachine },
    ]);
    const client = new InstaboxClient({ apiKey: 'ibk_test', fetch: fetchImpl, sleep: noSleep });

    const machine = await client.waitRunning(runningMachine.id);
    expect(machine.runtime?.ready).toBe(true);
    expect(machine.runtime?.processesPreserved).toBe(true);
  });

  it('stops waiting when the machine settles stopped', async () => {
    const { fetchImpl } = recorder([{ body: { id: 'm_1', state: 'stopped' } }]);
    const client = new InstaboxClient({ apiKey: 'ibk_test', fetch: fetchImpl, sleep: noSleep });

    await expect(client.waitRunning('m_1')).rejects.toMatchObject({
      code: 'machine_not_running',
    });
  });

  it('polls an operation until its documented state settles and reports terminal failure', async () => {
    const { calls, fetchImpl } = recorder([
      { body: { id: 'op_1', state: 'queued', error: null } },
      { body: { id: 'op_1', state: 'running', phase: 'booting', error: null } },
      { body: { id: 'op_1', state: 'succeeded', error: null, machine: runningMachine } },
    ]);
    const client = new InstaboxClient({ apiKey: 'ibk_test', fetch: fetchImpl, sleep: noSleep });

    const operation = await client.waitOperation('op_1');
    expect(operation.state).toBe('succeeded');
    expect(operation.machine?.state).toBe('running');
    expect(calls).toHaveLength(3);

    const failing = new InstaboxClient({
      apiKey: 'ibk_test',
      fetch: recorder([{ body: { id: 'op_2', state: 'failed', error: { code: 'no_capacity' } } }])
        .fetchImpl,
      sleep: noSleep,
    });
    await expect(failing.waitOperation('op_2')).rejects.toMatchObject({ code: 'no_capacity' });
  });

  it('respects the injected clock and aborts polling immediately when cancelled', async () => {
    let clock = 1_000;
    const { fetchImpl } = recorder([
      { body: { id: 'op_slow', state: 'running', error: null } },
      { body: { id: 'op_slow', state: 'running', error: null } },
    ]);
    const client = new InstaboxClient({
      apiKey: 'ibk_test',
      fetch: fetchImpl,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    await expect(client.waitOperation('op_slow', 500)).rejects.toMatchObject({
      code: 'operation_timeout',
    });

    const controller = new AbortController();
    const abortedClient = new InstaboxClient({
      apiKey: 'ibk_test',
      signal: controller.signal,
      fetch: recorder([{ body: { id: 'op_abort', state: 'running', error: null } }]).fetchImpl,
      sleep: () => new Promise<void>(() => {}),
    });
    const pending = abortedClient.waitOperation('op_abort', 60_000);
    await Promise.resolve();
    controller.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
  });
});
