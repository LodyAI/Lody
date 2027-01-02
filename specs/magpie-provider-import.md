# Local Magpie provider import

Status: draft
Translation: current

[中文](magpie-provider-import.zh.md)

Opening a Magpie import link in the desktop opens one global confirmation dialog,
independent of the current page. Users select Claude, Codex, Pi, DSH, Kimi Code, Grok, Bub and/or Lody Agent (`sorbet`) with
checkboxes; available targets start selected. Confirmation creates new builtin
Providers named `Claude-magpie`, `Codex-magpie`, `Pi-magpie`, `DSH-magpie`, `Kimi Code-magpie`, `Grok-magpie`, and `Bub-magpie` (and creates or reuses `Lody Agent` with a loopback `Magpie` custom gateway in Sorbet) only
on the current desktop's local execution machine. A selected remote machine never
participates. Existing providers, roles, account bindings and native settings stay intact.

## Public link

`lody://provider/import?v=1&data=<base64url UTF-8 JSON>` carries this bounded envelope:

```json
{
  "kind": "custom",
  "id": "magpie",
  "name": "Magpie",
  "auth": { "method": "apiKey", "apiKey": "magpie-lody" },
  "endpoints": [
    {
      "protocol": "anthropic-messages",
      "baseUrl": "http://127.0.0.1:3425",
      "targets": ["claude-code"],
      "modelsUrl": "http://127.0.0.1:3425/v1/models"
    },
    {
      "protocol": "openai-responses",
      "baseUrl": "http://127.0.0.1:3425/v1",
      "targets": ["codex"],
      "modelsUrl": "http://127.0.0.1:3425/v1/models"
    },
    {
      "protocol": "openai-chat",
      "baseUrl": "http://127.0.0.1:3425/v1",
      "targets": ["pi", "dsh", "kimi-code", "grok", "bub", "sorbet"],
      "modelsUrl": "http://127.0.0.1:3425/v1/models"
    }
  ]
}
```

A subset of endpoints/targets is allowed. This is a local Magpie-specific contract,
not arbitrary Provider or secret import. Only literal loopback HTTP hosts
`127.0.0.1`, `localhost`, and `[::1]` are accepted, with one shared origin and exact
API paths. `magpie-lody` is a public usage attribution token, not an upstream key.
Reject vendor credentials, commands, arbitrary environment fields, unknown versions,
duplicate parameters/targets, malformed payloads and links over 8 KiB. URLs never
select a machine, workspace, model, permission mode or executable.

Common links stay in the OS-selected Lody installation, including OSS. Opening a
link only stages a request in memory; it never writes settings or calls the gateway.
Malformed imports show a redacted error. A newer valid request replaces the staged
one. On boot, the request waits for the workspace and local machine to become ready.
Unsupported/disabled local agents cannot import, and there is no remote/cloud fallback.
The local daemon must advertise `magpieImport` v1 and `providerSetup`; Pi additionally
requires `builtinPi`. Successful partial writes survive failure; retry skips providers
already bound to the same gateway and runtime. No existing provider is overwritten.

## Headless CLI import

Explicit `lody agent-config import-magpie` execution authorizes the same fixed
provider mappings on the invoking server, without desktop confirmation. It never
selects a remote machine, including through environment defaults. `--gateway`
accepts a loopback origin; `--link` uses the existing bounded public envelope.
An optional target subset can only narrow the offered set. All selected runtime
capabilities are checked before writing. Existing providers and pending setup IDs
are reused; failed setups may be explicitly retried by rerunning the command.
Local durability and publication are reported separately; queued setup is not a
successful model request. Desktop link handling retains its confirmation boundary.

## Runtime ownership

The renderer generates only known environment mappings and persists through the
local machine's [own Agent storage](machine-owned-agent-config.md). Managed runtimes use the existing background setup
queue; Bub uses that queue to probe the user-installed `bub acp` (requiring its ACP plugin), without installing Bub. DSH uses its existing non-managed creation path. Import success means the
configuration is durable, not that a model request has succeeded. Providers exposes
managed setup progress and errors. Changes to the workspace/machine/request stop
remaining writes without undoing already durable configurations.

`AgentConfigMeta.magpieGatewayUrl` is validated Provider metadata, outside `env`.
It selects daemon-owned preparation and survives storage, edits, resume and forks. Each launch checks
`/api/hello` and reads a bounded `/v1/models` catalog with a timeout and no redirects.
Unavailable, invalid or empty catalogs fail explicitly. The gateway origin participates
in capability-cache identity; normal refresh starts a new live probe. Running agents
are not hot-reloaded when Magpie's model catalog changes.

- Claude receives its Anthropic endpoint/token and `CLAUDE_MODEL_CONFIG` catalog.
- Codex receives a Responses provider in a Lody-owned, gateway-scoped Codex home whose
  `model_catalog_url` points at Magpie's Codex-shaped catalog
  (`<gateway>/v1/codex/models`), so the capability projection is Magpie's and is not
  regenerated locally. It does not reuse a ChatGPT account binding.
  At launch the profile links the installed native Codex entries for `magpie-skills`
  and `magpie-setup`. Existing profile entries take precedence. The bound Provider's
  skill picker resolves those same entries on the execution machine.
- Pi receives a generated `models.json` in an isolated Lody-owned Pi profile, using
  OpenAI Chat Completions. Native global profile extensions/settings are not imported.
- Kimi Code receives an isolated `KIMI_CODE_HOME/config.toml` with a provider and model catalog.
- Grok receives an isolated `GROK_HOME/config.toml`; picker and auxiliary models are limited to Magpie models.
- Bub receives `BUB_MODEL`, `BUB_API_BASE` and `BUB_API_KEY`, defaulting to the first
  catalog model without automatic fallbacks. Its ACP plugin owns the model menu;
  the full catalog is not repurposed as a fallback list.
- DSH receives `DEEPSEEK_BASE_URL` and `DEEPSEEK_API_KEY`; its adapter discovers models.
- Lody Agent (`sorbet`) reuses or creates the machine's `builtin/sorbet` config without a launch env overlay and registers or refreshes a loopback `Magpie` custom gateway (`<gateway>/v1`, `magpie-lody`) in Sorbet's custom provider registry.

All vendor credentials stay with Magpie. Newly started runtimes default to the first
catalog model; explicit session selections use the normal ACP startup contract.

## Integration boundary and evidence

Magpie must be running on this same machine. Adding a Lody row to Magpie's Agents
page requires a separate upstream adapter; this repository implements the receiving
contract and does not change Magpie. No status API or direct database-edit contract
is introduced in this revision.

- [Import parser and mappings](../packages/shared/src/magpie-import.ts)
- [Runtime preparation](../apps/cli/src/agent/magpie-runtime.ts)
- [Decision and validation](../.agents/notes/implemented/feature/2026-10-09-magpie-provider-import.md)
