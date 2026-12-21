// Rebuild only the route hunks from the iOS Network Pilot sources and the pinned npm tarball.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import ts from 'typescript';
import { observeReceipts } from '../../apps/mobile/android/runtime/src/streams-hooks.mjs';

const ios = 'apps/mobile/ios/packages/cloud-runtime/src/runtime/';
const read = (file) => fs.readFileSync(file, 'utf8');
const adapter = read(new URL('./adapter.mjs', import.meta.url));
const source = ['streams-quality', 'streams-routes']
  .map((file) => read(ios + file + '.ts'))
  .join('\n');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    removeComments: false,
  },
});
const replace = (source, from, to) => {
  const pieces = source.split(from);
  if (pieces.length !== 2) throw Error('Pinned SDK drift: ' + from);
  return pieces.join(to);
};
let selector = replace(outputText, /import \{ StreamsQuality,? \} from .*?;/, '');
selector = replace(
  selector,
  'webSocketFactory = (url, init) =>',
  'webSocketFactory = (url, init, factory) =>'
);
selector = replace(
  selector,
  /if \(init.headers\)\s+throw new Error\('WebView requires first-frame auth'\);/,
  ''
);
selector = replace(
  selector,
  /new WebSocket\(proxied \? target.href : url, \[\s*\.\.\.init.protocols,\s*\]\)/,
  'factory(proxied ? target.href : url, init)'
);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-streams-js-'));
const patch = 'patches/@loro-dev__streams-client@0.17.2.patch';
try {
  const archive = execFileSync(
    'npm',
    ['pack', '@loro-dev/streams-client@0.17.2', '--silent', '--ignore-scripts'],
    { cwd: scratch, encoding: 'utf8' }
  ).trim();
  execFileSync('tar', ['-xzf', archive], { cwd: scratch });
  const index = 'dist/index.js',
    mux = 'dist/ws-multiplexer-gwtCRyv7.js';
  const before = (name) => read(path.join(scratch, 'package', name));

  // Keep the existing catchup fix as the first patch, applied independently.
  const original = before(index);
  let http = replace(
    original,
    'const fetchImpl = options.fetch ?? globalThis.fetch?.bind(globalThis);',
    'const fetchImpl = pilotFetch(options.fetch ?? globalThis.fetch?.bind(globalThis), this.streamUrl);'
  );
  http = replace(
    http,
    'var StreamsClient = class {',
    // One line: the catchup anchors below count it as the only added line.
    'import { pilotFetch } from "./lody-pilot.js"; export { configureLodyStreamsRoutes, releaseLodyStreamsRoutes } from "./lody-pilot.js";\nvar StreamsClient = class {'
  );
  let socket =
    'import { pilotSocket, pilotStartup, pilotProbe } from "./lody-pilot.js";\n' +
    replace(
      observeReceipts(before(mux)),
      '(this.opts.webSocketFactory ?? defaultWebSocketFactory)(this.wsUrl, {',
      'pilotSocket(this.wsUrl, this.opts.webSocketFactory ?? defaultWebSocketFactory)(this.wsUrl, {'
    );
  socket = replace(
    socket,
    'const authMode = this.opts.auth ? this.opts.authMode ?? "first-frame" : "none";',
    'const startup = pilotStartup(this.wsUrl);\n\t\tif (startup) { await startup; if (this.status !== "connecting") return; }\n\t\tconst authMode = this.opts.auth ? this.opts.authMode ?? "first-frame" : "none";'
  );
  socket = replace(
    socket,
    'await fetchImpl(dsWsEndpoints(url).probeUrl, init)',
    'await pilotProbe(fetchImpl, dsWsEndpoints(url).probeUrl, init)'
  );
  function diff(name, previous, next) {
    const a = path.join(scratch, 'a'),
      b = path.join(scratch, 'b');
    fs.writeFileSync(a, previous);
    fs.writeFileSync(b, next);
    const result = spawnSync(
      'diff',
      ['-U', '0', '-L', previous ? 'a/' + name : '/dev/null', '-L', 'b/' + name, a, b],
      { encoding: 'utf8' }
    );
    if (result.status !== 1) throw Error(result.stderr || 'missing diff');
    return (
      'diff --git a/' +
      name +
      ' b/' +
      name +
      '\n' +
      (previous ? '' : 'new file mode 100644\n') +
      // pnpm treats -N,0 insertions as *before* line N. Include the previous
      // line as a replacement anchor so the package also applies with patch(1).
      result.stdout.replace(/^@@ -(\d+),0 \+(\d+)(?:,(\d+))? @@$/gm, (header, from, to, count) => {
        // A prepended line anchors on the existing first line, matching the
        // committed patch that pnpm applies.
        if (!Number(from)) {
          if (!previous || count !== undefined) return header;
          const first = previous.split('\n')[0];
          return '@@ -1 +0,2 @@\n-' + first + '\n+' + first;
        }
        const anchor = previous.split('\n')[Number(from) - 1];
        return (
          '@@ -' +
          from +
          ' +' +
          (Number(to) - 1) +
          ',' +
          (Number(count ?? 1) + 1) +
          ' @@\n-' +
          anchor +
          '\n+' +
          anchor
        );
      })
    );
  }
  const pilot = diff(
    'dist/lody-pilot.js',
    '',
    selector.trimEnd().replace(/[ \t]+$/gm, '') + '\n' + adapter
  );
  const lines = http.split('\n');
  const insert = (line, anchor, code) => {
    if (lines[line - 1].trim() !== anchor) throw Error('Catchup anchor changed');
    lines.splice(line, 0, '\t\t\t\t' + code);
  };
  // Line numbers include the added pilot import.
  insert(1708, 'const result = await this.readOnce({', 'loroWsCatchup: true,');
  insert(
    1049,
    'const response = await this.http.fetchAuthorized(requestUrl, {',
    '...(input.loroWsCatchup && { loroWsCatchup: true }),'
  );
  http = lines.join('\n');
  const idx = diff(index, original, http);
  const types = 'dist/index.d.ts';
  const declared = before(types);
  const marker = '//# sourceMappingURL=index.d.ts.map';
  const typed = replace(
    declared,
    marker,
    '/** Lody: route Streams I/O only through routes every live grant offers (`tokyo`, `gcp`). */\n' +
      'export declare function configureLodyStreamsRoutes(grant: {\n' +
      '  readonly gatewayBaseUrl?: string;\n' +
      '  readonly routeCandidates?: readonly string[];\n' +
      '  readonly expiresAtMs: number;\n' +
      '}, owner?: object): void;\n' +
      '/** Lody: forget the grant `owner` held, e.g. when its token provider closes. */\n' +
      'export declare function releaseLodyStreamsRoutes(owner: object): void;\n' +
      marker
  );
  const next = idx + diff(types, declared, typed) + pilot + diff(mux, before(mux), socket);
  const lock = read('pnpm-lock.yaml');
  const previous = lock.match(/'@loro-dev\/streams-client@0\.17\.2':\s+hash: ([a-f0-9]{64})/)[1];
  const hash = createHash('sha256').update(next).digest('hex');
  fs.writeFileSync(patch, next);
  fs.writeFileSync('pnpm-lock.yaml', lock.replaceAll(previous, hash));
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
