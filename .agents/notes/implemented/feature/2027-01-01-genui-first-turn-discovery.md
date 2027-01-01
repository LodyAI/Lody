# GenUI first-turn discovery and exemplar-free behavioral contract

Status: implemented
Translation: current

[中文](2027-01-01-genui-first-turn-discovery.zh.md)

## Abstract

Agents rarely emitted Lody's `genui` surfaces unprompted, and when they did they overfit the bundled SaaS calculator and rollout-dispatcher exemplars into full-panel dashboards. Because `genui` is an assistant Markdown DSL with no published MCP tool in `tools/list`, ACP runtimes that neither call `skills/list` at startup nor surface MCP server instructions eagerly never discovered `skill://genui/SKILL.md`. An owner-approved one-sentence pointer now ships in the first-turn ACP reminder (`firstAcpTurn`) alongside marginal-value routing in MCP server instructions, while the bundled skill replaces full business exemplars and domain tutorials with five concise behavioral and grounding boundaries, one minimal top-level syntax witness, and complete core prop/callback signatures backed by on-demand type references. Whether exemplar-free runtime contracts improve first-pass layout diversity and spontaneous GenUI adoption across providers remains unmeasured in live evaluations.

## Problem

Two prompt-architecture gaps suppressed or distorted GenUI output in real sessions:

1. **Invisible entry point on external ACP hosts.** Unlike `lody_automation`, whose tool entry and first-turn `lody_help` rule direct agents to `skill://lody-automations/SKILL.md`, `genui` is emitted inside assistant Markdown and registers no MCP tool. As earlier observed in the [automation skill check](../architecture/2026-10-25-session-automation-coordinator.md#progressive-agent-guidance), external ACP clients (including Codex, Claude Agent SDK, and lazy MCP tool harnesses) often skip `skills/list` during startup and omit MCP `instructions` from the initial prompt. Without a tool entry or first-turn pointer, agents had no signal that `skill://genui/SKILL.md` existed unless the user explicitly named it. Also, `LODY_SKILL_INSTRUCTIONS` framed GenUI around `(derived calculators, sliders, segmented controls, filterable tables...)`, narrowing activation to dashboard-style calculators.
2. **Layout anchoring from full business exemplars.** The bundled `SKILL.md` and `references/*.md` carried complete SaaS pricing and rollout-dispatcher exemplars (`Card` + `Stat` grid + `Slider` + `Chart` + action footer). Frontier models already know JSX composition and state derivation; full business exemplars taught an unintended prior that every GenUI answer should wrap the response in an application panel rather than embedding a local control, comparison table, carousel, or vector schematic inside Markdown prose. At the same time, purely mechanical API tables alone do not enforce product-integrity invariants: keeping an entity's label, image, and action aligned to one grounded target, avoiding fabricated image URLs or resource IDs, and distinguishing bubble-local `useState` state from confirmed external persistence.

## Decision

- **First-turn discovery rule (owner-approved 2027-01-01, one sentence per surface).** [tool-help.ts](../../../../apps/cli/src/mcp/tool-help.ts) exports `LODY_GENUI_INSTRUCTIONS`: `"For in-chat answers where interactive controls or visuals materially improve understanding or comparison, read the lody MCP resource skill://genui/SKILL.md (edit workspace files for requested project UI changes)."` [session-execution-helpers.ts](../../../../apps/cli/src/session/session-execution-helpers.ts) appends it once to `LODY_MCP_TOOLS_REMINDER` on `firstAcpTurn` only, following the same placement boundary as [MCP help on demand](2026-12-01-mcp-help-on-demand.md). On the MCP server instructions surface, [server.ts](../../../../apps/cli/src/mcp/skills/server.ts) (`LODY_SKILL_INSTRUCTIONS`) replaces the calculator-oriented list with the same marginal-value and workspace-file deliverable boundary while naming the broadened primitive families (`controls, charts, schematics, carousels, images, workspace object chips, and inline Markdown visuals`).
- **Standard MCP resource consumption.** The reminder names `the lody MCP resource skill://genui/SKILL.md` directly. It introduces no custom reader tool, no ACP startup skill metadata, no local snapshot files, and no claim that `resources/read` constitutes native MCP Skills activation.
- **Runtime-delta entry contract (`SKILL.md`).** [SKILL.md](../../../../apps/cli/src/mcp/skills/genui/SKILL.md) deletes full-page business exemplars, general domain tutorials, and redundant code snippets already specified by component signatures, focusing purely on Lody's runtime delta over pretrained JSX knowledge: (1) five concise behavioral and grounding rules (marginal-value trigger and workspace-file vs in-chat deliverable boundary, local embedding without default outer `Card` panels and non-redundant prose, causal controls with semantic `useState` names, bubble-local vs draft vs confirmed persistence honesty, and non-fabricated URLs/IDs/media with `"—"` for missing values and `<svg>` / `<Mock>` when no real image exists in context); (2) one 5-line top-level `useState` + root JSX syntax witness alongside confined JS (`20,000` steps) and event-only `lody.*` boundaries; and (3) exact prop, nesting, and callback signatures in the Catalog Index so models do not have to guess schemas or open references for standard usage.
- **Deep type-contract references (`references/*.md`).** The five reference files (`controls.md`, `layout-text.md`, `visuals.md`, `expressions.md`, `svg.md`) delete all `Worked Exemplar` business panels and retain exhaustive TypeScript interfaces, edge-case bounds, SVG attribute whitelists, and minimal mechanical snippets (such as `viewBox` pointer dragging and event-only `lody.*` invocation).

## Alternatives

- **Rely solely on MCP `skills/list` and server `instructions`.** Rejected: external ACP runtimes that lazy-load MCP tools and skip `skills/list` never surface `skill://genui/SKILL.md` during ordinary turns, leaving GenUI undiscoverable.
- **Inject `SKILL.md` or the full component catalog into every session prompt.** Rejected: violates the on-demand MCP resource boundary in [MCP skills](../../../../apps/cli/src/mcp/README.md#skills-over-mcp) and imposes ~2,000+ tokens on turns that never render UI.
- **Add a `lody_genui_read` MCP tool so GenUI appears in `tools/list`.** Rejected: `apps/cli/src/mcp/skills/AGENTS.md` forbids product-specific skill reader tools when standard MCP `resources/read` already serves `skill://` URIs.
- **Keep shorter business exemplars, multi-turn redraw trees, or domain methodology playbooks.** Rejected by the owner: even short business panels anchor layout choices, and explicitly instructing frontier models on general comparison methodology, single-object JS binding, or follow-up redraw decisions bloats activation context with competence the model already has.
- **Ship pure component prop tables with zero behavioral rules.** Rejected: models do not need layout tutorials, but without explicit referential and operational honesty rules, interactive controls can misalign entity links/images or imply that local `useState` toggles mutated real workspace resources.

## Consequences

- Every new ACP session carries one additional 28-word sentence in Turn 1 (`firstAcpTurn`), adding ~35 tokens once per session and zero tokens on subsequent turns.
- As with `LODY_HELP_INSTRUCTIONS`, sessions compacted past Turn 1 or recreated against an existing stored ACP session ID retain GenUI discovery only through MCP server `instructions` and prior transcript examples.
- Agents reading `skill://genui/SKILL.md` via `resources/read` consume the bundled text as an ordinary MCP resource when their host lacks native Skills extension support.

## Verification

- Implementation PR: `https://github.com/LodyAI/Lody/pull/5648`.
- [session-execution-helpers.test.ts](../../../../apps/cli/tests/session-execution-helpers.test.ts) pins `LODY_GENUI_INSTRUCTIONS` to `firstAcpTurn` only and verifies ordering before the optional PR-link guidance.
- [genui-catalog.test.ts](../../../../packages/components/src/components/ai-gui/genui/genui-catalog.test.ts) verifies 1:1 parity between `GENUI_CATALOG` and the `SKILL.md` Catalog Index and compiles every fenced `genui` snippet in the bundled skill without diagnostics.
- [server.test.ts](../../../../apps/cli/src/mcp/skills/server.test.ts) and Rust `mcp_skills_unit` verify manifest digests, byte lengths, and link reachability across `SKILL.md` and all five `references/*.md` files.
- Not verified: controlled A/B evaluation across live model providers measuring spontaneous GenUI trigger precision, layout diversity, and first-pass render rates without worked exemplars ([Generative UI Spec](../../../../specs/generative-ui.md)).
