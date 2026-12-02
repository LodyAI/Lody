import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildFeishuCardPayload, sendFeishuAlert } from './feishu-alert.mjs';

const MOBILE_IOS_PHASES = [
  ['Ensuring selfhost stack (', 'start-selfhost'],
  ['Provisioning verified synthetic account', 'provision-account'],
  ['Creating ephemeral simulator ', 'prepare-simulator'],
  ['Booting simulator ', 'prepare-simulator'],
  ['Preparing mobile iOS test-build for ', 'build-app'],
  ['Reusing built simulator app at ', 'build-app'],
  ['Installing scratch App.app and seeding Preferences', 'install-app'],
  ['Launching ai.lody.mobile on simulator', 'verify-auth'],
  ['PASS (', 'cleanup'],
];
const MOBILE_IOS_LOG_PREFIX = '[mobile-ios-auth-smoke] ';
// Phases before the app is launched only build the fixture; failing there says
// nothing about the candidate, so the gate may run the suite once more.
const MOBILE_IOS_SETUP_PHASES = new Set([
  'prepare-run',
  'start-selfhost',
  'provision-account',
  'prepare-simulator',
  'build-app',
  'install-app',
]);

function readMobileIosPhase(logPath) {
  let log;
  try {
    log = readFileSync(logPath, 'utf8');
  } catch {
    return 'unavailable';
  }
  let phase = 'prepare-run';
  for (const line of log.split(/\r?\n/u)) {
    if (!line.startsWith(MOBILE_IOS_LOG_PREFIX)) continue;
    const message = line.slice(MOBILE_IOS_LOG_PREFIX.length);
    const match = MOBILE_IOS_PHASES.find(([marker]) => message.startsWith(marker));
    if (match) phase = match[1];
  }
  return phase;
}

export function readRetryableMobileIosSetupPhase(logPath) {
  const phase = readMobileIosPhase(logPath);
  return MOBILE_IOS_SETUP_PHASES.has(phase) ? phase : null;
}

const MOBILE_IOS_FAILURE_REASONS = [
  [/Rendered fatal startup error marker /u, 'fatal-startup-marker'],
  [/Timed out after \d+ms waiting for ios authenticated startup/u, 'startup-timeout'],
  [/Seeded authenticated session was not accepted/u, 'bounced-to-login'],
  [/Unhandled promise rejection during ios authenticated startup/u, 'unhandled-rejection'],
  [/Uncaught WebView error during ios authenticated startup/u, 'webview-error'],
  [/Boot guard reported startup failure on ios/u, 'boot-failed'],
  [/Convex WebSocket AuthError on ios/u, 'convex-ws-auth-error'],
  [/Convex WebSocket FatalError on ios/u, 'convex-ws-fatal-error'],
  [/Seeded authenticated session returned null user/u, 'null-session'],
  [/crossDomain|capacitor-origin|missing Bearer/iu, 'auth-header-mismatch'],
  [/simctl launch.*(?:ETIMEDOUT|timed out|killed)/iu, 'launch-timeout'],
  [/Prebuilt simulator app|Prebuilt mobile web/u, 'prebuilt-artifact-invalid'],
];

export function readMobileIosFailureReason(logPath) {
  let log;
  try {
    log = readFileSync(logPath, 'utf8');
  } catch {
    return 'unavailable';
  }
  const failLines = log
    .split(/\r?\n/u)
    .filter((line) => line.startsWith('[mobile-ios-auth-smoke] FAIL:'))
    .join('\n');
  if (!failLines) return 'unknown';
  const match = MOBILE_IOS_FAILURE_REASONS.find(([pattern]) => pattern.test(failLines));
  return match ? match[1] : 'unknown';
}

const KNOWN_ERROR_NAMES = [
  'TimeoutError',
  'AbortError',
  'TypeError',
  'SyntaxError',
  'ReferenceError',
  'RangeError',
  'DOMException',
  'Error',
];

function classifySafeErrorName(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (/timed out|timeout/iu.test(raw)) return 'TimeoutError';
  if (/load failed|failed to fetch|networkerror|ssl|tls|certificate/iu.test(raw)) {
    return 'NetworkError';
  }
  for (const name of KNOWN_ERROR_NAMES) {
    if (raw.includes(name)) return name;
  }
  return 'OtherError';
}

/**
 * Extracts strictly numeric / enum diagnostics from the private iOS auth smoke
 * log so public CI logs can distinguish network timeouts, missing Bearer
 * headers, and HTTP status codes without exposing any URL, user ID, or token.
 */
export function readMobileIosAuthSummary(logPath) {
  let log;
  try {
    log = readFileSync(logPath, 'utf8');
  } catch {
    return 'unavailable';
  }
  const marker = '[mobile-ios-auth-smoke] Diagnostics saved to ';
  const idx = log.lastIndexOf(marker);
  if (idx === -1) return 'unavailable';
  const braceStart = log.indexOf('{', idx);
  if (braceStart === -1) return 'unavailable';
  const nextMarker = log.indexOf('\n[mobile-ios-auth-smoke] ', braceStart);
  const candidate = (
    nextMarker === -1 ? log.slice(braceStart) : log.slice(braceStart, nextMarker)
  ).trim();
  const lastBrace = candidate.lastIndexOf('}');
  if (lastBrace === -1) return 'unavailable';
  let diag;
  try {
    diag = JSON.parse(candidate.slice(0, lastBrace + 1));
  } catch {
    return 'unavailable';
  }
  const authReqs = Array.isArray(diag.authRequests) ? diag.authRequests : [];
  const statuses = authReqs
    .map((req) => (Number.isInteger(req?.status) ? String(req.status) : '0'))
    .slice(0, 8);
  const bearerCount = authReqs.filter((req) => req?.hasBearer === true).length;
  const errNames = [
    ...new Set(authReqs.map((req) => classifySafeErrorName(req?.networkError)).filter(Boolean)),
  ];
  const wsOpen = Number.isInteger(diag?.convexWs?.openCount) ? diag.convexWs.openCount : 0;
  const wsQueries = Number.isInteger(diag?.convexWs?.queryUpdatedCount)
    ? diag.convexWs.queryUpdatedCount
    : 0;
  return `reqs=${authReqs.length} statuses=${statuses.length ? statuses.join('/') : 'none'} bearer=${bearerCount} err=${errNames.length ? errNames.join('/') : 'none'} ws=${wsOpen}/${wsQueries}`;
}

export function findLatestVerifySummary(selfhostDir) {
  const baseDir = join(selfhostDir, 'local-stack', '.state', 'verify-release');
  if (!existsSync(baseDir)) return null;
  const entries = readdirSync(baseDir)
    .map((name) => {
      const summaryPath = join(baseDir, name, 'summary.json');
      if (!existsSync(summaryPath)) return null;
      return { summaryPath, mtimeMs: statSync(summaryPath).mtimeMs };
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries[0]?.summaryPath ?? null;
}

/**
 * Formats a public-safe one-line summary for public GitHub Actions logs.
 * Deliberately omits private file paths, stack traces, and backend internals.
 */
export function formatPublicStatusLine(report, exitCode) {
  if (!report || typeof report !== 'object' || !report.suites) {
    return `[selfhost-e2e] status=failed exitCode=${exitCode} suites=unavailable`;
  }
  const suiteSummary = Object.entries(report.suites)
    .map(([name, info]) => `${name}:${info?.status ?? 'unknown'}`)
    .join(',');
  const passed = exitCode === 0 && report.status === 'passed';
  return `[selfhost-e2e] status=${passed ? 'passed' : 'failed'} exitCode=${exitCode} suites=${suiteSummary || 'none'}`;
}

export function extractPrivateFailureDetails(report) {
  if (!report || typeof report !== 'object' || !report.suites) {
    return [
      '- 未生成有效的 `verify:release` `summary.json` 报告（可能是依赖安装或本地栈启动失败）',
    ];
  }
  const lines = [];
  for (const [suiteName, suite] of Object.entries(report.suites)) {
    if (!suite || suite.status === 'passed') continue;
    const reason = suite.reason ? ` (${String(suite.reason).slice(0, 200)})` : '';
    lines.push(`- **${suiteName}**: ${suite.status}${reason}`);
    if (Array.isArray(suite.journeys)) {
      for (const j of suite.journeys) {
        if (j.status !== 'passed') {
          lines.push(`  - journey \`${j.id}\` (${j.name}): ${j.status}`);
        }
      }
    }
    if (Array.isArray(suite.shards)) {
      for (const s of suite.shards) {
        if (s.status !== 'passed') {
          lines.push(`  - shard \`${s.id}\`: ${s.status}`);
        }
      }
    }
  }
  if (lines.length === 0 && report.status !== 'passed') {
    lines.push(`- 总体状态为 \`${report.status ?? 'unknown'}\``);
  }
  return lines;
}

export function readLogTail(logPath, { maxLines = 40, maxChars = 3500 } = {}) {
  if (!logPath || !existsSync(logPath)) return '';
  const raw = readFileSync(logPath, 'utf8');
  // Strip ANSI escape sequences before trimming for Feishu markdown.
  const cleaned = raw.replace(/\u001B\[[0-9;]*[A-Za-z]/gu, '');
  const lines = cleaned
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return '';
  const tail = lines.slice(-maxLines).join('\n');
  if (tail.length <= maxChars) return tail;
  return `…${tail.slice(-(maxChars - 1))}`;
}

export function readNativeStartupLogTail(mainLogTail, { maxLines = 40, maxChars = 3500 } = {}) {
  const match = /Native startup failed; see (\S+)/u.exec(mainLogTail || '');
  if (!match) return '';
  const harnessLog = match[1];
  const allLog = join(dirname(harnessLog), 'all.log');
  if (existsSync(allLog)) {
    const tail = readLogTail(allLog, { maxLines, maxChars });
    if (tail) return tail;
  }
  return readLogTail(harnessLog, { maxLines, maxChars });
}

function feishuContext() {
  const webhookUrl = process.env.FEISHU_ALERT_WEBHOOK_URL;
  if (!webhookUrl) return null;
  const runUrl =
    process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : '';
  const sha = process.env.CANDIDATE_SHA || process.env.GITHUB_SHA || '';
  const suiteLabel = process.env.SELFHOST_SUITE_LABEL || '';
  return {
    webhookUrl,
    secret: process.env.FEISHU_ALERT_WEBHOOK_SECRET || undefined,
    baseFields: [
      { label: '候选 SHA', value: sha ? `\`${sha.slice(0, 9)}\`` : 'unknown' },
      ...(suiteLabel ? [{ label: '套件', value: `\`${suiteLabel}\`` }] : []),
      ...(runUrl ? [{ label: 'Actions Run', value: `[查看详情](${runUrl})` }] : []),
    ],
    suiteLabel,
  };
}

async function deliver(feishu, payload, delivered) {
  try {
    await sendFeishuAlert({ webhookUrl: feishu.webhookUrl, secret: feishu.secret, payload });
    console.log(delivered);
  } catch {
    console.log('[selfhost-e2e] warning: failed to deliver Feishu details');
  }
}

async function reportFixtureRetryPassed(retryPhase) {
  console.log(`[selfhost-e2e] fixture-retry phase=${retryPhase} outcome=passed`);
  const feishu = feishuContext();
  if (!feishu) return;
  const firstLogTail = readLogTail(process.env.SELFHOST_FIRST_ATTEMPT_LOG);
  const payload = buildFeishuCardPayload({
    title: `⚠️ Lody 发布门禁：夹具不稳，重试后通过${feishu.suiteLabel ? ` (${feishu.suiteLabel})` : ''}`,
    template: 'yellow',
    fields: [...feishu.baseFields, { label: '首次失败阶段', value: `\`${retryPhase}\`` }],
    details: firstLogTail
      ? [`**首次失败日志末尾（仅内部群可见）**：\n\`\`\`\n${firstLogTail}\n\`\`\``]
      : [],
    secret: feishu.secret,
  });
  await deliver(feishu, payload, '[selfhost-e2e] fixture retry notice delivered to Feishu');
}

async function main() {
  if (process.argv[2] === '--retryable-setup-phase') {
    const phase = readRetryableMobileIosSetupPhase(process.argv[3]);
    if (!phase) process.exit(1);
    console.log(phase);
    return;
  }
  const [selfhostDir, exitCodeRaw, logPath] = process.argv.slice(2);
  const exitCode = Number(exitCodeRaw ?? 1);
  const summaryPath = selfhostDir ? findLatestVerifySummary(selfhostDir) : null;
  const report = summaryPath ? JSON.parse(readFileSync(summaryPath, 'utf8')) : null;
  const passed = exitCode === 0 && report?.status === 'passed';
  const retryPhase = MOBILE_IOS_SETUP_PHASES.has(process.env.SELFHOST_FIXTURE_RETRY_PHASE)
    ? process.env.SELFHOST_FIXTURE_RETRY_PHASE
    : '';

  // Public log: sanitized status only.
  console.log(formatPublicStatusLine(report, exitCode));

  if (passed) {
    if (retryPhase) await reportFixtureRetryPassed(retryPhase);
    return;
  }

  if (process.env.SELFHOST_SUITE_LABEL === 'selfhost-mobile-ios-smoke') {
    console.log(`[selfhost-e2e] mobile-ios-phase=${readMobileIosPhase(logPath)}`);
    console.log(`[selfhost-e2e] mobile-ios-reason=${readMobileIosFailureReason(logPath)}`);
    console.log(`[selfhost-e2e] mobile-ios-auth=${readMobileIosAuthSummary(logPath)}`);
  }

  const feishu = feishuContext();
  if (feishu) {
    const details = extractPrivateFailureDetails(report);
    const logTail = readLogTail(logPath);
    const startupLogTail = readNativeStartupLogTail(logTail);
    const detailBlocks = [`**失败明细（仅内部群可见）**：\n${details.join('\n')}`];
    if (startupLogTail) {
      detailBlocks.push(
        `**Native 启动日志末尾（仅内部群可见）**：\n\`\`\`\n${startupLogTail}\n\`\`\``
      );
    }
    if (logTail) {
      detailBlocks.push(`**日志末尾（仅内部群可见）**：\n\`\`\`\n${logTail}\n\`\`\``);
    }
    const payload = buildFeishuCardPayload({
      title: feishu.suiteLabel
        ? `🚨 Lody 发布门禁：Self-Host E2E 失败 (${feishu.suiteLabel})`
        : '🚨 Lody 发布门禁：Self-Host E2E 失败详情',
      template: 'red',
      fields: [
        ...feishu.baseFields.slice(0, 1),
        { label: '退出码', value: String(exitCode) },
        ...feishu.baseFields.slice(1),
        ...(retryPhase ? [{ label: '首次失败阶段（已重试）', value: `\`${retryPhase}\`` }] : []),
      ],
      details: detailBlocks,
      secret: feishu.secret,
    });
    await deliver(feishu, payload, '[selfhost-e2e] detailed failure summary delivered to Feishu');
  }

  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.log('[selfhost-e2e] status=failed reason=reporter-error');
    process.exit(1);
  });
}
