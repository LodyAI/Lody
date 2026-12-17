import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  formatPlayReleaseNoteText,
  loadPlayReleaseNotes,
  publishToGooglePlay,
} from './publish-google-play.mjs';

function makeTempAab(content = 'synthetic-signed-aab') {
  const dir = mkdtempSync(path.join(tmpdir(), 'lody-play-test-'));
  const aabPath = path.join(dir, 'app.aab');
  const bytes = Buffer.from(content);
  writeFileSync(aabPath, bytes);
  return {
    dir,
    aabPath,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

function jsonResponse(body, status = 200) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => payload,
  };
}

test('extracts localized Play release notes from published site changelogs and truncates safely within 500 UTF-16 chars', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lody-play-notes-'));
  try {
    mkdirSync(path.join(root, 'site-docs/content/changelog/en'), { recursive: true });
    mkdirSync(path.join(root, 'site-docs/content/changelog/zh'), { recursive: true });

    const longFeature = '✨ '.repeat(300);
    writeFileSync(
      path.join(root, 'site-docs/content/changelog/en/20261203-0.120.0.mdx'),
      `---\ntitle: '20261203-0.120.0'\nversion: 0.120.0\ndate: 2026-12-03\n---\n\n<img src="/x.png" alt="" />\n### ✨ Features\n\n- **Auto Play release**: See [guide](https://lody.ai) ${longFeature}\n`
    );
    writeFileSync(
      path.join(root, 'site-docs/content/changelog/zh/20261203-0.120.0.mdx'),
      `---\ntitle: '20261203-0.120.0'\nversion: '0.120.0'\ndate: 2026-12-03\n---\n\n### 新功能\n\n- **自动发布到 Google Play**：正式版直接上线。\n`
    );
    writeFileSync(
      path.join(root, 'site-docs/content/changelog/en/draft.mdx'),
      `---\nversion: 0.120.0\ndraft: true\n---\nDraft should be ignored\n`
    );

    const notes = loadPlayReleaseNotes({ repoRoot: root, versionName: '0.120.0' });
    assert.deepEqual(
      notes.map((n) => n.language),
      ['en-US', 'zh-CN']
    );
    assert.ok(notes[0].text.length <= 500);
    assert.ok(notes[0].text.endsWith('…'));
    assert.ok(!notes[0].text.includes('<img'));
    assert.ok(!notes[0].text.includes('https://lody.ai'));
    assert.equal(notes[1].text, '新功能\n\n- 自动发布到 Google Play：正式版直接上线。');

    // Verify surrogate pair at truncation boundary is never split into an unpaired surrogate.
    const emojiEdge = `${'a'.repeat(498)}🚀tail`;
    const formatted = formatPlayReleaseNoteText(emojiEdge, 500);
    assert.ok(formatted.length <= 500);
    assert.equal(formatted, `${'a'.repeat(498)}…`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('uploads AAB, updates production track as completed, and commits with CANCEL_IN_REVIEW_AND_SUBMIT', async () => {
  const { dir, aabPath, sha256 } = makeTempAab();
  const calls = [];
  try {
    const result = await publishToGooglePlay({
      accessToken: 'ya29.test-token',
      packageName: 'ai.lody.android',
      aabPath,
      versionName: '0.120.0',
      versionCode: 218400001,
      expectedSha256: sha256,
      track: 'production',
      status: 'completed',
      changesNotSentForReview: false,
      changesInReviewBehavior: 'CANCEL_IN_REVIEW_AND_SUBMIT',
      releaseNotes: [
        { language: 'en-US', text: 'English notes' },
        { language: 'zh-CN', text: '中文说明' },
        { language: 'fr-FR', text: 'Unconfigured listing language should be skipped' },
      ],
      fetchImpl: async (url, init) => {
        const href = String(url);
        calls.push({ method: init.method, url: href, init });
        assert.equal(init.redirect, 'error');
        assert.equal(init.headers.Authorization, 'Bearer ya29.test-token');
        if (href.endsWith('/edits') && init.method === 'POST') {
          return jsonResponse({ id: 'edit-123' });
        }
        if (href.endsWith('/edits/edit-123/bundles') && init.method === 'GET') {
          return jsonResponse({ bundles: [] });
        }
        if (href.endsWith('/edits/edit-123/tracks/production') && init.method === 'GET') {
          return jsonResponse({ track: 'production', releases: [] });
        }
        if (href.endsWith('/edits/edit-123/listings') && init.method === 'GET') {
          return jsonResponse({
            listings: [{ language: 'en-US' }, { language: 'zh-CN' }],
          });
        }
        if (href.includes('/upload/androidpublisher/v3/') && init.method === 'POST') {
          assert.equal(init.headers['Content-Type'], 'application/octet-stream');
          return jsonResponse({ versionCode: 218400001, sha256 });
        }
        if (href.endsWith('/edits/edit-123/tracks/production') && init.method === 'PUT') {
          const payload = JSON.parse(init.body);
          assert.deepEqual(payload, {
            track: 'production',
            releases: [
              {
                name: '0.120.0',
                versionCodes: ['218400001'],
                status: 'completed',
                releaseNotes: [
                  { language: 'en-US', text: 'English notes' },
                  { language: 'zh-CN', text: '中文说明' },
                ],
              },
            ],
          });
          return jsonResponse(payload);
        }
        if (href.includes('/edits/edit-123:commit') && init.method === 'POST') {
          const parsed = new URL(href);
          assert.equal(parsed.searchParams.get('changesNotSentForReview'), 'false');
          assert.equal(
            parsed.searchParams.get('changesInReviewBehavior'),
            'CANCEL_IN_REVIEW_AND_SUBMIT'
          );
          assert.equal(init.body, undefined);
          return jsonResponse({ id: 'edit-123' });
        }
        throw new Error(`Unexpected request: ${init.method} ${href}`);
      },
    });

    assert.equal(result.action, 'uploaded-and-committed');
    assert.deepEqual(result.releaseNoteLocales, ['en-US', 'zh-CN']);
    assert.equal(calls.length, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rerunning after the versionCode is already published on the target track exits idempotently without re-uploading', async () => {
  const { dir, aabPath, sha256 } = makeTempAab();
  const methods = [];
  try {
    const result = await publishToGooglePlay({
      accessToken: 'ya29.test-token',
      packageName: 'ai.lody.android',
      aabPath,
      versionName: '0.120.0',
      versionCode: 218400001,
      expectedSha256: sha256,
      track: 'production',
      status: 'completed',
      fetchImpl: async (url, init) => {
        const href = String(url);
        methods.push(`${init.method} ${new URL(href).pathname}`);
        if (href.endsWith('/edits') && init.method === 'POST') {
          return jsonResponse({ id: 'edit-456' });
        }
        if (href.endsWith('/edits/edit-456/bundles') && init.method === 'GET') {
          return jsonResponse({ bundles: [{ versionCode: 218400001, sha256 }] });
        }
        if (href.endsWith('/edits/edit-456/tracks/production') && init.method === 'GET') {
          return jsonResponse({
            track: 'production',
            releases: [{ versionCodes: ['218400001'], status: 'completed' }],
          });
        }
        if (href.endsWith('/edits/edit-456') && init.method === 'DELETE') {
          return jsonResponse(undefined, 204);
        }
        throw new Error(`Unexpected request: ${init.method} ${href}`);
      },
    });

    assert.equal(result.action, 'already-published');
    assert.ok(methods.some((entry) => entry.startsWith('DELETE ')));
    assert.ok(!methods.some((entry) => entry.includes('/upload/')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rerunning after bundle upload succeeded but track update failed reuses the matching bundle without re-uploading', async () => {
  const { dir, aabPath, sha256 } = makeTempAab();
  let uploadedCalled = false;
  try {
    const result = await publishToGooglePlay({
      accessToken: 'ya29.test-token',
      packageName: 'ai.lody.android',
      aabPath,
      versionName: '0.120.0',
      versionCode: 218400001,
      expectedSha256: sha256,
      track: 'internal',
      status: 'completed',
      fetchImpl: async (url, init) => {
        const href = String(url);
        if (href.includes('/upload/')) {
          uploadedCalled = true;
          throw new Error('Must not re-upload already present bundle');
        }
        if (href.endsWith('/edits') && init.method === 'POST') return jsonResponse({ id: 'e1' });
        if (href.endsWith('/edits/e1/bundles') && init.method === 'GET') {
          return jsonResponse({ bundles: [{ versionCode: 218400001, sha256 }] });
        }
        if (href.endsWith('/edits/e1/tracks/internal') && init.method === 'GET') {
          return jsonResponse(undefined, 404);
        }
        if (href.endsWith('/edits/e1/tracks/internal') && init.method === 'PUT') {
          return jsonResponse({});
        }
        if (href.includes('/edits/e1:commit') && init.method === 'POST') {
          return jsonResponse({ id: 'e1' });
        }
        throw new Error(`Unexpected request: ${init.method} ${href}`);
      },
    });

    assert.equal(uploadedCalled, false);
    assert.equal(result.action, 'reused-bundle-and-committed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fails closed and cleans up the open edit when Play already has a different AAB under the same versionCode', async () => {
  const { dir, aabPath, sha256 } = makeTempAab();
  let deletedEdit = false;
  try {
    await assert.rejects(
      publishToGooglePlay({
        accessToken: 'ya29.test-token',
        packageName: 'ai.lody.android',
        aabPath,
        versionName: '0.120.0',
        versionCode: 218400001,
        expectedSha256: sha256,
        fetchImpl: async (url, init) => {
          const href = String(url);
          if (href.endsWith('/edits') && init.method === 'POST') return jsonResponse({ id: 'e2' });
          if (href.endsWith('/edits/e2/bundles') && init.method === 'GET') {
            return jsonResponse({
              bundles: [{ versionCode: 218400001, sha256: '0'.repeat(64) }],
            });
          }
          if (href.endsWith('/edits/e2/tracks/production') && init.method === 'GET') {
            return jsonResponse({ track: 'production', releases: [] });
          }
          if (href.endsWith('/edits/e2') && init.method === 'DELETE') {
            deletedEdit = true;
            return jsonResponse(undefined, 204);
          }
          throw new Error(`Unexpected request: ${init.method} ${href}`);
        },
      }),
      /different SHA-256/
    );
    assert.equal(deletedEdit, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
