# Workflow sharing

First enable About → Developer mode → Beta features → Internal extensions.
Then Settings → Extensions mounts `WorkflowSharingSetting`. Select a local recipe folder
containing an awesome-lody v1 README and its referenced YAML/Markdown files. The
importer validates the existing format; it does not fetch GitHub repositories.
Skill and MCP resources fail preflight before any writes. Instruction-only recipes
have no installable resources. Resource membership is not an execution sequence.

Choose an owned machine and Agent configuration, and explicitly choose whether to
apply the recipe's recommended model, mode and options. Roles and Prompt Shortcuts
use their existing workspace writers. Schedule creation uses `ScheduleRepository`
and persists disabled from its first write. A schedule's `roleFile` freezes that
Role's instructions and chosen settings; it does not establish live inheritance.

Account/workspace-local installation receipts record resource IDs and content hashes.
Writes save their intended baseline before authoring. Choosing the same recipe and
bindings retries incomplete imports without creating duplicates; Schedule retries
also finish interrupted registry publication. A mismatching existing object is
preserved rather than claimed. These local receipts are not part of awesome-lody v1.

Removal compares current state against the imported baseline and checks ownership.
Changed resources remain, as do Roles referenced by a preserved imported Schedule.
Reimporting restores removed resources without reclaiming preserved ones.
Export reads current resource state into a ZIP containing existing v1 YAML and
Markdown. It excludes private IDs, credentials and runtime state. Schedule export
contains its complete current prompt without `roleFile`, preventing repeated Role
instructions on re-import. Prompt mentions and non-recurring schedules cannot be
represented by this format and fail export. Author-provided prompt text is retained;
the export surface asks users to review that text before sharing.
