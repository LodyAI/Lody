# GenUI first-turn discovery and exemplar-free behavioral contract

Status: implemented
Translation: current

[中文](2027-01-01-genui-first-turn-discovery.zh.md)

## Abstract

Agents rarely emitted Lody's `genui` surfaces unprompted, and when they did they overfit the bundled SaaS calculator and rollout-dispatcher exemplars into full-panel dashboards. Because `genui` is an assistant Markdown DSL with no published MCP tool in `tools/list`, ACP runtimes that neither call `skills/list` at startup nor surface MCP server instructions eagerly never discovered `skill://genui/SKILL.md`. An owner-approved one-sentence pointer now ships in the first-turn ACP reminder (`firstAcpTurn`) alongside marginal-value routing in MCP server instructions, while the bundled skill replaces all worked business exemplars with a minimal syntax witness, five behavioral and referential integrity rules, and pure TypeScript prop contracts. Whether zero-exemplar contracts improve first-pass layout diversity and spontaneous GenUI adoption across providers remains unmeasured in live evaluations.

## Problem

Two prompt-architecture gaps suppressed or distorted GenUI output in real sessions:

1. **Invisible entry point on external ACP hosts.** Unlike `lody_automation`, whose tool entry and first-turn `lody_help` rule direct agents to `skill://lody-automations/SKILL.md`, `genui` is emitted inside assistant Markdown and registers no MCP tool. As earlier observed in the [automation skill check](../architecture/2026-10-25-session-automation-coordinator.md#progressive-agent-guidance), external ACP clients (including Codex, Claude Agent SDK, and lazy MCP tool harnesses) often skip `skills/list` during startup and omit MCP `instructions` from the initial prompt. Without a tool entry or first-turn pointer, agents had no signal that `skill://genui/SKILL.md` existed unless the user explicitly named it. Also, `LODY_SKILL_INSTRUCTIONS` framed GenUI around `(derived calculators, sliders, segmented controls, filterable tables...)`, narrowing activation to dashboard-style calculators.
2. **Layout anchoring from full business exemplars.** The bundled `SKILL.md` and `references/*.md` carried complete SaaS pricing and rollout-dispatcher exemplars (`Card` + `Stat` grid + `Slider` + `Chart` + action footer). Frontier models already know JSX composition and state derivation; full business exemplars taught an unintended prior that every GenUI answer should wrap the response in an application panel rather than embedding a local control, comparison table, carousel, or vector schematic inside Markdown prose. At the same time, purely mechanical API tables alone do not enforce product-integrity invariants: keeping an entity's label, image, and action aligned to one grounded target, avoiding fabricated image URLs or resource IDs, and distinguishing bubble-local `useState` state from confirmed external persistence.

## Decision

- **First-turn discovery rule (owner-approved 2027-01-01, one sentence per surface).** [tool-help.ts](../../../../apps/cli/src/mcp/tool-help.ts) exports `LODY_GENUI_INSTRUCTIONS`: `"For in-chat answers where interactive controls or visuals materially improve understanding or comparison, read the lody MCP resource skill://genui/SKILL.md (edit workspace files for requested project UI changes)."` [session-execution-helpers.ts](../../../../apps/cli/src/session/session-execution-helpers.ts) appends it once to `LODY_MCP_TOOLS_REMINDER` on `firstAcpTurn` only, following the same placement boundary as [MCP help on demand](2026-12-01-mcp-help-on-demand.md). On the MCP server instructions surface, [server.ts](../../../../apps/cli/src/mcp/skills/server.ts) (`LODY_SKILL_INSTRUCTIONS`) replaces the calculator-oriented list with the same marginal-value and workspace-file deliverable boundary while naming the broadened primitive families (`controls, charts, schematics, carousels, images, workspace object chips, and inline Markdown visuals`).
- **Standard MCP resource consumption.** The reminder names `the lody MCP resource skill://genui/SKILL.md` directly. It introduces no custom reader tool, no ACP startup skill metadata, no local snapshot files, and no claim that `resources/read` constitutes native MCP Skills activation.
- **Minimal syntax witness + behavioral integrity rules (`SKILL.md`).** [SKILL.md](../../../../apps/cli/src/mcp/skills/genui/SKILL.md) drops worked business exemplars, keeping only a four-line top-level `useState` + root JSX syntax witness to counter standard React `import`/`export default` priors. A concise `Use & Integrity` section constrains five product dimensions without prescribing layouts or multi-turn redraw policies: marginal-value trigger and workspace-file vs in-chat deliverable routing; local UI embedding with non-redundant complementary prose; interactive causality with semantic `useState` names for follow-up dirty-state notes; entity/media/action referential alignment without invented URLs or IDs; and honesty between bubble-local `useState` previews and confirmed external mutations.
- **Type-contract references (`references/*.md`).** The five on-demand reference files (`controls.md`, `layout-text.md`, `visuals.md`, `expressions.md`, `svg.md`) delete all `Worked Exemplar` business panels and expose exact TypeScript prop interfaces, callback value signatures, compound-tag nesting skeletons, and runtime limits.

## Alternatives

- **Rely solely on MCP `skills/list` and server `instructions`.** Rejected: external ACP runtimes that lazy-load MCP tools and skip `skills/list` never surface `skill://genui/SKILL.md` during ordinary turns, leaving GenUI undiscoverable.
- **Inject `SKILL.md` or the full component catalog into every session prompt.** Rejected: violates the on-demand MCP resource boundary in [MCP skills](../../../../apps/cli/src/mcp/README.md#skills-over-mcp) and imposes ~2,000+ tokens on turns that never render UI.
- **Add a `lody_genui_read` MCP tool so GenUI appears in `tools/list`.** Rejected: `apps/cli/src/mcp/skills/AGENTS.md` forbids product-specific skill reader tools when standard MCP `resources/read` already serves `skill://` URIs.
- **Keep a shorter business exemplar or prescribe multi-turn redraw rules.** Rejected by the owner: even short business panels anchor layout choices, and micromanaging when follow-up turns should reply in prose versus re-emit UI over-constrains conversational judgment.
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
