import { describe, expect, it } from 'vitest';
import {
  applyPreviewEmbeddingHeaders,
  hasReportedPreviewTarget,
  isQuickTunnelViewerUrl,
  removePreviewQueryParamFromSearch,
  sanitizePreviewProxyResponseHeaders,
  setPreviewQueryParamInUrl,
} from '../src/preview';

describe('Quick Tunnel viewer URL shape', () => {
  it('requires an HTTPS Quick origin (clean or with non-empty capability)', () => {
    expect(isQuickTunnelViewerUrl('https://preview-example.trycloudflare.com/')).toBe(true);
    expect(
      isQuickTunnelViewerUrl(
        'https://preview-example.trycloudflare.com/page?__lody_preview_token=capability'
      )
    ).toBe(true);
    for (const url of [
      'https://preview-example.trycloudflare.com/?__lody_preview_token=',
      'http://preview-example.trycloudflare.com/',
      'https://user:pass@preview-example.trycloudflare.com/?__lody_preview_token=capability',
      'https://preview-example.trycloudflare.com:8080/?__lody_preview_token=capability',
      'https://nested.preview-example.trycloudflare.com/?__lody_preview_token=capability',
      'https://preview-example.trycloudflare.com.attacker.test/?__lody_preview_token=capability',
      'https://preview-example.mylody.app/?__lody_preview_token=capability',
    ])
      expect(isQuickTunnelViewerUrl(url)).toBe(false);
  });
});

describe('preview query params and headers', () => {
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

  it('removes frame embedding blockers and applies embedding headers', () => {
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

  it('reports preview availability only for reported candidates or live connections', () => {
    for (const preview of [
      {},
      { candidateStatus: 'none' as const },
      { candidateStatus: 'invalid' as const },
      { connectionStatus: 'failed' as const },
      { connectionStatus: 'closed' as const },
    ])
      expect(hasReportedPreviewTarget(preview)).toBe(false);

    for (const preview of [
      { candidateStatus: 'reported' as const },
      { candidateStatus: 'validating' as const },
      { candidateStatus: 'available' as const },
      { candidateStatus: 'invalid' as const, connectionStatus: 'active' as const },
      { connectionStatus: 'creating' as const },
    ])
      expect(hasReportedPreviewTarget(preview)).toBe(true);
  });
});
