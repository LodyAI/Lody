#!/usr/bin/env node

/**
 * Static architecture boundary guard for Lody's V2-native ACP stack.
 *
 * Enforces 4 hard invariants across `apps/` and `packages/`:
 * 1. Domain Purity: `packages/shared/src/agent-domain/**` must never import
 *    `@agentclientprotocol/sdk*` or `acp-extension-core`.
 * 2. L3 Runtime Purity: `apps/cli/src/agent/runtime/**` must never import
 *    `@agentclientprotocol/sdk*` or `acp-extension-core`; and non-facade runtime
 *    files (`!= legacy-facade.ts`) must remain pure Effect v4 (no `new Promise`,
 *    `setTimeout`, `setInterval`, `Effect.run*`, or `ManagedRuntime.make`).
 * 3. V2 Driver Purity: `apps/cli/src/agent/drivers/v2/**` must remain 100%
 *    provider-neutral (no provider `agentType` string literals, no `../v1/*`
 *    imports, and no V1 `@agentclientprotocol/sdk` entrypoints).
 * 4. SDK Leakage Ratchet: No new file outside `apps/cli/src/agent/drivers/**`
 *    may import `@agentclientprotocol/sdk*` beyond the frozen legacy allowlist.
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PROVIDER_IDENTITIES = new Set([
  'codex',
  'claude',
  'grok',
  'devin',
  'kimi',
  'pi',
  'antigravity',
  'sorbet',
  'deepseek',
]);

const LEGACY_SDK_IMPORT_ALLOWLIST = new Set([
  'apps/cli/src/agent/acknowledged-steer.ts',
  'apps/cli/src/agent/acp-authentication.ts',
  'apps/cli/src/agent/acp-capabilities.ts',
  'apps/cli/src/agent/acp-capability-normalization.ts',
  'apps/cli/src/agent/acp-runner.ts',
  'apps/cli/src/agent/acp-session-response-summary.ts',
  'apps/cli/src/agent/agent-client.ts',
  'apps/cli/src/agent/goal-control.ts',
  'apps/cli/src/agent/lody-acp-extension.ts',
  'apps/cli/src/agent/title-generator.ts',
  'apps/cli/src/lib/acp-agent-attachments.ts',
  'apps/cli/src/lib/acp/history.ts',
  'apps/cli/src/lib/history-session-catalog-client.ts',
  'apps/cli/src/lib/local-project-history-sync-service.ts',
  'apps/cli/src/lib/message-handler.ts',
  'apps/cli/src/lib/session-image-download.ts',
  'apps/cli/src/session/session-execution-service.ts',
  'apps/cli/src/session/session-manager.ts',
  'apps/cli/src/session/session.ts',
  'apps/cli/src/types/acp-extension-codex.d.ts',
  'packages/shared/src/acp/ask-user-question.ts',
  'packages/shared/src/acp/schema.ts',
  'packages/shared/src/ai.ts',
  'packages/shared/src/message.ts',
  'packages/shared/src/schema.ts',
  'packages/shared/src/session-data/domain.ts',
  'packages/shared/src/session-data/history-actions.ts',
  'packages/shared/src/session-data/permission-request.ts',
]);

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

async function listTrackedSources() {
  const { stdout } = await execFileAsync(
    'git',
    ['ls-files', '-co', '--exclude-standard', 'apps/', 'packages/'],
    {
      cwd: repoRoot,
      maxBuffer: 20 * 1024 * 1024,
    }
  );
  return stdout
    .split('\n')
    .filter((file) => /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/u.test(file))
    .filter((file) => !file.startsWith('packages/acp-extension-'))
    .filter(
      (file) =>
        !/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file) &&
        !file.includes('/tests/') &&
        !file.includes('/__tests__/') &&
        !file.includes('/fixtures/') &&
        !file.endsWith('.generated.ts')
    );
}

function collectModuleSpecifiers(sourceFile) {
  const specs = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specs.push({ specifier: node.moduleSpecifier.text, node: node.moduleSpecifier });
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specs.push({ specifier: node.arguments[0].text, node: node.arguments[0] });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      specs.push({ specifier: node.argument.literal.text, node: node.argument.literal });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specs;
}

function checkPureRuntimeAst(file, text, sourceFile, violations) {
  const report = (node, message) =>
    violations.push(`${file}:${lineOf(text, node.getStart(sourceFile))} ${message}`);

  const visit = (node) => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Promise'
    ) {
      report(node, 'pure L3 runtime file must not construct `new Promise`');
    } else if (ts.isCallExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        (node.expression.text === 'setTimeout' || node.expression.text === 'setInterval')
      ) {
        report(node, `pure L3 runtime file must not call \`${node.expression.text}\``);
      } else if (ts.isPropertyAccessExpression(node.expression)) {
        const receiver = ts.isIdentifier(node.expression.expression)
          ? node.expression.expression.text
          : '';
        const method = node.expression.name.text;
        if (receiver === 'Effect' && method.startsWith('run')) {
          report(node, `pure L3 runtime file must not call \`Effect.${method}\``);
        } else if (receiver === 'ManagedRuntime' && method === 'make') {
          report(node, 'pure L3 runtime file must not construct `ManagedRuntime.make`');
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

function checkV2DriverProviderNeutrality(file, text, sourceFile, violations) {
  const report = (node, message) =>
    violations.push(`${file}:${lineOf(text, node.getStart(sourceFile))} ${message}`);

  const visit = (node) => {
    if (ts.isStringLiteral(node) && PROVIDER_IDENTITIES.has(node.text)) {
      report(node, `V2 driver must stay provider-neutral (found provider literal '${node.text}')`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

const violations = [];

for (const file of await listTrackedSources()) {
  let text;
  try {
    text = await readFile(path.join(repoRoot, file), 'utf8');
  } catch {
    continue;
  }

  const isDomain = file.startsWith('packages/shared/src/agent-domain/');
  const isRuntime = file.startsWith('apps/cli/src/agent/runtime/');
  const isDrivers = file.startsWith('apps/cli/src/agent/drivers/');
  const isV2Driver = file.startsWith('apps/cli/src/agent/drivers/v2/');

  const needsFullScan =
    isDomain || isRuntime || isV2Driver || text.includes('@agentclientprotocol/sdk');
  if (!needsFullScan) continue;

  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const specifiers = collectModuleSpecifiers(sourceFile);

  for (const { specifier, node } of specifiers) {
    const line = lineOf(text, node.getStart(sourceFile));
    const isAcpSdk =
      specifier === '@agentclientprotocol/sdk' || specifier.startsWith('@agentclientprotocol/sdk/');
    const isLodyExt =
      specifier === 'acp-extension-core' || specifier.startsWith('acp-extension-core/');

    if (isDomain && (isAcpSdk || isLodyExt)) {
      violations.push(
        `${file}:${line} agent-domain must stay wire-SDK-free (forbidden import '${specifier}')`
      );
    }

    if (isRuntime && (isAcpSdk || isLodyExt)) {
      violations.push(
        `${file}:${line} L3 agent runtime must stay wire-SDK-free (forbidden import '${specifier}')`
      );
    }

    if (isV2Driver) {
      if (specifier.includes('/v1/') || specifier.startsWith('../v1')) {
        violations.push(
          `${file}:${line} V2 driver must not import from V1 driver ('${specifier}')`
        );
      }
      if (isAcpSdk && !specifier.startsWith('@agentclientprotocol/sdk/experimental/v2')) {
        violations.push(
          `${file}:${line} V2 driver must only import V2 ACP SDK entrypoints (got '${specifier}')`
        );
      }
    }

    if (isAcpSdk && !isDrivers && !LEGACY_SDK_IMPORT_ALLOWLIST.has(file)) {
      violations.push(
        `${file}:${line} new '@agentclientprotocol/sdk' import outside apps/cli/src/agent/drivers/ is forbidden`
      );
    }
  }

  if (isRuntime && file !== 'apps/cli/src/agent/runtime/legacy-facade.ts') {
    checkPureRuntimeAst(file, text, sourceFile, violations);
  }

  if (isV2Driver) {
    checkV2DriverProviderNeutrality(file, text, sourceFile, violations);
  }
}

if (violations.length > 0) {
  console.error('ACP architecture boundary violations:');
  for (const violation of violations) {
    console.error(`  ${violation}`);
  }
  process.exit(1);
}

console.log('ACP architecture boundary guard passed.');
