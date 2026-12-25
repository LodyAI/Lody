import { describe, expect, it } from 'vitest';
import {
  detectAntigravityMcpPreloadTimeout,
  formatAntigravityMcpPreloadTimeoutWarning,
} from './antigravity-mcp-preload';

describe('detectAntigravityMcpPreloadTimeout', () => {
  it('matches the Antigravity preload timeout line', () => {
    expect(
      detectAntigravityMcpPreloadTimeout(
        "Failed to preload the session's MCP servers: context deadline exceeded"
      )
    ).toBe(true);
  });

  it('matches when the line is embedded in a larger stderr tail', () => {
    expect(
      detectAntigravityMcpPreloadTimeout(
        "starting agent\nFailed to preload the session's MCP servers: context deadline exceeded\nready"
      )
    ).toBe(true);
  });

  it('does not match unrelated stderr', () => {
    expect(detectAntigravityMcpPreloadTimeout('')).toBe(false);
    expect(detectAntigravityMcpPreloadTimeout('MCP server started')).toBe(false);
    expect(detectAntigravityMcpPreloadTimeout('Failed to preload the session')).toBe(false);
  });
});

describe('formatAntigravityMcpPreloadTimeoutWarning', () => {
  it('names the missing Lody MCP tools and the degraded state', () => {
    const warning = formatAntigravityMcpPreloadTimeoutWarning();
    expect(warning).toContain('lody_help');
    expect(warning).toContain('lody_session_status_many');
    expect(warning).toContain('lody_session_chat');
    expect(warning).toContain('without Lody MCP tools');
  });
});
