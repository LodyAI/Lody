# Migrate an explicit Effect v3 dependency to v4

Use this reference with [effect-ts](../SKILL.md) only when the task crosses
the v3/v4 version boundary. Lody already uses v4. Leave transitive v3 consumers
alone and keep the catalog and lockfile versions unless the task explicitly
changes them.

## Locate the mapping

Resolve the consuming package's Effect dependency and follow the
[version-matched lookup rules](../../../docs/cli-effect-ts.md#version-matched-reference).
If the installed package lacks migration material, use an external checkout of
[Effect](https://github.com/Effect-TS/effect) pinned to the target release tag or
commit. Check the origin and version before reusing one. Leave existing work
intact. Consult a matching v3 checkout only to resolve ambiguous old behavior.

Read `MIGRATION.md` for the index. Search the generated `migration/v3-to-v4.md`
for the specific import or symbol. From that checkout, for example, run

```sh
rg -n -F '@effect/platform/FileSystem' migration/v3-to-v4.md
rg -n -F 'AnthropicTokenizer.layer' migration/v3-to-v4.md
```

If the import map has no match, check **Removed Modules** and **No Counterpart
Imports**. Read the topic guide for structural changes such as moving from
`Context.Tag` to `Context.Service`. Confirm signatures, exports and stability
against the installed v4 source. Report missing equivalents explicitly.

## Migrate callers and verify behavior

- Identify packages consolidated into `effect` and the packages that remain
  separate. Update the affected manifests and imports together. Use the target
  workspace versions and update the lockfile for manifest changes.
- Type-check the owning package to find remaining callers. Resolve the changed
  semantics at each call site. Avoid v3 compatibility shims, invented APIs,
  `any` and casts that hide a mismatch.
- Apply the [lifecycle contract](../../../docs/cli-effect-ts.md#behavior-contract).
  Verify shutdown, cancellation, resource release, retry and synchronization
  where affected, including failure paths. Report type-check and behavioral
  results, unresolved mappings and unverified paths separately.
