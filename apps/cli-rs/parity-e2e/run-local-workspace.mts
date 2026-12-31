// Acceptance chain for local workspaces: specs/local-workspaces.zh.md.
// Everything, including the self-hosted server, runs in a network namespace without a way
// out, so nothing can reach the production services by accident. Its only route leads to
// a dummy device, whose counters show every attempt to leave the machine.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const electronDir = path.resolve(here, '../../electron');
const nodeArgs = [
  '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
  '--no-use-env-proxy',
  '--import',
  './scripts/node-test-ts-resolve.mjs',
  '--test',
  '--test-force-exit',
  '--test-reporter=spec',
  '--test-concurrency=1',
  ...process.argv.slice(2),
  path.join(here, 'local-workspace-offline.e2e.mts'),
  path.join(here, 'local-workspace-cloud.e2e.mts'),
  path.join(here, 'local-workspace-move.e2e.mts'),
  path.join(here, 'local-workspace-legacy.e2e.mts'),
];

if (process.platform !== 'linux') {
  console.error('The offline gates need Linux network namespaces.');
  process.exit(1);
}
const setup = [
  'ip link set lo up',
  'ip link add trap type dummy',
  'echo 1 > /proc/sys/net/ipv6/conf/trap/disable_ipv6',
  'ip addr add 10.99.0.1/24 dev trap',
  'ip link set trap up',
  'ip route add default via 10.99.0.2',
  // A resolved neighbor, so that a connection attempt counts as one sent packet.
  'ip neigh add 10.99.0.2 lladdr 02:00:00:00:00:01 dev trap',
  'exec "$@"',
].join(' && ');
const result = spawnSync(
  'unshare',
  ['-rn', 'sh', '-c', setup, 'sh', process.execPath, ...nodeArgs],
  {
    cwd: electronDir,
    env: {
      ...process.env,
      LODY_PARITY_TARGET: 'rust',
      LODY_LW_OFFLINE: '1',
      // The encrypted rig has its own name for the binary under test.
      LODY_RUST_CLI_BIN: process.env.LODY_PARITY_RUST_BIN ?? process.env.LODY_RUST_CLI_BIN,
    },
    stdio: 'inherit',
  }
);
if (result.error) throw result.error;
process.exit(result.status ?? 1);
