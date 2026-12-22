# CodeMode as an automation condition interpreter

Status: implemented
Translation: current

[中文](2026-10-28-codemode-automation-interpreter.zh.md)

## Abstract

Persisted JavaScript conditions used to run in a scoped QuickJS worker. They now run in OpenCode CodeMode, in the Host process and inside the evaluation's Effect scope; QuickJS is removed. The feature was unreleased at the time, so CodeMode's JavaScript subset did not have to stay compatible with earlier development scripts. CodeMode bounds time, tool calls and output but not interpreter heap, stack or instructions. The [automation coordinator](2026-10-25-session-automation-coordinator.md) owns the condition and execution contracts.

## Decision

- Conditions use the CodeMode language directly, with no compatibility adapter or language version. Scoped authorization, result validation, read limits and cancellation are preserved.
- The CLI pins `@opencode/codemode` 2.2.0. That package depends on Effect 4.0.1 while Lody's catalog pins 4.0.2, so a workspace override forces its Effect to 4.0.2. The exact release was exempted from the seven-day minimum age at user request.
- [`programs/codemode.ts`](../../../../apps/cli/src/automations/programs/codemode.ts) parses the function expression at registration without running it, and sets a 30-second timeout, 32 tool calls, four concurrent operations and a 128-KiB output limit.

## Evidence

- QuickJS received a function expression and a scoped `ctx.read`; its worker client owned the timeout, read budget, termination and joined owner reads. It also bounded memory, stack and instruction fuel. CodeMode offers no equivalent public instruction, stack or memory budget, and its output limit does not bound interpreter heap. This isolation was given up with QuickJS and its WASM boundary.
- A probe outside the repository adapted `ctx.read` to a CodeMode tool and ran a simple condition and the README CI example's `flatMap`/`filter` pattern. An infinite loop returned `TimeoutExceeded`. A directly wrapped function file with a trailing semicolon failed parsing, so registration extracts the expression with a parser. An unawaited immediate read produced a successful result, so programs must await every operation. These are narrow probes, not compatibility or security certification.
- With two Effect versions installed, tool results came back undefined; forcing both to 4.0.2 restored the simple and CI probes.

## Verification

`apps/cli/src/automations/automations.test.ts` covers conditions, scoped reads, registration without execution, interruption and joined cleanup against the installed CodeMode. Interpreter heap growth and packaged desktop behavior are unverified.
