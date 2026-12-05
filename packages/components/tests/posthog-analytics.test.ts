import { describe, expect, it, vi } from 'vitest';
import {
  POSTHOG_INIT_PROPERTY_DENYLIST,
  POSTHOG_PROPERTY_DENYLIST,
  capturePostHogEvent,
  sanitizePostHogProperties,
} from '../src/lib/posthog-analytics';

describe('PostHog analytics helpers', () => {
  it('keeps event properties as captured except denylisted keys', () => {
    expect(
      sanitizePostHogProperties({
        user_id: 'user_123',
        platform: 'electron',
        cli_type: 'custom',
        agent_type: 'my-internal-agent',
        workspace_id: 'workspace_123',
        session_id: 'session_123',
        submit_route: 'queue',
        $current_url: 'https://app.lody.ai/acme/session/session_123',
        $pathname: '/acme/session/session_123',
        workspace_slug: 'secret-team',
        repo_full_name: 'private/repo',
        error_message: 'contains local paths and tokens',
        token: 'secret',
        missing: undefined,
        nested: { ok: true },
      })
    ).toEqual({
      user_id: 'user_123',
      platform: 'electron',
      cli_type: 'custom',
      agent_type: 'my-internal-agent',
      workspace_id: 'workspace_123',
      session_id: 'session_123',
      submit_route: 'queue',
      nested: { ok: true },
    });
  });

  it('keeps PostHog reserved transport keys out of the init property_denylist', () => {
    // posthog-js carries the project API key as `properties.token` and deletes
    // any property_denylist key *after* setting it. Denylisting `token`/`api_key`
    // at init strips the credential and ingestion rejects events with
    // "event submitted without an api_key". App scrubbing must still drop them.
    expect(POSTHOG_PROPERTY_DENYLIST).toContain('token');
    expect(POSTHOG_PROPERTY_DENYLIST).toContain('api_key');
    expect(POSTHOG_INIT_PROPERTY_DENYLIST).not.toContain('token');
    expect(POSTHOG_INIT_PROPERTY_DENYLIST).not.toContain('api_key');
    // Non-reserved sensitive keys (e.g. auto-captured URLs) must still be denied.
    expect(POSTHOG_INIT_PROPERTY_DENYLIST).toContain('$current_url');
    expect(POSTHOG_INIT_PROPERTY_DENYLIST).toContain('email');
  });

  it('captures events through sanitized properties', () => {
    const capture = vi.fn();

    capturePostHogEvent({ capture }, 'session/start_failed', {
      workspace_id: 'workspace_123',
      error_message: 'private failure',
      failure_reason: 'unknown',
    });

    expect(capture).toHaveBeenCalledWith('session/start_failed', {
      workspace_id: 'workspace_123',
      failure_reason: 'unknown',
    });
  });
});
