export const escapeJsonForXmlTag = (json: string): string => json.replace(/</g, '\\u003c');

export const escapeXmlTagNames = (text: string, tagPattern: RegExp): string =>
  text.replace(tagPattern, '&lt;$1$2');

/**
 * Strips ANSI terminal escape sequences, bidirectional override characters, and
 * invisible control characters from untrusted external text so payloads cannot
 * visually spoof headers or smuggle hidden prompt-injection text.
 */
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
// eslint-disable-next-line no-control-regex
const UNSAFE_DISPLAY_CHARS_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export const stripUnsafeDisplayCharacters = (text: string): string =>
  text.replace(ANSI_ESCAPE_RE, '').replace(UNSAFE_DISPLAY_CHARS_RE, '');

/**
 * Wraps untrusted external text in a mathematically unclosable angle-bracket
 * fence (`<<<...>>>`) whose delimiter length strictly exceeds the longest
 * contiguous run of `<` or `>` inside the text.
 */
export function fenceUntrustedText(text: string, label?: string): string {
  const cleaned = stripUnsafeDisplayCharacters(text);
  let longestRun = 0;
  let currentRun = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === '<' || ch === '>') {
      currentRun += 1;
      if (currentRun > longestRun) longestRun = currentRun;
    } else {
      currentRun = 0;
    }
  }
  const width = Math.max(3, longestRun + 1);
  const open = label ? `${'<'.repeat(width)} ${label}` : '<'.repeat(width);
  const close = label ? `${label} ${'>'.repeat(width)}` : '>'.repeat(width);
  return `${open}\n${cleaned}\n${close}`;
}

export const sanitizeEnvelopeHeaderLine = (
  value: string | undefined,
  maxLen: number
): string | undefined => {
  const collapsed = value?.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
};

export const formatJsonTagEnvelope = (tag: string, payload: unknown): string =>
  `<${tag}>${escapeJsonForXmlTag(JSON.stringify(payload))}</${tag}>`;

export function parseJsonTagEnvelope(text: string, tag: string): unknown | null {
  if (!text) return null;
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = text.indexOf(open);
  if (start === -1) return null;
  const end = text.indexOf(close, start + open.length);
  if (end === -1) return null;
  try {
    return JSON.parse(text.slice(start + open.length, end)) as unknown;
  } catch {
    return null;
  }
}

export function parseKvTagHeader(block: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('<')) continue;
    const sep = line.indexOf(':');
    if (sep <= 0) continue;
    const key = line.slice(0, sep).trim();
    const val = line.slice(sep + 1).trim();
    if (key && val) fields.set(key, val);
  }
  return fields;
}

export interface BotHandoverWakePayload {
  readonly sessionId: string;
  readonly sessionTitle?: string;
  readonly machineId?: string;
  readonly branchName?: string;
  readonly prUrl?: string;
  readonly goal?: string;
}

export const botHandoverTurnId = (sessionId: string, now: number): string =>
  `botHandover:${sessionId}:${now}`;

export function formatBotHandoverWakePrompt(payload: BotHandoverWakePayload): string {
  const title = sanitizeEnvelopeHeaderLine(payload.sessionTitle, 160);
  const branchName = sanitizeEnvelopeHeaderLine(payload.branchName, 120);
  const prUrl = sanitizeEnvelopeHeaderLine(payload.prUrl, 300);
  const goal = sanitizeEnvelopeHeaderLine(payload.goal, 400);
  const lines = [
    '<bot_handover>',
    `session_id: ${payload.sessionId}`,
    ...(title ? [`session_title: ${title}`] : []),
    ...(payload.machineId ? [`machine_id: ${payload.machineId}`] : []),
    ...(branchName ? [`branch: ${branchName}`] : []),
    ...(prUrl ? [`pr_url: ${prUrl}`] : []),
    ...(goal ? [`goal: ${goal}`] : []),
    '</bot_handover>',
    `The human handed over an active session (${title ? `"${title}" ` : ''}lody://session/${payload.sessionId}) for you to supervise and follow through without restarting its current work.${goal ? ` Goal: ${goal}` : ''}`,
  ];
  return lines.join('\n');
}

const HIDDEN_BOT_SYNTHETIC_WAKE_PATTERNS: readonly RegExp[] = [
  /^\[Watched child (?:completed|failed|blocked): /i,
  /^\[Promise (?:due now|overdue by \d+d): /i,
  /^<bot_handover>\r?\n/i,
  /^\[Inline question (?:answered|skipped): /i,
  /^\[Inbox card (?:answered|due): /i,
  /^\[Inbox child update: /i,
  /^\[Child message: /i,
  /^\[Secret (?:granted|denied): /i,
  /^\[Auto-merge fence (?:approved|declined): /i,
];

/**
 * Matches synthetic daemon/UI wake prompts that may have been persisted without
 * `author: { v: 1, kind: 'system' }` on older runs, so Bot UI streams and search
 * hide them rather than displaying them as human chat bubbles.
 */
export function isHiddenBotSyntheticWakePrompt(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed) return false;
  return HIDDEN_BOT_SYNTHETIC_WAKE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function formatBotActiveThreadWorkHint(args: {
  readonly childSessionId: string;
  readonly title?: string;
  readonly stage?: string;
  readonly status?: string;
}): string {
  const title = sanitizeEnvelopeHeaderLine(args.title, 120);
  const stage = sanitizeEnvelopeHeaderLine(args.stage, 40);
  const status = sanitizeEnvelopeHeaderLine(args.status, 40);
  const parts = [
    `session_id=${args.childSessionId}`,
    ...(title ? [`title="${title}"`] : []),
    ...(stage ? [`stage=${stage}`] : []),
    ...(status ? [`status=${status}`] : []),
  ];
  return `<active_thread_work ${parts.join(' ')} />`;
}
