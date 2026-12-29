import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const ensureRunningScript = path.join(
  repoRoot,
  'docker',
  'tonbo-machine',
  'scripts',
  'lody-cloud-ensure-running'
);
const entrypointScript = path.join(
  repoRoot,
  'docker',
  'tonbo-machine',
  'scripts',
  'lody-cloud-entrypoint'
);
const pruneCliScript = path.join(
  repoRoot,
  'docker',
  'tonbo-machine',
  'scripts',
  'lody-cloud-prune-cli'
);

function hasRequiredShellTools() {
  if (process.platform === 'win32') return false;
  for (const tool of ['bash', 'jq', 'flock']) {
    try {
      execFileSync('which', [tool], { stdio: 'ignore' });
    } catch {
      return false;
    }
  }
  return true;
}

const skipReason = hasRequiredShellTools()
  ? false
  : 'requires POSIX bash, jq, and flock to execute tonbo-machine scripts';

async function createFixture(t, { lodyScript, tokenSecret = null } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'tonbo-machine-scripts-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const binDir = path.join(root, 'bin');
  const dataDir = path.join(root, 'data');
  const secretsDir = path.join(root, 'secrets');
  const stateDir = path.join(root, 'state');
  await mkdir(binDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(secretsDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  const lodyBin = path.join(binDir, 'lody');
  await writeFile(lodyBin, lodyScript, 'utf8');
  await chmod(lodyBin, 0o755);

  if (tokenSecret !== null) {
    await writeFile(path.join(secretsDir, 'LODY_CLI_TOKEN'), tokenSecret, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  const baseEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    HOME: root,
    LODY_DATA_DIR: dataDir,
    TONBO_SECRETS_DIR: secretsDir,
    LODY_TONBO_HOLD_SOCKET: path.join(root, 'missing-hold.sock'),
    LODY_MACHINE_ID: 'tonbo-test-machine',
    LODY_MACHINE_NAME: 'tonbo-test-box',
    LODY_USER_ID: 'user_test_1',
    LODY_USER_EMAIL: 'test@example.com',
    LODY_USER_NAME: 'Test User',
    LODY_READY_POLL_INTERVAL_SECONDS: '0',
    LODY_READY_MAX_ATTEMPTS: '4',
    LODY_STOP_POLL_INTERVAL_SECONDS: '0',
    TEST_STATE_DIR: stateDir,
  };

  return { root, binDir, dataDir, secretsDir, stateDir, baseEnv };
}

async function runEnsureRunning(env, args = []) {
  try {
    const { stdout, stderr } = await execFileAsync(ensureRunningScript, args, { env });
    return { code: 0, stdout, stderr, json: stdout.trim() ? JSON.parse(stdout.trim()) : null };
  } catch (error) {
    const stdout = typeof error.stdout === 'string' ? error.stdout : '';
    const stderr = typeof error.stderr === 'string' ? error.stderr : '';
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      stdout,
      stderr,
      json: stdout.trim() ? JSON.parse(stdout.trim()) : null,
    };
  }
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await stat(filePath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

function makeFixedPhaseLodyScript(statusBody) {
  return `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "--version")
    echo "lody 1.2.3"
    ;;
  "daemon status")
    count_file="\${TEST_STATE_DIR}/status-calls"
    count=0
    [ -f "\${count_file}" ] && count="$(cat "\${count_file}")"
    count=$((count + 1))
    printf '%s' "\${count}" > "\${count_file}"
    cat <<'EOF'
${statusBody}
EOF
    ;;
  "daemon start"*)
    echo "unexpected daemon start" >&2
    exit 1
    ;;
  *)
    exit 1
    ;;
esac
`;
}

test(
  'unready phases (offline, degraded, starting) never report ok: true',
  { skip: skipReason },
  async (t) => {
    for (const phase of ['offline', 'degraded', 'starting']) {
      await t.test(`phase ${phase}`, async (t) => {
        const { baseEnv } = await createFixture(t, {
          lodyScript: makeFixedPhaseLodyScript(`● Daemon is running
  PID:          4242
  Phase:        ${phase}
  Stage:        ready
  Connectivity: ${phase === 'offline' ? 'offline' : 'reconnecting'}`),
        });

        const result = await runEnsureRunning(baseEnv);
        assert.equal(result.code, 1);
        assert.equal(result.json.ok, false);
        assert.equal(result.json.daemon, phase);
        assert.equal(result.json.machineId, 'tonbo-test-machine');
        assert.equal(result.json.cliVersion, '1.2.3');
        assert.equal(result.json.upgraded, false);
        assert.match(result.json.error, new RegExp(`phase: ${phase}`));
      });
    }
  }
);

test(
  'running phase with pending backend auth, connecting backend link, or unhealthy workspace is not ready',
  { skip: skipReason },
  async (t) => {
    await t.test('pending backend auth and connecting link', async (t) => {
      const { baseEnv } = await createFixture(t, {
        lodyScript: makeFixedPhaseLodyScript(`● Daemon is running
  PID:          4242
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: pending
  Backend Link: connecting (1s)
  Workspaces:   0`),
      });

      const result = await runEnsureRunning(baseEnv);
      assert.equal(result.code, 1);
      assert.equal(result.json.ok, false);
      assert.equal(result.json.daemon, 'starting');
      assert.match(result.json.error, /backendAuth: pending/);
      assert.match(result.json.error, /backendLink: connecting/);
    });

    await t.test('unhealthy workspace backend', async (t) => {
      const { baseEnv } = await createFixture(t, {
        lodyScript: makeFixedPhaseLodyScript(`● Daemon is running
  PID:          4242
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: authorized
  Backend Link: connected
  Workspaces:   1
    - Demo [owner]
      ID: ws_1
      Backend: reconnecting (2s)`),
      });

      const result = await runEnsureRunning(baseEnv);
      assert.equal(result.code, 1);
      assert.equal(result.json.ok, false);
      assert.equal(result.json.daemon, 'degraded');
      assert.match(result.json.error, /workspaceBackend: unhealthy/);
    });
  }
);

test(
  'fatal phase after start/restart exits immediately without exhausting poll attempts or looping',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "--version")
    echo "lody 1.2.3"
    ;;
  "daemon stop")
    printf 'stop\\n' >> "\${TEST_STATE_DIR}/stops.log"
    printf 'stopped' > "\${TEST_STATE_DIR}/state"
    echo "Daemon stopped"
    ;;
  "daemon start"*)
    printf 'start\\n' >> "\${TEST_STATE_DIR}/starts.log"
    printf 'restarted' > "\${TEST_STATE_DIR}/state"
    echo "Daemon started (PID 999992)"
    ;;
  "daemon status")
    state="initial"
    [ -f "\${TEST_STATE_DIR}/state" ] && state="$(cat "\${TEST_STATE_DIR}/state")"
    if [ "\${state}" = "stopped" ]; then
      echo "● Daemon is not running"
      exit 1
    fi
    if [ "\${state}" = "restarted" ]; then
      count_file="\${TEST_STATE_DIR}/post-restart-status-calls"
      count=0
      [ -f "\${count_file}" ] && count="$(cat "\${count_file}")"
      count=$((count + 1))
      printf '%s' "\${count}" > "\${count_file}"
    fi
    cat <<'EOF'
● Daemon is running
  PID:          999991
  Phase:        fatal
  Backend Auth: rejected
  Backend Link: disconnected (1s)
EOF
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { stateDir, baseEnv } = await createFixture(t, { lodyScript });
    const result = await runEnsureRunning({ ...baseEnv, LODY_READY_MAX_ATTEMPTS: '20' });
    assert.equal(result.code, 1);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.daemon, 'fatal');
    assert.match(result.json.error, /phase: fatal/);
    assert.equal((await readFile(path.join(stateDir, 'stops.log'), 'utf8')).trim(), 'stop');
    assert.equal((await readFile(path.join(stateDir, 'starts.log'), 'utf8')).trim(), 'start');
    assert.equal(await readFile(path.join(stateDir, 'post-restart-status-calls'), 'utf8'), '1');
  }
);

test(
  'LODY_WORKSPACE_ID rejects Workspaces: 0 or unavailable and allows legacy status without Workspaces line',
  { skip: skipReason },
  async (t) => {
    for (const workspacesVal of ['0', 'unavailable']) {
      await t.test(`Workspaces: ${workspacesVal}`, async (t) => {
        const { baseEnv } = await createFixture(t, {
          lodyScript: makeFixedPhaseLodyScript(`● Daemon is running
  PID:          999901
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: authorized
  Backend Link: connected
  Workspaces:   ${workspacesVal}`),
        });

        const result = await runEnsureRunning({
          ...baseEnv,
          LODY_WORKSPACE_ID: 'ws_target_1',
        });
        assert.equal(result.code, 1);
        assert.equal(result.json.ok, false);
        assert.equal(result.json.daemon, 'starting');
        assert.match(result.json.error, new RegExp(`workspaces: ${workspacesVal}`));
        assert.match(result.json.error, /workspace ws_target_1: not connected/);
      });
    }

    await t.test('legacy CLI without Workspaces line remains compatible', async (t) => {
      const { baseEnv } = await createFixture(t, {
        lodyScript: makeFixedPhaseLodyScript(`● Daemon is running
  PID:          999902
  Phase:        running
  Stage:        ready
  Connectivity: online`),
      });

      const result = await runEnsureRunning({
        ...baseEnv,
        LODY_WORKSPACE_ID: 'ws_target_1',
      });
      assert.equal(result.code, 0);
      assert.equal(result.json.ok, true);
      assert.equal(result.json.daemon, 'running');
    });
  }
);

test(
  'LODY_WORKSPACE_ID requires target workspace block itself to report Backend: connected',
  { skip: skipReason },
  async (t) => {
    await t.test(
      'rejects when only another workspace is connected and target is missing',
      async (t) => {
        const { baseEnv } = await createFixture(t, {
          lodyScript: makeFixedPhaseLodyScript(`● Daemon is running
  PID:          999903
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: authorized
  Backend Link: connected
  Workspaces:   1
    - Other Workspace (other) [owner]
      ID: ws_other
      Backend: connected
  Machine ID:   tonbo-test-machine`),
        });

        const result = await runEnsureRunning({
          ...baseEnv,
          LODY_WORKSPACE_ID: 'ws_target',
        });
        assert.equal(result.code, 1);
        assert.equal(result.json.ok, false);
        assert.equal(result.json.daemon, 'starting');
        assert.match(result.json.error, /workspace ws_target: not connected \(missing\)/);
      }
    );

    await t.test(
      'rejects when another workspace is connected but target is unknown/disconnected',
      async (t) => {
        const { baseEnv } = await createFixture(t, {
          lodyScript: makeFixedPhaseLodyScript(`● Daemon is running
  PID:          999904
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: authorized
  Backend Link: connected
  Workspaces:   2
    - Other Workspace [owner]
      ID: ws_other
      Backend: connected
    - Target Workspace [owner]
      ID: ws_target
      Backend: unknown
  Machine ID:   tonbo-test-machine`),
        });

        const result = await runEnsureRunning({
          ...baseEnv,
          LODY_WORKSPACE_ID: 'ws_target',
        });
        assert.equal(result.code, 1);
        assert.equal(result.json.ok, false);
        assert.equal(result.json.daemon, 'starting');
        assert.match(result.json.error, /workspace ws_target: not connected \(unknown\)/);
      }
    );

    await t.test('succeeds when target workspace block reports Backend: connected', async (t) => {
      const { baseEnv } = await createFixture(t, {
        lodyScript: makeFixedPhaseLodyScript(`● Daemon is running
  PID:          999905
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: authorized
  Backend Link: connected
  Workspaces:   2
    - Other Workspace [owner]
      ID: ws_other
      Backend: connected
    - Target Workspace (target) [owner]
      ID: ws_target
      Backend: connected
  Machine ID:   tonbo-test-machine`),
      });

      const result = await runEnsureRunning({
        ...baseEnv,
        LODY_WORKSPACE_ID: 'ws_target',
      });
      assert.equal(result.code, 0);
      assert.equal(result.json.ok, true);
      assert.equal(result.json.daemon, 'running');
    });
  }
);

test(
  'existing fatal/rejected daemon is stopped and restarted to recover ready state',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "--version")
    echo "lody 1.9.0"
    ;;
  "daemon stop")
    printf 'stop\\n' >> "\${TEST_STATE_DIR}/stops.log"
    printf 'stopped' > "\${TEST_STATE_DIR}/state"
    echo "Daemon stopped"
    ;;
  "daemon start"*)
    printf 'start\\n' >> "\${TEST_STATE_DIR}/starts.log"
    printf 'healthy' > "\${TEST_STATE_DIR}/state"
    echo "Daemon started (PID 999912)"
    ;;
  "daemon status")
    state="fatal"
    [ -f "\${TEST_STATE_DIR}/state" ] && state="$(cat "\${TEST_STATE_DIR}/state")"
    case "\${state}" in
      fatal)
        cat <<'EOF'
● Daemon is running
  PID:          999911
  Phase:        fatal
  Backend Auth: rejected
  Backend Link: disconnected (2s)
EOF
        ;;
      stopped)
        echo "● Daemon is not running"
        exit 1
        ;;
      healthy)
        cat <<'EOF'
● Daemon is running
  PID:          999912
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: authorized
  Backend Link: connected
  Workspaces:   1
    - Cloud [owner]
      ID: ws_cloud
      Backend: connected
EOF
        ;;
    esac
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { stateDir, baseEnv } = await createFixture(t, {
      lodyScript,
      tokenSecret: 'lody_fresh_token_1',
    });

    const result = await runEnsureRunning({
      ...baseEnv,
      LODY_WORKSPACE_ID: 'ws_cloud',
    });
    assert.equal(result.code, 0);
    assert.deepEqual(result.json, {
      ok: true,
      daemon: 'started',
      machineId: 'tonbo-test-machine',
      cliVersion: '1.9.0',
      upgraded: false,
    });
    assert.equal((await readFile(path.join(stateDir, 'stops.log'), 'utf8')).trim(), 'stop');
    assert.equal((await readFile(path.join(stateDir, 'starts.log'), 'utf8')).trim(), 'start');
  }
);

test(
  'credential rotation stops and restarts an already-running daemon without leaking token',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "--version")
    echo "lody 1.9.1"
    ;;
  "daemon stop")
    printf 'stop\\n' >> "\${TEST_STATE_DIR}/stops.log"
    printf 'stopped' > "\${TEST_STATE_DIR}/state"
    echo "Daemon stopped"
    ;;
  "daemon start"*)
    printf 'start\\n' >> "\${TEST_STATE_DIR}/starts.log"
    printf 'running' > "\${TEST_STATE_DIR}/state"
    echo "Daemon started (PID 999922)"
    ;;
  "daemon status")
    state="running"
    [ -f "\${TEST_STATE_DIR}/state" ] && state="$(cat "\${TEST_STATE_DIR}/state")"
    if [ "\${state}" = "stopped" ]; then
      echo "● Daemon is not running"
      exit 1
    fi
    cat <<'EOF'
● Daemon is running
  PID:          999921
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: authorized
  Backend Link: connected
EOF
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { dataDir, secretsDir, stateDir, baseEnv } = await createFixture(t, {
      lodyScript,
      tokenSecret: 'lody_old_secret_token',
    });

    const initialSync = await runEnsureRunning(baseEnv, ['--sync-only']);
    assert.equal(initialSync.code, 0);

    const unchanged = await runEnsureRunning(baseEnv);
    assert.equal(unchanged.code, 0);
    assert.equal(unchanged.json.daemon, 'running');
    await assert.rejects(readFile(path.join(stateDir, 'stops.log'), 'utf8'), { code: 'ENOENT' });

    await writeFile(path.join(secretsDir, 'LODY_CLI_TOKEN'), 'lody_rotated_secret_token', {
      encoding: 'utf8',
      mode: 0o600,
    });

    const rotated = await runEnsureRunning(baseEnv);
    assert.equal(rotated.code, 0);
    assert.equal(rotated.json.ok, true);
    assert.equal(rotated.json.daemon, 'started');
    assert.equal(rotated.stdout.includes('lody_rotated_secret_token'), false);
    assert.equal(rotated.stderr.includes('lody_rotated_secret_token'), false);
    assert.equal((await readFile(path.join(stateDir, 'stops.log'), 'utf8')).trim(), 'stop');
    assert.equal((await readFile(path.join(stateDir, 'starts.log'), 'utf8')).trim(), 'start');

    const creds = JSON.parse(await readFile(path.join(dataDir, 'credentials.json'), 'utf8'));
    assert.equal(creds.token, 'lody_rotated_secret_token');
  }
);

test(
  'lody-cloud-entrypoint recovers fatal daemon instead of treating exit 0 as HEALTHY',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "--version")
    echo "lody 1.9.2"
    ;;
  "daemon stop")
    printf 'stop\\n' >> "\${TEST_STATE_DIR}/stops.log"
    printf 'stopped' > "\${TEST_STATE_DIR}/state"
    echo "Daemon stopped"
    ;;
  "daemon start"*)
    printf 'start\\n' >> "\${TEST_STATE_DIR}/starts.log"
    printf 'healthy' > "\${TEST_STATE_DIR}/state"
    echo "Daemon started (PID 999932)"
    ;;
  "daemon status")
    state="fatal"
    [ -f "\${TEST_STATE_DIR}/state" ] && state="$(cat "\${TEST_STATE_DIR}/state")"
    case "\${state}" in
      fatal)
        cat <<'EOF'
● Daemon is running
  PID:          999931
  Phase:        fatal
  Backend Auth: rejected
EOF
        ;;
      stopped)
        echo "● Daemon is not running"
        exit 1
        ;;
      healthy)
        printf '1' > "\${TEST_STATE_DIR}/healthy-observed"
        cat <<'EOF'
● Daemon is running
  PID:          999932
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: authorized
  Backend Link: connected
EOF
        ;;
    esac
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { stateDir, baseEnv } = await createFixture(t, {
      lodyScript,
      tokenSecret: 'lody_entrypoint_recovered_token',
    });

    const epEnv = {
      ...baseEnv,
      LODY_ENSURE_RUNNING_BIN: ensureRunningScript,
      LODY_LIFECYCLE_LOCK_POLL_SECONDS: '0.05',
      LODY_SUPERVISION_INTERVAL_SECONDS: '0.05',
      LODY_STOP_POLL_INTERVAL_SECONDS: '0',
    };

    const entrypoint = spawn(entrypointScript, [], {
      env: epEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => {
      if (entrypoint.exitCode === null) entrypoint.kill('SIGKILL');
    });

    await waitForFile(path.join(stateDir, 'healthy-observed'));

    entrypoint.kill('SIGTERM');
    const exitCode = await new Promise((resolve) => entrypoint.once('exit', resolve));
    assert.equal(exitCode, 0);

    const starts = (await readFile(path.join(stateDir, 'starts.log'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.equal(starts.length, 1);

    const stops = (await readFile(path.join(stateDir, 'stops.log'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.ok(stops.length >= 2);
  }
);

test(
  'lody-cloud-entrypoint backs off instead of tight-looping when restarted daemon stays fatal',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "--version")
    echo "lody 1.9.3"
    ;;
  "daemon stop")
    printf 'stop\\n' >> "\${TEST_STATE_DIR}/stops.log"
    printf 'stopped' > "\${TEST_STATE_DIR}/state"
    echo "Daemon stopped"
    ;;
  "daemon start"*)
    printf 'start\\n' >> "\${TEST_STATE_DIR}/starts.log"
    printf 'fatal' > "\${TEST_STATE_DIR}/state"
    echo "Daemon started (PID 999941)"
    ;;
  "daemon status")
    state="stopped"
    [ -f "\${TEST_STATE_DIR}/state" ] && state="$(cat "\${TEST_STATE_DIR}/state")"
    if [ "\${state}" = "stopped" ]; then
      echo "● Daemon is not running"
      exit 1
    fi
    cat <<'EOF'
● Daemon is running
  PID:          999941
  Phase:        fatal
  Backend Auth: rejected
EOF
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { stateDir, baseEnv } = await createFixture(t, {
      lodyScript,
      tokenSecret: 'lody_bad_token',
    });

    const epEnv = {
      ...baseEnv,
      LODY_ENSURE_RUNNING_BIN: ensureRunningScript,
      LODY_LIFECYCLE_LOCK_POLL_SECONDS: '0.05',
      LODY_SUPERVISION_INTERVAL_SECONDS: '0.05',
      LODY_STOP_POLL_INTERVAL_SECONDS: '0',
    };

    const entrypoint = spawn(entrypointScript, [], {
      env: epEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => {
      if (entrypoint.exitCode === null) entrypoint.kill('SIGKILL');
    });

    let stderr = '';
    const backoffLogged = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out waiting for fatal backoff log; stderr=${stderr}`)),
        5000
      );
      entrypoint.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
        if (stderr.includes('lody daemon entered fatal state')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    await backoffLogged;
    entrypoint.kill('SIGTERM');
    const exitCode = await new Promise((resolve) => entrypoint.once('exit', resolve));
    assert.equal(exitCode, 0);
    assert.match(stderr, /lody daemon entered fatal state after \d+s; restarting in 2s/);

    const starts = (await readFile(path.join(stateDir, 'starts.log'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.equal(starts.length, 1);
  }
);

test(
  '--sync-only credential rotation persists 0600 restart-required so subsequent ensure-running still restarts and clears it',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "--version")
    echo "lody 1.9.4"
    ;;
  "daemon stop")
    if [ -f "\${TEST_STATE_DIR}/fail-stop" ]; then
      echo "simulated stop failure" >&2
      exit 1
    fi
    printf 'stop\\n' >> "\${TEST_STATE_DIR}/stops.log"
    printf 'stopped' > "\${TEST_STATE_DIR}/state"
    echo "Daemon stopped"
    ;;
  "daemon start"*)
    printf 'start\\n' >> "\${TEST_STATE_DIR}/starts.log"
    printf 'running' > "\${TEST_STATE_DIR}/state"
    echo "Daemon started (PID 999952)"
    ;;
  "daemon status")
    state="running"
    [ -f "\${TEST_STATE_DIR}/state" ] && state="$(cat "\${TEST_STATE_DIR}/state")"
    if [ "\${state}" = "stopped" ]; then
      echo "● Daemon is not running"
      exit 1
    fi
    cat <<'EOF'
● Daemon is running
  PID:          999951
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: authorized
  Backend Link: connected
EOF
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { dataDir, secretsDir, stateDir, baseEnv } = await createFixture(t, {
      lodyScript,
      tokenSecret: 'lody_initial_token_sync',
    });

    const markerPath = path.join(dataDir, 'restart-required');

    const firstSync = await runEnsureRunning(baseEnv, ['--sync-only']);
    assert.equal(firstSync.code, 0);
    await assert.rejects(stat(markerPath), { code: 'ENOENT' });

    await writeFile(path.join(secretsDir, 'LODY_CLI_TOKEN'), 'lody_rotated_via_sync_only', {
      encoding: 'utf8',
      mode: 0o600,
    });

    const rotatedSync = await runEnsureRunning(baseEnv, ['--sync-only']);
    assert.equal(rotatedSync.code, 0);
    const markerStat = await stat(markerPath);
    assert.equal(markerStat.mode & 0o777, 0o600);
    const markerContent = await readFile(markerPath, 'utf8');
    assert.ok(markerContent.trim().length > 0);
    assert.equal(markerContent.includes('lody_rotated_via_sync_only'), false);

    await writeFile(path.join(stateDir, 'fail-stop'), '1');
    const failedStop = await runEnsureRunning(baseEnv);
    assert.equal(failedStop.code, 1);
    assert.equal(failedStop.json.ok, false);
    assert.equal(await readFile(markerPath, 'utf8'), markerContent);

    await rm(path.join(stateDir, 'fail-stop'));
    const ensureAfterSync = await runEnsureRunning(baseEnv);
    assert.equal(ensureAfterSync.code, 0);
    assert.equal(ensureAfterSync.json.ok, true);
    assert.equal(ensureAfterSync.json.daemon, 'started');
    assert.equal(ensureAfterSync.stdout.includes('lody_rotated_via_sync_only'), false);
    assert.equal(ensureAfterSync.stderr.includes('lody_rotated_via_sync_only'), false);
    await assert.rejects(stat(markerPath), { code: 'ENOENT' });
    assert.equal((await readFile(path.join(stateDir, 'stops.log'), 'utf8')).trim(), 'stop');
    assert.equal((await readFile(path.join(stateDir, 'starts.log'), 'utf8')).trim(), 'start');

    const followUp = await runEnsureRunning(baseEnv);
    assert.equal(followUp.code, 0);
    assert.equal(followUp.json.daemon, 'running');
    assert.equal((await readFile(path.join(stateDir, 'starts.log'), 'utf8')).trim(), 'start');
  }
);

test(
  'lody-cloud-entrypoint restarts a healthy daemon once when --sync-only rotates credentials and clears restart-required',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "--version")
    echo "lody 1.9.5"
    ;;
  "daemon stop")
    printf 'stop\\n' >> "\${TEST_STATE_DIR}/stops.log"
    printf 'stopped' > "\${TEST_STATE_DIR}/state"
    echo "Daemon stopped"
    ;;
  "daemon start"*)
    printf 'start\\n' >> "\${TEST_STATE_DIR}/starts.log"
    printf 'restarted' > "\${TEST_STATE_DIR}/state"
    echo "Daemon started (PID 999962)"
    ;;
  "daemon status")
    state="initial"
    [ -f "\${TEST_STATE_DIR}/state" ] && state="$(cat "\${TEST_STATE_DIR}/state")"
    if [ "\${state}" = "stopped" ]; then
      echo "● Daemon is not running"
      exit 1
    fi
    if [ "\${state}" = "initial" ]; then
      printf '1' > "\${TEST_STATE_DIR}/initial-healthy"
    elif [ "\${state}" = "restarted" ]; then
      count_file="\${TEST_STATE_DIR}/post-restart-healthy-ticks"
      count=0
      [ -f "\${count_file}" ] && count="$(cat "\${count_file}")"
      count=$((count + 1))
      printf '%s' "\${count}" > "\${count_file}"
      if [ "\${count}" -ge 3 ]; then
        printf '1' > "\${TEST_STATE_DIR}/settled-healthy"
      fi
    fi
    cat <<'EOF'
● Daemon is running
  PID:          999961
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: authorized
  Backend Link: connected
EOF
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { dataDir, secretsDir, stateDir, baseEnv } = await createFixture(t, {
      lodyScript,
      tokenSecret: 'lody_ep_token_v1',
    });

    const epEnv = {
      ...baseEnv,
      LODY_ENSURE_RUNNING_BIN: ensureRunningScript,
      LODY_LIFECYCLE_LOCK_POLL_SECONDS: '0.05',
      LODY_SUPERVISION_INTERVAL_SECONDS: '0.05',
      LODY_STOP_POLL_INTERVAL_SECONDS: '0',
    };

    const entrypoint = spawn(entrypointScript, [], {
      env: epEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => {
      if (entrypoint.exitCode === null) entrypoint.kill('SIGKILL');
    });

    await waitForFile(path.join(stateDir, 'initial-healthy'));
    await assert.rejects(readFile(path.join(stateDir, 'starts.log'), 'utf8'), { code: 'ENOENT' });

    await writeFile(path.join(secretsDir, 'LODY_CLI_TOKEN'), 'lody_ep_token_v2', {
      encoding: 'utf8',
      mode: 0o600,
    });

    await waitForFile(path.join(stateDir, 'settled-healthy'));

    entrypoint.kill('SIGTERM');
    const exitCode = await new Promise((resolve) => entrypoint.once('exit', resolve));
    assert.equal(exitCode, 0);

    const starts = (await readFile(path.join(stateDir, 'starts.log'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.equal(starts.length, 1);

    const stops = (await readFile(path.join(stateDir, 'stops.log'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.equal(stops.length, 2);

    await assert.rejects(stat(path.join(dataDir, 'restart-required')), { code: 'ENOENT' });
    const creds = JSON.parse(await readFile(path.join(dataDir, 'credentials.json'), 'utf8'));
    assert.equal(creds.token, 'lody_ep_token_v2');
  }
);

test(
  'cold start waits through starting, offline, and degraded until running with connected backend',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "--version")
    echo "lody 1.4.0"
    ;;
  "daemon start"*)
    printf 'started\\n' >> "\${TEST_STATE_DIR}/starts.log"
    printf '1' > "\${TEST_STATE_DIR}/started"
    echo "Daemon started (PID 5151)"
    ;;
  "daemon status")
    if [ ! -f "\${TEST_STATE_DIR}/started" ]; then
      echo "● Daemon is not running"
      exit 1
    fi
    step_file="\${TEST_STATE_DIR}/step"
    step=0
    [ -f "\${step_file}" ] && step="$(cat "\${step_file}")"
    step=$((step + 1))
    printf '%s' "\${step}" > "\${step_file}"
    case "\${step}" in
      1)
        printf '● Daemon is running\\n  PID:          5151\\n  Phase:        starting\\n  Stage:        fleet-start\\n'
        ;;
      2)
        printf '● Daemon is running\\n  PID:          5151\\n  Phase:        offline\\n  Stage:        ready\\n  Connectivity: offline\\n'
        ;;
      3)
        printf '● Daemon is running\\n  PID:          5151\\n  Phase:        degraded\\n  Stage:        ready\\n  Connectivity: reconnecting\\n'
        ;;
      *)
        printf '\\033[32m● Daemon is running\\033[0m\\n  PID:          5151\\n  Phase:        \\033[32mrunning\\033[0m\\n  Stage:        ready\\n  Connectivity: \\033[32monline\\033[0m\\n  Backend Auth: \\033[32mauthorized\\033[0m\\n  Backend Link: \\033[32mconnected\\033[0m\\n  Workspaces:   1\\n    - Main [owner]\\n      ID: ws_1\\n      Backend: \\033[32mconnected\\033[0m\\n'
        ;;
    esac
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { stateDir, baseEnv } = await createFixture(t, {
      lodyScript,
      tokenSecret: 'lody_secret_should_not_leak',
    });

    const result = await runEnsureRunning({
      ...baseEnv,
      LODY_READY_MAX_ATTEMPTS: '6',
    });
    assert.equal(result.code, 0);
    assert.deepEqual(result.json, {
      ok: true,
      daemon: 'started',
      machineId: 'tonbo-test-machine',
      cliVersion: '1.4.0',
      upgraded: false,
    });
    assert.equal(result.stdout.includes('lody_secret_should_not_leak'), false);
    assert.equal(result.stderr.includes('lody_secret_should_not_leak'), false);
    assert.equal((await readFile(path.join(stateDir, 'starts.log'), 'utf8')).trim(), 'started');
    assert.equal(await readFile(path.join(stateDir, 'step'), 'utf8'), '4');

    const credsPath = path.join(baseEnv.LODY_DATA_DIR, 'credentials.json');
    const credsStat = await stat(credsPath);
    assert.equal(credsStat.mode & 0o777, 0o600);
    const creds = JSON.parse(await readFile(credsPath, 'utf8'));
    assert.equal(creds.token, 'lody_secret_should_not_leak');
    assert.equal(creds.machine.machineId, 'tonbo-test-machine');
  }
);

test(
  'readiness polling releases cloud-lifecycle.lock so concurrent callers and --sync-only do not block',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "--version")
    echo "lody 1.5.0"
    ;;
  "daemon status")
    tag="\${CALLER_TAG:-unknown}"
    count_file="\${TEST_STATE_DIR}/count-\${tag}"
    count=0
    [ -f "\${count_file}" ] && count="$(cat "\${count_file}")"
    count=$((count + 1))
    printf '%s' "\${count}" > "\${count_file}"
    printf '1' > "\${TEST_STATE_DIR}/polled-\${tag}-\${count}"
    if [ -f "\${TEST_STATE_DIR}/ready-gate" ]; then
      cat <<'EOF'
● Daemon is running
  PID:          6161
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: authorized
  Backend Link: connected
EOF
    else
      cat <<'EOF'
● Daemon is running
  PID:          6161
  Phase:        starting
  Stage:        fleet-start
EOF
    fi
    ;;
  "daemon start"*)
    echo "unexpected daemon start" >&2
    exit 1
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { dataDir, stateDir, baseEnv } = await createFixture(t, {
      lodyScript,
      tokenSecret: 'lody_concurrent_token',
    });

    const pollEnv = {
      ...baseEnv,
      LODY_READY_POLL_INTERVAL_SECONDS: '0.05',
      LODY_READY_MAX_ATTEMPTS: '',
      LODY_READY_TIMEOUT_SECONDS: '10',
    };

    const callerA = runEnsureRunning({ ...pollEnv, CALLER_TAG: 'a' });
    await waitForFile(path.join(stateDir, 'polled-a-2'));

    const lockPath = path.join(dataDir, 'cloud-lifecycle.lock');
    const syncResult = await runEnsureRunning({ ...pollEnv, LODY_SYNC_LOCK_WAIT_SECONDS: '2' }, [
      '--sync-only',
    ]);
    assert.equal(syncResult.code, 0);

    const callerB = runEnsureRunning({ ...pollEnv, CALLER_TAG: 'b' });
    await waitForFile(path.join(stateDir, 'polled-b-2'));

    await execFileAsync('bash', ['-c', 'exec 9>"$1"; flock -n 9', '_', lockPath], {
      env: pollEnv,
    });

    const holdLock = spawn(
      'bash',
      [
        '-c',
        'exec 9>"$1"; flock 9; touch "$2"; read -r _',
        '_',
        lockPath,
        path.join(stateDir, 'lock-held'),
      ],
      { env: pollEnv, stdio: ['pipe', 'ignore', 'ignore'] }
    );
    const holdLockExited = once(holdLock, 'exit');
    t.after(() => holdLock.kill('SIGKILL'));
    await waitForFile(path.join(stateDir, 'lock-held'));

    const syncUnderLifecycleLock = await runEnsureRunning(
      { ...pollEnv, LODY_SYNC_LOCK_WAIT_SECONDS: '2' },
      ['--sync-only']
    );
    assert.equal(syncUnderLifecycleLock.code, 0);

    holdLock.stdin.end();
    await holdLockExited;

    await writeFile(path.join(stateDir, 'ready-gate'), '1');
    const [resA, resB] = await Promise.all([callerA, callerB]);
    assert.equal(resA.code, 0);
    assert.equal(resB.code, 0);
    assert.equal(resA.json.ok, true);
    assert.equal(resA.json.daemon, 'running');
    assert.equal(resB.json.ok, true);
    assert.equal(resB.json.daemon, 'running');
  }
);

test(
  'entrypoint and concurrent ensure-running start daemon exactly once without lock thrashing',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "--version")
    echo "lody 1.6.0"
    ;;
  "daemon start"*)
    printf 'start\\n' >> "\${TEST_STATE_DIR}/starts.log"
    sleep 0.15
    printf '1' > "\${TEST_STATE_DIR}/running"
    echo "Daemon started (PID 7171)"
    ;;
  "daemon stop")
    rm -f "\${TEST_STATE_DIR}/running"
    printf 'stop\\n' >> "\${TEST_STATE_DIR}/stops.log"
    echo "Daemon stopped"
    ;;
  "daemon status")
    if [ ! -f "\${TEST_STATE_DIR}/running" ]; then
      echo "● Daemon is not running"
      exit 1
    fi
    cat <<'EOF'
● Daemon is running
  PID:          7171
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: authorized
  Backend Link: connected
EOF
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { stateDir, baseEnv } = await createFixture(t, {
      lodyScript,
      tokenSecret: 'lody_race_token',
    });

    const raceEnv = {
      ...baseEnv,
      LODY_ENSURE_RUNNING_BIN: ensureRunningScript,
      LODY_LIFECYCLE_LOCK_POLL_SECONDS: '0.05',
      LODY_SUPERVISION_INTERVAL_SECONDS: '0.1',
      LODY_READY_POLL_INTERVAL_SECONDS: '0.05',
      LODY_READY_MAX_ATTEMPTS: '',
      LODY_READY_TIMEOUT_SECONDS: '10',
    };

    const entrypoint = spawn(entrypointScript, [], {
      env: raceEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => {
      if (entrypoint.exitCode === null) entrypoint.kill('SIGKILL');
    });

    const [res1, res2] = await Promise.all([runEnsureRunning(raceEnv), runEnsureRunning(raceEnv)]);

    assert.equal(res1.code, 0);
    assert.equal(res2.code, 0);
    assert.equal(res1.json.ok, true);
    assert.equal(res2.json.ok, true);

    const starts = (await readFile(path.join(stateDir, 'starts.log'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.equal(starts.length, 1);

    entrypoint.kill('SIGTERM');
    const exitCode = await new Promise((resolve) => entrypoint.once('exit', resolve));
    assert.equal(exitCode, 0);
    assert.equal((await readFile(path.join(stateDir, 'stops.log'), 'utf8')).trim(), 'stop');
  }
);

test(
  'dying running daemon mid-poll falls through to restart once and succeeds',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "--version")
    echo "lody 1.7.0"
    ;;
  "daemon start"*)
    printf 'start\\n' >> "\${TEST_STATE_DIR}/starts.log"
    printf 'restarted' > "\${TEST_STATE_DIR}/mode"
    echo "Daemon started (PID 8181)"
    ;;
  "daemon status")
    mode="initial"
    [ -f "\${TEST_STATE_DIR}/mode" ] && mode="$(cat "\${TEST_STATE_DIR}/mode")"
    if [ "\${mode}" = "restarted" ]; then
      cat <<'EOF'
● Daemon is running
  PID:          8181
  Phase:        running
  Stage:        ready
  Connectivity: online
  Backend Auth: authorized
  Backend Link: connected
EOF
      exit 0
    fi
    calls_file="\${TEST_STATE_DIR}/initial-calls"
    calls=0
    [ -f "\${calls_file}" ] && calls="$(cat "\${calls_file}")"
    calls=$((calls + 1))
    printf '%s' "\${calls}" > "\${calls_file}"
    if [ "\${calls}" -eq 1 ]; then
      cat <<'EOF'
● Daemon is running
  PID:          8080
  Phase:        starting
EOF
      exit 0
    fi
    echo "● Daemon is not running"
    exit 1
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { stateDir, baseEnv } = await createFixture(t, { lodyScript });
    const result = await runEnsureRunning({ ...baseEnv, LODY_READY_MAX_ATTEMPTS: '4' });
    assert.equal(result.code, 0);
    assert.deepEqual(result.json, {
      ok: true,
      daemon: 'started',
      machineId: 'tonbo-test-machine',
      cliVersion: '1.7.0',
      upgraded: false,
    });
    assert.equal((await readFile(path.join(stateDir, 'starts.log'), 'utf8')).trim(), 'start');
  }
);

test(
  'target CLI version validation and matching version remain backward-compatible',
  { skip: skipReason },
  async (t) => {
    const { baseEnv } = await createFixture(t, {
      lodyScript: makeFixedPhaseLodyScript(`● Daemon is running
  PID:          9090
  Phase:        running`),
    });

    const invalid = await runEnsureRunning(baseEnv, ['--target-cli-version', 'not-a-semver']);
    assert.equal(invalid.code, 1);
    assert.equal(invalid.json.ok, false);
    assert.equal(invalid.json.error, 'invalid target CLI version');

    const matching = await runEnsureRunning(baseEnv, ['--target-cli-version', '1.2.3']);
    assert.equal(matching.code, 0);
    assert.deepEqual(matching.json, {
      ok: true,
      daemon: 'running',
      machineId: 'tonbo-test-machine',
      cliVersion: '1.2.3',
      upgraded: false,
    });
  }
);

test(
  'daemon crash during post-start poll exits early as stopped without burning remaining polls',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "--version")
    echo "lody 1.8.0"
    ;;
  "daemon start"*)
    printf '1' > "\${TEST_STATE_DIR}/started"
    echo "Daemon started (PID 9292)"
    ;;
  "daemon status")
    if [ ! -f "\${TEST_STATE_DIR}/started" ]; then
      echo "● Daemon is not running"
      exit 1
    fi
    calls_file="\${TEST_STATE_DIR}/post-start-calls"
    calls=0
    [ -f "\${calls_file}" ] && calls="$(cat "\${calls_file}")"
    calls=$((calls + 1))
    printf '%s' "\${calls}" > "\${calls_file}"
    if [ "\${calls}" -eq 1 ]; then
      cat <<'EOF'
● Daemon is running
  PID:          9292
  Phase:        starting
EOF
      exit 0
    fi
    echo "● Daemon is not running"
    exit 1
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { stateDir, baseEnv } = await createFixture(t, { lodyScript });
    const result = await runEnsureRunning({ ...baseEnv, LODY_READY_MAX_ATTEMPTS: '20' });
    assert.equal(result.code, 1);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.daemon, 'stopped');
    assert.equal(result.json.error, 'lody daemon failed to become ready');
    assert.equal(await readFile(path.join(stateDir, 'post-start-calls'), 'utf8'), '2');
  }
);

test('lody-cloud-prune-cli removes wrong-platform packages, unused prebuilds/bundles, effect/src, and sourcemaps while preserving runtime assets', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lody-prune-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const writeTreeFile = async (rel, content = 'x') => {
    const full = path.join(root, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, 'utf8');
  };

  await writeTreeFile(
    'node_modules/@esbuild/win32-x64/package.json',
    JSON.stringify({ name: '@esbuild/win32-x64', os: ['win32'], cpu: ['x64'] })
  );
  await writeTreeFile('node_modules/@esbuild/win32-x64/esbuild.exe', 'binary');
  await writeTreeFile(
    'node_modules/@esbuild/linux-arm64/package.json',
    JSON.stringify({ name: '@esbuild/linux-arm64', os: ['linux'], cpu: ['arm64'] })
  );
  await writeTreeFile('node_modules/@esbuild/linux-arm64/bin/esbuild', 'binary');
  await writeTreeFile(
    'node_modules/@napi-rs/keyring-linux-arm64-musl/package.json',
    JSON.stringify({
      name: '@napi-rs/keyring-linux-arm64-musl',
      os: ['linux'],
      cpu: ['arm64'],
      libc: ['musl'],
    })
  );
  await writeTreeFile(
    'node_modules/@napi-rs/keyring-linux-arm64-gnu/package.json',
    JSON.stringify({
      name: '@napi-rs/keyring-linux-arm64-gnu',
      os: ['linux'],
      cpu: ['arm64'],
      libc: ['glibc'],
    })
  );
  await writeTreeFile(
    'node_modules/better-sqlite3/package.json',
    JSON.stringify({ name: 'better-sqlite3' })
  );
  await writeTreeFile('node_modules/better-sqlite3/prebuilds/linux-arm64.node', 'keep');
  await writeTreeFile('node_modules/better-sqlite3/prebuilds/darwin-arm64.node', 'drop');
  await writeTreeFile('node_modules/better-sqlite3/prebuilds/win32-x64.node', 'drop');
  await writeTreeFile('node_modules/loro-crdt/package.json', JSON.stringify({ name: 'loro-crdt' }));
  await writeTreeFile('node_modules/loro-crdt/nodejs/index.js', 'keep');
  await writeTreeFile('node_modules/loro-crdt/web/index.js', 'drop');
  await writeTreeFile('node_modules/loro-crdt/bundler/index.js', 'drop');
  await writeTreeFile('node_modules/effect/package.json', JSON.stringify({ name: 'effect' }));
  await writeTreeFile('node_modules/effect/dist/index.js', 'keep');
  await writeTreeFile('node_modules/effect/dist/index.js.map', 'drop-map');
  await writeTreeFile('node_modules/effect/src/index.ts', 'drop-src');
  await writeTreeFile(
    'node_modules/@sorbetai/acp/node_modules/effect/package.json',
    JSON.stringify({ name: 'effect' })
  );
  await writeTreeFile('node_modules/@sorbetai/acp/node_modules/effect/dist/index.js', 'keep');
  await writeTreeFile('node_modules/@sorbetai/acp/node_modules/effect/src/index.ts', 'drop-src');
  await writeTreeFile(
    'node_modules/typescript/package.json',
    JSON.stringify({ name: 'typescript' })
  );
  await writeTreeFile('node_modules/typescript/lib/lib.esnext.d.ts', 'keep-dts');

  const { stdout, stderr } = await execFileAsync(pruneCliScript, [root], {
    env: {
      ...process.env,
      LODY_PRUNE_OS: 'linux',
      LODY_PRUNE_CPU: 'arm64',
      LODY_PRUNE_LIBC: 'glibc',
    },
  });
  assert.equal(stderr, '');
  assert.match(stdout, /2 wrong-platform pkgs/);

  const exists = async (rel) => {
    try {
      await stat(path.join(root, rel));
      return true;
    } catch {
      return false;
    }
  };

  assert.equal(await exists('node_modules/@esbuild/win32-x64'), false);
  assert.equal(await exists('node_modules/@napi-rs/keyring-linux-arm64-musl'), false);
  assert.equal(await exists('node_modules/@esbuild/linux-arm64/bin/esbuild'), true);
  assert.equal(await exists('node_modules/@napi-rs/keyring-linux-arm64-gnu/package.json'), true);
  assert.equal(await exists('node_modules/better-sqlite3/prebuilds/linux-arm64.node'), true);
  assert.equal(await exists('node_modules/better-sqlite3/prebuilds/darwin-arm64.node'), false);
  assert.equal(await exists('node_modules/better-sqlite3/prebuilds/win32-x64.node'), false);
  assert.equal(await exists('node_modules/loro-crdt/nodejs/index.js'), true);
  assert.equal(await exists('node_modules/loro-crdt/web'), false);
  assert.equal(await exists('node_modules/loro-crdt/bundler'), false);
  assert.equal(await exists('node_modules/effect/dist/index.js'), true);
  assert.equal(await exists('node_modules/effect/dist/index.js.map'), false);
  assert.equal(await exists('node_modules/effect/src'), false);
  assert.equal(await exists('node_modules/@sorbetai/acp/node_modules/effect/dist/index.js'), true);
  assert.equal(await exists('node_modules/@sorbetai/acp/node_modules/effect/src'), false);
  assert.equal(await exists('node_modules/typescript/lib/lib.esnext.d.ts'), true);
});

test(
  'target CLI version upgrade uses --prefix install and runs prune script when LODY_CLI_DIR is present',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
version_file="\${TEST_STATE_DIR}/version"
[ -f "\${version_file}" ] || printf '1.2.3' > "\${version_file}"
case "$*" in
  "--version")
    echo "lody $(cat "\${version_file}")"
    ;;
  "daemon status")
    if [ -f "\${TEST_STATE_DIR}/stopped" ]; then
      echo "● Daemon is not running"
      exit 1
    fi
    pid_file="\${TEST_STATE_DIR}/pid"
    [ -f "\${pid_file}" ] || printf '4001' > "\${pid_file}"
    printf '● Daemon is running\\n  PID:          %s\\n  Phase:        running\\n  Stage:        ready\\n  Connectivity: online\\n  Backend Auth: authorized\\n  Backend Link: connected\\n' "$(cat "\${pid_file}")"
    ;;
  "daemon stop")
    printf '1' > "\${TEST_STATE_DIR}/stopped"
    ;;
  "daemon start"*)
    rm -f "\${TEST_STATE_DIR}/stopped"
    printf '4002' > "\${TEST_STATE_DIR}/pid"
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { binDir, stateDir, baseEnv } = await createFixture(t, { lodyScript });
    const cliDir = path.join(stateDir, 'opt-lody-cli');
    await mkdir(path.join(cliDir, 'node_modules', 'lody'), { recursive: true });

    const npmMock = path.join(binDir, 'npm');
    await writeFile(
      npmMock,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" > "\${TEST_STATE_DIR}/npm-args.log"
printf '1.9.0' > "\${TEST_STATE_DIR}/version"
`,
      { encoding: 'utf8', mode: 0o755 }
    );
    await chmod(npmMock, 0o755);

    const pruneMock = path.join(binDir, 'prune-mock');
    await writeFile(
      pruneMock,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" > "\${TEST_STATE_DIR}/prune-args.log"
`,
      { encoding: 'utf8', mode: 0o755 }
    );
    await chmod(pruneMock, 0o755);

    const result = await runEnsureRunning(
      {
        ...baseEnv,
        LODY_CLI_DIR: cliDir,
        LODY_PRUNE_CLI_BIN: pruneMock,
      },
      ['--target-cli-version', '1.9.0']
    );
    assert.equal(result.code, 0);
    assert.deepEqual(result.json, {
      ok: true,
      daemon: 'started',
      machineId: 'tonbo-test-machine',
      cliVersion: '1.9.0',
      upgraded: true,
    });

    const npmArgs = (await readFile(path.join(stateDir, 'npm-args.log'), 'utf8')).trim();
    assert.match(
      npmArgs,
      new RegExp(
        `^install --prefix ${cliDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} .*--no-package-lock --omit=dev .*lody@1\\.9\\.0$`
      )
    );
    const pruneArgs = (await readFile(path.join(stateDir, 'prune-args.log'), 'utf8')).trim();
    assert.equal(pruneArgs, cliDir);
  }
);

test('lody-cloud-prune-cli handles musl better-sqlite3 prebuilds, negated os constraints, and symlinked dirs', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lody-prune-edge-'));
  const externalDir = await mkdtemp(path.join(tmpdir(), 'lody-prune-ext-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(externalDir, { recursive: true, force: true }));

  const writeTreeFile = async (base, rel, content = 'x') => {
    const full = path.join(base, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, 'utf8');
  };

  await writeTreeFile(
    root,
    'node_modules/better-sqlite3/package.json',
    JSON.stringify({ name: 'better-sqlite3' })
  );
  await writeTreeFile(root, 'node_modules/better-sqlite3/prebuilds/linux-arm64.node', 'drop');
  await writeTreeFile(root, 'node_modules/better-sqlite3/prebuilds/linuxmusl-arm64.node', 'keep');
  await writeTreeFile(
    root,
    'node_modules/not-linux-pkg/package.json',
    JSON.stringify({ name: 'not-linux-pkg', os: ['!linux'] })
  );
  await writeTreeFile(
    root,
    'node_modules/not-win32-pkg/package.json',
    JSON.stringify({ name: 'not-win32-pkg', os: ['!win32'] })
  );
  await writeTreeFile(
    externalDir,
    'package.json',
    JSON.stringify({ name: 'linked-win32', os: ['win32'] })
  );
  await writeTreeFile(externalDir, 'index.js.map', 'keep-external');
  await symlink(externalDir, path.join(root, 'node_modules/linked-win32'));

  const { stderr } = await execFileAsync(pruneCliScript, [root], {
    env: {
      ...process.env,
      LODY_PRUNE_OS: 'linux',
      LODY_PRUNE_CPU: 'arm64',
      LODY_PRUNE_LIBC: 'musl',
    },
  });
  assert.equal(stderr, '');

  const exists = async (fullPath) => {
    try {
      await stat(fullPath);
      return true;
    } catch {
      return false;
    }
  };

  assert.equal(
    await exists(path.join(root, 'node_modules/better-sqlite3/prebuilds/linuxmusl-arm64.node')),
    true
  );
  assert.equal(
    await exists(path.join(root, 'node_modules/better-sqlite3/prebuilds/linux-arm64.node')),
    false
  );
  assert.equal(await exists(path.join(root, 'node_modules/not-linux-pkg')), false);
  assert.equal(await exists(path.join(root, 'node_modules/not-win32-pkg')), true);
  assert.equal(await exists(path.join(externalDir, 'index.js.map')), true);
});

test(
  'target CLI upgrade uses sudo -n -H when LODY_CLI_DIR is read-only, removes stale lockfile, and tolerates prune failure',
  { skip: skipReason },
  async (t) => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      t.skip('requires non-root user to exercise non-writable LODY_CLI_DIR sudo branch');
      return;
    }

    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
version_file="\${TEST_STATE_DIR}/version"
[ -f "\${version_file}" ] || printf '1.2.3' > "\${version_file}"
case "$*" in
  "--version")
    echo "lody $(cat "\${version_file}")"
    ;;
  "daemon status")
    if [ -f "\${TEST_STATE_DIR}/stopped" ]; then
      echo "● Daemon is not running"
      exit 1
    fi
    pid_file="\${TEST_STATE_DIR}/pid"
    [ -f "\${pid_file}" ] || printf '5001' > "\${pid_file}"
    printf '● Daemon is running\\n  PID:          %s\\n  Phase:        running\\n  Stage:        ready\\n  Connectivity: online\\n  Backend Auth: authorized\\n  Backend Link: connected\\n' "$(cat "\${pid_file}")"
    ;;
  "daemon stop")
    printf '1' > "\${TEST_STATE_DIR}/stopped"
    ;;
  "daemon start"*)
    rm -f "\${TEST_STATE_DIR}/stopped"
    printf '5002' > "\${TEST_STATE_DIR}/pid"
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { binDir, stateDir, baseEnv } = await createFixture(t, { lodyScript });
    const cliDir = path.join(stateDir, 'ro-lody-cli');
    await mkdir(cliDir, { recursive: true });
    await writeFile(path.join(cliDir, 'package-lock.json'), '{}', 'utf8');
    await chmod(cliDir, 0o555);
    try {
      const sudoMock = path.join(binDir, 'sudo');
      await writeFile(
        sudoMock,
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "\${TEST_STATE_DIR}/sudo-calls.log"
if printf '%s' "$*" | grep -q 'npm install'; then
  printf '2.0.0' > "\${TEST_STATE_DIR}/version"
  exit 0
fi
if printf '%s' "$*" | grep -q 'prune-fail'; then
  exit 1
fi
exit 0
`,
        { encoding: 'utf8', mode: 0o755 }
      );
      await chmod(sudoMock, 0o755);

      const pruneFailMock = path.join(binDir, 'prune-fail');
      await writeFile(pruneFailMock, '#!/usr/bin/env bash\nexit 1\n', {
        encoding: 'utf8',
        mode: 0o755,
      });
      await chmod(pruneFailMock, 0o755);

      const result = await runEnsureRunning(
        {
          ...baseEnv,
          LODY_CLI_DIR: cliDir,
          LODY_PRUNE_CLI_BIN: pruneFailMock,
        },
        ['--target-cli-version', '2.0.0']
      );
      assert.equal(result.code, 0);
      assert.deepEqual(result.json, {
        ok: true,
        daemon: 'started',
        machineId: 'tonbo-test-machine',
        cliVersion: '2.0.0',
        upgraded: true,
      });

      const sudoCalls = (await readFile(path.join(stateDir, 'sudo-calls.log'), 'utf8'))
        .trim()
        .split('\n');
      assert.equal(
        sudoCalls.some((line) => line.startsWith(`-n rm -f ${cliDir}/package-lock.json`)),
        true
      );
      assert.equal(
        sudoCalls.some(
          (line) =>
            line.startsWith(`-n -H npm install --prefix ${cliDir} `) &&
            line.includes('--no-package-lock') &&
            line.endsWith('lody@2.0.0')
        ),
        true
      );
      assert.equal(
        sudoCalls.some((line) => line === `-n ${pruneFailMock} ${cliDir}`),
        true
      );
    } finally {
      await chmod(cliDir, 0o755).catch(() => {});
    }
  }
);

test(
  'target CLI upgrade falls back to npm install -g when LODY_CLI_DIR does not exist',
  { skip: skipReason },
  async (t) => {
    const lodyScript = `#!/usr/bin/env bash
set -euo pipefail
version_file="\${TEST_STATE_DIR}/version"
[ -f "\${version_file}" ] || printf '1.2.3' > "\${version_file}"
case "$*" in
  "--version")
    echo "lody $(cat "\${version_file}")"
    ;;
  "daemon status")
    if [ -f "\${TEST_STATE_DIR}/stopped" ]; then
      echo "● Daemon is not running"
      exit 1
    fi
    pid_file="\${TEST_STATE_DIR}/pid"
    [ -f "\${pid_file}" ] || printf '6001' > "\${pid_file}"
    printf '● Daemon is running\\n  PID:          %s\\n  Phase:        running\\n  Stage:        ready\\n  Connectivity: online\\n  Backend Auth: authorized\\n  Backend Link: connected\\n' "$(cat "\${pid_file}")"
    ;;
  "daemon stop")
    printf '1' > "\${TEST_STATE_DIR}/stopped"
    ;;
  "daemon start"*)
    rm -f "\${TEST_STATE_DIR}/stopped"
    printf '6002' > "\${TEST_STATE_DIR}/pid"
    ;;
  *)
    exit 1
    ;;
esac
`;

    const { binDir, stateDir, baseEnv } = await createFixture(t, { lodyScript });
    const writablePrefix = path.join(stateDir, 'npm-global');
    await mkdir(path.join(writablePrefix, 'lib', 'node_modules'), { recursive: true });

    const npmMock = path.join(binDir, 'npm');
    await writeFile(
      npmMock,
      `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = "prefix" ]; then
  printf '%s\\n' "${writablePrefix}"
  exit 0
fi
printf '%s\\n' "$*" > "\${TEST_STATE_DIR}/npm-global-args.log"
printf '2.1.0' > "\${TEST_STATE_DIR}/version"
`,
      { encoding: 'utf8', mode: 0o755 }
    );
    await chmod(npmMock, 0o755);

    const result = await runEnsureRunning(
      {
        ...baseEnv,
        LODY_CLI_DIR: path.join(stateDir, 'missing-cli-dir'),
      },
      ['--target-cli-version', '2.1.0']
    );
    assert.equal(result.code, 0);
    assert.deepEqual(result.json, {
      ok: true,
      daemon: 'started',
      machineId: 'tonbo-test-machine',
      cliVersion: '2.1.0',
      upgraded: true,
    });

    const npmArgs = (await readFile(path.join(stateDir, 'npm-global-args.log'), 'utf8')).trim();
    assert.equal(npmArgs, 'install -g --no-audit --no-fund lody@2.1.0');
  }
);
