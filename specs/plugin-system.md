# Lody internal extensions and workflow sharing

Status: draft
Translation: current

[简体中文](plugin-system.zh.md)

## Purpose

Lody uses extensions to organize its own features and to provide reusable capabilities for shared workflows. A feature such as Today can contribute navigation, commands, settings and views without making the application shell own its implementation. Users can share workflow resources without distributing executable application extensions.

This scope replaces the third-party plugin platform proposal. Extension points remain; an external code installation platform does not.

## Internal extensions

Extension implementations are reviewed repository source, statically imported and shipped with Lody. The application composition selects the available definitions. A catalog entry, imported recipe, filesystem directory or remote package cannot introduce executable client or daemon code.

Internal extension surfaces are a developer-only Beta feature, off by default. Worktrees, extension settings and workflow sharing UI require both Developer mode and the explicit internal extensions opt-in. This visibility setting grants no execution authority and does not delete resources or change saved daemon enablement.

The internal contracts cover contributions, registration, configuration and lifetime. They evolve with their callers in the same application release; they are not a public SDK compatibility promise. Keep the existing package name where useful rather than forcing a package rename on consumers.

The shell owns placement and navigation. Extensions own their feature behavior and subscriptions. Disabling an extension or releasing its workspace scope removes its contributions and cancels or releases its owned work. It does not delete user content. A failed extension must not silently discard pending writes or take ownership of unrelated work.

Business operations continue through existing commands and authorized services. Being bundled with the application is not permission to send a message, approve an interaction or act for another workspace member. Background workflows retain explicit authority, bounded ownership and retry/idempotency semantics appropriate to their operations. Existing MCP and ACP subprocess ownership remains independent of extension registration.

Third-party compilation, executable package installation, dynamic external module evaluation, npm code distribution, cross-machine code installation synchronization and agent-proposed executable installation are outside this system. Removing those mechanisms must not turn former external executable inputs into in-process daemon code.

## Workflow sharing

The sharing format is [awesome-lody format v1](https://github.com/LodyAI/awesome-lody/blob/main/docs/format.md). Its recipes group Role, Schedule, Prompt and Skill resources; grouping alone does not declare execution order. This work does not change that format. Any format change requires separate confirmation.

Import resolves portable resource references to explicitly selected local bindings. It validates the complete supported resource set before writing and reports unsupported resources rather than pretending they were installed. Sharing never transfers credentials, account or machine identities, execution history, or permission to start background work. Scheduled execution requires explicit activation.

Export produces portable resources in the same format, not a workspace database snapshot. Private bindings and runtime state stay local. External Skill recommendations remain recommendations unless a supported installation operation actually installs their content.

Lody keeps installation bookkeeping separately from the shared files: source identity, source revision, resource-to-local-object mappings, which resources it created or recognized, and a content baseline for each. Retries use those records to avoid duplicate creation. Partial failures retain enough state to identify what succeeded.

The sharing format v1 carries no entry id or version, so source identity is the upstream URL a recipe declares, or the selected folder with the entry's title and authors. Choosing the same folder again updates the recorded installation: an untouched resource follows the folder, a resource the person edited stays as it is, and a resource changed on both sides is the person's decision. Resources that already hold identical content are recognized rather than duplicated. A folder or title the record cannot match is offered to the person as a candidate update instead of being matched silently. The machine, Agent and time zone say where a workflow is installed; installing it elsewhere is a separate installation.

Removing an imported workflow removes only its owned resources that the user is authorized to remove. Reused resources are not owned by the import. Locally modified resources must be preserved or explicitly resolved by the user. Removal must not erase conversation history or unrelated files.

## Boundaries and evidence

The extension definitions and shell interfaces live in `packages/plugin-sdk` and `packages/components/src/plugins`; machine-side extension behavior lives in `apps/cli/src/plugins`. These are internal owners, not independently installable products.

This document states the reduced target contract. Implementation and tests must establish the static registration path, contribution cleanup, unchanged business authorization, and the supported import/export/removal behavior before delivery. Existing third-party plugin acceptance results do not establish those properties for the reduced system.
