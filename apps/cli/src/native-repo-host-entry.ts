import * as addon from '@loro-dev/loro-repo-engine';
import { runNativeRepoHost } from '@lody/shared/node/native-repo-host';

const MAX_HANDOFF_INPUT_BYTES = 64 * 1024;

async function readBoundedJson(stream: NodeJS.ReadableStream, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.byteLength;
    if (totalBytes > maxBytes) {
      throw new Error(`rust-local-handoff input exceeds ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) throw new Error('rust-local-handoff requires a snapshot payload on stdin');
  return JSON.parse(raw) as unknown;
}

async function exitWithError(error: unknown): Promise<never> {
  const message = error instanceof Error ? error.message : String(error);
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 100);
    timer.unref();
    process.stderr.write(`${message}\n`, () => {
      clearTimeout(timer);
      resolve();
    });
  });
  process.exit(1);
}

const dataDir = process.argv[2];
if (!dataDir) throw new Error('native-repo-host requires a data directory');
if (dataDir === '--rust-local-handoff') {
  try {
    if (process.argv.length !== 3) {
      throw new Error('native-repo-host --rust-local-handoff accepts no extra arguments');
    }
    const workerAddon: Parameters<typeof runNativeRepoHost>[1] = addon;
    workerAddon.closeInheritedDescriptors?.();
    workerAddon.hardenHostProcess();
    const { mergeRustSnapshot } = await import('./lib/loro/rust-local-handoff-host');
    await mergeRustSnapshot(await readBoundedJson(process.stdin, MAX_HANDOFF_INPUT_BYTES), addon);
  } catch (error) {
    await exitWithError(error);
  }
} else {
  await runNativeRepoHost(dataDir, addon);
}
process.exit(0);
