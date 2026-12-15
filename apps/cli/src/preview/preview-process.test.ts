import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  parseLsofListeningPids,
  parseProcNetTcpInodes,
  parseSsListeningPids,
  parseWindowsListeningPids,
  stopPreviewTargetProcess,
  stopProvablyOwnedPreviewTargetProcess,
} from './preview-process';

describe('preview-process', () => {
  it('parses lsof, ss, Linux /proc/net/tcp, and Windows listening PIDs strictly for loopback/wildcard matching port & uid', () => {
    const lsof =
      'p1234\nu501\nn127.0.0.1:3000\np1235\nu501\nn[::1]:3000\np1236\nu501\nn*:3000\n' +
      'p1237\nu501\nn192.168.1.50:3000\np1238\nu501\nn127.0.0.1:3000->127.0.0.1:51234\n' +
      'p1239\nu0\nn127.0.0.1:3000\np1240\nu501\nn127.0.0.1:4000';
    expect(parseLsofListeningPids(lsof, { port: 3000, uid: 501 })).toEqual([1234, 1235, 1236]);
    const ss = [
      'LISTEN 0 511 127.0.0.1:5173 0.0.0.0:* users:(("node",pid=4242,fd=19))',
      'LISTEN 0 511 [::1]:5173 [::]:* users:(("vite",pid=4243,fd=20))',
      'LISTEN 0 511 10.0.0.5:5173 0.0.0.0:* users:(("other",pid=9999,fd=10))',
      'LISTEN 0 511 127.0.0.1:8080 0.0.0.0:* users:(("node",pid=8888,fd=10))',
    ].join('\n');
    expect(parseSsListeningPids(ss, 5173)).toEqual([4242, 4243]);
    const procTcp4 = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 11111',
      '   1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 22222',
      '   2: 0500A8C0:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 33333',
      '   3: 0100007F:0BB8 00000000:0000 01 00000000:00000000 00:00000000 00000000  1001        0 44444',
      '   4: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 55555',
    ].join('\n');
    expect([
      ...parseProcNetTcpInodes(procTcp4, {
        port: 3000,
        uid: 1001,
        ipv6: false,
        littleEndian: true,
      }),
    ]).toEqual(['11111', '22222']);
    const procTcp6 = [
      '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 66666',
      '   1: 0000000000000000FFFF00000100007F:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 77777',
      '   2: 0000000000000000FFFF00000500A8C0:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 88888',
    ].join('\n');
    expect([
      ...parseProcNetTcpInodes(procTcp6, { port: 3000, uid: 1001, ipv6: true, littleEndian: true }),
    ]).toEqual(['66666', '77777']);
    expect(parseWindowsListeningPids('0\n4\n1234\n1234\n5678\nnot-a-pid\n')).toEqual([1234, 5678]);
  });

  it('rejects non-loopback targets and stops a loopback child server without harming runner', async () => {
    await expect(
      stopPreviewTargetProcess({ protocol: 'http', host: '192.168.1.10', port: 3000 })
    ).rejects.toThrow(/non-loopback/i);
    const code =
      "const s=require('http').createServer((_,r)=>r.end('ok'));s.listen(0,'127.0.0.1',()=>process.stdout.write(s.address().port+'\\n'));";
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', (c) => {
          const line = (buf += c.toString('utf8')).split('\n')[0]?.trim();
          if (line && /^\d+$/.test(line)) resolve(Number(line));
        });
        child.once('error', reject);
        child.once('exit', (c) => reject(new Error(`Child exited early (${c})`)));
      });
      const exited = once(child, 'exit');
      const res = await stopPreviewTargetProcess({ protocol: 'http', host: '127.0.0.1', port });
      expect(res.stoppedPids).toContain(child.pid);
      await exited;
    } finally {
      if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
    }
  });

  it('stopProvablyOwnedPreviewTargetProcess stops direct or descendant owned servers and skips unconfirmed ones', async () => {
    const serverCode =
      "const s=require('http').createServer((_,r)=>r.end('ok'));s.listen(0,'127.0.0.1',()=>process.stdout.write(s.address().port+'\\n'));";
    const unrelated = spawn(process.execPath, ['-e', serverCode], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const wrapperCode = `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', ${JSON.stringify(serverCode)}], { stdio: ['ignore', 'pipe', 'ignore'] });
      g.stdout.on('data', (c) => process.stdout.write(JSON.stringify({ grandchildPid: g.pid, line: c.toString('utf8') }) + '\\n'));
      process.on('SIGTERM', () => { g.kill('SIGTERM'); process.exit(0); });
    `;
    const parent = spawn(process.execPath, ['-e', wrapperCode], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      const unrelatedPort = await new Promise<number>((resolve, reject) => {
        let buf = '';
        unrelated.stdout.on('data', (c) => {
          const line = (buf += c.toString('utf8')).split('\n')[0]?.trim();
          if (line && /^\d+$/.test(line)) resolve(Number(line));
        });
        unrelated.once('error', reject);
        unrelated.once('exit', (c) => reject(new Error(`Unrelated exited early (${c})`)));
      });
      const grandchild = await new Promise<{ grandchildPid: number; port: number }>(
        (resolve, reject) => {
          let buf = '';
          parent.stdout.on('data', (c) => {
            buf += c.toString('utf8');
            for (const line of buf.split('\n')) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              const parsed = JSON.parse(trimmed) as { grandchildPid: number; line: string };
              const portText = parsed.line.trim();
              if (/^\d+$/.test(portText)) {
                resolve({ grandchildPid: parsed.grandchildPid, port: Number(portText) });
                return;
              }
            }
          });
          parent.once('error', reject);
          parent.once('exit', (c) => reject(new Error(`Parent exited early (${c})`)));
        }
      );

      // Unconfirmed listener (ownedRootPids does not include `unrelated.pid`) must remain alive.
      const unconfirmed = await stopProvablyOwnedPreviewTargetProcess(
        { protocol: 'http', host: '127.0.0.1', port: unrelatedPort },
        { ownedRootPids: [parent.pid!] }
      );
      expect(unconfirmed.stoppedPids).toEqual([]);
      expect(unrelated.exitCode).toBeNull();
      const emptyRoots = await stopProvablyOwnedPreviewTargetProcess(
        { protocol: 'http', host: '127.0.0.1', port: unrelatedPort },
        { ownedRootPids: [] }
      );
      expect(emptyRoots.stoppedPids).toEqual([]);
      expect(unrelated.exitCode).toBeNull();

      // Grandchild server descended from `parent.pid` IS provably owned via `parent.pid` and gets stopped.
      const owned = await stopProvablyOwnedPreviewTargetProcess(
        { protocol: 'http', host: '127.0.0.1', port: grandchild.port },
        { ownedRootPids: [parent.pid!] }
      );
      expect(owned.stoppedPids).toContain(grandchild.grandchildPid);
      // Confirm grandchild is no longer alive.
      await expect(
        new Promise<void>((resolve) => {
          const check = () => {
            try {
              process.kill(grandchild.grandchildPid, 0);
              setTimeout(check, 20);
            } catch {
              resolve();
            }
          };
          check();
        })
      ).resolves.toBeUndefined();
    } finally {
      if (unrelated.exitCode === null && !unrelated.killed) unrelated.kill('SIGKILL');
      if (parent.exitCode === null && !parent.killed) parent.kill('SIGKILL');
    }
  });
});
