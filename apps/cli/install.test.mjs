import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import http from 'node:http';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const installer = fileURLToPath(new URL('./install.sh', import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-shell-install-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  for (const name of [
    'awk',
    'cat',
    'chmod',
    'cp',
    'gzip',
    'mkdir',
    'mktemp',
    'mv',
    'rm',
    'tr',
    'wc',
    'sha256sum',
    'shasum',
    'openssl',
  ]) {
    const found = spawnSync('/bin/sh', ['-c', 'command -v ' + name], { encoding: 'utf8' });
    if (found.status === 0) fs.symlinkSync(found.stdout.trim(), path.join(bin, name));
  }
  fs.writeFileSync(
    path.join(bin, 'uname'),
    '#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; esac\n',
    { mode: 0o700 }
  );
  fs.writeFileSync(
    path.join(bin, 'curl'),
    `#!/bin/sh
while [ "$#" -gt 0 ]; do
case "$1" in -o) out=$2; shift 2;; http*) url=$1; shift;; *) shift;; esac
done
printf '%s\\n' "$url" >> "$LODY_INSTALL_FIXTURE/requests"
case "$url" in */api/install/daemon/*) cp "$LODY_INSTALL_FIXTURE/meta" "$out";; */daemon.gz) cp "$LODY_INSTALL_FIXTURE/daemon.gz" "$out";; */lody.gz) cp "$LODY_INSTALL_FIXTURE/lody.gz" "$out";; */node.gz) cp "$LODY_INSTALL_FIXTURE/node.gz" "$out";; *) exit 22;; esac
`,
    { mode: 0o700 }
  );
  const capsule = Buffer.from(`#!/bin/sh
if [ "$1" = __sea-install-node ]; then test -f "$2" || exit 1; else printf '%s\\0' "$@" > "$LODY_INSTALL_FIXTURE/invocation"; fi
`);
  const compressed = gzipSync(capsule);
  fs.writeFileSync(path.join(root, 'daemon.gz'), compressed);
  fs.writeFileSync(path.join(root, 'node.gz'), 'synthetic node archive');
  const lines = [
    'LODY-DAEMON-INSTALL-1',
    'lody-cloud',
    'lody-cloud-daemon',
    '1.2.3',
    'stable',
    'linux-x64',
    'daemon.gz',
    sha(compressed),
    String(compressed.length),
    sha(capsule),
    String(capsule.length),
  ];
  const save = () => fs.writeFileSync(path.join(root, 'meta'), lines.join('\n') + '\n');
  save();
  const run = (args = [], source = installer, extraEnv = {}) =>
    spawnSync('/bin/sh', [source, ...args], {
      env: {
        PATH: bin,
        HOME: path.join(root, 'home'),
        LODY_INSTALL_BASE_URL: 'http://127.0.0.1:12345',
        LODY_INSTALL_FIXTURE: root,
        ...extraEnv,
      },
      encoding: 'utf8',
    });
  return { root, bin, lines, save, run };
}
test(
  'standalone shell installs without Node/npm/jq and keeps pairing tokens out of download URLs and shell evaluation',
  { skip: process.platform === 'win32' },
  () => {
    const f = fixture();
    try {
      const auth = "lody_pair_synthetic'$(touch never-evaluate)";
      const result = f.run(['--auth', auth]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(
        fs.readFileSync(path.join(f.root, 'invocation')).toString().split('\0').slice(0, -1),
        ['daemon', 'install', '--start', '--autostart', '--auth', auth]
      );
      assert.equal(fs.readFileSync(path.join(f.root, 'requests'), 'utf8').includes(auth), false);
      const offline = f.run(['--no-start']);
      assert.equal(offline.status, 0, offline.stderr);
      assert.deepEqual(
        fs.readFileSync(path.join(f.root, 'invocation')).toString().split('\0').slice(0, -1),
        ['daemon', 'install']
      );
      const noModifyPath = f.run(['--no-start', '--no-modify-path']);
      assert.equal(noModifyPath.status, 0, noModifyPath.stderr);
      assert.deepEqual(
        fs.readFileSync(path.join(f.root, 'invocation')).toString().split('\0').slice(0, -1),
        ['daemon', 'install', '--no-modify-path']
      );
      const replacing = f.run(['--replace']);
      assert.equal(replacing.status, 0, replacing.stderr);
      assert.deepEqual(
        fs.readFileSync(path.join(f.root, 'invocation')).toString().split('\0').slice(0, -1),
        ['daemon', 'install', '--start', '--autostart', '--replace']
      );
      fs.rmSync(path.join(f.root, 'requests'));
      const dropped = f.run(['--auth', 'synthetic', '--no-start']);
      assert.notEqual(dropped.status, 0);
      assert.match(dropped.stderr, /--no-start/);
      assert.equal(fs.existsSync(path.join(f.root, 'requests')), false);
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
);
test(
  'an Intel Mac is refused before any download but can uninstall, while a Rosetta shell installs arm64',
  { skip: process.platform === 'win32' },
  () => {
    const f = fixture();
    try {
      fs.writeFileSync(
        path.join(f.bin, 'uname'),
        '#!/bin/sh\ncase "$1" in -s) echo Darwin;; -m) echo x86_64;; esac\n'
      );
      const translated = (value) =>
        fs.writeFileSync(path.join(f.bin, 'sysctl'), `#!/bin/sh\necho ${value}\n`, {
          mode: 0o700,
        });
      const requests = path.join(f.root, 'requests');
      translated(0);
      const intel = f.run(['--no-start']);
      assert.equal(intel.status, 1);
      assert.match(intel.stderr, /no longer supports Intel Macs/);
      assert.equal(fs.existsSync(requests), false);
      assert.equal(fs.existsSync(path.join(f.root, 'invocation')), false);

      f.lines[5] = 'darwin-x64';
      f.save();
      const uninstall = f.run(['--uninstall']);
      assert.equal(uninstall.status, 0, uninstall.stderr);
      assert.match(fs.readFileSync(requests, 'utf8'), /darwin-x64/);
      fs.rmSync(requests);

      translated(1);
      f.lines[5] = 'darwin-arm64';
      f.save();
      const rosetta = f.run(['--no-start']);
      assert.equal(rosetta.status, 0, rosetta.stderr);
      const requested = fs.readFileSync(requests, 'utf8');
      assert.match(requested, /darwin-arm64/);
      assert.equal(requested.includes('darwin-x64'), false);
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
);
test(
  'an encrypted pairing command installs without sign-in and reaches only the installed pairing step',
  { skip: process.platform === 'win32' },
  () => {
    const f = fixture();
    const invocation = () =>
      fs.readFileSync(path.join(f.root, 'invocation')).toString().split('\0').slice(0, -1);
    try {
      const offer = 'eyJ2ZXJzaW9uIjoyfQ_synthetic-offer';
      const paired = f.run(['--e2ee-offer', offer, '--replace']);
      assert.equal(paired.status, 0, paired.stderr);
      assert.deepEqual(invocation(), ['daemon', 'install', '--e2ee-offer', offer, '--replace']);
      assert.equal(fs.readFileSync(path.join(f.root, 'requests'), 'utf8').includes(offer), false);
      fs.rmSync(path.join(f.root, 'requests'));
      fs.rmSync(path.join(f.root, 'invocation'));
      for (const [args, message] of [
        [['--e2ee-offer', offer, '--auth', 'synthetic'], /--auth/],
        [['--e2ee-offer', offer, '--no-start'], /--no-start/],
        [['--e2ee-offer', offer, '--uninstall'], /--uninstall/],
        [['--e2ee-offer', "offer'$(touch never-evaluate)"], /Invalid encrypted pairing command/],
        [['--e2ee-offer', 'a'.repeat(32769)], /Invalid encrypted pairing command/],
        [['--e2ee-offer', ''], /Missing encrypted pairing command/],
      ]) {
        const refused = f.run(args);
        assert.notEqual(refused.status, 0);
        assert.match(refused.stderr, message);
      }
      assert.equal(fs.existsSync(path.join(f.root, 'requests')), false);
      assert.equal(fs.existsSync(path.join(f.root, 'invocation')), false);
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
);
test(
  'archive/raw checksum failures and foreign metadata never execute an installer or replace existing installation',
  { skip: process.platform === 'win32' },
  () => {
    for (const failure of ['archive', 'raw', 'platform', 'distribution', 'extra']) {
      const f = fixture();
      try {
        if (failure === 'archive') f.lines[7] = '0'.repeat(64);
        if (failure === 'raw') f.lines[9] = '0'.repeat(64);
        if (failure === 'platform') f.lines[5] = 'darwin-arm64';
        if (failure === 'distribution') f.lines[2] = 'lody-oss-daemon';
        if (failure === 'extra') f.lines.push('unexpected');
        f.save();
        fs.writeFileSync(path.join(f.root, 'existing-service'), 'retained');
        assert.notEqual(f.run(['--auth', 'synthetic']).status, 0, failure);
        assert.equal(fs.existsSync(path.join(f.root, 'invocation')), false);
        assert.equal(fs.readFileSync(path.join(f.root, 'existing-service'), 'utf8'), 'retained');
      } finally {
        fs.rmSync(f.root, { recursive: true, force: true });
      }
    }
  }
);
test(
  'a truncated curl script never begins installation',
  { skip: process.platform === 'win32' },
  () => {
    const f = fixture();
    try {
      const partial = path.join(f.root, 'partial.sh');
      const source = fs.readFileSync(installer, 'utf8');
      fs.writeFileSync(partial, source.slice(0, source.lastIndexOf('main "$@"')));
      assert.equal(f.run([], partial).status, 0);
      assert.equal(fs.existsSync(path.join(f.root, 'requests')), false);
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
);
test(
  '--uninstall runs the installed program offline, or the verified current release when it is missing',
  { skip: process.platform === 'win32' },
  () => {
    const f = fixture();
    try {
      const invocation = () =>
        fs.readFileSync(path.join(f.root, 'invocation')).toString().split('\0').slice(0, -1);
      const service = path.join(f.root, 'home', '.lody', 'daemon-managed', 'service');
      fs.mkdirSync(path.dirname(service), { recursive: true });
      fs.writeFileSync(
        service,
        `#!/bin/sh\nprintf '%s\\0' installed "$@" > "$LODY_INSTALL_FIXTURE/invocation"\n`,
        { mode: 0o700 }
      );
      const local = f.run(['--uninstall', '--purge', '--keep-account']);
      assert.equal(local.status, 0, local.stderr);
      assert.deepEqual(invocation(), ['installed', 'uninstall', '--purge', '--keep-account']);
      assert.equal(fs.existsSync(path.join(f.root, 'requests')), false);

      fs.rmSync(service);
      const fallback = f.run(['--uninstall', '--yes']);
      assert.equal(fallback.status, 0, fallback.stderr);
      assert.deepEqual(invocation(), ['uninstall', '--yes']);
      assert.match(fallback.stdout, /installed Lody program was not found/);

      for (const args of [['--purge'], ['--uninstall', '--auth', 'synthetic']]) {
        fs.rmSync(path.join(f.root, 'invocation'), { force: true });
        const refused = f.run(args);
        assert.notEqual(refused.status, 0, args.join(' '));
        assert.equal(fs.existsSync(path.join(f.root, 'invocation')), false);
      }
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
);
test(
  'missing Linux shared libraries at runtime preserve exit status and print a copy-pasteable install command for root, sudo, and no-sudo environments',
  { skip: process.platform === 'win32' },
  () => {
    const missingLibatomic =
      'error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory';
    const cases = [
      {
        name: 'root with apt-get omits sudo',
        uid: '0',
        tools: ['apt-get'],
        err: missingLibatomic,
        expected: '  apt-get update && apt-get install -y libatomic1',
        forbidden: 'sudo',
      },
      {
        name: 'non-root with sudo and apt-get uses sudo',
        uid: '1000',
        tools: ['apt-get', 'sudo'],
        err: missingLibatomic,
        expected: '  sudo apt-get update && sudo apt-get install -y libatomic1',
      },
      {
        name: 'non-root without sudo uses su -c and suggests npm fallback',
        uid: '1000',
        tools: ['apt-get', 'su'],
        err: missingLibatomic,
        expected: "  su -c 'apt-get update && apt-get install -y libatomic1'",
        alsoExpected: '  npm install -g lody',
        forbidden: 'sudo ',
      },
      {
        name: 'non-root without sudo or su prints raw dnf command and npm fallback',
        uid: '1000',
        tools: ['dnf'],
        err: missingLibatomic,
        expected: '  dnf install -y libatomic',
        alsoExpected: '  npm install -g lody',
        forbidden: 'sudo ',
      },
      {
        name: 'old glibc version mismatch suggests OS upgrade or npm',
        uid: '1000',
        tools: ['apt-get', 'sudo'],
        err: "/lib/aarch64-linux-gnu/libc.so.6: version `GLIBC_2.28' not found (required by daemon)",
        expected:
          'Your Linux system libraries are older than Lody requires (glibc 2.28+ and GLIBCXX_3.4.25+).',
        alsoExpected: '  npm install -g lody',
      },
    ];
    for (const c of cases) {
      const f = fixture();
      try {
        const brokenCapsule = Buffer.from(`#!/bin/sh\ncat <<'EOF' >&2\n${c.err}\nEOF\nexit 127\n`);
        const compressed = gzipSync(brokenCapsule);
        fs.writeFileSync(path.join(f.root, 'daemon.gz'), compressed);
        f.lines[7] = sha(compressed);
        f.lines[8] = String(compressed.length);
        f.lines[9] = sha(brokenCapsule);
        f.lines[10] = String(brokenCapsule.length);
        f.save();
        fs.writeFileSync(path.join(f.bin, 'id'), `#!/bin/sh\necho ${c.uid}\n`, { mode: 0o700 });
        for (const tool of c.tools) {
          fs.writeFileSync(path.join(f.bin, tool), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
        }
        const result = f.run(['--no-start']);
        assert.equal(result.status, 127, c.name);
        assert.equal(result.stderr.includes(c.err), true, `${c.name}:\n${result.stderr}`);
        assert.equal(result.stderr.includes(c.expected), true, `${c.name}:\n${result.stderr}`);
        if (c.alsoExpected) {
          assert.equal(
            result.stderr.includes(c.alsoExpected),
            true,
            `${c.name}:\n${result.stderr}`
          );
        }
        if (c.forbidden) {
          assert.equal(result.stderr.includes(c.forbidden), false, `${c.name}:\n${result.stderr}`);
        }
      } finally {
        fs.rmSync(f.root, { recursive: true, force: true });
      }
    }
  }
);
test(
  'musl Linux fails before download while a stale ldconfig cache never blocks a runnable daemon',
  { skip: process.platform === 'win32' },
  () => {
    const musl = fixture();
    try {
      fs.writeFileSync(
        path.join(musl.bin, 'ldd'),
        '#!/bin/sh\necho "musl libc (aarch64)" >&2\nexit 1\n',
        { mode: 0o700 }
      );
      const res = musl.run(['--no-start']);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /musl detected/);
      assert.match(res.stderr, /npm install -g lody/);
      assert.equal(fs.existsSync(path.join(musl.root, 'requests')), false);
    } finally {
      fs.rmSync(musl.root, { recursive: true, force: true });
    }

    // Stale ldconfig cache omitting libatomic.so.1 must not block when the daemon itself can start.
    const staleCache = fixture();
    try {
      fs.writeFileSync(
        path.join(staleCache.bin, 'ldconfig'),
        "#!/bin/sh\nprintf '\\tlibstdc++.so.6 (libc6,AArch64) => /lib/aarch64-linux-gnu/libstdc++.so.6\\n'\n",
        { mode: 0o700 }
      );
      const res = staleCache.run(['--no-start']);
      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(
        fs
          .readFileSync(path.join(staleCache.root, 'invocation'))
          .toString()
          .split('\0')
          .slice(0, -1),
        ['daemon', 'install']
      );
    } finally {
      fs.rmSync(staleCache.root, { recursive: true, force: true });
    }
  }
);

const rustVersion = '1.2.3-nightly.4';
// A stand-in single-file `lody`: `--version` proves it runs, any other call is recorded.
const fakeLody = (versionStatus = 0) =>
  Buffer.from(
    `#!/bin/sh\nif [ "$1" = --version ]; then echo "lody 0.0.0"; exit ${versionStatus}; fi\nprintf '%s\\0' "$@" > "$LODY_INSTALL_FIXTURE/invocation"\n`
  );
function rustFixture(binary = fakeLody()) {
  const f = fixture();
  const compressed = gzipSync(binary);
  fs.writeFileSync(path.join(f.root, 'lody.gz'), compressed);
  f.lines.splice(
    0,
    f.lines.length,
    'LODY-DAEMON-INSTALL-1',
    'lody-cloud',
    'lody-rs-daemon',
    rustVersion,
    'nightly',
    'linux-x64',
    'lody.gz',
    sha(compressed),
    String(compressed.length),
    sha(binary),
    String(binary.length)
  );
  f.save();
  const installed = path.join(f.root, 'home', '.lody', 'rust', 'bin', 'lody');
  const run = (args = [], extraEnv = {}) =>
    f.run(['--channel', 'nightly', '--runtime', 'rust', ...args], installer, extraEnv);
  const invocation = () =>
    fs.readFileSync(path.join(f.root, 'invocation')).toString().split('\0').slice(0, -1);
  return { ...f, binary, installed, run, rawRun: f.run, invocation };
}
test(
  '--runtime rust installs the verified single-file daemon atomically under the data directory and starts it as asked',
  { skip: process.platform === 'win32' },
  () => {
    const f = rustFixture();
    try {
      const service = path.join(f.root, 'home', '.lody', 'daemon-managed', 'service');
      fs.mkdirSync(path.dirname(service), { recursive: true });
      fs.writeFileSync(service, 'node daemon service');
      const offer = 'eyJ2ZXJzaW9uIjoyfQ_synthetic-offer';
      const auth = "lody_pair_synthetic'$(touch never-evaluate)";
      for (const [args, expected] of [
        [
          ['--auth', auth],
          ['daemon', 'start', '--auth', auth],
        ],
        [[], ['daemon', 'start']],
        [
          ['--e2ee-offer', offer],
          ['pair', '--offer', offer, '--start'],
        ],
      ]) {
        fs.rmSync(path.join(f.root, 'requests'), { force: true });
        fs.rmSync(path.join(f.root, 'invocation'), { force: true });
        fs.rmSync(path.join(f.root, 'home', '.lody', 'rust'), { recursive: true, force: true });
        const result = f.run(args);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(f.invocation(), expected);
        assert.deepEqual(fs.readFileSync(f.installed), f.binary);
        assert.notEqual(fs.statSync(f.installed).mode & 0o111, 0);
        assert.deepEqual(fs.readdirSync(path.dirname(f.installed)), ['lody']);
        assert.deepEqual(fs.readdirSync(path.join(f.root, 'home', '.lody', 'rust')), ['bin']);
        assert.match(result.stdout, new RegExp(`${f.installed} daemon start`));
        const requests = fs.readFileSync(path.join(f.root, 'requests'), 'utf8').split('\n');
        assert.deepEqual(requests.filter(Boolean), [
          'http://127.0.0.1:12345/api/install/daemon/nightly/linux-x64?runtime=rust',
          `http://127.0.0.1:12345/api/runtimes/lody-rs-daemon/${rustVersion}/linux-x64/lody.gz`,
        ]);
        assert.equal(requests.join('\n').includes(offer + auth), false);
      }
      // Nothing outside the rust directory changed: no Node service files, shim or PATH edit.
      assert.equal(fs.readFileSync(service, 'utf8'), 'node daemon service');
      assert.deepEqual(fs.readdirSync(path.join(f.root, 'home')), ['.lody']);
      assert.deepEqual(fs.readdirSync(path.join(f.root, 'home', '.lody')).sort(), [
        'daemon-managed',
        'rust',
      ]);

      fs.rmSync(path.join(f.root, 'invocation'), { force: true });
      const dataDir = path.join(f.root, 'custom data');
      const noStart = f.run(['--no-start'], { LODY_DATA_DIR: dataDir });
      assert.equal(noStart.status, 0, noStart.stderr);
      assert.equal(fs.existsSync(path.join(f.root, 'invocation')), false);
      assert.deepEqual(fs.readFileSync(path.join(dataDir, 'rust', 'bin', 'lody')), f.binary);
      assert.match(noStart.stdout, /Start it with:/);
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
);
test(
  '--runtime rust refuses corrupt or foreign metadata and downloads, keeping an installed daemon untouched',
  { skip: process.platform === 'win32' },
  () => {
    for (const [failure, message] of [
      ['archive', /Downloaded archive failed SHA-256\/size verification/],
      ['content', /Executable failed SHA-256\/size verification/],
      ['file', /Release identity mismatch/],
      ['distribution', /Release distribution mismatch/],
      ['channel', /Release identity mismatch/],
      ['platform', /Release identity mismatch/],
      ['extra', /Unexpected release metadata/],
      ['cannot-run', /cannot run on this machine/],
    ]) {
      const f = rustFixture();
      try {
        if (failure === 'archive') f.lines[7] = '0'.repeat(64);
        if (failure === 'content') f.lines[9] = '0'.repeat(64);
        if (failure === 'file') f.lines[6] = 'daemon.gz';
        if (failure === 'distribution') f.lines[2] = 'lody-cloud-daemon';
        if (failure === 'channel') f.lines[4] = 'next';
        if (failure === 'platform') f.lines[5] = 'darwin-arm64';
        if (failure === 'extra') f.lines.push('unexpected');
        if (failure === 'cannot-run') {
          const broken = fakeLody(127);
          const compressed = gzipSync(broken);
          fs.writeFileSync(path.join(f.root, 'lody.gz'), compressed);
          f.lines.splice(
            7,
            4,
            sha(compressed),
            String(compressed.length),
            sha(broken),
            String(broken.length)
          );
        }
        f.save();
        fs.mkdirSync(path.dirname(f.installed), { recursive: true });
        fs.writeFileSync(f.installed, 'previous install');
        const result = f.run(['--auth', 'synthetic']);
        assert.notEqual(result.status, 0, failure);
        assert.match(result.stderr, message, failure);
        assert.equal(fs.existsSync(path.join(f.root, 'invocation')), false, failure);
        assert.equal(fs.readFileSync(f.installed, 'utf8'), 'previous install', failure);
        assert.deepEqual(
          fs.readdirSync(path.join(f.root, 'home', '.lody', 'rust')),
          ['bin'],
          `${failure} left staging files behind`
        );
      } finally {
        fs.rmSync(f.root, { recursive: true, force: true });
      }
    }
  }
);
// A previous nightly: `daemon stop` records whether it ran before the new binary replaced it and
// before the new one started, then exits with LODY_TEST_STOP_STATUS (default 0).
const oldLody = Buffer.from(
  [
    '#!/bin/sh',
    '# OLD-DAEMON',
    '[ "$1" = daemon ] && [ "$2" = stop ] || exit 64',
    'case "$(cat "$0")" in *OLD-DAEMON*) own=old ;; *) own=new ;; esac',
    'if [ "$own" = old ] && [ ! -e "$LODY_INSTALL_FIXTURE/invocation" ]; then',
    '  echo stopped-before-swap > "$LODY_INSTALL_FIXTURE/old-stop"',
    'else',
    '  echo stopped-too-late > "$LODY_INSTALL_FIXTURE/old-stop"',
    'fi',
    'status=${LODY_TEST_STOP_STATUS:-0}',
    '[ "$status" -eq 0 ] || { echo "control socket unreachable" >&2; exit "$status"; }',
    '',
  ].join('\n')
);
test(
  'rerunning --runtime rust stops the previous daemon before the new binary replaces it',
  { skip: process.platform === 'win32' },
  () => {
    const offer = 'eyJ2ZXJzaW9uIjoyfQ_synthetic-offer';
    for (const [args, expected] of [
      [
        ['--auth', 'synthetic'],
        ['daemon', 'start', '--auth', 'synthetic'],
      ],
      [[], ['daemon', 'start']],
      [
        ['--e2ee-offer', offer],
        ['pair', '--offer', offer, '--start'],
      ],
    ]) {
      const f = rustFixture();
      try {
        fs.mkdirSync(path.dirname(f.installed), { recursive: true });
        fs.writeFileSync(f.installed, oldLody, { mode: 0o755 });
        const result = f.run(args);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
          fs.readFileSync(path.join(f.root, 'old-stop'), 'utf8').trim(),
          'stopped-before-swap',
          args.join(' ')
        );
        assert.deepEqual(f.invocation(), expected);
        assert.deepEqual(fs.readFileSync(f.installed), f.binary);
        assert.match(result.stdout, /Stopping the installed Lody Rust daemon/);
      } finally {
        fs.rmSync(f.root, { recursive: true, force: true });
      }
    }
  }
);
test(
  'a rerun that cannot stop the previous daemon fails clearly and keeps it; --no-start leaves it alone',
  { skip: process.platform === 'win32' },
  () => {
    const f = rustFixture();
    try {
      fs.mkdirSync(path.dirname(f.installed), { recursive: true });
      fs.writeFileSync(f.installed, oldLody, { mode: 0o755 });
      const refused = f.run(['--auth', 'synthetic'], { LODY_TEST_STOP_STATUS: '3' });
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /control socket unreachable/);
      assert.match(refused.stderr, /Could not stop the Lody Rust daemon installed at .*exit 3/);
      assert.deepEqual(fs.readFileSync(f.installed), oldLody, 'the running daemon file is kept');
      assert.equal(fs.existsSync(path.join(f.root, 'invocation')), false);
      assert.deepEqual(fs.readdirSync(path.join(f.root, 'home', '.lody', 'rust')), ['bin']);

      fs.rmSync(path.join(f.root, 'old-stop'), { force: true });
      const installOnly = f.run(['--no-start'], { LODY_TEST_STOP_STATUS: '3' });
      assert.equal(installOnly.status, 0, installOnly.stderr);
      assert.equal(fs.existsSync(path.join(f.root, 'old-stop')), false, 'nothing is stopped');
      assert.deepEqual(fs.readFileSync(f.installed), f.binary);
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
);
test(
  '--runtime rust rejects Node-only flags and unpublished channels before any request',
  { skip: process.platform === 'win32' },
  () => {
    const f = rustFixture();
    try {
      for (const [args, message] of [
        [['--uninstall'], /--uninstall does not apply/],
        [['--replace'], /--replace does not apply/],
        [['--no-modify-path'], /--no-modify-path does not apply/],
      ]) {
        const refused = f.run(args);
        assert.notEqual(refused.status, 0, args.join(' '));
        assert.match(refused.stderr, message);
      }
      for (const [args, message] of [
        [['--runtime', 'rust'], /nightly channel only/],
        [['--channel', 'stable', '--runtime', 'rust'], /nightly channel only/],
        [['--channel', 'nightly', '--runtime', 'wasm'], /Unsupported runtime/],
        [['--runtime'], /Missing runtime/],
      ]) {
        const refused = f.rawRun(args);
        assert.notEqual(refused.status, 0, args.join(' '));
        assert.match(refused.stderr, message);
      }
      assert.equal(fs.existsSync(path.join(f.root, 'requests')), false);
      assert.equal(fs.existsSync(path.join(f.root, 'home')), false);
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
);
test(
  '--runtime node is the unchanged default and never reads the Rust distribution',
  { skip: process.platform === 'win32' },
  () => {
    const f = fixture();
    try {
      const result = f.run(['--runtime', 'node', '--no-start']);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(
        fs.readFileSync(path.join(f.root, 'invocation')).toString().split('\0').slice(0, -1),
        ['daemon', 'install']
      );
      const requests = fs.readFileSync(path.join(f.root, 'requests'), 'utf8');
      assert.equal(requests.includes('runtime=rust') || requests.includes('lody.gz'), false);
      assert.equal(fs.existsSync(path.join(f.root, 'home', '.lody', 'rust')), false);
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
);

const realCurl = spawnSync('/bin/sh', ['-c', 'command -v curl'], {
  encoding: 'utf8',
}).stdout.trim();
test(
  '--runtime rust downloads from a loopback origin with the real curl and refuses a tampered archive',
  { skip: process.platform === 'win32' || !realCurl },
  async () => {
    const f = rustFixture();
    const requests = [];
    let served = fs.readFileSync(path.join(f.root, 'lody.gz'));
    const server = http.createServer((request, response) => {
      requests.push(request.url);
      const url = new URL(request.url, 'http://127.0.0.1');
      if (
        url.pathname === '/api/install/daemon/nightly/linux-x64' &&
        url.search === '?runtime=rust'
      ) {
        response.end(fs.readFileSync(path.join(f.root, 'meta')));
      } else if (url.pathname === `/api/runtimes/lody-rs-daemon/${rustVersion}/linux-x64/lody.gz`) {
        response.end(served);
      } else {
        response.statusCode = 404;
        response.end();
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const install = (args) =>
      new Promise((resolve) => {
        const child = spawn(
          '/bin/sh',
          [installer, '--channel', 'nightly', '--runtime', 'rust', ...args],
          {
            env: {
              PATH: f.bin,
              HOME: path.join(f.root, 'home'),
              LODY_INSTALL_FIXTURE: f.root,
              LODY_INSTALL_BASE_URL: `http://127.0.0.1:${server.address().port}`,
            },
          }
        );
        let stderr = '';
        child.stderr.on('data', (chunk) => (stderr += chunk));
        child.on('close', (status) => resolve({ status, stderr }));
      });
    try {
      fs.rmSync(path.join(f.bin, 'curl'));
      fs.symlinkSync(realCurl, path.join(f.bin, 'curl'));
      const offer = 'eyJ2ZXJzaW9uIjoyfQ_synthetic-offer';
      const installed = await install(['--e2ee-offer', offer]);
      assert.equal(installed.status, 0, installed.stderr);
      assert.deepEqual(fs.readFileSync(f.installed), f.binary);
      assert.deepEqual(f.invocation(), ['pair', '--offer', offer, '--start']);
      assert.equal(
        requests.some((url) => url.includes(offer)),
        false
      );

      // Same length, different bytes: only the checksum can reject it, and the installed
      // daemon from the first run survives.
      served = Buffer.from(served);
      served[served.length - 1] ^= 0xff;
      fs.rmSync(path.join(f.root, 'invocation'));
      const tampered = await install(['--no-start']);
      assert.notEqual(tampered.status, 0);
      assert.match(tampered.stderr, /Downloaded archive failed SHA-256\/size verification/);
      assert.deepEqual(fs.readFileSync(f.installed), f.binary);
      assert.equal(fs.existsSync(path.join(f.root, 'invocation')), false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
);
