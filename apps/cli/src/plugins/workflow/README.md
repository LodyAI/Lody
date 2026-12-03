# Internal workflow contributions

[中文](README.zh.md)

The daemon accepts only definitions explicitly registered in [`internal/index.ts`](../internal/index.ts). Registration is bundled with Lody; catalog files retain enablement, configuration and grants, not executable-source authority. There is no third-party compiler, package installer, dynamic machine entrypoint or extension worker. Built-ins default to disabled.

[`plugin-registry.ts`](plugin-registry.ts) publishes enabled Roles, Skills and managed ACP provider references under `plugin:<plugin-id>:<contribution-id>`. Role prompts and Skill Markdown come from the registered definition, not manifest file paths. Disabling an extension removes its contributions and closes its workflow children. Configuration and stored business state survive disable/re-enable.

[`plugin-host.ts`](plugin-host.ts) owns direct internal callbacks, their cancellation and event delivery. [`internal-machine-runtime.ts`](../internal-machine-runtime.ts) registers handlers and constructs their context; it does not emulate child-process messages. Host calls still pass through the existing machine-host dispatcher and authorization checks. Storage and replay cursors remain in the extension state store.

[`plugin-workflow-harness.ts`](plugin-workflow-harness.ts) separately owns MCP and ACP process isolation. It reuses unchanged contribution generations and closes replaced children. An internal MCP registration must name a bundled entry explicitly; it is not permission to load caller-supplied code. The current Sorbet definition contributes managed Pi provider references, Roles and Skills, but no MCP memory server.

## Bounded teardown

Disable, removal and host disposal immediately revoke a generation's authority. They wait at most two seconds for existing work and cleanup, then report incomplete shutdown rather than confirming release. Independent generations are still cleaned up. A stalled generation retains its actual completion promise in a process-owned fence keyed by workspace, machine, extension and data directory; a replacement cannot start while it remains unresolved, including through a newly created host. Completion clears the fence; failed cleanup remains blocked until explicitly retried by its existing host or the daemon process exits. No timeout claims to cancel an already executing repository write.

## Owner authorization

Bundling, enabling and receiving an event do not issue an encrypted-workspace workflow grant. A background write requires both `workflow.autonomous` and the operation's manifest permission (`sessions.write` or `sessions.approve`). The daemon checks the signed owner grant, its current installation identity, and the actual project/role target through the existing authorizer. A completed turn supplies provenance, not authority for a new input. Disabling clears the grant.

Sorbet filters `session.turn.completed` by `agentRoleId` and subscribes with `resumeFromCursor`. Replay retains the verifier request ID and business key, parent Session and supplied origin turn. After creation, extension storage holds the verifier status. It needs no raw-state permission or startup history scan. The bundled definition is disabled until explicitly enabled; encrypted autonomous execution additionally requires the owner grant.
