# Who can request recovery of a workspace import

Status: implemented
Translation: current
PR: [#4390](https://github.com/LodyAI/Lody/pull/4390)

[中文](2026-12-14-workspace-startup-imports.zh.md)

## Abstract

A login warm-up and the first workspace can await the same layout file. Reloading on every failed download can erase form input, while stopping at root render leaves a failed cold open stranded. Only the current consumer can request recovery until the first usable workspace layout commits. The host decides whether to reload.

## Decision

The [layout handoff](../feature/2026-10-19-boot-shell-layout-handoff.md) stays independent. Suspense can hide or retain a frame across redirects, so its visibility cannot decide whether a reload is safe.

The router carries an optional host interface. A rejected runtime import matters only when initialization consumes it. Catching runtime creation as well would turn domain errors into reloads. A rejected layout import gains an owner when its fallback commits. Retirement cancels that request. On mobile stack routes the outer layout can commit before the visible stack, so the stack signals readiness. Hosts without this capability retain local error handling.

## Verification

[Layout tests](../../../../packages/components/tests/preloaded-main-layout.test.tsx) cover retirement and the replacement screen. [Warm-up retry](../../../../packages/components/tests/preloaded-main-layout-retry.test.ts) covers a rejected speculative import. These component tests cannot establish a host's cache policy or retry budget.
