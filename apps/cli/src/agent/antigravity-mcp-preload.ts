/**
 * Detection for Antigravity's internal MCP preload timeout.
 *
 * Antigravity preloads the `mcpServers` passed to `session/new` itself and, on
 * timeout (~5s), logs `Failed to preload the session's MCP servers: context
 * deadline exceeded` to stderr and still returns a valid session. The ACP
 * response carries no MCP-readiness signal, so without this check Lody marks
 * the session ready and reports success even though the agent has no Lody MCP
 * tools (e.g. `lody_help`, `lody_session_status_many`, `lody_session_chat`).
 */

export const ANTIGRAVITY_MCP_PRELOAD_TIMEOUT_PATTERN =
  /Failed to preload the session['’]?s MCP servers/i;

export function detectAntigravityMcpPreloadTimeout(stderrText: string): boolean {
  return ANTIGRAVITY_MCP_PRELOAD_TIMEOUT_PATTERN.test(stderrText);
}

export function formatAntigravityMcpPreloadTimeoutWarning(): string {
  return (
    "Antigravity timed out preloading the session's MCP servers, so this session " +
    'may start without Lody MCP tools (for example lody_help, lody_session_status_many, ' +
    'and lody_session_chat). The session was started anyway; starting a new session ' +
    'may restore the tools.'
  );
}
