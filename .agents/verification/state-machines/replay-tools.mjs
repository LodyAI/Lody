import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

export function replayTools(root, tools) {
  const require = createRequire(path.join(tools, 'package.json'));
  for (const [name, version] of Object.entries({
    effect: '4.0.2',
    zod: '4.6.7',
    'better-sqlite3': '13.0.3',
    esbuild: '0.28.2',
    typescript: '5.9.3',
  })) {
    const installed = require(path.join(tools, 'node_modules', name, 'package.json'));
    assert.equal(installed.version, version, 'Locked verifier dependency: ' + name);
  }

  // Compile only the value exports used by Inbox. Importing the workspace barrel
  // would initialize unrelated transport and native dependencies in the fixture.
  const dependencies = {
    name: 'replay-dependencies',
    setup(builder) {
      builder.onResolve({ filter: /^(effect|zod|better-sqlite3)$/ }, (args) => ({
        path: require.resolve(args.path),
        external: true,
      }));
      builder.onResolve({ filter: /^@lody\/shared$/ }, () => ({
        path: 'inbox-exports',
        namespace: 'replay',
      }));
      builder.onLoad({ filter: /.*/, namespace: 'replay' }, () => ({
        resolveDir: path.join(root, 'packages/shared/src'),
        contents:
          "export * from './session-orchestration.ts'; export * from './token-estimate.ts';",
      }));
    },
  };
  const build = ({ plugins = [], ...options }) =>
    require('esbuild').build({ ...options, plugins: [dependencies, ...plugins] });

  // Select complete syntax nodes by name. Formatting, a translated comment or
  // an unrelated declaration between two helpers must not change a witness.
  async function select(file, names, className) {
    const ts = require('typescript');
    const text = await fs.readFile(path.join(root, file), 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    assert.equal(source.parseDiagnostics.length, 0, 'Cannot parse ' + file);
    function unique(nodes, name) {
      const matches = nodes.filter((node) => {
        if (ts.isVariableStatement(node)) {
          return node.declarationList.declarations.some((d) => d.name.getText(source) === name);
        }
        return node.name?.getText(source) === name;
      });
      assert.equal(matches.length, 1, `Expected one ${name} in ${file}`);
      return matches[0];
    }
    const nodes = className ? unique(source.statements, className).members : source.statements;
    return names.map((name) => unique(nodes, name).getText(source)).join('\n');
  }
  return { require, build, select };
}
