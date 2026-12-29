import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createGuestButtons, runSimulatorHostControl } from './controls';
import { startBaguetteProcess } from './service';

let dir = '',
  worker = '',
  xcrun = '';
const writeExec = async (name: string, body: string) => {
  const p = join(dir, name);
  await writeFile(p, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  return p;
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lody-ios-proc-'));
  worker = join(dir, 'worker.mjs');
  xcrun = join(dir, 'xcrun');
  await build({
    entryPoints: [fileURLToPath(new URL('./baguette-worker.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    banner: {
      js: "import { createRequire as __r } from 'node:module'; const require = __r(import.meta.url);",
    },
    outfile: worker,
    logLevel: 'silent',
    plugins: [
      {
        name: 'xcrun',
        setup: (b) =>
          b.onLoad({ filter: /\/controls\.ts$/ }, async ({ path }) => ({
            contents: (await readFile(path, 'utf8')).replaceAll(
              "executable = '/usr/bin/xcrun'",
              `executable = ${JSON.stringify(xcrun)}`
            ),
            loader: 'ts',
          })),
      },
    ],
  });
});

afterAll(() => rm(dir, { recursive: true, force: true }));

it('joins Baguette worker, descendants, and active host controls on IPC lease end', async () => {
  const m1 = join(dir, 'm1'),
    m2 = join(dir, 'm2'),
    m3 = join(dir, 'm3');
  const b1 = await writeExec(
    'b1',
    `const http=require('node:http'),fs=require('node:fs');const p=Number(process.argv[process.argv.indexOf('--port')+1]);const s=http.createServer((_q,r)=>r.end('[]')).listen(p,'127.0.0.1');process.on('SIGTERM',()=>{s.closeAllConnections();s.close(()=>{fs.writeFileSync(${JSON.stringify(m1)},'reaped');process.exit(0)})});`
  );
  const a1 = new AbortController(),
    h1 = await startBaguetteProcess(b1, a1.signal, worker);
  try {
    expect((await fetch(`http://127.0.0.1:${h1.port}/simulators`)).status).toBe(200);
    a1.abort();
    await h1.closed;
    expect(await readFile(m1, 'utf8')).toBe('reaped');
  } finally {
    await h1.stop();
  }

  const desc = `const fs=require('node:fs');process.on('SIGTERM',()=>{fs.writeFileSync(${JSON.stringify(m2)},'reaped');process.exit(0)});process.send('ready');setInterval(()=>{},1000);`;
  const b2 = await writeExec(
    'b2',
    `const http=require('node:http'),{spawn}=require('node:child_process');const d=spawn(process.execPath,['-e',${JSON.stringify(desc)}],{stdio:['ignore','ignore','ignore','ipc']});d.once('message',()=>http.createServer((_q,r)=>r.end('[]')).listen(Number(process.argv[process.argv.indexOf('--port')+1]),'127.0.0.1'));process.on('SIGTERM',()=>process.exit(0));`
  );
  const h2 = await startBaguetteProcess(b2, new AbortController().signal, worker);
  try {
    await h2.stop();
    expect(await readFile(m2, 'utf8')).toBe('reaped');
  } finally {
    await h2.stop();
  }

  const srv = createServer((_q, r) => r.end()).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const port = (srv.address() as { port: number }).port;
  await writeExec(
    'xcrun',
    `const fs=require('node:fs');process.on('SIGTERM',()=>{fs.writeFileSync(${JSON.stringify(m3)},'joined');process.exit(0)});require('node:http').get('http://127.0.0.1:${port}',r=>r.resume());setInterval(()=>{},1000);`
  );
  const b3 = await writeExec(
    'b3',
    `require('node:http').createServer((_q,r)=>r.end('[]')).listen(Number(process.argv[process.argv.indexOf('--port')+1]),'127.0.0.1');`
  );
  const h3 = await startBaguetteProcess(b3, new AbortController().signal, worker);
  try {
    const ready = once(srv, 'request');
    const rej = expect(
      h3.control('5519CB11-71C9-46D9-AEFF-73C96F1104E0', { kind: 'open-url', url: 'demo://x' })
    ).rejects.toThrow();
    await ready;
    await h3.stop();
    await rej;
    expect(await readFile(m3, 'utf8')).toBe('joined');
  } finally {
    await h3.stop();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

it('runs fixed host controls with UTF-8/pbcopy fallback and joins direct cancellation', async () => {
  const rec = join(dir, 'hc-rec'),
    marker = join(dir, 'hc-closed');
  const exe = await writeExec(
    'hc',
    `const fs=require('node:fs');if(process.env.LC_ALL!=='en_US.UTF-8')process.exit(5);let i='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>i+=c);process.stdin.on('end',()=>{fs.appendFileSync(${JSON.stringify(rec)},JSON.stringify({args:process.argv.slice(2),input:i})+'\\n');process.exit(process.argv[2]==='devicectl'?64:0)});`
  );
  const sig = new AbortController().signal;
  for (const c of [
    { kind: 'text', text: '你好 🌏' },
    { kind: 'open-url', url: 'demo://s' },
    { kind: 'appearance', appearance: 'dark' },
    { kind: 'shake' },
    { kind: 'prepare-keyboard' },
  ] as const)
    await runSimulatorHostControl('dev', c, sig, exe);
  const calls = (await readFile(rec, 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  expect(calls.map((c) => c.args[0])).toEqual([
    'devicectl',
    'simctl',
    'simctl',
    'simctl',
    'simctl',
    'simctl',
    'simctl',
  ]);
  expect(calls[1]).toEqual({ args: ['simctl', 'pbcopy', 'dev'], input: '你好 🌏' });

  const srv = createServer((_q, r) => r.end()).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const port = (srv.address() as { port: number }).port;
  const cancelExe = await writeExec(
    'hc-c',
    `const fs=require('node:fs');process.on('SIGTERM',()=>{fs.writeFileSync(${JSON.stringify(marker)},'joined');process.exit(0)});require('node:http').get('http://127.0.0.1:${port}',r=>r.resume());setInterval(()=>{},1000);`
  );
  const abort = new AbortController();
  const ready = once(srv, 'request');
  const run = runSimulatorHostControl(
    'dev',
    { kind: 'open-url', url: 'demo://t' },
    abort.signal,
    cancelExe
  );
  const rej = expect(run).rejects.toThrow('Simulator control failed');
  try {
    await ready;
    abort.abort();
    await rej;
    expect(await readFile(marker, 'utf8')).toBe('joined');
  } finally {
    abort.abort();
    await run.catch(() => {});
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

it('binds guest buttons, rejects errors without replay, and reaps process-group descendants', async () => {
  const r1 = join(dir, 'gb1-log');
  const e1 = await writeExec(
    'gb1',
    `const fs=require('node:fs'),r=${JSON.stringify(r1)};fs.appendFileSync(r,JSON.stringify(process.argv.slice(2))+'\\n');if(process.argv[2]==='--sdk')process.exit(0);process.on('exit',()=>fs.appendFileSync(r,'closed\\n'));console.log('ready');require('node:readline').createInterface({input:process.stdin}).on('line',l=>{fs.appendFileSync(r,l+'\\n');console.log(l.split(' ')[0]+' ok')});`
  );
  const a1 = new AbortController(),
    s1 = createGuestButtons(a1.signal, e1);
  try {
    await s1.prepare('dev');
    await s1.press('dev', 'home');
    await s1.press('dev', 'app-switcher');
    await expect(s1.press('other', 'lock')).rejects.toThrow();
    await s1.press('dev', 'lock');
    a1.abort();
    await s1.close();
    const lines = (await readFile(r1, 'utf8')).trim().split('\n');
    expect(lines.slice(2)).toEqual(['1 home', '2 app-switcher', '3 lock', 'closed']);
    const spawn = JSON.parse(lines[1]!) as string[];
    await expect(readFile(spawn[3]!)).rejects.toThrow();
    await expect(s1.press('dev', 'home')).rejects.toThrow();
  } finally {
    await s1.close();
  }

  for (const mode of ['error', 'wrong-id', 'exit']) {
    const r = join(dir, `gb-${mode}-log`);
    const e = await writeExec(
      `gb-${mode}`,
      `if(process.argv[2]==='--sdk')process.exit(0);console.log('ready');require('node:readline').createInterface({input:process.stdin}).on('line',l=>{require('node:fs').appendFileSync(${JSON.stringify(r)},l+'\\n');if(${JSON.stringify(mode)}==='exit')process.exit(0);console.log(${JSON.stringify(mode)}==='error'?'1 error':'2 ok')});`
    );
    const s = createGuestButtons(new AbortController().signal, e);
    try {
      await expect(s.press('dev', 'home')).rejects.toThrow();
      await expect(s.press('dev', 'home')).rejects.toThrow();
      expect(await readFile(r, 'utf8')).toBe('1 home\n');
    } finally {
      await s.close();
    }
  }

  const r3 = join(dir, 'gb-pid');
  const e3 = await writeExec(
    'gb-desc',
    `if(process.argv[2]==='--sdk')process.exit(0);const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(r3)},String(c.pid));console.log('ready');process.stdin.resume();process.stdin.on('end',()=>process.exit(0));`
  );
  const s3 = createGuestButtons(new AbortController().signal, e3);
  let pid: number | undefined;
  try {
    await s3.prepare('dev');
    pid = Number(await readFile(r3, 'utf8'));
    await s3.close();
    expect(() => process.kill(pid ?? 0, 0)).toThrow();
  } finally {
    if (pid)
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    await s3.close();
  }
});
