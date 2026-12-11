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
  id: 'sbx_1',
  name: 'lody-box',
  state: 'running',
  runtime: { ready: true, processesPreserved: true },
};

const noSleep = async () => {};

describe('InstaboxClient', () => {
  it('sends the API key and an idempotency key on lifecycle calls only', async () => {
    const { calls, fetchImpl } = recorder([
      { body: { id: 'op_1', succeeded: true } },
      { body: { exitCode: 0, stdout: 'ok' } },
    ]);
    const client = new InstaboxClient({ apiKey: 'ibk_test', fetch: fetchImpl, sleep: noSleep });

    await client.start('sbx_1');
    await client.exec('sbx_1', { cmd: 'lody daemon status' });

    const startCall = at(calls, 0);
    const execCall = at(calls, 1);
    expect(startCall.url).toBe('https://api.instabox.sh/v1/machines/sbx_1/start');
    expect(headersOf(startCall)['X-API-Key']).toBe('ibk_test');
    expect(headersOf(startCall)['Content-Type']).toBe('application/json');
    expect(headersOf(startCall)['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/u);
    expect(execCall.url).toBe('https://api.instabox.sh/v1/machines/sbx_1/exec');
    expect(headersOf(execCall)['Idempotency-Key']).toBeUndefined();
    expect(JSON.parse(String(execCall.init.body))).toEqual({ cmd: 'lody daemon status' });
  });

  it('confirms a delete with the machine id and treats an empty 204 as done', async () => {
    const { calls, fetchImpl } = recorder([{ status: 204, empty: true }]);
    const client = new InstaboxClient({ apiKey: 'ibk_test', fetch: fetchImpl, sleep: noSleep });

    expect(await client.deleteMachine('sbx_1')).toBeNull();
    const call = at(calls, 0);
    expect(call.init.method).toBe('DELETE');
    expect(headersOf(call)['X-Confirm-Delete']).toBe('sbx_1');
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

    const failure = await client.deleteMachine('sbx_1').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InstaboxApiError);
    expect(failure).toMatchObject({
      status: 409,
      code: 'delete_confirmation_required',
      retryable: false,
    });
  });

  it('keeps waiting while a running machine only reports an unreachable host', async () => {
    const { fetchImpl } = recorder([
      { body: { ...runningMachine, runtime: { hostUnreachable: true } } },
      { body: runningMachine },
    ]);
    const client = new InstaboxClient({ apiKey: 'ibk_test', fetch: fetchImpl, sleep: noSleep });

    const machine = await client.waitRunning('sbx_1');
    expect(machine.runtime?.processesPreserved).toBe(true);
  });

  it('stops waiting when the machine settles stopped', async () => {
    const { fetchImpl } = recorder([{ body: { id: 'sbx_1', state: 'stopped' } }]);
    const client = new InstaboxClient({ apiKey: 'ibk_test', fetch: fetchImpl, sleep: noSleep });

    await expect(client.waitRunning('sbx_1')).rejects.toMatchObject({
      code: 'machine_not_running',
    });
  });

  it('polls an operation until it settles and reports its failure', async () => {
    const { calls, fetchImpl } = recorder([
      { body: { id: 'op_1', succeeded: false } },
      { body: { id: 'op_1', succeeded: false } },
      { body: { id: 'op_1', succeeded: true, machine: runningMachine } },
    ]);
    const client = new InstaboxClient({ apiKey: 'ibk_test', fetch: fetchImpl, sleep: noSleep });

    const operation = await client.waitOperation('op_1');
    expect(operation.machine?.state).toBe('running');
    expect(calls).toHaveLength(3);

    const failing = new InstaboxClient({
      apiKey: 'ibk_test',
      fetch: recorder([{ body: { id: 'op_2', succeeded: false, error: { code: 'no_capacity' } } }])
        .fetchImpl,
      sleep: noSleep,
    });
    await expect(failing.waitOperation('op_2')).rejects.toMatchObject({ code: 'no_capacity' });
  });
});
