import { Chalk } from 'chalk';

export type PairingLocation = {
  country?: string | null;
  region?: string | null;
  city?: string | null;
};

export type PairingCardInput = {
  workspaceId: string;
  workspaceName?: string | null;
  accountEmail?: string | null;
  location?: PairingLocation | null;
  summary: string;
  protection: 'os-keystore' | 'file' | string;
  color?: boolean;
};

export type PairingSuccessInput = {
  workspaceLabel: string;
  pid: number;
  waitingForKey?: boolean;
  retryingAfterError?: boolean;
  autostart?: 'enabled' | 'unavailable' | 'not-official';
  lingerWarning?: string;
  pathHint?: string;
  color?: boolean;
};

export type PairingErrorDisplay = {
  title: string;
  detail: string;
};

const LABEL_WIDTH = 12;
const BOX_TITLE = 'Verification Code';
const BOX_MIN_INNER_WIDTH = 53;

/** Whether styled ANSI output should be emitted for a stream. */
export function shouldUsePairingColor(
  stream: { isTTY?: boolean } = process.stdout,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!stream.isTTY) return false;
  if (env.NO_COLOR !== undefined) return false;
  if (env.TERM === 'dumb') return false;
  return true;
}

function makeChalk(color: boolean): InstanceType<typeof Chalk> {
  return new Chalk({ level: color ? 2 : 0 });
}

/**
 * Escapes ASCII and C1 control characters (including ANSI escapes, CR, LF) so untrusted
 * server-reported display strings cannot inject terminal control sequences or fake lines.
 */
export function sanitizeTerminalText(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      out += `\\x${code.toString(16).padStart(2, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/** Deduplicates and formats coarse estimated location as `City, Region, Country`. */
export function formatPairingLocation(location: PairingLocation | null | undefined): string | null {
  if (!location) return null;
  const parts: string[] = [];
  for (const raw of [location.city, location.region, location.country]) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const safe = sanitizeTerminalText(trimmed);
    if (!parts.some((existing) => existing.toLowerCase() === safe.toLowerCase())) {
      parts.push(safe);
    }
  }
  return parts.length > 0 ? parts.join(', ') : null;
}

/** Formats remaining command validity, e.g. `29m left` or `<1m left`. */
export function formatPairingExpiry(
  expiresAt: number | undefined,
  nowMs: number = Date.now()
): string | null {
  if (expiresAt === undefined || !Number.isFinite(expiresAt)) return null;
  const remainingMs = expiresAt - nowMs;
  if (remainingMs <= 0) return null;
  if (remainingMs < 60_000) return '<1m left';
  const minutes = Math.ceil(remainingMs / 60_000);
  return `${minutes}m left`;
}

function formatKeyValueRow(
  c: InstanceType<typeof Chalk>,
  label: string,
  value: string,
  secondary?: string
): string {
  const padded = label.padEnd(LABEL_WIDTH);
  const suffix = secondary ? `  ${c.dim(secondary)}` : '';
  return `  ${c.dim(padded)}${value}${suffix}`;
}

/**
 * Renders the 8-group verification code in a 2×4 grid inside a rounded Unicode card so
 * every group is visually prominent and never wraps awkwardly on narrow terminals.
 */
export function formatVerificationCodeBox(
  summary: string,
  options: { color?: boolean } = {}
): string {
  const c = makeChalk(options.color ?? false);
  const safe = sanitizeTerminalText(summary.trim());
  const groups = safe.split(/\s+/).filter(Boolean);
  const rows: string[] = [];
  if (groups.length === 8) {
    rows.push(groups.slice(0, 4).join('   '));
    rows.push(groups.slice(4, 8).join('   '));
  } else if (groups.length > 4) {
    for (let i = 0; i < groups.length; i += 4) {
      rows.push(groups.slice(i, i + 4).join('   '));
    }
  } else {
    rows.push(safe);
  }

  const maxRowLen = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const titlePrefixLen = `─ ${BOX_TITLE} `.length;
  const innerWidth = Math.max(BOX_MIN_INNER_WIDTH, maxRowLen + 12, titlePrefixLen + 4);
  const topDashes = '─'.repeat(innerWidth - titlePrefixLen);
  const top = `  ${c.cyan('╭─ ')}${c.bold.cyan(BOX_TITLE)}${c.cyan(` ${topDashes}╮`)}`;
  const empty = `  ${c.cyan('│')}${' '.repeat(innerWidth)}${c.cyan('│')}`;
  const body = rows.map((row) => {
    const padTotal = innerWidth - row.length;
    const padLeft = Math.floor(padTotal / 2);
    const padRight = padTotal - padLeft;
    return `  ${c.cyan('│')}${' '.repeat(padLeft)}${c.bold(row)}${' '.repeat(padRight)}${c.cyan('│')}`;
  });
  const bottom = `  ${c.cyan(`╰${'─'.repeat(innerWidth)}╯`)}`;

  return [top, empty, ...body, empty, bottom].join('\n');
}

/**
 * Renders the primary pairing verification view with status first so the user
 * immediately sees that this machine is waiting for approval in Lody.
 */
export function formatPairingCard(input: PairingCardInput): string {
  const color = input.color ?? false;
  const c = makeChalk(color);
  const safeWorkspaceId = sanitizeTerminalText(input.workspaceId);
  const safeWorkspaceName = input.workspaceName?.trim()
    ? sanitizeTerminalText(input.workspaceName.trim())
    : null;
  const safeEmail = input.accountEmail?.trim()
    ? sanitizeTerminalText(input.accountEmail.trim())
    : null;

  const badge = color ? c.bgYellow.black.bold(' NOT CONNECTED ') : '[ NOT CONNECTED ]';
  const lines: string[] = [
    '',
    `  ${badge}  ${c.yellow.bold('Waiting for approval in Lody')}`,
    '',
    formatVerificationCodeBox(input.summary, { color }),
    '',
  ];

  lines.push(
    formatKeyValueRow(
      c,
      'Workspace',
      c.bold(safeWorkspaceName ?? safeWorkspaceId),
      safeEmail ? `(${safeEmail})` : undefined
    )
  );

  const locationText = formatPairingLocation(input.location);
  if (locationText) {
    lines.push(formatKeyValueRow(c, 'Location', c.bold(locationText), '(estimated)'));
  }

  const keyStorage =
    input.protection === 'file' ? 'Local file (0600)' : sanitizeTerminalText(input.protection);
  lines.push(formatKeyValueRow(c, 'Keys', c.dim(keyStorage)));
  lines.push('');

  return lines.join('\n');
}

/**
 * Names whose workspace this command joins, printed before anything is claimed. The names
 * are unsigned, so they are labelled; without them the command's own IDs are shown.
 */
export function formatPairingTarget(input: {
  workspaceId: string;
  accountId: string;
  workspaceName?: string | null;
  accountEmail?: string | null;
  color?: boolean;
}): string {
  const c = makeChalk(input.color ?? false);
  const workspaceName = input.workspaceName?.trim();
  const accountEmail = input.accountEmail?.trim();
  const confirmed = Boolean(workspaceName && accountEmail);
  const row = (label: string, name: string | undefined, id: string) =>
    formatKeyValueRow(c, label, c.bold(sanitizeTerminalText(name || id)));
  return [
    '',
    `  ${c.bold('Pairing this machine with')}`,
    row('Account', accountEmail, input.accountId),
    row('Workspace', workspaceName, input.workspaceId),
    confirmed
      ? `  ${c.dim('Reported by the Lody server. Press Ctrl+C if this is not yours.')}`
      : `  ${c.yellow('!')} Lody could not confirm these names. Press Ctrl+C if you did not create this command.`,
  ].join('\n');
}

export function formatPairingStatusLine(
  status: string,
  options: { expiresAt?: number; nowMs?: number } = {}
): string | null {
  switch (status) {
    case 'connecting':
      return 'Connecting to Lody...';
    case 'retrying':
      return 'Connection interrupted — retrying...';
    case 'claimed': {
      const expiry = formatPairingExpiry(options.expiresAt, options.nowMs);
      return expiry
        ? `Match this code in Lody to approve  ·  ${expiry}`
        : 'Match this code in Lody to approve';
    }
    case 'admitting':
      return 'Recording approval in Lody...';
    case 'admitted':
      return 'Approved — installing workspace key...';
    case 'waiting-for-key':
      return 'Approved — waiting for workspace key (keep Lody open)...';
    default:
      return null;
  }
}

export function formatPairingSuccess(input: PairingSuccessInput): string {
  const c = makeChalk(input.color ?? false);
  const workspace = sanitizeTerminalText(input.workspaceLabel);
  const lines: string[] = [''];

  if (input.waitingForKey) {
    lines.push(
      `  ${c.green('✓')} ${c.bold('Approved')} ${c.dim(`· waiting for workspace key (PID ${input.pid})`)}`
    );
    lines.push('');
    lines.push(
      `  ${c.yellow('!')} ${
        input.retryingAfterError
          ? 'Finishing setup hit a temporary error; Lody keeps retrying in the background.'
          : 'Keep this workspace open in Lody to finish key delivery.'
      }`
    );
  } else {
    lines.push(
      `  ${c.green('✓')} ${c.bold('Connected')} ${c.dim(`· running in background (PID ${input.pid})`)}`
    );
  }

  lines.push('');
  lines.push(formatKeyValueRow(c, 'Workspace', c.bold(workspace)));
  if (input.autostart === 'unavailable' || input.autostart === 'not-official') {
    lines.push(
      formatKeyValueRow(c, 'Autostart', 'Not configured', "(run 'lody daemon start' after reboot)")
    );
  }
  if (input.lingerWarning) {
    lines.push(formatKeyValueRow(c, 'Linger', c.yellow(sanitizeTerminalText(input.lingerWarning))));
  }
  lines.push(formatKeyValueRow(c, 'Manage', 'lody daemon status | logs | stop'));
  if (input.pathHint) {
    lines.push(formatKeyValueRow(c, 'Note', sanitizeTerminalText(input.pathHint)));
  }

  return lines.join('\n');
}

export function formatPairingErrorBlock(
  error: PairingErrorDisplay,
  options: { color?: boolean } = {}
): string {
  const c = makeChalk(options.color ?? false);
  return [
    '',
    `  ${c.red('✗')} ${c.bold.red(sanitizeTerminalText(error.title))}`,
    '',
    ...error.detail.split('\n').map((line) => `    ${sanitizeTerminalText(line)}`),
  ].join('\n');
}
