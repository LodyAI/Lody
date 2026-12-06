declare const sanitizedCrossProviderBrand: unique symbol;

/** Brand enforcing that cross-provider text and path outputs pass redaction. */
export type SanitizedCrossProviderText = string & {
  readonly [sanitizedCrossProviderBrand]: true;
};

export const EMPTY_SANITIZED_TEXT = '' as SanitizedCrossProviderText;

const DETACH_ENCODER = new TextEncoder();
const DETACH_DECODER = new TextDecoder();

export function detachString(text: string): string {
  return text.length === 0 ? '' : DETACH_DECODER.decode(DETACH_ENCODER.encode(text));
}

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
  const maxEnd = Math.min(
    text.length,
    labelStart + MAX_PRIVATE_KEY_LABEL_LEN + PRIVATE_KEY_MARKER_TAIL.length
  );
  const relTailStart = text.slice(labelStart, maxEnd).indexOf(PRIVATE_KEY_MARKER_TAIL);
  if (relTailStart < 0) {
    return null;
  }
  const tailStart = labelStart + relTailStart;
  if (tailStart - labelStart > MAX_PRIVATE_KEY_LABEL_LEN) {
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

function redactClosedPrivateKeyPems(text: string): string {
  let begin = findPrivateKeyMarker(text, 'BEGIN', 0);
  if (!begin) return text;

  let chunks: string[] | null = null;
  let copiedUpTo = 0;
  while (begin) {
    const end = findPrivateKeyMarker(text, 'END', begin.end);
    if (!end) break;
    chunks ??= [];
    chunks.push(text.slice(copiedUpTo, begin.start), '[REDACTED PRIVATE KEY]');
    copiedUpTo = end.end;
    begin = findPrivateKeyMarker(text, 'BEGIN', copiedUpTo);
  }
  if (!chunks) return text;
  chunks.push(text.slice(copiedUpTo));
  return chunks.join('');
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

const HTTP_SIBLING_HEADER_NAMES = new Set([
  'host',
  'accept',
  'origin',
  'referer',
  'connection',
  'date',
  'expect',
  'from',
  'pragma',
  'range',
  'te',
  'trailer',
  'upgrade',
  'via',
  'warning',
  'forwarded',
  'location',
  'server',
  'allow',
  'etag',
  'expires',
  'link',
]);

const AUTH_SCHEME_PREFIX_RE = /^(?:Bearer|Basic|Token|Api[-_]?Key|Bot)\s+/i;

const PURE_CODE_REF_RE =
  /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[ \t]*(?:[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*|(?:process\.env|import\.meta\.env|env|secrets|config)\[(?:"[A-Za-z_][A-Za-z0-9_.-]*"|'[A-Za-z_][A-Za-z0-9_.-]*')\])[ \t]*\}|(?:process\.env|import\.meta\.env|env|config)(?:\.[A-Za-z_][A-Za-z0-9_]*|\[(?:"[A-Za-z_][A-Za-z0-9_.-]*"|'[A-Za-z_][A-Za-z0-9_.-]*')\])+|os\.(?:environ(?:\[[ \t]*(?:"[A-Za-z_][A-Za-z0-9_.-]*"|'[A-Za-z_][A-Za-z0-9_.-]*')[ \t]*\]|\.get\([ \t]*(?:"[A-Za-z_][A-Za-z0-9_.-]*"|'[A-Za-z_][A-Za-z0-9_.-]*')[ \t]*\))|getenv\([ \t]*(?:"[A-Za-z_][A-Za-z0-9_.-]*"|'[A-Za-z_][A-Za-z0-9_.-]*')[ \t]*\))|(?:vault:|op:\/\/)[A-Za-z0-9_./#@:-]+|\{\{[ \t]*[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*[ \t]*\}\}|<[A-Z][A-Z0-9_ -]{1,40}>|%[A-Za-z_][A-Za-z0-9_]*%)$/;

const ALREADY_REDACTED_VALUE_RE = /^(?:[A-Za-z0-9._-]{0,24}\*{3}|\[REDACTED[^\]\r\n]*\])$/i;

const OS_ENV_CALL_START_RE = /^os\.(?:environ(?:\[|\.get\()|getenv\()/;

const JS_INDEX_LOOKUP_START_RE = /^(?:process\.env|import\.meta\.env|env|config)\[/;

type SensitiveScanResult = {
  readonly redactions: SensitiveValueSpan[];
  readonly splitGuards: SensitiveValueSpan[];
};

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

function stripAuthSchemePrefix(val: string): string {
  const m = val.match(AUTH_SCHEME_PREFIX_RE);
  return m ? val.slice(m[0].length) : val;
}

function isPureCodeRef(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return false;
  const body = stripAuthSchemePrefix(trimmed);
  return body.length > 0 && body.length <= 256 && PURE_CODE_REF_RE.test(body);
}

function isAlreadyRedactedValue(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return false;
  const body = stripAuthSchemePrefix(trimmed);
  return body.length > 0 && body.length <= 128 && ALREADY_REDACTED_VALUE_RE.test(body);
}

function isExplicitFallbackExpr(tok: string): boolean {
  return (
    tok.startsWith('${') ||
    tok.startsWith('{{') ||
    OS_ENV_CALL_START_RE.test(tok) ||
    JS_INDEX_LOOKUP_START_RE.test(tok)
  );
}

function shouldRedactQuotedValue(rawVal: string): boolean {
  const trimmed = rawVal.trim();
  if (!trimmed) return false;
  if (isPureCodeRef(trimmed)) return false;
  if (isAlreadyRedactedValue(trimmed)) return false;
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
  if (isPureCodeRef(tok)) return false;
  if (isAlreadyRedactedValue(tok)) return false;
  if (isExplicitFallbackExpr(tok)) return true;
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

function readHarFieldKey(
  text: string,
  pos: number,
  isEscaped: boolean
): { value: string; end: number } | null {
  if (isEscaped) {
    if (pos + 1 >= text.length || text.charCodeAt(pos) !== 0x5c || text.charCodeAt(pos + 1) !== 0x22) {
      return null;
    }
    const start = pos + 2;
    let cursor = start;
    while (cursor < text.length && cursor - start <= MAX_SENSITIVE_KEY_LEN) {
      const code = text.charCodeAt(cursor);
      if (
        cursor + 1 < text.length &&
        code === 0x5c &&
        text.charCodeAt(cursor + 1) === 0x22
      ) {
        return cursor > start ? { value: text.slice(start, cursor), end: cursor + 2 } : null;
      }
      if (code === 0x0a || code === 0x0d || code === 0x7b || code === 0x5b || code === 0x5c || code === 0x22) {
        return null;
      }
      cursor += 1;
    }
    return null;
  }
  if (pos >= text.length) return null;
  const qCode = text.charCodeAt(pos);
  if (qCode !== 0x22 && qCode !== 0x27) return null;
  const start = pos + 1;
  let cursor = start;
  while (cursor < text.length && cursor - start <= MAX_SENSITIVE_KEY_LEN) {
    const code = text.charCodeAt(cursor);
    if (code === qCode) {
      return cursor > start ? { value: text.slice(start, cursor), end: cursor + 1 } : null;
    }
    if (code === 0x0a || code === 0x0d || code === 0x7b || code === 0x5b || code === 0x5c) {
      return null;
    }
    cursor += 1;
  }
  return null;
}

function readHarQuotedHeaderName(
  text: string,
  pos: number,
  isEscaped: boolean
): { value: string; end: number } | null {
  const tok = readHarFieldKey(text, pos, isEscaped);
  if (!tok || !isAsciiLetter(tok.value.charCodeAt(0))) return null;
  for (let idx = 1; idx < tok.value.length; idx += 1) {
    if (!isKeyBodyCode(tok.value.charCodeAt(idx))) return null;
  }
  return tok;
}

function scanHarFlatPrimitive(text: string, pos: number): number {
  let cursor = pos;
  while (cursor < text.length) {
    const code = text.charCodeAt(cursor);
    if (isWhitespaceCode(code) || code === 0x2c || code === 0x7d || code === 0x5d) break;
    if (code === 0x7b || code === 0x5b || code === 0x22 || code === 0x27 || code === 0x60) {
      return pos;
    }
    cursor += 1;
  }
  return cursor;
}

function findFirstBrace(text: string, start: number, end: number): number {
  for (let pos = start; pos < end; pos += 1) {
    if (text.charCodeAt(pos) === 0x7b) return pos;
  }
  return -1;
}

function scanHarFlatSiblingArray(
  text: string,
  arrPos: number,
  isEscaped: boolean
): { end: number; firstBrace: number } {
  let scan = arrPos + 1;
  let firstBrace = -1;
  const fail = (fallback: number): { end: number; firstBrace: number } => ({
    end: -1,
    firstBrace: firstBrace >= 0 ? Math.min(firstBrace, fallback) : fallback,
  });
  while (scan < text.length) {
    scan = skipWs(text, scan, true);
    if (scan >= text.length) return fail(arrPos);
    if (text.charCodeAt(scan) === 0x5d) return { end: scan + 1, firstBrace };
    const elemQ = scanQuotedValue(text, scan, isEscaped);
    if (elemQ) {
      if (!elemQ.closed) return fail(scan);
      if (firstBrace < 0) {
        firstBrace = findFirstBrace(text, elemQ.valueStart, elemQ.valueEnd);
      }
      scan = skipWs(text, elemQ.closingEnd, true);
    } else {
      const ch = text.charCodeAt(scan);
      if (ch === 0x7b || ch === 0x5b) return fail(scan);
      const primEnd = scanHarFlatPrimitive(text, scan);
      if (primEnd <= scan) return fail(scan);
      scan = skipWs(text, primEnd, true);
    }
    if (scan < text.length && text.charCodeAt(scan) === 0x2c) {
      scan += 1;
      continue;
    }
    if (scan < text.length && text.charCodeAt(scan) === 0x5d) {
      return { end: scan + 1, firstBrace };
    }
    return fail(scan);
  }
  return fail(arrPos);
}

type HarScanCursor = { normal: number; escaped: number };

function tryScanHarHeaderObject(
  text: string,
  openBracePos: number,
  harCursors: HarScanCursor,
  redactions: SensitiveValueSpan[],
  splitGuards: SensitiveValueSpan[]
): number | null {
  const firstNonWs = skipWs(text, openBracePos + 1, true);
  if (firstNonWs >= text.length) return null;

  const isEscaped =
    text.charCodeAt(firstNonWs) === 0x5c &&
    firstNonWs + 1 < text.length &&
    text.charCodeAt(firstNonWs + 1) === 0x22;
  const firstCode = text.charCodeAt(firstNonWs);
  if (!isEscaped && firstCode !== 0x22 && firstCode !== 0x27) {
    return null;
  }
  if (isEscaped && openBracePos < harCursors.escaped) return null;
  if (!isEscaped && openBracePos < harCursors.normal) return null;

  let cursor = firstNonWs;
  let fieldsScanned = 0;
  let nameKind: SensitiveKeyKind | null = null;
  let hasUnclosedValue = false;
  let closeBrace = -1;
  let firstBraceInSibling = -1;
  const markScanned = (pos: number): void => {
    if (isEscaped) {
      if (pos > harCursors.escaped) harCursors.escaped = pos;
    } else if (pos > harCursors.normal) {
      harCursors.normal = pos;
    }
  };
  const markBail = (pos: number): void => {
    markScanned(firstBraceInSibling >= 0 ? Math.min(firstBraceInSibling, pos) : pos);
  };
  const valueEntries: Array<{
    readonly valueStart: number;
    readonly valueEnd: number;
    readonly closingEnd: number;
    readonly shouldRedact: boolean;
  }> = [];

  while (fieldsScanned < 32) {
    cursor = skipWs(text, cursor, true);
    if (cursor >= text.length) break;
    if (text.charCodeAt(cursor) === 0x7d) {
      closeBrace = cursor;
      break;
    }

    const fieldTok = readHarFieldKey(text, cursor, isEscaped);
    if (!fieldTok) {
      markBail(cursor);
      return null;
    }
    if (classifySensitiveKey(fieldTok.value) !== null) {
      markBail(fieldTok.end);
      return null;
    }

    const colonPos = skipWs(text, fieldTok.end, true);
    if (
      colonPos >= text.length ||
      text.charCodeAt(colonPos) !== 0x3a ||
      text.charCodeAt(colonPos + 1) === 0x3a
    ) {
      markBail(fieldTok.end);
      return null;
    }
    const valPos = skipWs(text, colonPos + 1, true);
    if (valPos >= text.length) {
      cursor = valPos;
      break;
    }

    const lowerField = fieldTok.value.toLowerCase();
    if (lowerField === 'name' || lowerField === 'key' || lowerField === 'header') {
      const hdr = readHarQuotedHeaderName(text, valPos, isEscaped);
      if (!hdr) {
        markBail(valPos);
        return null;
      }
      const cls = classifySensitiveKey(hdr.value);
      if (cls !== null) nameKind = cls;
      cursor = hdr.end;
    } else if (lowerField === 'value') {
      const q = scanQuotedValue(text, valPos, isEscaped);
      if (q) {
        if (firstBraceInSibling < 0) {
          firstBraceInSibling = findFirstBrace(text, q.valueStart, q.valueEnd);
        }
        const shouldRedact =
          !q.closed || shouldRedactQuotedValue(text.slice(q.valueStart, q.valueEnd));
        valueEntries.push({
          valueStart: q.valueStart,
          valueEnd: q.valueEnd,
          closingEnd: q.closingEnd,
          shouldRedact,
        });
        if (!q.closed) {
          hasUnclosedValue = true;
          cursor = text.length;
          break;
        }
        cursor = q.closingEnd;
      } else if (text.charCodeAt(valPos) === 0x5b) {
        let scan = valPos + 1;
        let arrEnded = false;
        while (scan < text.length) {
          scan = skipWs(text, scan, true);
          if (scan >= text.length) {
            hasUnclosedValue = true;
            cursor = text.length;
            arrEnded = true;
            break;
          }
          if (text.charCodeAt(scan) === 0x5d) {
            cursor = scan + 1;
            arrEnded = true;
            break;
          }
          const elem = scanQuotedValue(text, scan, isEscaped);
          if (elem) {
            if (firstBraceInSibling < 0) {
              firstBraceInSibling = findFirstBrace(text, elem.valueStart, elem.valueEnd);
            }
            const elemRedact =
              !elem.closed || shouldRedactQuotedValue(text.slice(elem.valueStart, elem.valueEnd));
            valueEntries.push({
              valueStart: elem.valueStart,
              valueEnd: elem.valueEnd,
              closingEnd: elem.closingEnd,
              shouldRedact: elemRedact,
            });
            if (!elem.closed) {
              hasUnclosedValue = true;
              cursor = text.length;
              arrEnded = true;
              break;
            }
            scan = skipWs(text, elem.closingEnd, true);
          } else {
            const primEnd = scanHarFlatPrimitive(text, scan);
            if (primEnd <= scan) {
              markBail(scan);
              return null;
            }
            scan = skipWs(text, primEnd, true);
          }
          if (scan < text.length && text.charCodeAt(scan) === 0x2c) {
            scan += 1;
            continue;
          }
          if (scan < text.length && text.charCodeAt(scan) === 0x5d) {
            cursor = scan + 1;
            arrEnded = true;
            break;
          }
          if (scan >= text.length) {
            hasUnclosedValue = true;
            cursor = text.length;
            arrEnded = true;
            break;
          }
          markBail(scan);
          return null;
        }
        if (!arrEnded) {
          hasUnclosedValue = true;
          cursor = text.length;
        }
        if (hasUnclosedValue) break;
      } else {
        const primEnd = scanHarFlatPrimitive(text, valPos);
        if (primEnd <= valPos) {
          markBail(valPos);
          return null;
        }
        cursor = primEnd;
      }
    } else {
      const sibQ = scanQuotedValue(text, valPos, isEscaped);
      if (sibQ) {
        if (!sibQ.closed) {
          if (firstBraceInSibling < 0) {
            firstBraceInSibling = findFirstBrace(text, sibQ.valueStart, sibQ.valueEnd);
          }
          markBail(valPos);
          return null;
        }
        if (firstBraceInSibling < 0) {
          firstBraceInSibling = findFirstBrace(text, sibQ.valueStart, sibQ.valueEnd);
        }
        cursor = sibQ.closingEnd;
      } else if (text.charCodeAt(valPos) === 0x5b) {
        const arrRes = scanHarFlatSiblingArray(text, valPos, isEscaped);
        if (arrRes.end < 0) {
          const bailPos = arrRes.firstBrace >= 0 ? arrRes.firstBrace : valPos;
          markBail(bailPos);
          return null;
        }
        if (firstBraceInSibling < 0 && arrRes.firstBrace >= 0) {
          firstBraceInSibling = arrRes.firstBrace;
        }
        cursor = arrRes.end;
      } else {
        const primEnd = scanHarFlatPrimitive(text, valPos);
        if (primEnd <= valPos) {
          markBail(valPos);
          return null;
        }
        cursor = primEnd;
      }
    }

    fieldsScanned += 1;
    cursor = skipWs(text, cursor, true);
    if (cursor >= text.length) break;
    const sep = text.charCodeAt(cursor);
    if (sep === 0x2c) {
      cursor += 1;
      continue;
    }
    if (sep === 0x7d) {
      closeBrace = cursor;
      break;
    }
    markBail(cursor);
    return null;
  }

  if (
    (closeBrace >= 0 || (cursor >= text.length && nameKind !== null)) &&
    nameKind !== null &&
    valueEntries.length > 0
  ) {
    const endPos = closeBrace >= 0 ? closeBrace + 1 : text.length;
    markScanned(endPos);
    let anyRedacted = hasUnclosedValue;
    for (const entry of valueEntries) {
      if (entry.shouldRedact) {
        anyRedacted = true;
        redactions.push({
          keyStart: openBracePos,
          guardStart: openBracePos + 1,
          valueStart: entry.valueStart,
          valueEnd: entry.valueEnd,
          closingEnd: entry.closingEnd,
          isQuoted: true,
        });
      }
    }
    if (anyRedacted) {
      splitGuards.push({
        keyStart: openBracePos,
        guardStart: openBracePos + 1,
        valueStart: openBracePos + 1,
        valueEnd: endPos,
        closingEnd: endPos,
        isQuoted: false,
      });
    }
    return endPos;
  }

  const endPos = closeBrace >= 0 ? closeBrace + 1 : cursor;
  markBail(endPos);
  return null;
}

function scanBalancedDelims(
  text: string,
  openPos: number,
  openCode: number,
  closeCode: number,
  lineEnd: number
): number {
  let depth = 1;
  let scan = openPos + 1;
  let inQuote = 0;
  while (scan < lineEnd) {
    const code = text.charCodeAt(scan);
    if (inQuote !== 0) {
      if (code === 0x5c) {
        scan += 2;
        continue;
      }
      if (code === inQuote) inQuote = 0;
      scan += 1;
      continue;
    }
    if (code === 0x22 || code === 0x27 || code === 0x60) {
      inQuote = code;
      scan += 1;
      continue;
    }
    if (code === openCode) {
      depth += 1;
    } else if (code === closeCode) {
      depth -= 1;
      if (depth === 0) return scan + 1;
    }
    scan += 1;
  }
  return lineEnd;
}

function scanUnquotedTokenEnd(
  text: string,
  start: number,
  lineEnd: number,
  options?: {
    readonly stopAtTernary?: boolean;
    readonly stopAtTernaryColon?: boolean;
  }
): number {
  let scan = start;
  const maxProbe = Math.min(lineEnd, start + 32);
  if (scan + 1 < lineEnd && text.charCodeAt(scan) === 0x24 && text.charCodeAt(scan + 1) === 0x7b) {
    scan = scanBalancedDelims(text, scan + 1, 0x7b, 0x7d, lineEnd);
  } else if (scan + 1 < lineEnd && text.charCodeAt(scan) === 0x7b && text.charCodeAt(scan + 1) === 0x7b) {
    scan = scanBalancedDelims(text, scan, 0x7b, 0x7d, lineEnd);
  } else {
    const probe = text.slice(start, maxProbe);
    const osMatch = probe.match(OS_ENV_CALL_START_RE);
    if (osMatch) {
      const openPos = start + osMatch[0].length - 1;
      const openCode = text.charCodeAt(openPos);
      scan = scanBalancedDelims(text, openPos, openCode, openCode === 0x5b ? 0x5d : 0x29, lineEnd);
    } else {
      const jsMatch = probe.match(JS_INDEX_LOOKUP_START_RE);
      if (jsMatch) {
        const openPos = start + jsMatch[0].length - 1;
        scan = scanBalancedDelims(text, openPos, 0x5b, 0x5d, lineEnd);
      }
    }
  }

  let sawUrlScheme = false;
  while (scan < lineEnd) {
    const code = text.charCodeAt(scan);
    if (isWhitespaceCode(code) || UNQUOTED_STOP_CODES.has(code)) break;
    if (
      code === 0x3a &&
      scan + 2 < lineEnd &&
      text.charCodeAt(scan + 1) === 0x2f &&
      text.charCodeAt(scan + 2) === 0x2f
    ) {
      sawUrlScheme = true;
    }
    if (options?.stopAtTernary && !sawUrlScheme && scan > start && code === 0x3f) {
      const next = scan + 1 < lineEnd ? text.charCodeAt(scan + 1) : 0;
      if (next !== 0x3f && next !== 0x2e) break;
    }
    if (options?.stopAtTernaryColon && !sawUrlScheme && scan > start && code === 0x3a) {
      const next = scan + 1 < lineEnd ? text.charCodeAt(scan + 1) : 0;
      if (
        next !== 0x3a &&
        !(next === 0x2f && scan + 2 < lineEnd && text.charCodeAt(scan + 2) === 0x2f) &&
        !(scan - start === 5 && text.slice(start, scan).toLowerCase() === 'vault')
      ) {
        break;
      }
    }
    if (code === 0x7c && scan + 1 < lineEnd && text.charCodeAt(scan + 1) === 0x7c) break;
    if (code === 0x3f && scan + 1 < lineEnd && text.charCodeAt(scan + 1) === 0x3f) break;
    if (code === 0x5b) {
      scan = scanBalancedDelims(text, scan, 0x5b, 0x5d, lineEnd);
      continue;
    }
    if (code === 0x28) {
      scan = scanBalancedDelims(text, scan, 0x28, 0x29, lineEnd);
      continue;
    }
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

function isHttpSiblingHeaderToken(tok: string): boolean {
  if (tok.length < 3 || tok.charCodeAt(tok.length - 1) !== 0x3a) return false;
  const name = tok.slice(0, -1);
  if (!isAsciiLetter(name.charCodeAt(0))) return false;
  let hasHyphen = false;
  for (let idx = 1; idx < name.length; idx += 1) {
    const code = name.charCodeAt(idx);
    if (!isKeyBodyCode(code)) return false;
    if (code === 0x2d) hasHyphen = true;
  }
  return (
    hasHyphen ||
    classifySensitiveKey(name) !== null ||
    HTTP_SIBLING_HEADER_NAMES.has(name.toLowerCase())
  );
}

function findBareHeaderFieldEnd(text: string, start: number, lineEnd: number): number {
  let scan = start;
  let inQuote = 0;
  let tokenStart = -1;

  while (scan <= lineEnd) {
    const atEnd = scan === lineEnd;
    const code = atEnd ? 0x20 : text.charCodeAt(scan);
    if (!atEnd && inQuote !== 0) {
      if (code === 0x5c) {
        scan += 2;
        continue;
      }
      if (code === inQuote) inQuote = 0;
      scan += 1;
      continue;
    }
    if (!atEnd && (code === 0x22 || code === 0x27)) {
      if (tokenStart < 0) tokenStart = scan;
      inQuote = code;
      scan += 1;
      continue;
    }
    if (atEnd || HORIZONTAL_WHITESPACE_CODES.has(code)) {
      if (tokenStart >= 0) {
        if (!atEnd && tokenStart > start && isHttpSiblingHeaderToken(text.slice(tokenStart, scan))) {
          return tokenStart;
        }
        tokenStart = -1;
      }
    } else if (tokenStart < 0) {
      tokenStart = scan;
    }
    if (atEnd) break;
    scan += 1;
  }
  return lineEnd;
}

function hasAnySecretBareToken(text: string, start: number, end: number): boolean {
  let cursor = skipWs(text, start, false);
  while (cursor < end) {
    let tokEnd = cursor;
    while (tokEnd < end && !HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(tokEnd))) {
      tokEnd += 1;
    }
    const { value: tok } = trimTrailingUnmatchedDelimiters(text.slice(cursor, tokEnd));
    if (
      tok.includes('=') ||
      tok.includes(':') ||
      tok.includes('+') ||
      tok.includes('/') ||
      shouldRedactUnquotedToken(tok, true)
    ) {
      return true;
    }
    cursor = skipWs(text, tokEnd, false);
  }
  return false;
}

function isYamlBlockHeaderValid(text: string, v: number, lineEnd: number): boolean {
  const ch = text.charCodeAt(v);
  if (ch !== 0x7c && ch !== 0x3e) return false;

  let p = v + 1;
  let sawChomp = false;
  let sawIndentDigit = false;
  while (p < lineEnd) {
    const code = text.charCodeAt(p);
    if (!sawChomp && (code === 0x2b || code === 0x2d)) {
      sawChomp = true;
      p += 1;
      continue;
    }
    if (!sawIndentDigit && code >= 0x31 && code <= 0x39) {
      sawIndentDigit = true;
      p += 1;
      continue;
    }
    break;
  }

  let afterWs = p;
  while (afterWs < lineEnd && HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(afterWs))) {
    afterWs += 1;
  }
  if (afterWs === lineEnd) return true;
  return afterWs > p && text.charCodeAt(afterWs) === 0x23;
}

function computeLineIndent(text: string, lineStart: number, limit: number): number {
  let end = lineStart;
  while (end < limit && HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(end))) {
    end += 1;
  }
  return end - lineStart;
}

function findNextYamlIndentedNode(
  text: string,
  fromNextLine: number,
  keyLineIndent: number
): { readonly pos: number; readonly lineEnd: number; readonly nextLineStart: number } | null {
  let cursor = fromNextLine;
  while (cursor < text.length) {
    const info = findLineEnd(text, cursor);
    let nonWs = cursor;
    while (nonWs < info.lineEnd && HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(nonWs))) {
      nonWs += 1;
    }
    if (nonWs < info.lineEnd && text.charCodeAt(nonWs) !== 0x23) {
      if (nonWs - cursor <= keyLineIndent) return null;
      return { pos: nonWs, lineEnd: info.lineEnd, nextLineStart: info.nextLineStart };
    }
    cursor = info.nextLineStart;
  }
  return null;
}

function isYamlMappingKeyStart(text: string, pos: number, lineEnd: number): boolean {
  if (pos >= lineEnd) return false;
  const first = text.charCodeAt(pos);
  if (first === 0x2d) {
    return pos + 1 >= lineEnd || HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(pos + 1));
  }
  let afterKey = pos;
  if (first === 0x22 || first === 0x27) {
    const q = scanQuotedValue(text, pos, false);
    if (!q || !q.closed || q.closingEnd > lineEnd) return false;
    afterKey = q.closingEnd;
  } else if (isAsciiLetter(first)) {
    afterKey = pos + 1;
    while (afterKey < lineEnd && isKeyBodyCode(text.charCodeAt(afterKey))) {
      afterKey += 1;
    }
  } else {
    return false;
  }
  const colonPos = skipWs(text, afterKey, false);
  if (colonPos >= lineEnd || text.charCodeAt(colonPos) !== 0x3a) return false;
  return colonPos + 1 >= lineEnd || HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(colonPos + 1));
}

function resolveYamlValueStart(
  text: string,
  vSameLine: number,
  keyStart: number,
  keyBounds: { readonly lineStart: number; readonly lineEnd: number; readonly nextLineStart: number }
): { readonly pos: number; readonly lineEnd: number; readonly nextLineStart: number } | null {
  const keyLineIndent = computeLineIndent(text, keyBounds.lineStart, keyStart);
  let cur: { readonly pos: number; readonly lineEnd: number; readonly nextLineStart: number } = {
    pos: vSameLine,
    lineEnd: keyBounds.lineEnd,
    nextLineStart: keyBounds.nextLineStart,
  };
  let advanced = false;

  if (cur.pos >= cur.lineEnd || text.charCodeAt(cur.pos) === 0x23) {
    const next = findNextYamlIndentedNode(text, cur.nextLineStart, keyLineIndent);
    if (!next) return null;
    const nextCh = text.charCodeAt(next.pos);
    if (nextCh !== 0x26 && nextCh !== 0x21 && !isYamlBlockHeaderValid(text, next.pos, next.lineEnd)) {
      return null;
    }
    cur = next;
    advanced = true;
  }

  let props = 0;
  while (props < 2 && cur.pos < cur.lineEnd) {
    const ch = text.charCodeAt(cur.pos);
    if (ch !== 0x26 && ch !== 0x21) break;
    let q = cur.pos + 1;
    while (q < cur.lineEnd) {
      const c = text.charCodeAt(q);
      if (
        isWhitespaceCode(c) ||
        c === 0x2c ||
        c === 0x5b ||
        c === 0x5d ||
        c === 0x7b ||
        c === 0x7d
      ) {
        break;
      }
      q += 1;
    }
    if (ch === 0x26 && q - cur.pos < 2) break;
    const afterWs = skipWs(text, q, false);
    if (afterWs < cur.lineEnd && text.charCodeAt(afterWs) !== 0x23) {
      if (afterWs <= q) break;
      cur = { pos: afterWs, lineEnd: cur.lineEnd, nextLineStart: cur.nextLineStart };
      advanced = true;
      props += 1;
      continue;
    }
    if (afterWs <= q && q < cur.lineEnd) break;
    const next = findNextYamlIndentedNode(text, cur.nextLineStart, keyLineIndent);
    if (!next) break;
    const nextCh = text.charCodeAt(next.pos);
    if (
      nextCh !== 0x26 &&
      nextCh !== 0x21 &&
      !isYamlBlockHeaderValid(text, next.pos, next.lineEnd) &&
      isYamlMappingKeyStart(text, next.pos, next.lineEnd)
    ) {
      return null;
    }
    cur = next;
    advanced = true;
    props += 1;
  }

  if (!advanced && !isYamlBlockHeaderValid(text, cur.pos, cur.lineEnd)) {
    return null;
  }
  return cur;
}

function hasMatchingTernaryColonAhead(text: string, afterQuestionPos: number): boolean {
  const start = skipWs(text, afterQuestionPos, true);
  if (start >= text.length) return false;
  let afterExpr = -1;
  const q = scanQuotedValue(text, start, false);
  if (q) {
    if (!q.closed) return false;
    afterExpr = q.closingEnd;
  } else {
    const ch = text.charCodeAt(start);
    if (ch === 0x28) {
      const endPos = findLineEnd(text, start).lineEnd;
      afterExpr = scanBalancedDelims(text, start, 0x28, 0x29, Math.min(text.length, start + 512));
      if (afterExpr > endPos && afterExpr >= text.length) return false;
    } else {
      const lineEnd = findLineEnd(text, start).lineEnd;
      if (start >= lineEnd) return false;
      afterExpr = scanUnquotedTokenEnd(text, start, lineEnd, {
        stopAtTernary: true,
        stopAtTernaryColon: true,
      });
    }
  }
  if (afterExpr <= start) return false;
  const colonPos = skipWs(text, afterExpr, true);
  if (colonPos >= text.length || text.charCodeAt(colonPos) !== 0x3a) return false;
  const next = colonPos + 1 < text.length ? text.charCodeAt(colonPos + 1) : 0;
  const next2 = colonPos + 2 < text.length ? text.charCodeAt(colonPos + 2) : 0;
  return next !== 0x3a && !(next === 0x2f && next2 === 0x2f);
}

function peekTopLevelExprOperator(
  text: string,
  cur: number,
  exprStart: number,
  allowNewlines: boolean,
  lineEnd: number,
  sawTernaryQuestion: boolean
): { afterOp: number; nextSawQuestion: boolean } | null {
  const limit = allowNewlines ? text.length : lineEnd;
  let opPos = skipWs(text, cur, allowNewlines);
  if (!allowNewlines && opPos >= lineEnd) {
    let nlPos = lineEnd;
    if (nlPos < text.length && text.charCodeAt(nlPos) === 0x0d) nlPos += 1;
    if (nlPos < text.length && text.charCodeAt(nlPos) === 0x0a) {
      const nextLineOp = skipWs(text, nlPos + 1, false);
      if (nextLineOp < text.length) {
        const n0 = text.charCodeAt(nextLineOp);
        const n1 = nextLineOp + 1 < text.length ? text.charCodeAt(nextLineOp + 1) : 0;
        const n2 = nextLineOp + 2 < text.length ? text.charCodeAt(nextLineOp + 2) : 0;
        if (
          (n0 === 0x7c && n1 === 0x7c) ||
          (n0 === 0x3f && n1 !== 0x2e) ||
          (sawTernaryQuestion && n0 === 0x3a && n1 !== 0x3a && !(n1 === 0x2f && n2 === 0x2f))
        ) {
          opPos = nextLineOp;
        }
      }
    }
  } else if (opPos >= limit) {
    return null;
  }
  if (opPos >= text.length) return null;

  const c0 = text.charCodeAt(opPos);
  const c1 = opPos + 1 < text.length ? text.charCodeAt(opPos + 1) : 0;
  const c2 = opPos + 2 < text.length ? text.charCodeAt(opPos + 2) : 0;

  if ((c0 === 0x7c && c1 === 0x7c) || (c0 === 0x3f && c1 === 0x3f)) {
    return { afterOp: opPos + 2, nextSawQuestion: sawTernaryQuestion };
  }

  const prev = opPos > exprStart ? text.charCodeAt(opPos - 1) : 0;
  const hasLeadBoundary =
    opPos > cur ||
    (opPos > exprStart && (prev === 0x29 || prev === 0x22 || prev === 0x27 || prev === 0x60));

  const isFollowedByOrOperand = (pos: number): boolean => {
    if (pos >= text.length) return false;
    const next = text.charCodeAt(pos);
    if (next === 0x28 || next === 0x22 || next === 0x27 || next === 0x60) return true;
    return allowNewlines ? isWhitespaceCode(next) : HORIZONTAL_WHITESPACE_CODES.has(next);
  };

  if (
    hasLeadBoundary &&
    (c0 === 0x6f || c0 === 0x4f) &&
    (c1 === 0x72 || c1 === 0x52) &&
    isFollowedByOrOperand(opPos + 2)
  ) {
    return { afterOp: opPos + 2, nextSawQuestion: sawTernaryQuestion };
  }
  if (c0 === 0x3f && c1 !== 0x3f && c1 !== 0x2e) {
    const nextOperand = skipWs(text, opPos + 1, true);
    if (nextOperand >= text.length) return null;
    if (
      opPos === cur &&
      opPos + 1 < text.length &&
      isWhitespaceCode(c1) &&
      !hasMatchingTernaryColonAhead(text, opPos + 1)
    ) {
      return null;
    }
    return { afterOp: opPos + 1, nextSawQuestion: true };
  }
  if (sawTernaryQuestion && c0 === 0x3a && c1 !== 0x3a && !(c1 === 0x2f && c2 === 0x2f)) {
    if (skipWs(text, opPos + 1, true) >= text.length) return null;
    return { afterOp: opPos + 1, nextSawQuestion: true };
  }

  return null;
}

function tryScanYamlBlockScalar(
  text: string,
  v: number,
  keyStart: number,
  guardStart: number,
  keyLineStart: number,
  lineEnd: number,
  nextLineStart: number
): { span: SensitiveValueSpan | null; nextIndex: number } | null {
  if (v >= lineEnd) return null;
  if (!isYamlBlockHeaderValid(text, v, lineEnd)) return null;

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
    bodySlice.length > 0 && !isAlreadyRedactedValue(bodySlice) && !isPureCodeRef(bodySlice);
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

function findSensitiveAssignmentSpans(text: string): SensitiveScanResult {
  const redactions: SensitiveValueSpan[] = [];
  const splitGuards: SensitiveValueSpan[] = [];
  const harCursors: HarScanCursor = { normal: 0, escaped: 0 };
  let cachedLineStart = 0;
  let cachedLineEnd = -1;
  let cachedNextLineStart = 0;
  let i = 0;

  const pushBoth = (span: SensitiveValueSpan): void => {
    redactions.push(span);
    splitGuards.push(span);
  };

  const getLineBounds = (pos: number): { lineStart: number; lineEnd: number; nextLineStart: number } => {
    if (pos >= cachedLineStart && cachedLineEnd >= 0 && pos <= cachedLineEnd) {
      return {
        lineStart: cachedLineStart,
        lineEnd: cachedLineEnd,
        nextLineStart: cachedNextLineStart,
      };
    }
    if (cachedLineEnd >= 0 && pos === cachedNextLineStart) {
      cachedLineStart = cachedNextLineStart;
    } else if (pos < cachedLineStart || pos > cachedNextLineStart) {
      cachedLineStart = pos === 0 ? 0 : text.lastIndexOf('\n', pos - 1) + 1;
    }
    const found = findLineEnd(text, pos);
    cachedLineEnd = found.lineEnd;
    cachedNextLineStart = found.nextLineStart;
    return {
      lineStart: cachedLineStart,
      lineEnd: cachedLineEnd,
      nextLineStart: cachedNextLineStart,
    };
  };

  while (i < text.length) {
    if (text.charCodeAt(i) === 0x7b) {
      const harNext = tryScanHarHeaderObject(text, i, harCursors, redactions, splitGuards);
      if (harNext !== null) {
        i = Math.max(i + 1, harNext);
        continue;
      }
      i += 1;
      continue;
    }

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
    const kind = classifySensitiveKey(rawKey);
    if (!kind) {
      i = Math.max(i + 1, afterKey);
      continue;
    }

    const keyWasQuoted = quoteStyle !== 'unquoted';
    let sepPos = -1;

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
        pushBoth({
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

    let v = skipWs(text, sepPos + 1, keyWasQuoted);
    if (quoteStyle !== 'escaped_double' && isColonSep) {
      const bounds = getLineBounds(keyStart);
      const vSameLine = skipWs(text, sepPos + 1, false);
      const resolved = resolveYamlValueStart(text, vSameLine, keyStart, bounds);
      if (resolved) {
        if (isYamlBlockHeaderValid(text, resolved.pos, resolved.lineEnd)) {
          const yamlBlock = tryScanYamlBlockScalar(
            text,
            resolved.pos,
            keyStart,
            guardStart,
            bounds.lineStart,
            resolved.lineEnd,
            resolved.nextLineStart
          );
          if (yamlBlock) {
            if (yamlBlock.span) pushBoth(yamlBlock.span);
            i = yamlBlock.nextIndex;
            continue;
          }
        } else if (resolved.pos !== vSameLine) {
          v = resolved.pos;
        }
      }
    }

    if (v >= text.length) {
      i = v;
      continue;
    }

    const firstV = text.charCodeAt(v);
    const startsQuoted =
      firstV === 0x22 ||
      firstV === 0x27 ||
      firstV === 0x60 ||
      (quoteStyle === 'escaped_double' &&
        firstV === 0x5c &&
        v + 1 < text.length &&
        text.charCodeAt(v + 1) === 0x22);

    if (text.charCodeAt(v) === 0x5b) {
      let arrKeyStart = keyStart;
      let arrGuardStart = guardStart;
      let scan = v + 1;
      let nextOuter = scan;
      let hadArrayRedaction = false;
      let arrayClosedCleanly = false;
      const isHeaderField = kind === 'header_secret' || kind === 'authorization';

      while (scan < text.length) {
        scan = skipWs(text, scan, true);
        if (scan >= text.length) {
          nextOuter = text.length;
          break;
        }
        if (text.charCodeAt(scan) === 0x5d) {
          nextOuter = scan + 1;
          arrayClosedCleanly = true;
          break;
        }
        const elem = scanQuotedValue(text, scan, quoteStyle === 'escaped_double');
        if (elem) {
          if (!elem.closed) {
            redactions.push({
              keyStart: arrKeyStart,
              guardStart: arrGuardStart,
              valueStart: elem.valueStart,
              valueEnd: text.length,
              closingEnd: text.length,
              isQuoted: true,
            });
            hadArrayRedaction = true;
            nextOuter = text.length;
            break;
          }
          if (shouldRedactQuotedValue(text.slice(elem.valueStart, elem.valueEnd))) {
            redactions.push({
              keyStart: arrKeyStart,
              guardStart: arrGuardStart,
              valueStart: elem.valueStart,
              valueEnd: elem.valueEnd,
              closingEnd: elem.closingEnd,
              isQuoted: true,
            });
            hadArrayRedaction = true;
          }
          arrKeyStart = elem.closingEnd;
          arrGuardStart = elem.closingEnd;
          scan = skipWs(text, elem.closingEnd, true);
        } else {
          const ch = text.charCodeAt(scan);
          if (ch === 0x7b || ch === 0x5b) {
            nextOuter = scan;
            break;
          }
          const primEnd = scanHarFlatPrimitive(text, scan);
          if (primEnd <= scan) {
            nextOuter = scan;
            break;
          }
          const primTok = text.slice(scan, primEnd);
          if (shouldRedactUnquotedToken(primTok, isHeaderField)) {
            redactions.push({
              keyStart: arrKeyStart,
              guardStart: arrGuardStart,
              valueStart: scan,
              valueEnd: primEnd,
              closingEnd: primEnd,
              isQuoted: false,
            });
            hadArrayRedaction = true;
          }
          arrKeyStart = primEnd;
          arrGuardStart = primEnd;
          scan = skipWs(text, primEnd, true);
        }

        if (scan < text.length && text.charCodeAt(scan) === 0x2c) {
          scan += 1;
          continue;
        }
        if (scan < text.length && text.charCodeAt(scan) === 0x5d) {
          nextOuter = scan + 1;
          arrayClosedCleanly = true;
          break;
        }
        nextOuter = scan >= text.length ? text.length : scan;
        break;
      }

      if (hadArrayRedaction || !arrayClosedCleanly) {
        splitGuards.push({
          keyStart,
          guardStart,
          valueStart: v,
          valueEnd: nextOuter,
          closingEnd: nextOuter,
          isQuoted: false,
        });
      }
      i = nextOuter;
      continue;
    }

    const { lineEnd } = getLineBounds(v);
    if (v >= lineEnd) {
      i = v;
      continue;
    }

    if (kind === 'cookie' && isColonSep && !startsQuoted) {
      const fieldEnd = findBareHeaderFieldEnd(text, v, lineEnd);
      const trimmedEnd = trimTrailingHorizontalWs(text, v, fieldEnd);
      if (trimmedEnd > v) {
        const lineVal = text.slice(v, trimmedEnd);
        if (
          !isPureCodeRef(lineVal) &&
          !isAlreadyRedactedValue(lineVal) &&
          (lineVal.includes('=') || shouldRedactUnquotedToken(lineVal, true))
        ) {
          pushBoth({
            keyStart,
            guardStart,
            valueStart: v,
            valueEnd: trimmedEnd,
            closingEnd: fieldEnd,
            isQuoted: false,
          });
        }
      }
      i = fieldEnd;
      continue;
    }

    if (kind === 'authorization' && isColonSep && !startsQuoted) {
      const fieldEnd = findBareHeaderFieldEnd(text, v, lineEnd);
      const schemeEnd = scanUnquotedTokenEnd(text, v, fieldEnd);
      const scheme = text.slice(v, schemeEnd).toLowerCase();
      if (
        schemeEnd < fieldEnd &&
        HORIZONTAL_WHITESPACE_CODES.has(text.charCodeAt(schemeEnd)) &&
        (SINGLE_TOKEN_AUTH_SCHEMES.has(scheme) || MULTIPART_AUTH_SCHEMES.has(scheme))
      ) {
        const restStart = skipWs(text, schemeEnd, false);
        const trimmedEnd = trimTrailingHorizontalWs(text, restStart, fieldEnd);
        if (trimmedEnd > restStart) {
          const restVal = text.slice(restStart, trimmedEnd);
          const singleNonSecret =
            !/\s/.test(restVal) && UNQUOTED_NON_SECRET_LITERALS.has(restVal.toLowerCase());
          if (!isPureCodeRef(restVal) && !isAlreadyRedactedValue(restVal) && !singleNonSecret) {
            pushBoth({
              keyStart,
              guardStart: schemeEnd,
              valueStart: restStart,
              valueEnd: trimmedEnd,
              closingEnd: fieldEnd,
              isQuoted: false,
            });
          }
        }
        i = fieldEnd;
        continue;
      }

      const trimmedEnd = trimTrailingHorizontalWs(text, v, fieldEnd);
      if (
        trimmedEnd > v &&
        !isPureCodeRef(text.slice(v, trimmedEnd)) &&
        !isAlreadyRedactedValue(text.slice(v, trimmedEnd)) &&
        hasAnySecretBareToken(text, v, trimmedEnd)
      ) {
        pushBoth({
          keyStart,
          guardStart,
          valueStart: v,
          valueEnd: trimmedEnd,
          closingEnd: fieldEnd,
          isQuoted: false,
        });
      }
      i = fieldEnd;
      continue;
    }

    const isHeaderField = kind === 'header_secret' || kind === 'authorization';
    let openParens = 0;
    let cur = v;
    let branchCount = 0;
    let branchGuard = guardStart;
    let firstRedactedGuard = guardStart;
    let lastEnd = v;
    let hadUnclosed = false;
    let sawTernaryQuestion = false;
    const exprRedactions: SensitiveValueSpan[] = [];

    while (cur < text.length) {
      while (cur < text.length) {
        cur = skipWs(text, cur, openParens > 0);
        if (cur < text.length && text.charCodeAt(cur) === 0x28) {
          openParens += 1;
          cur += 1;
          continue;
        }
        break;
      }
      if (cur >= text.length) break;

      const branchLineEnd = getLineBounds(cur).lineEnd;
      const bQuoted = scanQuotedValue(text, cur, quoteStyle === 'escaped_double');
      if (bQuoted) {
        if (
          !bQuoted.closed ||
          shouldRedactQuotedValue(text.slice(bQuoted.valueStart, bQuoted.valueEnd))
        ) {
          if (exprRedactions.length === 0) firstRedactedGuard = branchGuard;
          exprRedactions.push({
            keyStart,
            guardStart: branchGuard,
            valueStart: bQuoted.valueStart,
            valueEnd: bQuoted.valueEnd,
            closingEnd: bQuoted.closingEnd,
            isQuoted: true,
          });
        }
        cur = bQuoted.closingEnd;
        lastEnd = Math.max(lastEnd, cur);
        branchCount += 1;
        if (!bQuoted.closed) {
          hadUnclosed = true;
          lastEnd = text.length;
          break;
        }
      } else {
        if (cur >= branchLineEnd) break;
        const rawEnd = scanUnquotedTokenEnd(text, cur, branchLineEnd, {
          stopAtTernary: true,
          stopAtTernaryColon: sawTernaryQuestion,
        });
        const { value: tok } = trimTrailingUnmatchedDelimiters(text.slice(cur, rawEnd));
        const tokEnd = cur + tok.length;
        if (tok.length === 0) {
          lastEnd = Math.max(lastEnd, rawEnd);
          break;
        }
        if (shouldRedactUnquotedToken(tok, isHeaderField)) {
          if (exprRedactions.length === 0) firstRedactedGuard = branchGuard;
          exprRedactions.push({
            keyStart,
            guardStart: branchGuard,
            valueStart: cur,
            valueEnd: tokEnd,
            closingEnd: tokEnd,
            isQuoted: false,
          });
        }
        cur = Math.max(cur, rawEnd);
        lastEnd = Math.max(lastEnd, cur);
        branchCount += 1;
      }

      while (openParens > 0) {
        const afterWs = skipWs(text, cur, true);
        if (afterWs < text.length && text.charCodeAt(afterWs) === 0x29) {
          openParens -= 1;
          cur = afterWs + 1;
          lastEnd = Math.max(lastEnd, cur);
          continue;
        }
        break;
      }

      const opLineEnd = getLineBounds(cur).lineEnd;
      const op = peekTopLevelExprOperator(
        text,
        cur,
        v,
        openParens > 0,
        opLineEnd,
        sawTernaryQuestion
      );
      if (!op) break;
      sawTernaryQuestion = op.nextSawQuestion;
      branchGuard = op.afterOp;
      const nextOperandPos = skipWs(text, op.afterOp, true);
      if (nextOperandPos <= cur) break;
      cur = nextOperandPos;
    }

    for (const span of exprRedactions) {
      redactions.push(span);
    }
    if (exprRedactions.length > 0) {
      if (
        branchCount === 1 &&
        exprRedactions.length === 1 &&
        openParens === 0 &&
        exprRedactions[0]!.isQuoted
      ) {
        splitGuards.push(exprRedactions[0]!);
      } else {
        const guardEnd = hadUnclosed ? text.length : lastEnd;
        splitGuards.push({
          keyStart,
          guardStart: firstRedactedGuard,
          valueStart: firstRedactedGuard,
          valueEnd: guardEnd,
          closingEnd: guardEnd,
          isQuoted: false,
        });
      }
    }
    i = Math.max(v, lastEnd);
  }

  return { redactions, splitGuards };
}

function redactSensitiveAssignmentsAndHeaders(text: string): string {
  const { redactions } = findSensitiveAssignmentSpans(text);
  if (redactions.length === 0) return text;
  const chunks: string[] = [];
  let copiedUpTo = 0;
  for (const span of redactions) {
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
  output = redactClosedPrivateKeyPems(output);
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

  const { splitGuards } = findSensitiveAssignmentSpans(rawText);
  for (const span of splitGuards) {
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
    head: detachString(rawText.slice(0, headEnd)),
    tail: tailStart < rawText.length ? detachString(rawText.slice(tailStart)) : '',
    tailContext: detachString(tailContext),
    startsInsideOpenPem: isOffsetInsideOpenPrivateKeyPem(rawText, tailStart),
  };
}

export function captureRawForCap(rawText: string, cap: number): RawTextSlot {
  if (rawText.length <= cap + RAW_SANITIZE_MARGIN * 2) {
    return { kind: 'full', text: detachString(rawText) };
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
