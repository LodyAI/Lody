import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PLAY_ORIGIN = 'https://androidpublisher.googleapis.com';
const MAX_RELEASE_NOTES_CHARS = 500;
const ALLOWED_TRACKS = new Set(['internal', 'alpha', 'beta', 'production']);
const ALLOWED_STATUSES = new Set(['draft', 'inProgress', 'halted', 'completed']);
const ALLOWED_IN_REVIEW_BEHAVIORS = new Set(['CANCEL_IN_REVIEW_AND_SUBMIT', 'ERROR_IF_IN_REVIEW']);
const CHANGELOG_PLAY_LOCALES = {
  en: 'en-US',
  zh: 'zh-CN',
  'zh-hant': 'zh-TW',
  ja: 'ja-JP',
  ko: 'ko-KR',
  es: 'es-ES',
  fr: 'fr-FR',
  ru: 'ru-RU',
};

function check(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseChangelogFrontmatter(source) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(source);
  if (!match) return null;

  let version = null;
  let draft = false;
  for (const line of match[1].split(/\r?\n/u)) {
    const versionMatch = /^version\s*:\s*(.+)$/u.exec(line);
    if (versionMatch) {
      version = unquoteYamlScalar(versionMatch[1]);
      continue;
    }
    const draftMatch = /^draft\s*:\s*(.+)$/u.exec(line);
    if (draftMatch) {
      draft = unquoteYamlScalar(draftMatch[1]).toLowerCase() === 'true';
    }
  }

  return {
    version,
    draft,
    body: source.slice(match[0].length).trim(),
  };
}

export function formatPlayReleaseNoteText(markdown, maxChars = MAX_RELEASE_NOTES_CHARS) {
  check(Number.isInteger(maxChars) && maxChars >= 2, 'Invalid maxChars limit');
  const plain = String(markdown ?? '')
    .replace(/<[^>]+>/gu, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/^#{1,6}\s+/gmu, '')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();

  if (plain.length <= maxChars) {
    return plain;
  }

  // Enforce UTF-16 code-unit limit without splitting surrogate pairs.
  const budget = maxChars - 1;
  let truncated = '';
  for (const ch of plain) {
    if (truncated.length + ch.length > budget) break;
    truncated += ch;
  }
  return `${truncated.trimEnd()}…`;
}

export function loadPlayReleaseNotes({
  repoRoot,
  versionName,
  maxChars = MAX_RELEASE_NOTES_CHARS,
}) {
  check(typeof repoRoot === 'string' && repoRoot.length > 0, 'Missing repoRoot');
  check(typeof versionName === 'string' && versionName.length > 0, 'Missing versionName');

  const changelogRoot = path.join(repoRoot, 'site-docs', 'content', 'changelog');
  if (!existsSync(changelogRoot)) {
    return [];
  }

  const notes = [];
  for (const [localeDir, playLocale] of Object.entries(CHANGELOG_PLAY_LOCALES)) {
    const directory = path.join(changelogRoot, localeDir);
    if (!existsSync(directory)) continue;

    const matches = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.mdx'))
      .map((entry) => {
        const source = readFileSync(path.join(directory, entry.name), 'utf8');
        return parseChangelogFrontmatter(source);
      })
      .filter((entry) => entry && entry.version === versionName && !entry.draft);

    check(
      matches.length <= 1,
      `Expected at most one published ${localeDir} changelog for ${versionName}, found ${matches.length}`
    );

    if (matches.length === 1) {
      const text = formatPlayReleaseNoteText(matches[0].body, maxChars);
      if (text.length > 0) {
        notes.push({ language: playLocale, text });
      }
    }
  }

  return notes;
}

function buildPlayUrl(pathname, searchParams) {
  const url = new URL(pathname, PLAY_ORIGIN);
  check(url.origin === PLAY_ORIGIN && !url.username && !url.password, 'Unsafe Google Play API URL');
  if (searchParams) {
    for (const [key, value] of Object.entries(searchParams)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url;
}

function summarizeErrorBody(rawText) {
  if (!rawText) return '';
  try {
    const parsed = JSON.parse(rawText);
    const message = parsed?.error?.message;
    const status = parsed?.error?.status;
    if (typeof message === 'string' && message.length > 0) {
      return status ? `${status}: ${message}` : message;
    }
  } catch {
    // Non-JSON response; return bounded plain summary.
  }
  return rawText.replace(/\s+/gu, ' ').trim().slice(0, 300);
}

export async function publishToGooglePlay({
  accessToken,
  packageName,
  aabPath,
  versionName,
  versionCode,
  expectedSha256,
  track = 'production',
  status = 'completed',
  userFraction,
  changesNotSentForReview = false,
  changesInReviewBehavior = 'CANCEL_IN_REVIEW_AND_SUBMIT',
  releaseNotes = [],
  fetchImpl = globalThis.fetch,
  uploadTimeoutMs = 5 * 60 * 1000,
  requestTimeoutMs = 30_000,
}) {
  check(
    typeof accessToken === 'string' && accessToken.trim().length > 0,
    'Missing Google Play access token'
  );
  check(
    /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/u.test(packageName ?? ''),
    'Invalid Android packageName'
  );
  check(typeof aabPath === 'string' && aabPath.length > 0, 'Missing AAB file path');
  check(typeof versionName === 'string' && versionName.trim().length > 0, 'Missing versionName');
  const numericVersionCode = Number(versionCode);
  check(
    Number.isSafeInteger(numericVersionCode) &&
      numericVersionCode > 0 &&
      numericVersionCode <= 2_100_000_000,
    `Invalid Android versionCode: ${versionCode}`
  );
  check(ALLOWED_TRACKS.has(track), `Unsupported Google Play track: ${track}`);
  check(ALLOWED_STATUSES.has(status), `Unsupported Google Play release status: ${status}`);
  check(
    ALLOWED_IN_REVIEW_BEHAVIORS.has(changesInReviewBehavior),
    `Unsupported changesInReviewBehavior: ${changesInReviewBehavior}`
  );
  if (status === 'inProgress') {
    check(
      typeof userFraction === 'number' &&
        Number.isFinite(userFraction) &&
        userFraction > 0 &&
        userFraction < 1,
      'status=inProgress requires userFraction strictly between 0 and 1'
    );
  }
  for (const note of releaseNotes) {
    check(
      typeof note?.language === 'string' &&
        note.language.length > 0 &&
        typeof note?.text === 'string' &&
        note.text.length > 0 &&
        note.text.length <= MAX_RELEASE_NOTES_CHARS,
      `Invalid Google Play release note for ${note?.language ?? 'unknown'}`
    );
  }

  const aabBytes = await readFile(aabPath);
  check(aabBytes.length > 0, `AAB file is empty: ${aabPath}`);
  const localSha256 = createHash('sha256').update(aabBytes).digest('hex');
  if (expectedSha256) {
    check(
      localSha256 === expectedSha256.toLowerCase(),
      `AAB SHA-256 mismatch: expected ${expectedSha256}, got ${localSha256}`
    );
  }

  async function requestJson(
    method,
    pathname,
    { searchParams, body, timeoutMs = requestTimeoutMs, allowNotFound = false } = {}
  ) {
    const url = buildPlayUrl(pathname, searchParams);
    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken.trim()}`,
    };
    const init = {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetchImpl(url, init);
    if (allowNotFound && response.status === 404) {
      return null;
    }
    const text = await response.text();
    if (!response.ok) {
      const detail = summarizeErrorBody(text);
      throw new Error(
        `Google Play API ${method} ${url.pathname} failed (HTTP ${response.status})${detail ? `: ${detail}` : ''}`
      );
    }
    return text.trim().length > 0 ? JSON.parse(text) : {};
  }

  const encodedPackage = encodeURIComponent(packageName);
  const edit = await requestJson(
    'POST',
    `/androidpublisher/v3/applications/${encodedPackage}/edits`,
    {
      body: {},
    }
  );
  const editId = edit?.id;
  check(
    typeof editId === 'string' && editId.length > 0,
    'Google Play edit creation returned no edit id'
  );
  const encodedEdit = encodeURIComponent(editId);

  let committed = false;
  try {
    const [bundlesResponse, trackResponse, listingsResponse] = await Promise.all([
      requestJson(
        'GET',
        `/androidpublisher/v3/applications/${encodedPackage}/edits/${encodedEdit}/bundles`
      ),
      requestJson(
        'GET',
        `/androidpublisher/v3/applications/${encodedPackage}/edits/${encodedEdit}/tracks/${encodeURIComponent(track)}`,
        { allowNotFound: true }
      ),
      releaseNotes.length > 0
        ? requestJson(
            'GET',
            `/androidpublisher/v3/applications/${encodedPackage}/edits/${encodedEdit}/listings`,
            { allowNotFound: true }
          )
        : Promise.resolve(null),
    ]);

    const enabledLanguages = Array.isArray(listingsResponse?.listings)
      ? new Set(
          listingsResponse.listings
            .map((entry) => entry?.language)
            .filter((lang) => typeof lang === 'string' && lang.length > 0)
        )
      : null;
    const filteredReleaseNotes =
      enabledLanguages && enabledLanguages.size > 0
        ? releaseNotes.filter((note) => enabledLanguages.has(note.language))
        : releaseNotes;

    const existingReleases = Array.isArray(trackResponse?.releases) ? trackResponse.releases : [];
    const alreadyOnTrack = existingReleases.some(
      (release) =>
        Array.isArray(release.versionCodes) &&
        release.versionCodes.map(String).includes(String(numericVersionCode)) &&
        release.status === status
    );

    if (alreadyOnTrack) {
      await requestJson(
        'DELETE',
        `/androidpublisher/v3/applications/${encodedPackage}/edits/${encodedEdit}`
      ).catch(() => {});
      committed = true;
      return {
        action: 'already-published',
        packageName,
        track,
        status,
        versionName,
        versionCode: numericVersionCode,
        sha256: localSha256,
      };
    }

    const existingBundles = Array.isArray(bundlesResponse?.bundles) ? bundlesResponse.bundles : [];
    const existingBundle = existingBundles.find(
      (bundle) => Number(bundle?.versionCode) === numericVersionCode
    );

    let bundleUploaded = false;
    if (existingBundle) {
      if (typeof existingBundle.sha256 === 'string' && existingBundle.sha256.length > 0) {
        check(
          existingBundle.sha256.toLowerCase() === localSha256,
          `Google Play already has versionCode ${numericVersionCode} with different SHA-256`
        );
      }
    } else {
      const uploadUrl = buildPlayUrl(
        `/upload/androidpublisher/v3/applications/${encodedPackage}/edits/${encodedEdit}/bundles`,
        { uploadType: 'media' }
      );
      const uploadResponse = await fetchImpl(uploadUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken.trim()}`,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(aabBytes.length),
        },
        body: aabBytes,
        redirect: 'error',
        signal: AbortSignal.timeout(uploadTimeoutMs),
      });
      const uploadText = await uploadResponse.text();
      if (!uploadResponse.ok) {
        const detail = summarizeErrorBody(uploadText);
        throw new Error(
          `Google Play AAB upload failed (HTTP ${uploadResponse.status})${detail ? `: ${detail}` : ''}`
        );
      }
      const uploaded = uploadText.trim().length > 0 ? JSON.parse(uploadText) : {};
      check(
        Number(uploaded?.versionCode) === numericVersionCode,
        `Uploaded AAB versionCode ${uploaded?.versionCode} does not match expected ${numericVersionCode}`
      );
      bundleUploaded = true;
    }

    const releasePayload = {
      name: versionName,
      versionCodes: [String(numericVersionCode)],
      status,
      ...(status === 'inProgress' ? { userFraction } : {}),
      ...(filteredReleaseNotes.length > 0 ? { releaseNotes: filteredReleaseNotes } : {}),
    };

    await requestJson(
      'PUT',
      `/androidpublisher/v3/applications/${encodedPackage}/edits/${encodedEdit}/tracks/${encodeURIComponent(track)}`,
      {
        body: {
          track,
          releases: [releasePayload],
        },
      }
    );

    await requestJson(
      'POST',
      `/androidpublisher/v3/applications/${encodedPackage}/edits/${encodedEdit}:commit`,
      {
        searchParams: {
          changesNotSentForReview: changesNotSentForReview ? 'true' : 'false',
          changesInReviewBehavior,
        },
      }
    );
    committed = true;

    return {
      action: bundleUploaded ? 'uploaded-and-committed' : 'reused-bundle-and-committed',
      packageName,
      track,
      status,
      versionName,
      versionCode: numericVersionCode,
      sha256: localSha256,
      releaseNoteLocales: filteredReleaseNotes.map((note) => note.language),
    };
  } catch (error) {
    if (!committed) {
      await requestJson(
        'DELETE',
        `/androidpublisher/v3/applications/${encodedPackage}/edits/${encodedEdit}`
      ).catch(() => {});
    }
    throw error;
  }
}

async function runFromEnv() {
  const env = process.env;
  const aabPath = env.GOOGLE_PLAY_AAB_PATH || 'mobile-android-aab/app.aab';
  const metadataPath = env.GOOGLE_PLAY_METADATA_PATH || 'mobile-android-aab/metadata.json';

  let metadata = {};
  if (existsSync(metadataPath)) {
    metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
  }

  const packageName = env.GOOGLE_PLAY_PACKAGE_NAME || metadata.packageName || 'ai.lody.android';
  const versionName = env.MOBILE_VERSION_NAME || metadata.versionName;
  const versionCode = env.MOBILE_VERSION_CODE || metadata.versionCode;
  const expectedSha256 = env.GOOGLE_PLAY_AAB_SHA256 || metadata.sha256 || '';
  const track = (env.GOOGLE_PLAY_TRACK || 'production').trim();
  const status = (env.GOOGLE_PLAY_RELEASE_STATUS || 'completed').trim();
  const rawFraction = (env.GOOGLE_PLAY_USER_FRACTION || '').trim();
  const userFraction = rawFraction ? Number(rawFraction) : undefined;
  const changesNotSentForReview =
    (env.GOOGLE_PLAY_CHANGES_NOT_SENT_FOR_REVIEW || 'false').trim().toLowerCase() === 'true';
  const changesInReviewBehavior = (
    env.GOOGLE_PLAY_IN_REVIEW_BEHAVIOR || 'CANCEL_IN_REVIEW_AND_SUBMIT'
  ).trim();
  const repoRoot = env.GITHUB_WORKSPACE || process.cwd();

  const releaseNotes = loadPlayReleaseNotes({ repoRoot, versionName });
  const result = await publishToGooglePlay({
    accessToken: env.GOOGLE_PLAY_ACCESS_TOKEN,
    packageName,
    aabPath,
    versionName,
    versionCode,
    expectedSha256,
    track,
    status,
    userFraction,
    changesNotSentForReview,
    changesInReviewBehavior,
    releaseNotes,
  });

  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runFromEnv().catch((error) => {
    // Never leak access tokens or raw auth headers to CI logs.
    console.error(
      `[publish-google-play] ${error instanceof Error ? error.message : String(error)}`
    );
    process.exitCode = 1;
  });
}
