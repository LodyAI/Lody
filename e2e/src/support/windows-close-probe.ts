import { execFileSync } from 'node:child_process';

/**
 * TEMPORARY diagnostic (native-e2e-matrix only): when Electron's close times out
 * on Windows, record which processes hold pipes and whether killing only the
 * native engine host lets the close finish.
 */
let probes = 0;
const run = (file: string, args: string[]) => {
  try {
    return execFileSync(file, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true });
  } catch (error) {
    return `ERROR ${(error as Error).message}`;
  }
};

export async function probeWindowsClose(appPid: number | undefined, closing: Promise<unknown>) {
  const handleExe = process.env.LODY_E2E_HANDLE_EXE;
  if (process.platform !== 'win32' || !handleExe || probes >= 3) return;
  probes += 1;
  const listed = run('powershell', [
    '-NoProfile',
    '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress',
  ]);
  let processes: Array<{
    ProcessId: number;
    ParentProcessId: number;
    Name: string;
    CommandLine: string | null;
  }> = [];
  try {
    processes = JSON.parse(listed);
  } catch {
    console.log(`[windows-close-probe] process list failed: ${listed.slice(0, 500)}`);
  }
  const hosts = processes.filter((entry) => entry.CommandLine?.includes('native-repo-host'));
  const pipes = (pid: number) =>
    run(handleExe, ['-accepteula', '-nobanner', '-a', '-p', String(pid)])
      .split(/\r?\n/)
      .filter((line) => /pipe/i.test(line))
      .slice(0, 40);
  const report = {
    testRunnerPid: process.pid,
    electronPid: appPid,
    electronAlive: processes.some((entry) => entry.ProcessId === appPid),
    electronChildren: processes
      .filter((entry) => entry.ParentProcessId === appPid)
      .map((entry) => ({ pid: entry.ProcessId, name: entry.Name })),
    hosts: hosts.map((entry) => ({
      pid: entry.ProcessId,
      parent: entry.ParentProcessId,
      name: entry.Name,
      pipes: pipes(entry.ProcessId),
    })),
    testRunnerPipes: pipes(process.pid),
  };
  console.log(`[windows-close-probe] before ${JSON.stringify(report)}`);
  for (const host of hosts) run('taskkill', ['/PID', String(host.ProcessId), '/F']);
  const outcome = await Promise.race([
    closing.then(
      () => 'closed',
      (error: unknown) => `close-rejected ${String(error)}`
    ),
    new Promise((resolve) => setTimeout(() => resolve('still-open-after-10s'), 10_000)),
  ]);
  console.log(`[windows-close-probe] after killing ${hosts.length} host(s): ${String(outcome)}`);
}
