#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const LINUX_GLIBC_FLOOR = '2.28';
export const LINUX_GLIBCXX_FLOOR = '3.4.25';

const IMAGES = {
  x64: 'quay.io/pypa/manylinux_2_28_x86_64@sha256:a68affc83eb85ea2d53c3ae9a72166148da53633b0a0e78b09b4ada08d958f5e',
  arm64:
    'quay.io/pypa/manylinux_2_28_aarch64@sha256:daedec8eee37001857cff8e048a301ccb6b70ac8e3c7200b6c431a8748028e96',
};

const CONTAINER_SCRIPT = String.raw`
set -euo pipefail
node_dist="node-v$NODE_VERSION-linux-$NODE_ARCH"
cd /tmp
curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/$node_dist.tar.xz"
curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
grep " $node_dist.tar.xz\$" SHASUMS256.txt | sha256sum -c -
tar -xJf "$node_dist.tar.xz"
node_home="/tmp/$node_dist"
export PATH="$node_home/bin:$PATH"
cp -R /src /tmp/better-sqlite3
mkdir -p /tmp/better-sqlite3/node_modules
cp -R /addon-api /tmp/better-sqlite3/node_modules/node-addon-api
cd /tmp/better-sqlite3
rm -rf build prebuilds
node "$node_home/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js" rebuild \
  --release --nodedir="$node_home"
binding=build/Release/better_sqlite3.node
max_version() { objdump -T "$binding" | grep -oE "$1"'_[0-9]+(\.[0-9]+)*' | sed "s/^$1_//" | sort -V | tail -1; }
check_floor() {
  local found
  found="$(max_version "$1")"
  if [ -n "$found" ] && [ "$(printf '%s\n%s\n' "$found" "$2" | sort -V | tail -1)" != "$2" ]; then
    echo "better-sqlite3 binding requires $1 $found, above the $2 floor" >&2
    exit 1
  fi
  echo "better-sqlite3 binding requires $1 ${'$'}{found:-none} (floor $2)"
}
check_floor GLIBC "$GLIBC_FLOOR"
check_floor GLIBCXX "$GLIBCXX_FLOOR"
node -e "const D = require('/tmp/better-sqlite3/lib/database.js')(() => require('/tmp/better-sqlite3/$binding'), false); const db = new D(':memory:'); if (db.prepare('select 1 as v').get().v !== 1) process.exit(1); db.close();"
cp "$binding" /out/better_sqlite3.node
`;

export function buildLinuxSqliteBinding({ packageDir, output, nodeVersion, arch }) {
  const image = IMAGES[arch];
  if (!image) throw new Error(`No glibc ${LINUX_GLIBC_FLOOR} build image for linux-${arch}`);
  if (!/^\d+\.\d+\.\d+$/.test(nodeVersion)) throw new Error(`Invalid Node version ${nodeVersion}`);
  for (const required of ['binding.gyp', 'src', 'deps/sqlite3/sqlite3.c']) {
    if (!fs.existsSync(path.join(packageDir, required)))
      throw new Error(`better-sqlite3 source is incomplete: missing ${required} in ${packageDir}`);
  }
  const addonApiDir = path.dirname(
    createRequire(path.join(fs.realpathSync(packageDir), 'package.json')).resolve(
      'node-addon-api/package.json'
    )
  );
  const outDir = fs.mkdtempSync(path.join(path.dirname(path.resolve(output)), '.sqlite-build-'));
  try {
    execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '--user',
        `${process.getuid()}:${process.getgid()}`,
        '-e',
        'HOME=/tmp',
        '-e',
        `NODE_VERSION=${nodeVersion}`,
        '-e',
        `NODE_ARCH=${arch}`,
        '-e',
        `GLIBC_FLOOR=${LINUX_GLIBC_FLOOR}`,
        '-e',
        `GLIBCXX_FLOOR=${LINUX_GLIBCXX_FLOOR}`,
        '-v',
        `${fs.realpathSync(packageDir)}:/src:ro`,
        '-v',
        `${fs.realpathSync(addonApiDir)}:/addon-api:ro`,
        '-v',
        `${outDir}:/out`,
        image,
        'bash',
        '-c',
        CONTAINER_SCRIPT,
      ],
      { stdio: 'inherit' }
    );
    fs.copyFileSync(path.join(outDir, 'better_sqlite3.node'), output);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  return output;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [packageDir, output, nodeVersion = process.versions.node] = process.argv.slice(2);
  if (!packageDir || !output)
    throw new Error(
      'Usage: linux-sqlite-binding.mjs <better-sqlite3 dir> <output.node> [node version]'
    );
  buildLinuxSqliteBinding({ packageDir, output, nodeVersion, arch: process.arch });
}
