import { describe, expect, it, vi } from 'vitest';
import {
  POSTHOG_INIT_PROPERTY_DENYLIST,
  POSTHOG_PROPERTY_DENYLIST,
  capturePostHogEvent,
  sanitizePostHogProperties,
} from '../src/lib/posthog-analytics';

describe('PostHog analytics helpers', () => {
  it('removes sensitive event properties while keeping opaque ids and minimal distribution enums', () => {
    expect(
      sanitizePostHogProperties({
        user_id: 'user_123',
        platform: 'electron',
        cli_type: 'builtin',
        agent_type: 'claude',
        is_new_user: true,
        outcome: 'success',
        workspace_id: 'workspace_123',
        $current_url: 'https://app.lody.ai/acme/session/session_123',
        $pathname: '/acme/session/session_123',
        $referrer: 'https://example.com/private-path',
        session_id: 'session_123',
        machine_id: 'machine_123',
        repo_full_name: 'private/repo',
        workspace_slug: 'secret-team',
        error_message: 'contains local paths and tokens',
        nested: {
          token: 'secret',
          ok: true,
        },
      })
    ).toEqual({
      user_id: 'user_123',
      platform: 'electron',
      cli_type: 'builtin',
      agent_type: 'claude',
      is_new_user: true,
      outcome: 'success',
    });

    expect(
      sanitizePostHogProperties({
        cli_type: 'custom',
        agent_type: 'my-private-internal-agent',
      })
    ).toEqual({
      cli_type: 'custom',
      agent_type: 'other',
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
      failure_reason: 'unknown',
    });
  });
});
