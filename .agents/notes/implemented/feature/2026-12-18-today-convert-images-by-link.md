# Today tasks pass images by link, with one fetch note

Status: implemented
Translation: current

[中文](2026-12-18-today-convert-images-by-link.zh.md)

## Abstract

Convert to task dropped every image under the converted node, because the prompt
serializer had no image line. The owner asked that a task carry everything the node
holds without uploading images again. Images are now written as
`![alt](<node link>)` lines and the agent fetches each through the existing
`getImage` action. Because an agent cannot know that a Today link is fetchable, the
owner approved one sentence of standing agent text for this surface, an exception to
[agent prompts without workflow](../simplification/2026-11-11-agent-prompts-without-workflow.md).

## Decision

- The link is the node's https web link when the workspace has one, else its
  `lody://today` link with `focus`; Node and Rust `getImage` accept both, the same
  forms `read` output writes.
- `TODAY_CONVERT_IMAGE_HINT` is appended once, only when the prompt has an image. It
  states the fact (the lines are Lody Today images) and names the tool and CLI that
  fetch them; it adds no review or verify step.
- The `lody_today` description says that `![alt](link)` lines in read output and in
  tasks are images that `getImage` returns, so an agent reading Today directly knows
  the same fact.
- The dialog shows the images as thumbnails. A local-only image stored on another
  machine than the one chosen is a warning with a switch to that machine, never a
  silent copy: moving bytes between machines would bypass the daemon-store boundary.

## Alternatives

- Re-uploading images as conversation attachments was rejected by the owner: it
  duplicates storage and, for encrypted workspaces, a second key path.
- Leaving the hint out was rejected: without it an agent treats the line as a dead
  link or as text.

## Verification

`packages/components/tests/today-block-selection.test.ts` pins the prompt,
`packages/components/tests/e2e/today-convert.spec.ts` the dialog and prompt in a real
browser, and the Node `today-service.test.ts` and Rust
`mcp_today_schedule_preview_runtime_e2e.rs` fetch the image through both link forms.
