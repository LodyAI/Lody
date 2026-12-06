declare const sanitizedCrossProviderBrand: unique symbol;

/** Brand enforcing that cross-provider text and path outputs pass redaction. */
export type SanitizedCrossProviderText = string & {
  readonly [sanitizedCrossProviderBrand]: true;
};

export const EMPTY_SANITIZED_TEXT = '' as SanitizedCrossProviderText;

export type RawTextSlot =
  | { readonly kind: 'full'; readonly text: string }
  | SplitRawTextSlot;

type SplitRawTextSlot = {
  readonly kind: 'split';
  readonly head: string;
  readonly tail: string;
  readonly tailContext: string;
  readonly startsInsideOpenPem: boolean;
};

/** Extra raw edge context kept before truncation cuts so <=16KB tokens/PEM blocks stay redactable. */
export const RAW_SANITIZE_MARGIN = 20_000;

const MIDDLE_OMITTED_MARKER = '\n... [middle omitted] ...\n';
const PRIVATE_KEY_MARKER_TAIL = 'PRIVATE KEY-----';
const MAX_PRIVATE_KEY_LABEL_LEN = 32;

const WEBHOOK_PATH_SEGMENT_KEYWORDS = new Set([
  'webhook',
  'webhooks',
  'incomingwebhook',
  'incoming-webhook',
  'incoming_webhook',
  'incoming-webhooks',
  'incoming_webhooks',
  'hook',
  'hooks',
  'build_hooks',
  'build-hooks',
  'deploy_hooks',
  'deploy-hooks',
]);

const CREDENTIAL_PATH_SEGMENT_KEYWORDS = new Set([
  'token',
  'tokens',
  'secret',
  'secrets',
  'apikey',
  'api_key',
  'api-key',
  'key',
]);

const DELIMITER_PAIRS: ReadonlyArray<readonly [open: number, close: number]> = [
  [0x28, 0x29],
  [0x5b, 0x5d],
  [0x7b, 0x7d],
];

const HORIZONTAL_WHITESPACE_CODES = new Set([0x20, 0x09, 0x0b, 0x0c, 0xa0, 0x3000]);

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x0a ||
    code === 0x0d ||
    code === 0x85 ||
    code === 0x2028 ||
    code === 0x2029 ||
    HORIZONTAL_WHITESPACE_CODES.has(code)
  );
}

/**
 * Trim only trailing unmatched `)`, `]`, and `}` delimiters from a matched URL
 * or query value so internal pairs like `file(1).pdf` stay covered while outer
 * Markdown `[label](url)` or prose wrappers keep their closing punctuation.
 */
function trimTrailingUnmatchedDelimiters(raw: string): { value: string; suffix: string } {
  const balance = [0, 0, 0];
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    for (let p = 0; p < DELIMITER_PAIRS.length; p += 1) {
      const [open, close] = DELIMITER_PAIRS[p]!;
      if (code === open) balance[p]! += 1;
      else if (code === close) balance[p]! -= 1;
    }
  }
  let end = raw.length;
  while (end > 0) {
    const code = raw.charCodeAt(end - 1);
    let trimmed = false;
    for (let p = 0; p < DELIMITER_PAIRS.length; p += 1) {
      if (code === DELIMITER_PAIRS[p]![1] && balance[p]! < 0) {
        balance[p]! += 1;
        end -= 1;
        trimmed = true;
        break;
      }
    }
    if (!trimmed) break;
  }
  return end === raw.length
    ? { value: raw, suffix: '' }
    : { value: raw.slice(0, end), suffix: raw.slice(end) };
}

function matchPrivateKeyMarkerAt(
  text: string,
  prefix: string,
  start: number
): { start: number; end: number } | null {
  const labelStart = start + prefix.length;
  const tailStart = text.indexOf(PRIVATE_KEY_MARKER_TAIL, labelStart);
  if (tailStart < 0 || tailStart - labelStart > MAX_PRIVATE_KEY_LABEL_LEN) {
    return null;
  }
  for (let i = labelStart; i < tailStart; i += 1) {
    const code = text.charCodeAt(i);
    const valid =
      code === 0x20 || (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a);
    if (!valid) return null;
  }
  return { start, end: tailStart + PRIVATE_KEY_MARKER_TAIL.length };
}

function findPrivateKeyMarker(
  text: string,
  kind: 'BEGIN' | 'END',
  fromIndex = 0
): { start: number; end: number } | null {
  const prefix = `-----${kind} `;
  let cursor = fromIndex;
  while (cursor < text.length) {
    const start = text.indexOf(prefix, cursor);
    if (start < 0) return null;
    const marker = matchPrivateKeyMarkerAt(text, prefix, start);
    if (marker) return marker;
    cursor = start + prefix.length;
  }
  return null;
}

function isOffsetInsideOpenPrivateKeyPem(text: string, offset: number): boolean {
  let searchFrom = offset;
  while (searchFrom >= 0) {
    const start = text.lastIndexOf('-----BEGIN ', searchFrom);
    if (start < 0) return false;
    const beginMarker = matchPrivateKeyMarkerAt(text, '-----BEGIN ', start);
    if (beginMarker && beginMarker.start < offset) {
      const endMarker = findPrivateKeyMarker(text, 'END', beginMarker.end);
      return !endMarker || endMarker.end > offset;
    }
    if (start === 0) return false;
    searchFrom = start - 1;
  }
  return false;
}

/**
 * Sweep any unclosed or oversized (>16KB) private-key PEM blocks linearly after
 * regex redaction. When scanning a split tail chunk, `allowOrphanLeadingEnd`
 * also strips leading content up to an unmatched END marker (or returns empty
 * when `startsInsideOpenPem` confirms the chunk lies completely inside an open PEM).
 */
function sweepRemainingPrivateKeyPems(
  text: string,
  options?: { allowOrphanLeadingEnd?: boolean; startsInsideOpenPem?: boolean }
): string {
  let current = text;
  const allowOrphanLeadingEnd = options?.allowOrphanLeadingEnd === true;
  const startsInsideOpenPem = options?.startsInsideOpenPem === true;

  if (allowOrphanLeadingEnd) {
    const firstEnd = findPrivateKeyMarker(current, 'END', 0);
    const firstBegin = findPrivateKeyMarker(current, 'BEGIN', 0);
    if (firstEnd && (startsInsideOpenPem || !firstBegin || firstEnd.start < firstBegin.start)) {
      current = `[REDACTED PRIVATE KEY]${current.slice(firstEnd.end)}`;
    } else if (startsInsideOpenPem) {
      return '';
    }
  }

  let begin = findPrivateKeyMarker(current, 'BEGIN', 0);
  if (!begin) return current;

  const chunks: string[] = [];
  let copiedUpTo = 0;
  while (begin) {
    chunks.push(current.slice(copiedUpTo, begin.start), '[REDACTED PRIVATE KEY]');
    const end = findPrivateKeyMarker(current, 'END', begin.end);
    if (!end) {
      return chunks.join('');
    }
    copiedUpTo = end.end;
    begin = findPrivateKeyMarker(current, 'BEGIN', copiedUpTo);
  }
  chunks.push(current.slice(copiedUpTo));
  return chunks.join('');
}

function looksLikePathCredentialSegment(segment: string): boolean {
  if (segment.length < 16) return false;
  let hasLower = false;
  let hasUpper = false;
  let hasDigit = false;
  let allHex = true;
  for (let i = 0; i < segment.length; i += 1) {
    const code = segment.charCodeAt(i);
    if (code >= 0x61 && code <= 0x7a) {
      hasLower = true;
      if (code > 0x66) allHex = false;
    } else if (code >= 0x41 && code <= 0x5a) {
      hasUpper = true;
      if (code > 0x46) allHex = false;
    } else if (code >= 0x30 && code <= 0x39) {
      hasDigit = true;
    } else {
      allHex = false;
    }
  }
  if (allHex && segment.length >= 24) return true;
  const classCount = Number(hasLower) + Number(hasUpper) + Number(hasDigit);
  return classCount >= 2;
}

function isPathCredentialUrl(host: string, pathname: string): boolean {
  if (pathname.length <= 1) return false;
  if (
    host.startsWith('hooks.') ||
    host.startsWith('hook.') ||
    host.startsWith('webhook.') ||
    host.includes('.webhook.')
  ) {
    return true;
  }
  if (
    (host === 'discord.com' ||
      host.endsWith('.discord.com') ||
      host === 'discordapp.com' ||
      host.endsWith('.discordapp.com')) &&
    /^\/api(?:\/v\d+)?\/webhooks\/[^/]+\/[^/]+/i.test(pathname)
  ) {
    return true;
  }
  if (host === 'api.telegram.org' && /^\/(?:file\/)?bot\d+:[^/]+/i.test(pathname)) {
    return true;
  }
  if (
    (host === 'outlook.office.com' || host === 'outlook.office365.com') &&
    /^\/webhook(?:b2)?\/[^/]+/i.test(pathname)
  ) {
    return true;
  }
  if (
    (host === 'open.feishu.cn' || host === 'open.larksuite.com') &&
    /^\/open-apis\/bot\/v\d+\/hook\/[^/]+/i.test(pathname)
  ) {
    return true;
  }
  if (host === 'api.netlify.com' && /^\/build_hooks\/[^/]+/i.test(pathname)) {
    return true;
  }
  if (host === 'api.vercel.com' && /^\/v\d+\/integrations\/deploy\/[^/]+/i.test(pathname)) {
    return true;
  }
  if (host === 'maker.ifttt.com' && /\/with\/key\/[^/]+/i.test(pathname)) {
    return true;
  }

  const segments = pathname.split('/');
  let sawKeyword = false;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (!seg) continue;
    const lower = seg.toLowerCase();
    if (WEBHOOK_PATH_SEGMENT_KEYWORDS.has(lower) || CREDENTIAL_PATH_SEGMENT_KEYWORDS.has(lower)) {
      sawKeyword = true;
      continue;
    }
    if (sawKeyword && looksLikePathCredentialSegment(seg)) {
      return true;
    }
  }
  return false;
}

/**
 * Redact path-bearing credential URLs (such as webhook and bot endpoints whose
 * capability secret lives in the path) and optionally strip query/fragment values
 * on cross-provider boundaries.
 */
function redactCredentialUrls(text: string, stripQueryAndFragment: boolean): string {
  return text.replace(/\b[a-z][a-z0-9+.-]{0,23}:\/\/[^\s'"`<>]+/gi, (rawUrl) => {
    const { value: url, suffix } = trimTrailingUnmatchedDelimiters(rawUrl);
    const schemeSep = url.indexOf('://');
    const queryIndex = url.indexOf('?');
    const hashIndex = url.indexOf('#');
    const cutIndex =
      queryIndex < 0 ? hashIndex : hashIndex < 0 ? queryIndex : Math.min(queryIndex, hashIndex);
    const baseUrl = cutIndex < 0 ? url : url.slice(0, cutIndex);
    const firstSlash = baseUrl.indexOf('/', schemeSep + 3);
    if (firstSlash >= 0 && firstSlash < baseUrl.length - 1) {
      const authority = baseUrl.slice(schemeSep + 3, firstSlash);
      const atIndex = authority.lastIndexOf('@');
      const hostPort = atIndex < 0 ? authority : authority.slice(atIndex + 1);
      const host = hostPort.replace(/:\d+$/, '').toLowerCase();
      const pathname = baseUrl.slice(firstSlash);
      if (isPathCredentialUrl(host, pathname)) {
        return `${url.slice(0, firstSlash)}/***${suffix}`;
      }
    }
    if (stripQueryAndFragment && cutIndex >= 0) {
      return `${url.slice(0, cutIndex)}${url[cutIndex]}***${suffix}`;
    }
    return rawUrl;
  });
}

/**
 * Apply best-effort pattern redaction for common credential formats in free text.
 * Cross-provider safety relies primarily on structural exclusion of raw tool bodies,
 * command arguments, terminal output, and thoughts rather than regex completeness.
 *
 * Also used by `conversation-markdown.ts`, which renders the same history for
 * the clipboard.
 */
export function redactSensitiveTokens(text: string): string {
  let output = text;

  output = output.replace(/\b(gh[pousr]_)([A-Za-z0-9]{20,})\b/g, '$1***');
  output = output.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, 'github_pat_***');
  output = output.replace(
    /\b(xox(?:[baprs]-|e(?:\.xox[bp])?-)|xapp-\d+-)[A-Za-z0-9_-]{10,}\b/g,
    '$1***'
  );
  output = output.replace(
    /\b([sr]k_(?:live|test)_|whsec_|gl(?:pat|ptt|dt|rt|oas|imt|ft|cbt|soat)-|npm_|pypi-|hf_|gsk_|xai-|pplx-|r8_|lin_api_|dop_v1_|doo_v1_|dor_v1_|sbp_|sb_secret_|pscale_(?:tkn|pw|oauth)_|vcp_|vca_|vck_|rnd_|napi_|re_|shpat_|shpca_|shppa_|shpss_|sq0atp-|sq0csp-|sntrys_|sntryu_|figd_|ntn_|dckr_pat_|rubygems_|fm2_|fo1_|GOCSPX-|ATBB|ATATT3xFfGF0)[A-Za-z0-9+/=_-]{16,}/g,
    '$1***'
  );
  output = output.replace(
    /\b(hvs\.|hvb\.|atlasv1\.|ya29\.)[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]+)*/g,
    '$1***'
  );
  output = output.replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, 'AIza***');
  output = output.replace(/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{20,}\b/g, 'SG.***');
  output = output.replace(
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    '[REDACTED JWT]'
  );
  output = output.replace(/\bPMAK-[0-9a-f]{24}-[0-9a-f]{34}\b/gi, 'PMAK-***');
  output = output.replace(/\bAGE-SECRET-KEY-1[0-9A-Z]{40,}\b/gi, 'AGE-SECRET-KEY-***');
  output = output.replace(/\b\d{8,12}:AA[A-Za-z0-9_-]{30,}\b/g, '[REDACTED TELEGRAM TOKEN]');
  output = output.replace(/\bBearer\s+[A-Za-z0-9\-_.~+/=]{20,}/gi, 'Bearer ***');
  output = output.replace(/\bBasic\s+[A-Za-z0-9+/=]{12,}/gi, 'Basic ***');
  output = output.replace(
    /\b((?:authorization\s*:\s*(?:token|api[-_]?key|bot)|x-api-key\s*:|x-auth-token\s*:|x-access-token\s*:|x-secret-key\s*:)\s*)([A-Za-z0-9\-_.~+/=]{12,})/gi,
    '$1***'
  );
  output = output.replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, 'sk-***');
  output = output.replace(/\b(AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g, '$1***');
  output = output.replace(
    /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]{1,16384}?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g,
    '[REDACTED PRIVATE KEY]'
  );
  output = output.replace(/\b([a-z][a-z0-9+.-]{0,23}:\/\/)[^/\s'"`<>]+@/gi, '$1***@');
  output = output.replace(
    /([?&](?:x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential)|sig|signature|token|access_token|id_token|refresh_token|api_key|apikey|key|auth|auth_key|secret|password|passwd|pwd|jwt|session|sas|ossaccesskeyid|q-signature)=)([^?&#\s'"`<>]+)/gi,
    (_match, prefix: string, value: string) => {
      const { suffix } = trimTrailingUnmatchedDelimiters(value);
      return `${prefix}***${suffix}`;
    }
  );
  output = redactCredentialUrls(output, false);
  output = output.replace(
    /\bhooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers)\/[^\s'"`<>]+/gi,
    (rawMatch) => {
      const { value, suffix } = trimTrailingUnmatchedDelimiters(rawMatch);
      const firstSlash = value.indexOf('/');
      return `${value.slice(0, firstSlash + 1)}***${suffix}`;
    }
  );
  output = output.replace(
    /(^|[\s,{;(])(["']?(?:[A-Za-z][A-Za-z0-9_-]{0,48}[_-])?(?:secret(?:_?access)?_?key|api_?key|api_?token|auth_?token|access_?token|refresh_?token|signing_?secret|client_?secret|webhook_?secret|private_?key|app_?secret|bot_?token|session_?secret|password|passwd)["']?\s*[:=]\s*["']?)([^\s'"`<>),;\]}]+)(["']?)/gi,
    (full, lead: string, prefix: string, value: string, quote: string) => {
      if (
        value.length < 12 ||
        value.includes('***') ||
        value.includes('[REDACTED') ||
        value.includes('://') ||
        /^(?:\$|process\.env\.|import\.meta\.|env\.|os\.environ|config\.|vault:|op:\/\/)/i.test(
          value
        )
      ) {
        return full;
      }
      return `${lead}${prefix}***${quote}`;
    }
  );

  return output;
}

/**
 * Insert a word-joiner after a line-leading slash in a single linear pass without
 * crossing line breaks, preventing multi-line whitespace backtracking.
 */
function escapeLeadingSlashCommands(text: string): string {
  let chunks: string[] | null = null;
  let copiedUpTo = 0;
  let lineStart = 0;
  const len = text.length;

  while (lineStart <= len) {
    const nl = text.indexOf('\n', lineStart);
    const lineEnd = nl === -1 ? len : nl;
    let cursor = lineStart;
    while (cursor < lineEnd && HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(cursor))) {
      cursor += 1;
    }
    if (cursor < lineEnd && text.charCodeAt(cursor) === 0x2f) {
      chunks ??= [];
      chunks.push(text.slice(copiedUpTo, cursor + 1), '\u2060');
      copiedUpTo = cursor + 1;
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }

  if (!chunks) return text;
  chunks.push(text.slice(copiedUpTo));
  return chunks.join('');
}

function sanitizeCrossProviderBody(text: string): SanitizedCrossProviderText {
  const redacted = sweepRemainingPrivateKeyPems(redactSensitiveTokens(text));
  return escapeLeadingSlashCommands(redactCredentialUrls(redacted, true)) as SanitizedCrossProviderText;
}

export function sanitizeCrossProviderInline(text: string): SanitizedCrossProviderText {
  const redacted = sweepRemainingPrivateKeyPems(redactSensitiveTokens(text));
  return redactCredentialUrls(redacted, true) as SanitizedCrossProviderText;
}

function splitRawForCap(rawText: string, cap: number): SplitRawTextSlot {
  let headEnd = Math.min(
    rawText.length,
    Math.max(1, Math.ceil(cap * 0.45)) + RAW_SANITIZE_MARGIN
  );
  if (headEnd < rawText.length && !isWhitespaceCode(rawText.charCodeAt(headEnd))) {
    while (headEnd > 0 && !isWhitespaceCode(rawText.charCodeAt(headEnd - 1))) {
      headEnd -= 1;
    }
  }

  let tailStart = Math.max(
    0,
    rawText.length - (Math.max(1, Math.floor(cap * 0.55)) + RAW_SANITIZE_MARGIN)
  );
  if (tailStart > 0 && !isWhitespaceCode(rawText.charCodeAt(tailStart - 1))) {
    while (tailStart < rawText.length && !isWhitespaceCode(rawText.charCodeAt(tailStart))) {
      tailStart += 1;
    }
  }
  let tailContext = '';
  if (tailStart > 0 && tailStart < rawText.length) {
    let wsStart = tailStart;
    while (wsStart > 0 && isWhitespaceCode(rawText.charCodeAt(wsStart - 1))) {
      wsStart -= 1;
    }
    let tailBodyStart = tailStart;
    while (tailBodyStart < rawText.length && isWhitespaceCode(rawText.charCodeAt(tailBodyStart))) {
      tailBodyStart += 1;
    }
    tailContext = rawText.slice(Math.max(0, wsStart - 64), wsStart);
    tailStart = tailBodyStart;
  }

  return {
    kind: 'split',
    head: rawText.slice(0, headEnd),
    tail: tailStart < rawText.length ? rawText.slice(tailStart) : '',
    tailContext,
    startsInsideOpenPem: isOffsetInsideOpenPrivateKeyPem(rawText, tailStart),
  };
}

export function captureRawForCap(rawText: string, cap: number): RawTextSlot {
  if (rawText.length <= cap + RAW_SANITIZE_MARGIN * 2) {
    return { kind: 'full', text: rawText };
  }
  return splitRawForCap(rawText, cap);
}

function joinAroundMiddleMarker(
  head: string,
  tail: string,
  maxChars: number
): SanitizedCrossProviderText {
  if (maxChars <= 0) return EMPTY_SANITIZED_TEXT;
  if (!head && !tail) {
    return MIDDLE_OMITTED_MARKER.trim().slice(0, maxChars) as SanitizedCrossProviderText;
  }
  if (!tail) {
    const trailer = MIDDLE_OMITTED_MARKER.trimEnd();
    if (maxChars <= trailer.length + 1) {
      return head.slice(0, maxChars) as SanitizedCrossProviderText;
    }
    return `${head.slice(0, Math.max(0, maxChars - trailer.length))}${trailer}` as SanitizedCrossProviderText;
  }
  if (!head) {
    const leader = MIDDLE_OMITTED_MARKER.trimStart();
    if (maxChars <= leader.length + 1) {
      return tail.slice(-maxChars) as SanitizedCrossProviderText;
    }
    const tailOutCap = maxChars - leader.length;
    return `${leader}${tailOutCap > 0 ? tail.slice(-tailOutCap) : ''}` as SanitizedCrossProviderText;
  }
  if (maxChars <= MIDDLE_OMITTED_MARKER.length + 16) {
    return head.slice(0, maxChars) as SanitizedCrossProviderText;
  }
  const available = maxChars - MIDDLE_OMITTED_MARKER.length;
  const headOutCap = Math.ceil(available / 2);
  const tailOutCap = available - headOutCap;
  return `${head.slice(0, headOutCap)}${MIDDLE_OMITTED_MARKER}${tailOutCap > 0 ? tail.slice(-tailOutCap) : ''}` as SanitizedCrossProviderText;
}

export function middleTruncateSanitized(
  text: SanitizedCrossProviderText,
  maxLen: number
): SanitizedCrossProviderText {
  if (text.length <= maxLen) return text;
  return joinAroundMiddleMarker(text, text, maxLen);
}

export function sanitizeBoundedCrossProviderBody(
  slot: RawTextSlot,
  maxChars: number
): { text: SanitizedCrossProviderText; wasMiddleTruncated: boolean } {
  if (maxChars <= 0) {
    return { text: EMPTY_SANITIZED_TEXT, wasMiddleTruncated: true };
  }
  if (slot.kind === 'full' && slot.text.length <= maxChars + RAW_SANITIZE_MARGIN * 2) {
    const sanitized = sanitizeCrossProviderBody(slot.text);
    const truncated = middleTruncateSanitized(sanitized, maxChars);
    return {
      text: truncated,
      wasMiddleTruncated: truncated.length < sanitized.length,
    };
  }
  const split = slot.kind === 'split' ? slot : splitRawForCap(slot.text, maxChars);
  let rawTail = split.tail;

  if (rawTail && split.tailContext) {
    let firstWs = 0;
    while (firstWs < rawTail.length && !isWhitespaceCode(rawTail.charCodeAt(firstWs))) {
      firstWs += 1;
    }
    const firstToken = rawTail.slice(0, firstWs);
    if (firstToken) {
      const contextTriggersRedaction =
        /\b(?:bearer|basic)$/i.test(split.tailContext) ||
        redactSensitiveTokens(`${split.tailContext} ${firstToken}`) !==
          `${redactSensitiveTokens(split.tailContext)} ${redactSensitiveTokens(firstToken)}`;
      if (contextTriggersRedaction) {
        rawTail = firstWs < rawTail.length ? rawTail.slice(firstWs) : '';
      }
    }
  }

  const sanitizedHead = split.head ? sanitizeCrossProviderBody(split.head) : EMPTY_SANITIZED_TEXT;

  let sanitizedTail = '';
  if (rawTail) {
    sanitizedTail = sweepRemainingPrivateKeyPems(redactSensitiveTokens(rawTail), {
      allowOrphanLeadingEnd: true,
      startsInsideOpenPem: split.startsInsideOpenPem,
    });
    if (sanitizedTail) {
      sanitizedTail = escapeLeadingSlashCommands(redactCredentialUrls(sanitizedTail, true));
    }
  }

  return {
    text: joinAroundMiddleMarker(sanitizedHead, sanitizedTail, maxChars),
    wasMiddleTruncated: true,
  };
}

export function formatLabeledSanitizedBlock(
  role: 'user' | 'assistant',
  parts: readonly SanitizedCrossProviderText[]
): SanitizedCrossProviderText {
  const label = role === 'user' ? '[User]' : '[Assistant]';
  return `${label}\n${parts.join('\n\n')}\n\n` as SanitizedCrossProviderText;
}
