import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  parseLsofListeningPids,
  parseSsListeningPids,
  parseWindowsListeningPids,
  stopPreviewTargetProcess,
} from './preview-process';

describe('preview-process', () => {
  it('parses lsof, ss, and Windows listening PIDs strictly for loopback/wildcard matching port & uid', () => {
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
});
