/**
 * Pure helpers for the `chat_failed` banner and its clipboard report.
 */

/**
 * Try to extract a human-readable message from raw ACP error strings.
 * ACP errors often embed JSON like: 'Internal error: API Error: 500 {"error":{"message":"..."}}'
 */
export function extractReadableChatFailedMessage(raw: string): string {
  // Try to find and parse embedded JSON to extract the message field.
  // This handles escaped quotes inside the message value (e.g. "Missing required parameter \"messages\"").
  const jsonStart = raw.indexOf('{');
  if (jsonStart !== -1) {
    try {
      const parsed: unknown = JSON.parse(raw.slice(jsonStart));
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        // Handle nested {"error":{"message":"..."}} or flat {"message":"..."}
        const inner =
          obj.error && typeof obj.error === 'object' ? (obj.error as Record<string, unknown>) : obj;
        if (typeof inner.message === 'string' && inner.message.length > 0) {
          return inner.message;
        }
      }
    } catch {
      // JSON parse failed — fall through to prefix stripping
    }
  }
  // Strip common prefixes like "Internal error: API Error: 500 "
  const prefixStripped = raw.replace(/^(?:Internal error:\s*)?(?:API Error:\s*\d+\s*)?/, '');
  return prefixStripped || raw;
}

export type ChatFailedErrorReportInput = {
  /** Localized title shown in the notice. */
  title: string;
  /** Localized remediation copy, when the diagnostic code has one. */
  action?: string;
  reason?: string;
  code?: string;
  /** Raw agent/ACP error text, copied verbatim. */
  message?: string;
  sessionId?: string;
  agentType?: string;
  machineId?: string;
};

const trimmed = (value: string | undefined): string | undefined => {
  const next = value?.trim();
  return next ? next : undefined;
};

const STARTUP_STDERR_MARKER = '\nstderr tail:';
const STARTUP_ERROR_LINE_PATTERN =
  /\b(?:error|fatal|panic|exception|failed|missing|invalid|cannot|could not|enoent|eacces)\b/i;

function formatInlineChatFailedMessage(raw: string): string {
  if (!raw.includes('[ACP_STARTUP_FAILED]')) {
    return raw;
  }
  const markerIndex = raw.indexOf(STARTUP_STDERR_MARKER);
  const head = markerIndex === -1 ? raw : raw.slice(0, markerIndex);
  const stderrBody =
    markerIndex === -1 ? '' : raw.slice(markerIndex + STARTUP_STDERR_MARKER.length).trim();
  const cleanedHead = head
    .replace(/\[ACP_STARTUP_FAILED\]\s*/g, '')
    .replace(/\s*\(session=[^)\n]*\bcommand=[^)\n]*\)/g, '')
    .trim();
  if (!stderrBody) {
    return cleanedHead || raw;
  }
  const candidateLines = stderrBody
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('at '));
  const bestCause =
    [...candidateLines].reverse().find((line) => STARTUP_ERROR_LINE_PATTERN.test(line)) ??
    candidateLines[candidateLines.length - 1];
  if (!bestCause || cleanedHead.includes(bestCause)) {
    return cleanedHead || bestCause || raw;
  }
  return cleanedHead ? `${cleanedHead}\n${bestCause}` : bestCause;
}

/** Keep the full payload inline without also repeating its readable extract. */
export function buildChatFailedNoticeDetail({
  title,
  action,
  message,
}: Pick<ChatFailedErrorReportInput, 'title' | 'action' | 'message'>): string | undefined {
  const raw = trimmed(message) ? formatInlineChatFailedMessage(message!) : undefined;
  const suggestedAction = trimmed(action);
  return (
    [
      suggestedAction && suggestedAction !== title.trim() && !raw?.includes(suggestedAction)
        ? suggestedAction
        : undefined,
      raw?.trim() !== title.trim() ? raw : undefined,
    ]
      .filter(Boolean)
      .join('\n\n') || undefined
  );
}

/**
 * Builds the clipboard payload for an agent error: identifying fields first,
 * then the raw message. Kept plain text so it pastes into an issue, a chat, or
 * a terminal without mangling.
 */
export function buildChatFailedErrorReport(input: ChatFailedErrorReportInput): string {
  const fields: Array<[string, string | undefined]> = [
    // A single-word `Error:` prefix can be interpreted as a custom URL scheme
    // by clipboard consumers. Keep the report unambiguously plain text.
    ['Error details', trimmed(input.title)],
    ['Reason', trimmed(input.reason)],
    ['Code', trimmed(input.code)],
    ['Session', trimmed(input.sessionId)],
    ['Agent', trimmed(input.agentType)],
    ['Machine', trimmed(input.machineId)],
    ['Suggested action', trimmed(input.action)],
  ];

  const header = fields
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([label, value]) => `${label}: ${value}`)
    .join('\n');

  const message = trimmed(input.message);
  if (!message) {
    return header;
  }
  return header ? `${header}\n\n${message}` : message;
}
