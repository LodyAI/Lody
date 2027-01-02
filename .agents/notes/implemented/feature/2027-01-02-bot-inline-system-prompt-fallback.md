# Inline fallback when an ACP agent rejects a system prompt

Status: implemented
Translation: current

[中文](2027-01-02-bot-inline-system-prompt-fallback.zh.md)

## Abstract

Bot conversations need a client system prompt, but not every ACP agent advertises `sessionCapabilities.systemPrompt`. Startup previously failed with `[ACP_SYSTEM_PROMPT_UNSUPPORTED]`, excluding those agents even though Lody cannot change their adapters. `AgentClient` now uses the ACP field when advertised and otherwise prepends the same prompt as a leading `<lody_system_prompt>` text block on the first prompt after each session establishment. The prompt then lives in the agent's conversation transcript instead of its system channel and is re-sent once per establishment, including resume and fork.

## Decision

[The project coordinator note](../../proposed/feature/2026-11-11-project-coordinator-mode.md) recorded that an agent without ACP `systemPrompt` support could not run a Bot conversation and that concatenating the prompt into the user message was not an option. The owner reversed that restriction in favor of a fallback so existing ACP agents remain usable.

`AgentClient` still sends `systemPrompt: { mode: 'append', ... }` on `session/new`, `session/load`, `session/resume`, and `session/fork` when the agent advertises the capability. When it does not, startup continues and the first `prompt()` after each session establishment (`session/new`, load, resume, fork, and adopted edit-and-resend replacements) prepends one text block framed by `<lody_system_prompt>` before the user's blocks. V2 slash-skill expansion runs on the user blocks before that text block is prepended. Later prompts on the same ACP connection carry only the user content. Reusing an establishment means an agent that retains its transcript may see the prompt again after resume or fork; that trade-off keeps the fallback reliable for adapters that restore only part of a session.

Capability probes and session starts still record `systemPrompt` on the agent capability entry, but it no longer gates Bot eligibility. `isSupportedBotAgentConfig` allows every ACP configuration (`builtin`, `registry`, and `custom`, with the existing `custom-e2e-*` test gate), and `canStartBotSession` depends only on daemon protocol support. Lody's own history and UI are unchanged because injection happens at the ACP submission boundary, not in `buildAcpPromptBlocks`.

## Alternatives

- Keep failing startup and require a system-prompt-capable agent. This keeps the prompt out of the user role but excludes agents the user already configured.
- Silently fall back to Lody Agent (`builtin:sorbet`). This changes the selected agent, tools, and model without the user's choice.
- Prepend the prompt to every turn. This repeats several kilobytes of prompt and memory guidance on every request and hurts prompt caching; once per establishment preserves most of the behavior.
- Pass the prompt through a Role-style `promptPrefix` in Lody history. This would expose internal Bot protocol text in normal conversation history and was rejected in favor of the transport-level boundary.

## Consequences and limits

The inline prompt is ordinary user-role text to the upstream agent, so providers may give it less authority than a real system prompt and it appears in the agent's own transcript when that transcript is shown. An agent that truncates or compacts its history can lose it until the next session establishment. The fallback does not change Lody's stored messages or permissions.

## Verification

[AgentClient session-start tests](../../../../apps/cli/src/agent/agent-client-session-start.test.ts) cover ACP capability delivery on every establishment and inline delivery on new, replacement, and resumed sessions with a second prompt left clean. [Shared workspace tests](../../../../packages/shared/tests/workspace-flock.test.ts) cover ACP agent selection without capability gating; [machine capability tests](../../../../apps/cli/src/lib/loro/machine-document-capabilities.test.ts) cover `canStartBotSession`. Upstream model compliance with an inline prompt remains unverified end to end.
