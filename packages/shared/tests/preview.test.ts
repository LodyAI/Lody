import { describe, expect, it } from 'vitest';

import {
  PREVIEW_ACCESS_TOKEN_COOKIE,
  applyPreviewEmbeddingHeaders,
  buildPreviewAccessTokenCookie,
  hasReportedPreviewTarget,
  isQuickTunnelViewerUrl,
  removePreviewQueryParamFromSearch,
  sanitizePreviewProxyResponseHeaders,
  setPreviewQueryParamInUrl,
} from '../src/preview';

describe('Quick Tunnel viewer URL shape', () => {
  it('requires an HTTPS Quick origin (clean or with non-empty capability), independently of old preview domains', () => {
    expect(isQuickTunnelViewerUrl('https://preview-example.trycloudflare.com/')).toBe(true);
    expect(
      isQuickTunnelViewerUrl(
        'https://preview-example.trycloudflare.com/page?__lody_preview_token=capability'
      )
    ).toBe(true);
    for (const url of [
      'https://preview-example.trycloudflare.com/?__lody_preview_token=',
      'http://preview-example.trycloudflare.com/',
      'http://preview-example.trycloudflare.com/?__lody_preview_token=capability',
      'https://user:pass@preview-example.trycloudflare.com/?__lody_preview_token=capability',
      'https://preview-example.trycloudflare.com:8080/?__lody_preview_token=capability',
      'https://nested.preview-example.trycloudflare.com/?__lody_preview_token=capability',
      'https://preview-example.trycloudflare.com.attacker.test/?__lody_preview_token=capability',
      'https://preview-example.mylody.app/?__lody_preview_token=capability',
    ])
      expect(isQuickTunnelViewerUrl(url)).toBe(false);
  });
});

describe('preview access token cookie', () => {
  it('adds and removes preview capabilities without normalizing bare query params', () => {
    const viewerUrl = setPreviewQueryParamInUrl(
      new URL(
        'http://127.0.0.1:5173/DownloadPage.vue?vue&type=style&index=0&lang.css&__lody_local_preview_token=stale'
      ),
      '__lody_local_preview_token',
      'local token'
    );

    expect(viewerUrl.toString()).toBe(
      'http://127.0.0.1:5173/DownloadPage.vue?vue&type=style&index=0&lang.css&__lody_local_preview_token=local%20token'
    );
    expect(removePreviewQueryParamFromSearch(viewerUrl.search, '__lody_local_preview_token')).toBe(
      '?vue&type=style&index=0&lang.css'
    );
  });

  it('uses partitioned third-party cookie attributes for embedded previews', () => {
    const now = 1_800_000;
    const cookie = buildPreviewAccessTokenCookie({
      token: 'preview token/with+chars',
      expiresAt: now + 120_000,
      now,
    });

    expect(cookie).toBe(
      `${PREVIEW_ACCESS_TOKEN_COOKIE}=preview%20token%2Fwith%2Bchars; Max-Age=120; Path=/; Secure; HttpOnly; SameSite=None; Partitioned`
    );
  });
});

describe('preview proxy response headers', () => {
  it('removes frame embedding blockers while preserving other response headers', () => {
    expect(
      sanitizePreviewProxyResponseHeaders([
        ['Content-Type', 'text/html; charset=utf-8'],
        ['X-Frame-Options', 'SAMEORIGIN'],
        [
          'Content-Security-Policy',
          "default-src 'self'; frame-ancestors 'none'; script-src 'self' 'unsafe-inline'",
        ],
        ['Content-Security-Policy-Report-Only', "frame-ancestors 'none'"],
      ])
    ).toEqual([
      ['Content-Type', 'text/html; charset=utf-8'],
      ['Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'"],
      ['Content-Security-Policy-Report-Only', "frame-ancestors 'none'"],
    ]);
  });
});

describe('preview embedding headers', () => {
  it('overrides any pre-existing embedder/resource policy from the upstream response', () => {
    const headers = applyPreviewEmbeddingHeaders(
      new Headers({
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Type': 'text/html',
      })
    );
    expect(headers.get('Cross-Origin-Embedder-Policy')).toBe('credentialless');
    expect(headers.get('Cross-Origin-Resource-Policy')).toBe('cross-origin');
    expect(headers.get('Content-Type')).toBe('text/html');
  });
});

describe('preview entry point availability', () => {
  it('stays hidden until the agent reports a candidate', () => {
    expect(hasReportedPreviewTarget({})).toBe(false);
    expect(hasReportedPreviewTarget({ candidateStatus: 'none' })).toBe(false);
    // A rejected report (non-loopback host, dead port, …) is not a target.
    expect(hasReportedPreviewTarget({ candidateStatus: 'invalid' })).toBe(false);
    // An idle/finished connection alone leaves nothing to open.
    expect(hasReportedPreviewTarget({ connectionStatus: 'idle' })).toBe(false);
    expect(hasReportedPreviewTarget({ connectionStatus: 'revoked' })).toBe(false);
    expect(hasReportedPreviewTarget({ connectionStatus: 'expired' })).toBe(false);
    expect(hasReportedPreviewTarget({ connectionStatus: 'failed' })).toBe(false);
  });

  it('appears for a reported candidate or a live connection', () => {
    expect(hasReportedPreviewTarget({ candidateStatus: 'reported' })).toBe(true);
    expect(hasReportedPreviewTarget({ candidateStatus: 'validating' })).toBe(true);
    expect(hasReportedPreviewTarget({ candidateStatus: 'available' })).toBe(true);
    // A live connection survives a candidate that was cleared or invalidated.
    expect(
      hasReportedPreviewTarget({ candidateStatus: 'invalid', connectionStatus: 'active' })
    ).toBe(true);
    expect(hasReportedPreviewTarget({ connectionStatus: 'creating' })).toBe(true);
  });
});
