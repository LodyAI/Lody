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

An installation record keeps the workflow's source identity, the revision it came
from, and a content hash for every resource it wrote or adopted. Importing the same
folder again updates that installation instead of adding a second one: a resource
nobody edited follows the folder, an edited resource stays as it is, and a resource
changed on both sides is asked about one resource at a time. A resource whose
content already matches locally is recognized rather than duplicated, a Prompt
Shortcut in the way is offered a different shortcut name, and nothing is written
for a row the person skips. The sharing format v1 carries no entry id, so identity
comes from the upstream URL a recipe declares or from the selected folder with the
entry's title and authors; a renamed folder is offered as a candidate update rather
than matched silently. The machine and Agent say where a workflow is installed, so
another machine is another installation, and the time zone and recommendation
choice are settings of that installation rather than part of its identity. Records
stay device-local. [Decisions](../../../../../.agents/notes/implemented/feature/2026-12-09-workflow-update-identity.md).

Removal compares current state against the imported baseline and checks ownership.
Changed resources remain, as do Roles referenced by a preserved imported Schedule.
Reimporting restores removed resources without reclaiming preserved ones.
Export reads current resource state into a ZIP containing existing v1 YAML and
Markdown. It excludes private IDs, credentials and runtime state. Schedule export
contains its complete current prompt without `roleFile`, preventing repeated Role
instructions on re-import. Prompt mentions and non-recurring schedules cannot be
represented by this format and fail export. Author-provided prompt text is retained;
the export surface asks users to review that text before sharing.
