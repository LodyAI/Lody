// Fork with --import apps/electron/scripts/node-test-ts-resolve.mjs. Only this
// process loads the self-host graph or holds its daemon sockets and tokens.
import { isAbsolute } from 'node:path';
import type { MobileSelfhostServer } from './mobile-selfhost-server.mts';
import type { NextCloudHistorySeed } from './next-cloud-seed.mts';

if (!process.send || !process.connected) throw new Error('Expected a fixture IPC channel');

type Command = {
  id: number;
  op: 'start' | 'seed' | 'seedDirectory' | 'observe' | 'observeCreation' | 'revoke' | 'close'
    | 'encryptedStart' | 'encryptedAudit' | 'pairingStart' | 'pairingSocket';
  startDaemon?: boolean;
  phase?: 'sent' | 'stopped';
  sessionId?: string;
};
type Reply = { id: number } & ({ ok: true; result: unknown } | { ok: false; error: string });

const abort = new AbortController();
let server: Promise<MobileSelfhostServer> | undefined;
let encrypted: ReturnType<typeof import('./next-cloud-encrypted.mts').createEncryptedJourney> | undefined;
let seed: Promise<NextCloudHistorySeed> | undefined;
let directory: Promise<void> | undefined;
let acpBaselineAfterSeed: number | undefined;
let transfer: Promise<void> | undefined;
let closing: Promise<void> | undefined;
let busy = false;

async function start(startDaemon: boolean) {
  const rustBin = process.env.LODY_PARITY_RUST_BIN;
  const scriptedAcpBin = process.env.LODY_SCRIPTED_ACP_BIN;
  if (startDaemon && (!rustBin || !isAbsolute(rustBin) || !scriptedAcpBin || !isAbsolute(scriptedAcpBin))) {
    throw new Error('Missing prebuilt test executables');
  }
  const { startMobileSelfhostServer } = await import('./mobile-selfhost-server.mts');
  abort.signal.throwIfAborted();
  return startMobileSelfhostServer({
    host: '127.0.0.1', port: 0, publicUrl: '', httpOnly: true, seedE2ee: false,
    startDaemon, enableDaemonStreamsWs: startDaemon, rustBin, scriptedAcpBin,
    buildIfMissing: false, signal: abort.signal
  });
}

async function execute(command: Command) {
  if (command.op === 'start') {
    if (server || typeof command.startDaemon !== 'boolean') throw new Error('Unexpected start');
    server = start(command.startDaemon);
    const started = await server;
    if (command.startDaemon) {
      const helpers = await import('./next-cloud-seed.mts');
      await helpers.ensureNextCloudCreationCatalog(started);
    }
    const { convexUrl, workspaceId, workspaceSlug, testAccount, machineId, daemonPid } =
      started.readyInfo;
    const { email, password, userId } = testAccount;
    return { convexUrl, workspaceId, workspaceSlug, testAccount: { email, password, userId }, machineId, daemonPid };
  }
  if (!server) throw new Error('Start the fixture first');
  const current = await server;
  if ((command.op === 'encryptedStart' || command.op === 'pairingStart') &&
    !encrypted && !current.readyInfo.daemonControl) {
    const { createEncryptedJourney } = await import('./next-cloud-encrypted.mts');
    abort.signal.throwIfAborted();
    encrypted = createEncryptedJourney(current, abort.signal, command.op === 'pairingStart');
    return encrypted.seed();
  }
  if (encrypted) {
    if (command.op === 'pairingSocket') return encrypted.pairingSocket();
    if (command.op === 'observe' && (command.phase === 'sent' || command.phase === 'stopped')) {
      return encrypted.observe(command.phase);
    }
    if (command.op === 'revoke') return encrypted.revoke();
    if (command.op === 'encryptedAudit') return encrypted.audit();
    throw new Error('Unexpected encrypted command');
  }
  if (!current.readyInfo.daemonControl) throw new Error('Fixture has no daemon');
  const helpers = await import('./next-cloud-seed.mts');
  abort.signal.throwIfAborted();
  // Never replay an uncertain write on a second IPC request.
  if (command.op === 'seed') {
    const created = await (seed ??= helpers.seedNextCloudHistory(current));
    if (acpBaselineAfterSeed === undefined) {
      acpBaselineAfterSeed = await helpers.countNextCloudAcpEvents(current);
    }
    return created;
  }
  if (command.op === 'seedDirectory' && seed && !transfer) {
    await seed;
    await (directory ??= helpers.seedNextCloudDirectory(current));
    return true;
  }
  if (command.op === 'observeCreation' && !transfer && typeof command.sessionId === 'string') {
    return helpers.observeNextCloudCreation(current, command.sessionId, acpBaselineAfterSeed ?? 0);
  }
  if (command.op === 'observe' && seed && !transfer &&
    (command.phase === 'sent' || command.phase === 'stopped')) {
    return helpers.observeNextCloudTurn(current, await seed, command.phase);
  }
  if (command.op === 'revoke' && seed) {
    const original = await seed;
    await (transfer ??= helpers.transferNextCloudOwnership(current, original));
    return true;
  }
  throw new Error('Unexpected command');
}

function reply(message: Reply) {
  return new Promise<void>((resolve) => {
    if (!process.connected || !process.send) return resolve();
    process.send(message, (error) => {
      if (error) void shutdown();
      resolve();
    });
  });
}

// A disconnect can race startup. Wait for its owner to finish creating the
// sandbox or unwind it, then close every owned resource before acknowledging.
function shutdown(id?: number) {
  return (closing ??= (async () => {
    abort.abort();
    const owned = await server?.catch(() => undefined);
    let failed = false;
    try {
      await encrypted?.close();
    } catch {
      failed = true;
    }
    try {
      await owned?.close();
    } catch {
      failed = true;
    }
    if (id !== undefined) {
      await reply(failed ? { id, ok: false, error: 'close-failed' } : { id, ok: true, result: true });
    }
    if (process.connected) process.disconnect();
    process.exit(failed ? 1 : 0);
  })());
}

process.once('disconnect', () => void shutdown());
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
process.on('message', (message: unknown) => {
  if (closing || !message || typeof message !== 'object') return;
  const { id, op, startDaemon, phase } = message as Command;
  if (!Number.isSafeInteger(id)) return;
  if (op === 'close') return void shutdown(id);
  if (busy || ![
    'start', 'seed', 'seedDirectory', 'observe', 'observeCreation', 'revoke',
    'encryptedStart', 'encryptedAudit', 'pairingStart', 'pairingSocket',
  ].includes(op)) {
    return void reply({ id, ok: false, error: busy ? 'busy' : 'invalid' });
  }
  busy = true;
  void execute({ id, op, startDaemon, phase, sessionId: (message as Command).sessionId }).then(
    (result) => {
      busy = false;
      if (!closing) void reply({ id, ok: true, result });
    },
    (error: unknown) => {
      busy = false;
      // Diagnostics must never include a raw authentication reply or request.
      const where = error instanceof Error && /^probe-[a-z0-9-]+$/.test(error.message) ? error.message : error instanceof Error
        ? error.stack?.match(/(?:next-cloud-(?:seed|runner|encrypted)|mobile-selfhost-server|harness)\.mts:\d+:\d+/)?.[0]
        : undefined;
      if (where) process.stderr.write(`[next-cloud-runner] ${op} failed at ${where}\n`);
      if (!closing) void reply({ id, ok: false, error: op + '-failed' + (where ? ' at ' + where : '') });
    }
  );
});
