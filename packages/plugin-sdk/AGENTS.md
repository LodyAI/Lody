# Internal extension contracts

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

- This private workspace package defines Lody's bundled extension contracts. Change definitions and their callers together; do not add a public SDK compatibility layer.
- Client and machine definitions enter the application through static imports in its composition roots. A manifest, recipe or catalog entry never authorizes loading executable source from a path or URL.
- Extension registration owns its contributions and subscriptions. Releasing its lifetime removes only its own work and never deletes user content.
- Built-in extensions use the existing authorized business commands. Bundling code grants no additional authority to write Session inputs or approve interactions.
- Workflow sharing follows awesome-lody v1 independently of these code contracts. Format changes require separate user confirmation.

Intent: [internal extensions and workflow sharing](../../specs/plugin-system.md).
