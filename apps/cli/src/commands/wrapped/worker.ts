import '@/utils/disable-electron-asar';
import { parentPort, workerData } from 'node:worker_threads';
import type { WorkerJob, WorkerMessage, WorkerTaskResult } from './scan';
import { readAll } from './scan';
import { TallyBuilder } from './tally';

if (!parentPort) {
  throw new Error('wrapped-worker must run inside a worker thread');
}
const port = parentPort;
const { tasks, year, timeZone } = workerData as WorkerJob;
const send = (message: WorkerMessage) => port.postMessage(message);
const results: WorkerTaskResult[] = [];
let pending = 0;
for (const task of tasks) {
  const builder = new TallyBuilder(year, timeZone);
  const unreadable = await readAll(task.refs, builder, () => {
    if (++pending === 10) {
      send({ done: pending });
      pending = 0;
    }
  });
  results.push({ cacheKey: task.cacheKey, tally: builder.finish(), unreadable });
}
if (pending > 0) send({ done: pending });
send({ results });
