import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { execFileSync, spawnSync } from 'node:child_process';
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
    'mktemp',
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
    path.join(bin, 'ldconfig'),
    `#!/bin/sh
printf '\\tlibatomic.so.1 (libc6,x86-64) => /lib/x86_64-linux-gnu/libatomic.so.1\\n'
printf '\\tlibstdc++.so.6 (libc6,x86-64) => /lib/x86_64-linux-gnu/libstdc++.so.6\\n'
`,
    { mode: 0o700 }
  );
  fs.writeFileSync(
    path.join(bin, 'curl'),
    `#!/bin/sh
while [ "$#" -gt 0 ]; do
case "$1" in -o) out=$2; shift 2;; http*) url=$1; shift;; *) shift;; esac
done
printf '%s\\n' "$url" >> "$LODY_INSTALL_FIXTURE/requests"
case "$url" in */api/install/daemon/*) cp "$LODY_INSTALL_FIXTURE/meta" "$out";; */daemon.gz) cp "$LODY_INSTALL_FIXTURE/daemon.gz" "$out";; */node.gz) cp "$LODY_INSTALL_FIXTURE/node.gz" "$out";; *) exit 22;; esac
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
  'missing Linux shared libraries fail before download with a copy-pasteable install command matching root, sudo, or no-sudo environments',
  { skip: process.platform === 'win32' },
  () => {
    const cases = [
      {
        name: 'root with apt-get omits sudo',
        uid: '0',
        tools: ['apt-get'],
        expected: '  apt-get update && apt-get install -y libatomic1',
        forbidden: 'sudo',
      },
      {
        name: 'non-root with sudo and apt-get uses sudo',
        uid: '1000',
        tools: ['apt-get', 'sudo'],
        expected: '  sudo apt-get update && sudo apt-get install -y libatomic1',
      },
      {
        name: 'non-root without sudo uses su -c and suggests npm fallback',
        uid: '1000',
        tools: ['apt-get', 'su'],
        expected: "  su -c 'apt-get update && apt-get install -y libatomic1'",
        alsoExpected: '  npm install -g lody',
        forbidden: 'sudo ',
      },
      {
        name: 'non-root without sudo or su prints raw dnf command and npm fallback',
        uid: '1000',
        tools: ['dnf'],
        expected: '  dnf install -y libatomic',
        alsoExpected: '  npm install -g lody',
        forbidden: 'sudo ',
      },
    ];
    for (const c of cases) {
      const f = fixture();
      try {
        fs.writeFileSync(
          path.join(f.bin, 'ldconfig'),
          "#!/bin/sh\nprintf '\\tlibstdc++.so.6 (libc6,AArch64) => /lib/aarch64-linux-gnu/libstdc++.so.6\\n'\n",
          { mode: 0o700 }
        );
        fs.writeFileSync(path.join(f.bin, 'id'), `#!/bin/sh\necho ${c.uid}\n`, { mode: 0o700 });
        for (const tool of c.tools) {
          fs.writeFileSync(path.join(f.bin, tool), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
        }
        const result = f.run(['--no-start']);
        assert.notEqual(result.status, 0, c.name);
        assert.match(result.stderr, /Missing required system library: libatomic\.so\.1/, c.name);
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
        assert.equal(fs.existsSync(path.join(f.root, 'requests')), false, c.name);
      } finally {
        fs.rmSync(f.root, { recursive: true, force: true });
      }
    }
  }
);
test(
  'musl Linux fails before download and runtime shared-library errors still print the one-line fix command',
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

    // When preflight is bypassed (e.g. custom LD_LIBRARY_PATH), execution failure still prints the fix command.
    const runtime = fixture();
    try {
      const brokenCapsule = Buffer.from(
        '#!/bin/sh\necho "$0: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory" >&2\nexit 127\n'
      );
      const compressed = gzipSync(brokenCapsule);
      fs.writeFileSync(path.join(runtime.root, 'daemon.gz'), compressed);
      runtime.lines[7] = sha(compressed);
      runtime.lines[8] = String(compressed.length);
      runtime.lines[9] = sha(brokenCapsule);
      runtime.lines[10] = String(brokenCapsule.length);
      runtime.save();
      fs.writeFileSync(path.join(runtime.bin, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o700 });
      fs.writeFileSync(path.join(runtime.bin, 'apt-get'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      const res = runtime.run(['--no-start'], installer, { LD_LIBRARY_PATH: '/custom/lib' });
      assert.equal(res.status, 127);
      assert.match(res.stderr, /libatomic\.so\.1: cannot open shared object file/);
      assert.equal(
        res.stderr.includes('  apt-get update && apt-get install -y libatomic1'),
        true,
        res.stderr
      );
    } finally {
      fs.rmSync(runtime.root, { recursive: true, force: true });
    }
  }
);
