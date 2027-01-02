import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { userInfo, homedir } from 'node:os';
import { runCommandTextLegacy, type CommandSpec } from '@lody/shared/node/process';
import { toShared } from '@/platform/process-options';
import { ps } from '@/lib/powershell';

type Run = (command: string, args: readonly string[]) => Promise<void>;
export async function runInstallCommand(
  command: string,
  args: readonly string[],
  timeout = 30000
): Promise<void> {
  const result = await runCommandTextLegacy(
    {
      command,
      args,
      timeout,
      maxOutputBytes: 1024 * 1024,
      check: 'exit-0',
    } satisfies CommandSpec & { check: 'exit-0' },
    toShared()
  );
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
}

async function runInstallCommandText(
  command: string,
  args: readonly string[],
  timeout = 30000
): Promise<string> {
  const result = await runCommandTextLegacy(
    { command, args, timeout, maxOutputBytes: 64 * 1024, check: 'exit-0' },
    toShared()
  );
  return result.stdout;
}

type LinuxLingerStatus = 'enabled' | 'disabled' | 'unknown';
const LINGER_WARNING_PREFIX = 'Warning: ';

const safeLinuxUser = (value?: string | null): string | null => {
  const trimmed = value?.trim();
  return trimmed &&
    !trimmed.startsWith('-') &&
    trimmed !== '.' &&
    trimmed !== '..' &&
    /^[A-Za-z0-9._-]+$/.test(trimmed)
    ? trimmed
    : null;
};

const currentLinuxUser = (): string | null => {
  try {
    return safeLinuxUser(userInfo().username);
  } catch {
    return null;
  }
};

const lingerHint = (status: LinuxLingerStatus, username: string | null): string | null => {
  if (status === 'enabled') return null;
  const cmd = `sudo loginctl enable-linger ${username ?? '"$USER"'}`;
  return status === 'disabled'
    ? `User lingering is disabled (Linger=no): systemd --user may stop Lody after logout and will not start it at boot before login. Run \`${cmd}\` (or without sudo if polkit allows) to keep this user service running as your user (not root).`
    : `Headless persistence after logout and unattended boot requires user lingering (run \`${cmd}\`; runs as your user, not root).`;
};

export function extractAutostartLingerWarning(message: string): string | null {
  const line = message.split('\n').find((entry) => entry.startsWith(LINGER_WARNING_PREFIX));
  return line ? line.slice(LINGER_WARNING_PREFIX.length) : null;
}

async function inspectLinuxUserLinger(options: {
  username?: string | null;
  lingerDirectory?: string;
  runText?: (command: string, args: readonly string[]) => Promise<string>;
}): Promise<{ status: LinuxLingerStatus; username: string | null }> {
  const username =
    options.username !== undefined ? safeLinuxUser(options.username) : currentLinuxUser();
  const runText =
    options.runText ?? ((command, args) => runInstallCommandText(command, args, 3000));
  try {
    const args = username
      ? ['show-user', username, '--property=Linger', '--value']
      : ['show-user', '--property=Linger', '--value'];
    const value = (await runText('loginctl', args)).trim().toLowerCase();
    if (value === 'yes' || value === 'no') {
      return { status: value === 'yes' ? 'enabled' : 'disabled', username };
    }
  } catch {
    // Fall back to systemd-logind's state directory.
  }
  if (!username) return { status: 'unknown', username };
  const dir = options.lingerDirectory ?? '/var/lib/systemd/linger';
  const isFile = await fs.stat(path.join(dir, username)).then(
    (stat) => stat.isFile(),
    () => false
  );
  if (isFile) return { status: 'enabled', username };
  const isDir = await fs.stat(dir).then(
    (stat) => stat.isDirectory(),
    () => false
  );
  return { status: isDir ? 'disabled' : 'unknown', username };
}

/** Returns a warning when this Linux non-root profile has a systemd user unit and Linger=no. */
export async function inspectDaemonLinuxLingerWarning(options: {
  dataDir: string;
  platform?: NodeJS.Platform;
  home?: string;
  systemdDirectory?: string;
  system?: boolean;
  username?: string | null;
  lingerDirectory?: string;
  runText?: (command: string, args: readonly string[]) => Promise<string>;
}): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  const system = options.system ?? (!options.home && process.getuid?.() === 0);
  if (platform !== 'linux' || system) return null;
  const id = createHash('sha256').update(options.dataDir).digest('hex').slice(0, 12);
  const dir =
    options.systemdDirectory ?? path.join(options.home ?? homedir(), '.config', 'systemd', 'user');
  const exists = await fs.lstat(path.join(dir, `lody-daemon-${id}.service`)).then(
    (stat) => stat.isFile(),
    () => false
  );
  if (!exists) return null;
  const { status, username } = await inspectLinuxUserLinger(options);
  return status === 'disabled' ? lingerHint('disabled', username) : null;
}

const xml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
const unit = (value: string) => JSON.stringify(value.replaceAll('%', '%%'));

/** Refuse foreign or modified registrations; never replace a user-owned service. */
async function publishOwnedFile(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.link(temporary, file);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || (await fs.readFile(file, 'utf8')) !== content)
        throw new Error(`Existing service configuration was preserved: ${file}`);
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

type AutostartTarget = {
  service: string;
  dataDir: string;
  platform?: NodeJS.Platform;
  home?: string;
  systemdDirectory?: string;
  system?: boolean;
  username?: string | null;
  lingerDirectory?: string;
  run?: Run;
  /** Queries (Windows scheduled tasks, Linux loginctl) that report an outcome on stdout. */
  runText?: (command: string, args: readonly string[]) => Promise<string>;
};

/** The exact definition this profile publishes; uninstall removes only a byte-identical file. */
function autostartDefinition(options: AutostartTarget) {
  const { service, dataDir } = options;
  if ([service, dataDir].some((value) => /[\x00-\x1f\x7f]/.test(value)))
    throw new Error('Autostart paths cannot contain control characters');
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const id = createHash('sha256').update(dataDir).digest('hex').slice(0, 12);
  const name = `lody-daemon-${id}`;
  // A root install uses a boot service; regular users keep their own definition.
  const system = options.system ?? (!options.home && process.getuid?.() === 0);
  if (platform === 'darwin') {
    return {
      kind: 'launchd' as const,
      id,
      name,
      system,
      label: `ai.lody.${name}`,
      file: path.join(
        system ? '/Library/LaunchDaemons' : path.join(home, 'Library', 'LaunchAgents'),
        `ai.lody.${name}.plist`
      ),
      content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>ai.lody.${name}</string>
<key>ProgramArguments</key><array><string>${xml(service)}</string><string>daemon-runner</string></array>
<key>EnvironmentVariables</key><dict><key>LODY_DATA_DIR</key><string>${xml(dataDir)}</string></dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key><string>/dev/null</string><key>StandardErrorPath</key><string>/dev/null</string>
</dict></plist>\n`,
    };
  }
  if (platform === 'linux') {
    const directory =
      options.systemdDirectory ??
      (system ? '/etc/systemd/system' : path.join(home, '.config', 'systemd', 'user'));
    return {
      kind: 'systemd' as const,
      id,
      name,
      system,
      flags: system ? [] : ['--user'],
      file: path.join(directory, `${name}.service`),
      content: `[Unit]\nDescription=Lody managed daemon\n[Service]\nType=simple\nExecStart=${unit(service)} daemon-runner\nEnvironment=${unit(`LODY_DATA_DIR=${dataDir}`)}\nRestart=on-failure\nRestartSec=10\n[Install]\nWantedBy=${system ? 'multi-user.target' : 'default.target'}\n`,
    };
  }
  if (platform === 'win32') {
    const launch = `$env:LODY_DATA_DIR=${ps(dataDir)}; & ${ps(service)} daemon-runner; exit $LASTEXITCODE`;
    return {
      kind: 'scheduled-task' as const,
      id,
      name,
      marker: `Lody managed daemon ${id}`,
      executable: path.win32.join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      ),
      argumentsText: `-NoProfile -NonInteractive -EncodedCommand ${Buffer.from(launch, 'utf16le').toString('base64')}`,
    };
  }
  throw new Error('Autostart is unavailable on this operating system');
}

const encodedPowerShell = (script: string) => [
  '-NoProfile',
  '-NonInteractive',
  '-EncodedCommand',
  Buffer.from(script, 'utf16le').toString('base64'),
];

/** Register the next login/boot only. The initial start uses the existing ready handshake. */
export async function registerDaemonAutostart(options: AutostartTarget): Promise<string> {
  const run = options.run ?? runInstallCommand;
  const definition = autostartDefinition(options);
  if (definition.kind === 'launchd') {
    await publishOwnedFile(definition.file, definition.content);
    return `${definition.system ? 'Boot' : 'Login'} autostart registered: ${definition.file}`;
  }
  if (definition.kind === 'systemd') {
    const { flags, file, name } = definition;
    await run('systemctl', [...flags, 'show', '--property=Version', '--value']);
    await publishOwnedFile(file, definition.content);
    await run('systemctl', [...flags, 'daemon-reload']);
    await run('systemctl', [...flags, 'enable', `${name}.service`]);
    if (definition.system) return `Boot autostart registered: ${file}`;
    const { status, username } = await inspectLinuxUserLinger(options);
    if (status === 'enabled')
      return `Login autostart registered: ${file} (user lingering enabled).`;
    const hint = lingerHint(status, username);
    return status === 'disabled'
      ? `Login autostart registered: ${file}.\n${LINGER_WARNING_PREFIX}${hint}`
      : `Login autostart registered: ${file}. ${hint}`;
  }
  const { name, marker, executable, argumentsText } = definition;
  const script = `$ErrorActionPreference='Stop'
$name=${ps(name)}; $marker=${ps(marker)}; $exe=${ps(executable)}; $argsText=${ps(argumentsText)}
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$existing=Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if($existing) {
  $owner=$existing.Principal.UserId
  if($owner -notlike 'S-1-*'){$owner=([System.Security.Principal.NTAccount]::new($owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value}
  if($owner -ne $sid -or $existing.Settings.ExecutionTimeLimit -ne 'PT0S' -or $existing.Settings.DisallowStartIfOnBatteries -or $existing.Settings.StopIfGoingOnBatteries){throw 'Existing scheduled task was preserved'}
  if($existing.Description -ne $marker -or @($existing.Actions).Count -ne 1 -or $existing.Actions[0].Execute -ne $exe -or $existing.Actions[0].Arguments -ne $argsText){throw 'Existing scheduled task was preserved'}
} else {
  $action=New-ScheduledTaskAction -Execute $exe -Argument $argsText
  $trigger=New-ScheduledTaskTrigger -AtLogOn -User $sid
  $principal=New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
  $settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $name -Description $marker -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
}`;
  await run(executable, encodedPowerShell(script));
  return `Login autostart registered: ${name} (${userInfo().username})`;
}

export type AutostartRemoval =
  | { status: 'removed'; description: string; warnings: string[] }
  | { status: 'absent'; description: string }
  | { status: 'preserved'; description: string; reason: string };

/** Human-readable name of the definition this profile would register, without touching disk. */
export function describeDaemonAutostart(options: AutostartTarget): string {
  const definition = autostartDefinition(options);
  if (definition.kind === 'launchd')
    return `launchd ${definition.system ? 'daemon' : 'agent'} ${definition.file}`;
  if (definition.kind === 'systemd')
    return `systemd ${definition.system ? 'system' : 'user'} unit ${definition.file}`;
  return `Windows scheduled task ${definition.name}`;
}

/**
 * Remove only the autostart definition this profile registered. A changed, foreign or
 * non-regular definition is preserved and reported. Service-manager failures after an
 * owned definition was identified are warnings: the definition file still goes. A launchd
 * job is usually not loaded until the next login, so a failed bootout is expected; removing
 * the plist prevents that start.
 */
export async function unregisterDaemonAutostart(
  options: AutostartTarget
): Promise<AutostartRemoval> {
  const run = options.run ?? runInstallCommand;
  const definition = autostartDefinition(options);
  const description = describeDaemonAutostart(options);
  if (definition.kind === 'scheduled-task') {
    const { name, marker, executable, argumentsText } = definition;
    const script = `$ErrorActionPreference='Stop'
$name=${ps(name)}; $marker=${ps(marker)}; $exe=${ps(executable)}; $argsText=${ps(argumentsText)}
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$existing=Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if(-not $existing){'absent'; exit 0}
$owner=$existing.Principal.UserId
if($owner -notlike 'S-1-*'){$owner=([System.Security.Principal.NTAccount]::new($owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value}
if($owner -ne $sid -or $existing.Description -ne $marker -or @($existing.Actions).Count -ne 1 -or $existing.Actions[0].Execute -ne $exe -or $existing.Actions[0].Arguments -ne $argsText){'preserved'; exit 0}
Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $name -Confirm:$false
'removed'`;
    const outcome = (
      await (options.runText ?? runInstallCommandText)(executable, encodedPowerShell(script))
    ).trim();
    if (outcome === 'removed') return { status: 'removed', description, warnings: [] };
    if (outcome === 'absent') return { status: 'absent', description };
    return {
      status: 'preserved',
      description,
      reason: 'it was changed or belongs to another account',
    };
  }
  let stat;
  try {
    stat = await fs.lstat(definition.file);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return { status: 'absent', description };
    throw error;
  }
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (await fs.readFile(definition.file, 'utf8')) !== definition.content
  )
    return { status: 'preserved', description, reason: 'it was changed after installation' };
  const warnings: string[] = [];
  const attempt = async (command: string, args: readonly string[]) => {
    try {
      await run(command, args);
    } catch {
      warnings.push(`\`${[command, ...args].join(' ')}\` failed`);
    }
  };
  if (definition.kind === 'systemd') {
    await attempt('systemctl', [
      ...definition.flags,
      'disable',
      '--now',
      `${definition.name}.service`,
    ]);
    await fs.rm(definition.file);
    await attempt('systemctl', [...definition.flags, 'daemon-reload']);
  } else {
    const domain = definition.system ? 'system' : `gui/${process.getuid?.() ?? 0}`;
    await run('launchctl', ['bootout', `${domain}/${definition.label}`]).catch(() => undefined);
    await fs.rm(definition.file);
  }
  return { status: 'removed', description, warnings };
}
