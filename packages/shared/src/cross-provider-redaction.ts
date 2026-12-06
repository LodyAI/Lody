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

type SensitiveKeyKind = 'authorization' | 'cookie' | 'header_secret' | 'secret_field';

type SensitiveValueSpan = {
  readonly keyStart: number;
  readonly guardStart: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly closingEnd: number;
  readonly isQuoted: boolean;
};

type QuoteStyle = 'escaped_double' | '"' | "'" | '`' | 'unquoted';

type ParsedKey =
  | {
      readonly kind: 'key';
      readonly rawKey: string;
      readonly keyStart: number;
      readonly afterKey: number;
      readonly quoteStyle: QuoteStyle;
      readonly inBracket: boolean;
      readonly isCurlHeader: boolean;
      readonly curlColonPos: number;
    }
  | { readonly kind: 'skip'; readonly nextIndex: number };

const MAX_SENSITIVE_KEY_LEN = 64;

const BOOLEAN_PREDICATE_PREFIXES = new Set([
  'is',
  'has',
  'use',
  'with',
  'enable',
  'enabled',
  'allow',
  'require',
  'requires',
  'show',
  'hide',
  'redact',
  'mask',
]);

const KEY_QUALIFIERS = new Set([
  'api',
  'xapi',
  'secret',
  'auth',
  'private',
  'signing',
  'encryption',
  'master',
  'functions',
  'subscription',
  'client',
]);

const SECRET_FIELD_LAST_WORDS = new Set([
  'password',
  'passwd',
  'passphrase',
  'secret',
  'apikey',
  'apitoken',
  'apisecret',
  'authtoken',
  'authkey',
  'authsecret',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'bearertoken',
  'clientsecret',
  'webhooksecret',
  'signingsecret',
  'privatekey',
  'secretkey',
  'secretaccesskey',
  'appsecret',
  'bottoken',
  'sessionsecret',
  'sessiontoken',
  'csrftoken',
  'xsrftoken',
  'securitytoken',
  'encryptionkey',
  'masterkey',
]);

const HEADER_SECRET_LAST_WORDS = new Set([
  'secret',
  'token',
  'apikey',
  'auth',
  'password',
  'passwd',
]);

const TOKEN_QUALIFIERS = new Set([
  'api',
  'xapi',
  'auth',
  'access',
  'refresh',
  'id',
  'bearer',
  'bot',
  'session',
  'csrf',
  'xsrf',
  'security',
  'oauth',
  'secret',
  'private',
  'pat',
  'vault',
  'x',
  'user',
  'app',
  'client',
  'service',
  'admin',
  'github',
  'gitlab',
  'slack',
  'npm',
  'pypi',
  'cloudflare',
  'vercel',
  'netlify',
  'heroku',
  'supabase',
  'stripe',
  'openai',
  'anthropic',
  'hf',
  'huggingface',
  'aws',
  'gcp',
  'azure',
  'google',
  'discord',
  'telegram',
  'feishu',
  'lark',
  'linear',
  'notion',
  'figma',
  'docker',
  'sentry',
  'datadog',
  'twilio',
  'sendgrid',
  'resend',
  'postmark',
  'mailgun',
  'shopify',
  'square',
  'atlassian',
  'jira',
  'bitbucket',
  'digitalocean',
  'render',
  'fly',
  'railway',
  'planetscale',
  'turso',
  'upstash',
  'neon',
  'algolia',
  'clerk',
  'auth0',
  'okta',
  'firebase',
  'mcp',
  'lody',
]);

const PASS_QUALIFIERS = new Set([
  'db',
  'database',
  'smtp',
  'imap',
  'pop',
  'ftp',
  'sftp',
  'ssh',
  'redis',
  'mysql',
  'pg',
  'postgres',
  'mongo',
  'mongodb',
  'auth',
  'user',
  'admin',
  'proxy',
  'basic',
  'mail',
  'email',
  'root',
  'app',
  'client',
  'keystore',
  'truststore',
]);

const UNQUOTED_NON_SECRET_LITERALS = new Set([
  'null',
  'undefined',
  'true',
  'false',
  'string',
  'number',
  'boolean',
  'unknown',
  'any',
  'never',
  'void',
  'object',
  'required',
  'optional',
  'none',
  'empty',
  'invalid',
  'expired',
  'missing',
  'redacted',
  'hidden',
  'masked',
]);

const SINGLE_TOKEN_AUTH_SCHEMES = new Set([
  'bearer',
  'basic',
  'token',
  'apikey',
  'api-key',
  'api_key',
  'bot',
  'dpop',
  'negotiate',
  'ntlm',
]);

const MULTIPART_AUTH_SCHEMES = new Set([
  'aws4-hmac-sha256',
  'digest',
  'oauth',
  'hawk',
  'mac',
  'vapid',
  'signature',
  'scram-sha-256',
  'scram-sha-1',
  'hoba',
  'mutual',
]);

const UNQUOTED_STOP_CODES = new Set([
  0x22, 0x27, 0x60, 0x3c, 0x3e, 0x29, 0x2c, 0x3b, 0x5d, 0x7d,
]);

const SAFE_CODE_REF_RE =
  /^(?:(?:Bearer|Basic|Token|Api[-_]?Key|Bot)\s+)?(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^}\r\n]+\}|(?:process\.env|import\.meta\.env|env|config)\.[A-Za-z0-9_.[\]'"-]+|os\.(?:environ(?:\[[^\]\r\n]+\]|\.get\([^)\r\n]+\))|getenv\([^)\r\n]+\))|(?:vault:|op:\/\/)[^\s\r\n]+|\{\{[^}\r\n]+\}\}|<[A-Za-z][A-Za-z0-9_.:-]{1,63}>|%[A-Za-z_][A-Za-z0-9_]*%)$/i;

const ALREADY_REDACTED_VALUE_RE =
  /^(?:(?:Bearer|Basic|Token|Api[-_]?Key|Bot)\s+)?(?:[A-Za-z0-9._-]{0,24}\*{3}|\[REDACTED[^\]\r\n]*\])$/i;

const OS_ENV_CALL_PREFIX_RE =
  /^os\.(?:environ(?:\[[^\]\r\n]+\]|\.get\([^)\r\n]+\))|getenv\([^)\r\n]+\))/;

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isUpperAscii(code: number): boolean {
  return code >= 0x41 && code <= 0x5a;
}

function isLowerOrDigitAscii(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39);
}

function isLowerAscii(code: number): boolean {
  return code >= 0x61 && code <= 0x7a;
}

function isKeyBodyCode(code: number): boolean {
  return isAsciiLetter(code) || (code >= 0x30 && code <= 0x39) || code === 0x5f || code === 0x2d;
}

function isUnquotedKeyBoundary(text: string, pos: number): boolean {
  if (pos === 0) return true;
  const prev = text.charCodeAt(pos - 1);
  return (
    isWhitespaceCode(prev) ||
    prev === 0x7b ||
    prev === 0x2c ||
    prev === 0x3b ||
    prev === 0x28 ||
    prev === 0x2e ||
    prev === 0x5b
  );
}

function isCurlLeadBoundary(text: string, pos: number): boolean {
  if (pos === 0) return true;
  const prev = text.charCodeAt(pos - 1);
  return (
    isWhitespaceCode(prev) ||
    prev === 0x5b ||
    prev === 0x28 ||
    prev === 0x2c ||
    prev === 0x3b ||
    prev === 0x3d ||
    prev === 0x3a ||
    (pos >= 2 && text.charCodeAt(pos - 2) === 0x2d && prev === 0x48)
  );
}

function splitKeyWords(rawKey: string): string[] {
  if (rawKey.length < 2 || rawKey.length > MAX_SENSITIVE_KEY_LEN) return [];
  if (!isAsciiLetter(rawKey.charCodeAt(0))) return [];
  for (let i = 1; i < rawKey.length; i += 1) {
    if (!isKeyBodyCode(rawKey.charCodeAt(i))) return [];
  }

  const words: string[] = [];
  let wordStart = 0;
  for (let i = 0; i < rawKey.length; i += 1) {
    const code = rawKey.charCodeAt(i);
    if (code === 0x5f || code === 0x2d) {
      if (i > wordStart) words.push(rawKey.slice(wordStart, i).toLowerCase());
      wordStart = i + 1;
      continue;
    }
    if (i > wordStart && isUpperAscii(code)) {
      const prev = rawKey.charCodeAt(i - 1);
      const next = i + 1 < rawKey.length ? rawKey.charCodeAt(i + 1) : 0;
      if (isLowerOrDigitAscii(prev) || (isUpperAscii(prev) && isLowerAscii(next))) {
        words.push(rawKey.slice(wordStart, i).toLowerCase());
        wordStart = i;
      }
    }
  }
  if (wordStart < rawKey.length) {
    words.push(rawKey.slice(wordStart).toLowerCase());
  }
  return words;
}

function classifySensitiveKey(rawKey: string): SensitiveKeyKind | null {
  const words = splitKeyWords(rawKey);
  if (words.length === 0) return null;

  if (words.length === 2 && BOOLEAN_PREDICATE_PREFIXES.has(words[0]!)) {
    return null;
  }

  const last = words[words.length - 1]!;
  const prev = words.length >= 2 ? words[words.length - 2]! : '';
  const prev2 = words.length >= 3 ? words[words.length - 3]! : '';

  if (
    (words.length === 1 && last === 'authorization') ||
    (words.length === 2 && words[0] === 'proxy' && last === 'authorization')
  ) {
    return 'authorization';
  }

  if (
    (words.length === 1 && last === 'cookie') ||
    (words.length === 2 && words[0] === 'set' && last === 'cookie')
  ) {
    return 'cookie';
  }

  if (words[0] === 'x') {
    if (HEADER_SECRET_LAST_WORDS.has(last)) return 'header_secret';
    if (last === 'key' && (words.length === 2 || KEY_QUALIFIERS.has(prev))) {
      return 'header_secret';
    }
  }

  if (SECRET_FIELD_LAST_WORDS.has(last)) return 'secret_field';
  if (last === 'key' && (KEY_QUALIFIERS.has(prev) || (prev === 'access' && prev2 === 'secret'))) {
    return 'secret_field';
  }
  if (last === 'token' && TOKEN_QUALIFIERS.has(prev)) return 'secret_field';
  if (last === 'pass' && PASS_QUALIFIERS.has(prev)) return 'secret_field';

  return null;
}

function shouldRedactQuotedValue(rawVal: string): boolean {
  const trimmed = rawVal.trim();
  if (!trimmed) return false;
  if (trimmed.length <= 256 && SAFE_CODE_REF_RE.test(trimmed)) return false;
  if (trimmed.length <= 128 && ALREADY_REDACTED_VALUE_RE.test(trimmed)) return false;
  return true;
}

function hasDigitOrTokenSymbol(tok: string): boolean {
  for (let i = 0; i < tok.length; i += 1) {
    const code = tok.charCodeAt(i);
    if (
      (code >= 0x30 && code <= 0x39) ||
      code === 0x2d ||
      code === 0x5f ||
      code === 0x2b ||
      code === 0x2f ||
      code === 0x3d
    ) {
      return true;
    }
  }
  return false;
}

function shouldRedactUnquotedToken(tok: string, isHeader: boolean): boolean {
  if (!tok) return false;
  if (tok.length <= 256 && SAFE_CODE_REF_RE.test(tok)) return false;
  if (tok.length <= 128 && ALREADY_REDACTED_VALUE_RE.test(tok)) return false;
  if (UNQUOTED_NON_SECRET_LITERALS.has(tok.toLowerCase())) return false;
  if (tok.length >= 12) return true;
  return isHeader && tok.length >= 6 && hasDigitOrTokenSymbol(tok);
}

function skipWs(text: string, pos: number, allowNewlines: boolean): number {
  let cursor = pos;
  while (cursor < text.length) {
    const code = text.charCodeAt(cursor);
    if (allowNewlines ? isWhitespaceCode(code) : HORIZONTAL_WHITESPACE_CODES.has(code)) {
      cursor += 1;
    } else {
      break;
    }
  }
  return cursor;
}

function scanKeyChars(text: string, start: number): number {
  if (start >= text.length || !isAsciiLetter(text.charCodeAt(start))) return start;
  let cursor = start + 1;
  while (
    cursor < text.length &&
    cursor - start <= MAX_SENSITIVE_KEY_LEN &&
    isKeyBodyCode(text.charCodeAt(cursor))
  ) {
    cursor += 1;
  }
  return cursor;
}

function parseKeyAt(text: string, i: number): ParsedKey | null {
  const ch = text.charCodeAt(i);

  if (ch === 0x5c && i + 1 < text.length && text.charCodeAt(i + 1) === 0x22) {
    if (i > 0 && isKeyBodyCode(text.charCodeAt(i - 1))) return null;
    const kStart = i + 2;
    const kEnd = scanKeyChars(text, kStart);
    const len = kEnd - kStart;
    if (len < 2 || len > MAX_SENSITIVE_KEY_LEN) return null;
    if (kEnd + 1 < text.length && text.charCodeAt(kEnd) === 0x5c && text.charCodeAt(kEnd + 1) === 0x22) {
      return {
        kind: 'key',
        rawKey: text.slice(kStart, kEnd),
        keyStart: i,
        afterKey: kEnd + 2,
        quoteStyle: 'escaped_double',
        inBracket: i > 0 && text.charCodeAt(i - 1) === 0x5b,
        isCurlHeader: false,
        curlColonPos: -1,
      };
    }
    return null;
  }

  if (ch === 0x22 || ch === 0x27 || ch === 0x60) {
    const q = ch === 0x22 ? '"' : ch === 0x27 ? "'" : '`';
    const inBracket = i > 0 && text.charCodeAt(i - 1) === 0x5b;
    const kStart = i + 1;
    const kEnd = scanKeyChars(text, kStart);
    const len = kEnd - kStart;
    if (len < 2 || len > MAX_SENSITIVE_KEY_LEN) return null;
    if (kEnd < text.length && text.charCodeAt(kEnd) === ch) {
      return {
        kind: 'key',
        rawKey: text.slice(kStart, kEnd),
        keyStart: i,
        afterKey: kEnd + 1,
        quoteStyle: q,
        inBracket,
        isCurlHeader: false,
        curlColonPos: -1,
      };
    }
    if ((q === '"' || q === "'") && !inBracket && isCurlLeadBoundary(text, i)) {
      const colonPos = skipWs(text, kEnd, false);
      if (
        colonPos < text.length &&
        text.charCodeAt(colonPos) === 0x3a &&
        text.charCodeAt(colonPos + 1) !== 0x3a
      ) {
        const rawKey = text.slice(kStart, kEnd);
        if (classifySensitiveKey(rawKey) !== null) {
          return {
            kind: 'key',
            rawKey,
            keyStart: i,
            afterKey: kEnd,
            quoteStyle: q,
            inBracket: false,
            isCurlHeader: true,
            curlColonPos: colonPos,
          };
        }
        return { kind: 'skip', nextIndex: colonPos + 1 };
      }
    }
    return null;
  }

  if (isUnquotedKeyBoundary(text, i) && isAsciiLetter(ch)) {
    let kEnd = i + 1;
    while (kEnd < text.length && isKeyBodyCode(text.charCodeAt(kEnd))) {
      kEnd += 1;
    }
    const len = kEnd - i;
    if (len < 2 || len > MAX_SENSITIVE_KEY_LEN) {
      return { kind: 'skip', nextIndex: kEnd };
    }
    return {
      kind: 'key',
      rawKey: text.slice(i, kEnd),
      keyStart: i,
      afterKey: kEnd,
      quoteStyle: 'unquoted',
      inBracket: false,
      isCurlHeader: false,
      curlColonPos: -1,
    };
  }

  return null;
}

function matchQuotedToken(
  text: string,
  pos: number,
  quoteStyle: 'escaped_double' | '"' | "'" | '`'
): { value: string; end: number } | null {
  if (quoteStyle === 'escaped_double') {
    if (pos + 1 >= text.length || text.charCodeAt(pos) !== 0x5c || text.charCodeAt(pos + 1) !== 0x22) {
      return null;
    }
    const start = pos + 2;
    let cursor = start;
    while (cursor < text.length && cursor - start <= MAX_SENSITIVE_KEY_LEN) {
      if (
        cursor + 1 < text.length &&
        text.charCodeAt(cursor) === 0x5c &&
        text.charCodeAt(cursor + 1) === 0x22
      ) {
        return { value: text.slice(start, cursor), end: cursor + 2 };
      }
      if (!isKeyBodyCode(text.charCodeAt(cursor))) return null;
      cursor += 1;
    }
    return null;
  }
  const qCode = quoteStyle.charCodeAt(0);
  if (pos >= text.length || text.charCodeAt(pos) !== qCode) return null;
  const start = pos + 1;
  let cursor = start;
  while (cursor < text.length && cursor - start <= MAX_SENSITIVE_KEY_LEN) {
    if (text.charCodeAt(cursor) === qCode) {
      return { value: text.slice(start, cursor), end: cursor + 1 };
    }
    if (!isKeyBodyCode(text.charCodeAt(cursor))) return null;
    cursor += 1;
  }
  return null;
}

function tryMatchHarValueColon(
  text: string,
  afterKey: number,
  quoteStyle: QuoteStyle
): { kind: SensitiveKeyKind; sepPos: number } | null {
  if (quoteStyle === 'unquoted') return null;
  const colon1 = skipWs(text, afterKey, true);
  if (
    colon1 >= text.length ||
    text.charCodeAt(colon1) !== 0x3a ||
    text.charCodeAt(colon1 + 1) === 0x3a
  ) {
    return null;
  }
  const val1Pos = skipWs(text, colon1 + 1, true);
  const headerTok = matchQuotedToken(text, val1Pos, quoteStyle);
  if (!headerTok) return null;
  const headerKind = classifySensitiveKey(headerTok.value);
  if (!headerKind) return null;

  const commaPos = skipWs(text, headerTok.end, true);
  if (commaPos >= text.length || text.charCodeAt(commaPos) !== 0x2c) return null;
  const key2Pos = skipWs(text, commaPos + 1, true);
  const key2Tok = matchQuotedToken(text, key2Pos, quoteStyle);
  if (!key2Tok || key2Tok.value.toLowerCase() !== 'value') return null;
  const colon2 = skipWs(text, key2Tok.end, true);
  if (
    colon2 >= text.length ||
    text.charCodeAt(colon2) !== 0x3a ||
    text.charCodeAt(colon2 + 1) === 0x3a
  ) {
    return null;
  }
  return { kind: headerKind, sepPos: colon2 };
}

function scanQuotedValue(
  text: string,
  pos: number,
  allowEscapedDouble: boolean
): {
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly closingEnd: number;
  readonly closed: boolean;
  readonly isEscapedDouble: boolean;
} | null {
  if (pos >= text.length) return null;
  const ch = text.charCodeAt(pos);

  if (allowEscapedDouble && ch === 0x5c && pos + 1 < text.length && text.charCodeAt(pos + 1) === 0x22) {
    const valueStart = pos + 2;
    let scan = valueStart;
    while (scan < text.length) {
      if (text.charCodeAt(scan) === 0x22) {
        let bs = 0;
        let back = scan - 1;
        while (back >= valueStart && text.charCodeAt(back) === 0x5c) {
          bs += 1;
          back -= 1;
        }
        if (bs % 2 === 0) {
          return { valueStart, valueEnd: scan, closingEnd: scan, closed: true, isEscapedDouble: true };
        }
        if (bs % 4 === 1) {
          return {
            valueStart,
            valueEnd: scan - 1,
            closingEnd: scan + 1,
            closed: true,
            isEscapedDouble: true,
          };
        }
      }
      scan += 1;
    }
    return {
      valueStart,
      valueEnd: text.length,
      closingEnd: text.length,
      closed: false,
      isEscapedDouble: true,
    };
  }

  if (ch !== 0x22 && ch !== 0x27 && ch !== 0x60) return null;
  const isTriple =
    (ch === 0x22 || ch === 0x27) &&
    pos + 2 < text.length &&
    text.charCodeAt(pos + 1) === ch &&
    text.charCodeAt(pos + 2) === ch;
  const valueStart = isTriple ? pos + 3 : pos + 1;
  let scan = valueStart;
  while (scan < text.length) {
    const cur = text.charCodeAt(scan);
    if (cur === 0x5c) {
      scan += 2;
      continue;
    }
    if (isTriple) {
      if (
        cur === ch &&
        scan + 2 < text.length &&
        text.charCodeAt(scan + 1) === ch &&
        text.charCodeAt(scan + 2) === ch
      ) {
        return { valueStart, valueEnd: scan, closingEnd: scan + 3, closed: true, isEscapedDouble: false };
      }
    } else if (cur === ch) {
      return { valueStart, valueEnd: scan, closingEnd: scan + 1, closed: true, isEscapedDouble: false };
    }
    scan += 1;
  }
  return {
    valueStart,
    valueEnd: text.length,
    closingEnd: text.length,
    closed: false,
    isEscapedDouble: false,
  };
}

function scanUnquotedTokenEnd(text: string, start: number, lineEnd: number): number {
  const osPrefix = text.slice(start, Math.min(lineEnd, start + 256)).match(OS_ENV_CALL_PREFIX_RE);
  if (osPrefix) {
    const afterOs = start + osPrefix[0].length;
    if (
      afterOs >= lineEnd ||
      isWhitespaceCode(text.charCodeAt(afterOs)) ||
      UNQUOTED_STOP_CODES.has(text.charCodeAt(afterOs))
    ) {
      return afterOs;
    }
  }
  let scan = start;
  while (scan < lineEnd) {
    const code = text.charCodeAt(scan);
    if (isWhitespaceCode(code) || UNQUOTED_STOP_CODES.has(code)) break;
    scan += 1;
  }
  return scan;
}

function findLineEnd(text: string, from: number): { lineEnd: number; nextLineStart: number } {
  const nl = text.indexOf('\n', from);
  if (nl < 0) return { lineEnd: text.length, nextLineStart: text.length };
  const lineEnd = nl > from && text.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
  return { lineEnd, nextLineStart: nl + 1 };
}

function trimTrailingHorizontalWs(text: string, start: number, end: number): number {
  let cursor = end;
  while (cursor > start && HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(cursor - 1))) {
    cursor -= 1;
  }
  return cursor;
}

function tryScanYamlBlockScalar(
  text: string,
  v: number,
  keyStart: number,
  guardStart: number
): { span: SensitiveValueSpan | null; nextIndex: number } | null {
  if (v >= text.length) return null;
  const ch = text.charCodeAt(v);
  if (ch !== 0x7c && ch !== 0x3e) return null;

  const { lineEnd, nextLineStart } = findLineEnd(text, v);
  const headerRest = text.slice(v, Math.min(lineEnd, v + 16));
  if (!/^[|>](?:[+-]\d*|\d+[+-]?)?[ \t]*$/.test(headerRest)) {
    return null;
  }

  const keyLineStart = text.lastIndexOf('\n', keyStart) + 1;
  let keyLineIndentEnd = keyLineStart;
  while (
    keyLineIndentEnd < keyStart &&
    HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(keyLineIndentEnd))
  ) {
    keyLineIndentEnd += 1;
  }
  const keyLineIndent = keyLineIndentEnd - keyLineStart;

  let cursor = nextLineStart;
  let firstBodyLine = -1;
  let lastNonBlankBodyEnd = -1;
  while (cursor < text.length) {
    const info = findLineEnd(text, cursor);
    let nonWs = cursor;
    while (nonWs < info.lineEnd && HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(nonWs))) {
      nonWs += 1;
    }
    if (nonWs < info.lineEnd) {
      if (nonWs - cursor <= keyLineIndent) break;
      if (firstBodyLine < 0) firstBodyLine = cursor;
      lastNonBlankBodyEnd = info.lineEnd;
    }
    cursor = info.nextLineStart;
  }

  if (lastNonBlankBodyEnd <= v || firstBodyLine < 0) {
    return { span: null, nextIndex: nextLineStart };
  }
  const bodySlice = text.slice(firstBodyLine, lastNonBlankBodyEnd).trim();
  const shouldRedact =
    bodySlice.length > 0 &&
    !(bodySlice.length <= 128 && ALREADY_REDACTED_VALUE_RE.test(bodySlice)) &&
    !(bodySlice.length <= 256 && SAFE_CODE_REF_RE.test(bodySlice));
  return {
    span: shouldRedact
      ? {
          keyStart,
          guardStart,
          valueStart: v,
          valueEnd: lastNonBlankBodyEnd,
          closingEnd: lastNonBlankBodyEnd,
          isQuoted: false,
        }
      : null,
    nextIndex: lastNonBlankBodyEnd,
  };
}

function findSensitiveAssignmentSpans(text: string): SensitiveValueSpan[] {
  const spans: SensitiveValueSpan[] = [];
  let i = 0;

  while (i < text.length) {
    const parsed = parseKeyAt(text, i);
    if (!parsed) {
      i += 1;
      continue;
    }
    if (parsed.kind === 'skip') {
      i = Math.max(i + 1, parsed.nextIndex);
      continue;
    }

    const { rawKey, keyStart, afterKey, quoteStyle, inBracket, isCurlHeader, curlColonPos } = parsed;
    let kind: SensitiveKeyKind | null = classifySensitiveKey(rawKey);
    let sepPos = -1;
    let keyWasQuoted = quoteStyle !== 'unquoted';

    if (!kind && !isCurlHeader && !inBracket && quoteStyle !== 'unquoted') {
      const lowerKey = rawKey.toLowerCase();
      if (lowerKey === 'name' || lowerKey === 'key') {
        const har = tryMatchHarValueColon(text, afterKey, quoteStyle);
        if (har) {
          kind = har.kind;
          sepPos = har.sepPos;
          keyWasQuoted = true;
        }
      }
    }

    if (!kind) {
      i = Math.max(i + 1, afterKey);
      continue;
    }

    if (sepPos < 0) {
      if (isCurlHeader) {
        sepPos = curlColonPos;
      } else if (inBracket) {
        if (afterKey >= text.length || text.charCodeAt(afterKey) !== 0x5d) {
          i = Math.max(i + 1, afterKey);
          continue;
        }
        const eqPos = skipWs(text, afterKey + 1, false);
        if (
          eqPos >= text.length ||
          text.charCodeAt(eqPos) !== 0x3d ||
          text.charCodeAt(eqPos + 1) === 0x3d ||
          text.charCodeAt(eqPos + 1) === 0x3e
        ) {
          i = Math.max(i + 1, afterKey + 1);
          continue;
        }
        sepPos = eqPos;
      } else {
        const candidate = skipWs(text, afterKey, keyWasQuoted);
        if (candidate >= text.length) {
          i = candidate;
          continue;
        }
        const sepCode = text.charCodeAt(candidate);
        const nextCode = candidate + 1 < text.length ? text.charCodeAt(candidate + 1) : 0;
        const isColon = sepCode === 0x3a && nextCode !== 0x3a;
        const isEquals = sepCode === 0x3d && nextCode !== 0x3d && nextCode !== 0x3e;
        if (!isColon && !isEquals) {
          i = Math.max(i + 1, afterKey);
          continue;
        }
        sepPos = candidate;
      }
    }

    let guardStart = sepPos + 1;
    const isColonSep = text.charCodeAt(sepPos) === 0x3a;

    if (isCurlHeader) {
      const qCode = quoteStyle.charCodeAt(0);
      let valCursor = skipWs(text, sepPos + 1, false);
      if (kind === 'authorization') {
        const schemeEnd = scanUnquotedTokenEnd(text, valCursor, text.length);
        const scheme = text.slice(valCursor, schemeEnd).toLowerCase();
        if (
          SINGLE_TOKEN_AUTH_SCHEMES.has(scheme) &&
          schemeEnd < text.length &&
          HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(schemeEnd))
        ) {
          guardStart = schemeEnd;
          valCursor = skipWs(text, schemeEnd, false);
        }
      }
      let scan = valCursor;
      let closed = false;
      while (scan < text.length) {
        const c = text.charCodeAt(scan);
        if (c === 0x5c) {
          scan += 2;
          continue;
        }
        if (c === qCode) {
          closed = true;
          break;
        }
        scan += 1;
      }
      const valueEnd = closed ? scan : text.length;
      const closingEnd = closed ? scan + 1 : text.length;
      if (!closed || shouldRedactQuotedValue(text.slice(valCursor, valueEnd))) {
        spans.push({
          keyStart,
          guardStart,
          valueStart: valCursor,
          valueEnd,
          closingEnd,
          isQuoted: true,
        });
      }
      i = closingEnd;
      continue;
    }

    const v = skipWs(text, sepPos + 1, keyWasQuoted);
    if (v >= text.length) {
      i = v;
      continue;
    }

    const quoted = scanQuotedValue(text, v, quoteStyle === 'escaped_double');
    if (quoted) {
      if (!quoted.closed || shouldRedactQuotedValue(text.slice(quoted.valueStart, quoted.valueEnd))) {
        spans.push({
          keyStart,
          guardStart,
          valueStart: quoted.valueStart,
          valueEnd: quoted.valueEnd,
          closingEnd: quoted.closingEnd,
          isQuoted: true,
        });
      }
      i = quoted.closingEnd;
      continue;
    }

    if (text.charCodeAt(v) === 0x5b) {
      let arrKeyStart = keyStart;
      let arrGuardStart = guardStart;
      let scan = v + 1;
      let nextOuter = scan;
      while (scan < text.length) {
        scan = skipWs(text, scan, true);
        if (scan >= text.length) {
          nextOuter = text.length;
          break;
        }
        if (text.charCodeAt(scan) === 0x5d) {
          nextOuter = scan + 1;
          break;
        }
        const elem = scanQuotedValue(text, scan, quoteStyle === 'escaped_double');
        if (!elem) {
          nextOuter = scan;
          break;
        }
        if (!elem.closed) {
          spans.push({
            keyStart: arrKeyStart,
            guardStart: arrGuardStart,
            valueStart: elem.valueStart,
            valueEnd: text.length,
            closingEnd: text.length,
            isQuoted: true,
          });
          nextOuter = text.length;
          break;
        }
        if (shouldRedactQuotedValue(text.slice(elem.valueStart, elem.valueEnd))) {
          spans.push({
            keyStart: arrKeyStart,
            guardStart: arrGuardStart,
            valueStart: elem.valueStart,
            valueEnd: elem.valueEnd,
            closingEnd: elem.closingEnd,
            isQuoted: true,
          });
        }
        arrKeyStart = elem.closingEnd;
        arrGuardStart = elem.closingEnd;
        scan = skipWs(text, elem.closingEnd, true);
        if (scan < text.length && text.charCodeAt(scan) === 0x2c) {
          scan += 1;
          continue;
        }
        if (scan < text.length && text.charCodeAt(scan) === 0x5d) {
          nextOuter = scan + 1;
          break;
        }
        nextOuter = scan;
        break;
      }
      i = nextOuter;
      continue;
    }

    if (quoteStyle === 'unquoted' && isColonSep) {
      const yamlBlock = tryScanYamlBlockScalar(text, v, keyStart, guardStart);
      if (yamlBlock) {
        if (yamlBlock.span) spans.push(yamlBlock.span);
        i = yamlBlock.nextIndex;
        continue;
      }
    }

    const { lineEnd } = findLineEnd(text, v);
    if (v >= lineEnd) {
      i = v;
      continue;
    }

    if (kind === 'cookie' && isColonSep) {
      const trimmedEnd = trimTrailingHorizontalWs(text, v, lineEnd);
      if (trimmedEnd > v) {
        const lineVal = text.slice(v, trimmedEnd);
        const safeRef = lineVal.length <= 256 && SAFE_CODE_REF_RE.test(lineVal);
        const already = lineVal.length <= 128 && ALREADY_REDACTED_VALUE_RE.test(lineVal);
        if (!safeRef && !already && (lineVal.includes('=') || shouldRedactUnquotedToken(lineVal, true))) {
          spans.push({
            keyStart,
            guardStart,
            valueStart: v,
            valueEnd: trimmedEnd,
            closingEnd: lineEnd,
            isQuoted: false,
          });
        }
      }
      i = lineEnd;
      continue;
    }

    if (kind === 'authorization' && isColonSep) {
      const schemeEnd = scanUnquotedTokenEnd(text, v, lineEnd);
      const scheme = text.slice(v, schemeEnd).toLowerCase();
      if (
        schemeEnd < lineEnd &&
        HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(schemeEnd)) &&
        MULTIPART_AUTH_SCHEMES.has(scheme)
      ) {
        const restStart = skipWs(text, schemeEnd, false);
        const trimmedEnd = trimTrailingHorizontalWs(text, restStart, lineEnd);
        if (trimmedEnd > restStart) {
          const restVal = text.slice(restStart, trimmedEnd);
          const safeRef = restVal.length <= 256 && SAFE_CODE_REF_RE.test(restVal);
          const already = restVal.length <= 128 && ALREADY_REDACTED_VALUE_RE.test(restVal);
          if (!safeRef && !already) {
            spans.push({
              keyStart,
              guardStart: schemeEnd,
              valueStart: restStart,
              valueEnd: trimmedEnd,
              closingEnd: lineEnd,
              isQuoted: false,
            });
          }
        }
        i = lineEnd;
        continue;
      }
      if (
        schemeEnd < lineEnd &&
        HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(schemeEnd)) &&
        SINGLE_TOKEN_AUTH_SCHEMES.has(scheme)
      ) {
        const tokStart = skipWs(text, schemeEnd, false);
        if (tokStart >= lineEnd) {
          i = lineEnd;
          continue;
        }
        const rawEnd = scanUnquotedTokenEnd(text, tokStart, lineEnd);
        const { value: tok } = trimTrailingUnmatchedDelimiters(text.slice(tokStart, rawEnd));
        const tokEnd = tokStart + tok.length;
        if (shouldRedactUnquotedToken(tok, true)) {
          spans.push({
            keyStart,
            guardStart: schemeEnd,
            valueStart: tokStart,
            valueEnd: tokEnd,
            closingEnd: tokEnd,
            isQuoted: false,
          });
        }
        i = Math.max(schemeEnd, rawEnd);
        continue;
      }
    }

    const rawEnd = scanUnquotedTokenEnd(text, v, lineEnd);
    const { value: tok } = trimTrailingUnmatchedDelimiters(text.slice(v, rawEnd));
    const tokEnd = v + tok.length;
    if (shouldRedactUnquotedToken(tok, kind === 'header_secret' || kind === 'authorization')) {
      spans.push({
        keyStart,
        guardStart,
        valueStart: v,
        valueEnd: tokEnd,
        closingEnd: tokEnd,
        isQuoted: false,
      });
    }
    i = Math.max(v, rawEnd);
  }

  return spans;
}

function redactSensitiveAssignmentsAndHeaders(text: string): string {
  const spans = findSensitiveAssignmentSpans(text);
  if (spans.length === 0) return text;
  const chunks: string[] = [];
  let copiedUpTo = 0;
  for (const span of spans) {
    if (span.valueStart < copiedUpTo) continue;
    chunks.push(text.slice(copiedUpTo, span.valueStart), '***');
    copiedUpTo = span.valueEnd;
  }
  chunks.push(text.slice(copiedUpTo));
  return chunks.join('');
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
  output = redactSensitiveAssignmentsAndHeaders(output);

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

  const spans = findSensitiveAssignmentSpans(rawText);
  for (const span of spans) {
    if (span.guardStart < headEnd && headEnd < span.closingEnd) {
      headEnd = span.isQuoted && span.valueStart <= headEnd ? span.valueStart : span.guardStart;
    }
    if (span.keyStart <= tailStart && tailStart < span.closingEnd) {
      tailStart = span.closingEnd;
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
