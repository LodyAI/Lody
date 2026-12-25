import { describe, expect, it } from 'vitest';
import { isSubscriptionQuotaEligible } from '../src/subscription-quota';
import { assertManagedCodexProfileConfig } from '../src/codex-auth-profile';

describe('subscription quota account eligibility', () => {
  it('allows only audited proxy and locale settings for builtin Antigravity', () => {
    expect(
      isSubscriptionQuotaEligible({
        cliType: 'builtin',
        agentType: 'antigravity',
        env: {
          https_proxy: 'http://localhost:8080',
          NO_PROXY: 'localhost',
          LANG: 'en_US.UTF-8',
          LC_ALL: 'en_US.UTF-8',
          TZ: 'UTC',
        },
      })
    ).toBe(true);
    for (const key of [
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_GENAI_USE_VERTEXAI',
      'HOME',
      'XDG_CONFIG_HOME',
      'NODE_OPTIONS',
      'UNRECOGNIZED_AUTH_SETTING',
    ]) {
      for (const env of [{ [key]: 'synthetic' }, { [key.toLowerCase()]: '' }]) {
        expect(
          isSubscriptionQuotaEligible({ cliType: 'builtin', agentType: 'antigravity', env })
        ).toBe(false);
      }
    }
    expect(
      isSubscriptionQuotaEligible({
        cliType: 'builtin',
        agentType: 'antigravity',
        env: { LANG: 'en_US.UTF-8', GOOGLE_API_KEY: 'synthetic' },
      })
    ).toBe(false);
    expect(
      isSubscriptionQuotaEligible({
        cliType: 'builtin',
        agentType: 'antigravity',
        brandId: 'deepseek',
      })
    ).toBe(false);
    expect(
      isSubscriptionQuotaEligible({
        cliType: 'builtin',
        agentType: 'antigravity',
        magpieGatewayUrl: 'http://localhost:8000',
      })
    ).toBe(false);
  });

  it.each(['codex', 'claude', 'grok'])('allows ordinary tool settings for %s', (agentType) => {
    expect(
      isSubscriptionQuotaEligible({
        cliType: 'builtin',
        agentType,
        env: { OP_TOKEN: 'synthetic', LANG: 'en_US.UTF-8', HTTP_PROXY: 'http://localhost:8080' },
      })
    ).toBe(true);
  });

  it.each([
    ['claude', 'ANTHROPIC_API_KEY'],
    ['claude', 'ANTHROPIC_BASE_URL'],
    ['claude', 'CLAUDE_CODE_USE_BEDROCK'],
    ['claude', 'CLAUDE_CODE_USE_VERTEX'],
    ['claude', 'CLAUDE_CODE_OAUTH_TOKEN'],
    ['claude', 'CLAUDE_CONFIG_DIR'],
    ['codex', 'OPENAI_API_KEY'],
    ['codex', 'CODEX_HOME'],
    ['codex', 'CODEX_CONFIG'],
    ['codex', 'MODEL_PROVIDER'],
    ['codex', 'DEFAULT_AUTH_REQUEST'],
    ['grok', 'XAI_API_KEY'],
    ['grok', 'GROK_HOME'],
    ['grok', 'GROK_CONFIG'],
    ['grok', 'GROK_DEFAULT_MODEL'],
  ])('rejects %s account override %s, including empty and Windows casing', (agentType, key) => {
    for (const env of [{ [key]: 'synthetic' }, { [key.toLowerCase()]: '' }]) {
      expect(isSubscriptionQuotaEligible({ cliType: 'builtin', agentType, env })).toBe(false);
    }
  });

  it('allows managed ChatGPT profiles with tool credentials but preserves profile validation', () => {
    const config = {
      cliType: 'builtin',
      agentType: 'codex',
      env: { OP_TOKEN: 'synthetic' },
      codexAuth: { mode: 'chatgpt' as const, profileId: '60a84cb4-50fd-4590-9f69-6055ffef0c57' },
    };
    expect(() => assertManagedCodexProfileConfig(config)).not.toThrow();
    expect(isSubscriptionQuotaEligible({ ...config, cliType: 'builtin' })).toBe(true);
    expect(() =>
      assertManagedCodexProfileConfig({ ...config, env: { CODEX_HOME: '/other' } })
    ).toThrow();
    expect(
      isSubscriptionQuotaEligible({
        ...config,
        cliType: 'builtin',
        codexAuth: { ...config.codexAuth, mode: 'api-key', baseUrl: 'https://example.test/v1' },
      })
    ).toBe(false);
  });

  it.each(['codex', 'claude', 'grok'])(
    'keeps third-party and home overrides isolated for %s',
    (agentType) => {
      const config = { cliType: 'builtin' as const, agentType };
      expect(isSubscriptionQuotaEligible({ ...config, brandId: 'deepseek' })).toBe(false);
      expect(
        isSubscriptionQuotaEligible({ ...config, magpieGatewayUrl: 'http://localhost:9000' })
      ).toBe(false);
      expect(isSubscriptionQuotaEligible({ ...config, env: { HOME: '/other' } })).toBe(false);
    }
  );

  it('does not apply another runtime’s credential keys or change other adapter policies', () => {
    expect(
      isSubscriptionQuotaEligible({
        cliType: 'builtin',
        agentType: 'codex',
        env: { ANTHROPIC_API_KEY: 'tool-key' },
      })
    ).toBe(true);
    expect(
      isSubscriptionQuotaEligible({
        cliType: 'custom',
        agentType: 'example',
        env: { XAI_API_KEY: 'synthetic' },
      })
    ).toBe(true);
    expect(
      isSubscriptionQuotaEligible({
        cliType: 'builtin',
        agentType: 'kimi',
        env: { TOOL_TOKEN: 'synthetic' },
      })
    ).toBe(false);
    expect(isSubscriptionQuotaEligible({ cliType: 'builtin', agentType: 'kimi', env: {} })).toBe(
      true
    );
  });

  it('handles managed OAuth account profiles across grok and claude', () => {
    const accountProfile = {
      mode: 'oauth' as const,
      profileId: '95f3c867-51f6-4347-9382-6fd3eb4c1e4a',
    };
    expect(
      isSubscriptionQuotaEligible({
        cliType: 'builtin',
        agentType: 'grok',
        accountProfile,
        env: { OP_TOKEN: 'synthetic' },
      })
    ).toBe(true);
    // Isolated Claude profiles stay ineligible until acp-extension-claude/src/usage.ts
    // reads CLAUDE_CONFIG_DIR and its macOS Keychain path hash.
    expect(
      isSubscriptionQuotaEligible({
        cliType: 'builtin',
        agentType: 'claude',
        accountProfile,
        env: {},
      })
    ).toBe(false);
  });

  it.each(['codex', 'claude', 'grok', 'kimi', 'antigravity'] as const)(
    'treats projected gateway and custom-api accountKind rows as ineligible for %s',
    (agentType) => {
      expect(
        isSubscriptionQuotaEligible({
          cliType: 'builtin',
          agentType,
          accountKind: 'gateway',
          env: {},
        })
      ).toBe(false);
      expect(
        isSubscriptionQuotaEligible({
          cliType: 'builtin',
          agentType,
          accountKind: 'custom-api',
          env: {},
        })
      ).toBe(false);
    }
  );
});
