# Workflow installation identity and updates

Status: implemented
Translation: current

[简体中文](2026-12-09-workflow-update-identity.zh.md)

## Abstract

Workflow sharing started as a safe importer: the installation record was matched
by the recipe's content fingerprint, so any upstream change read as a different
workflow, and losing the record made a re-import refuse a Prompt Shortcut slug or
duplicate a Role. That made "retry" the only repeatable operation. Installations
now keep a source identity, the revision they came from, and a content hash per
resource, and a re-import classifies each resource as install, adopt, fast-forward,
keep, or ask. The sharing format still carries no entry id or version, so identity
is the recipe's declared upstream URL, else the selected folder with the entry's
title and authors, and a folder that was renamed is offered to the person instead
of guessed. Installation records remain device-local, and conflict resolution is
per resource without merging prompt text.

## Problem

The receipt identified an installation by `digest(resources)`, machine, Agent,
time zone and the recommendation switch. Three consequences followed:

- One typo fixed upstream produced a different fingerprint, so the same workflow
  could only be retried, never updated. Nothing recorded which revision had been
  installed, and `createdAt`, `updatedAt` and Prompt `revision` were part of the
  stored baseline, so two projections of the same content never hashed equal.
- With no record, an identical Prompt Shortcut failed the whole import with
  "Prompt slug already exists", and Roles and Schedules were created again under
  new ids: the resources were still there, the installer just no longer knew them.
- The time zone and the recommendation switch were part of the identity, so
  changing either created a second installation with duplicated resources.

## Decision

- Identity is separate from revision. A receipt stores `originKey` (declared
  `source` URL, else folder + title + authors), the recipe revision, and a content
  hash per row. Matching an installation uses origin plus machine and Agent;
  time zone and the recommendation choice are settings on that installation.
- Baselines hash only what the workflow authored: name, description, prompt,
  run configuration, trigger (without an interval's local anchor), destination,
  policies and the binding. Ids, owners, revisions and timestamps are excluded, so
  an untouched resource never looks edited.
- A re-import classifies each row by comparing local and remote content against
  that baseline: install, adopt an identical local object, fast-forward an
  untouched resource, keep an edited one, or ask when both changed. Upstream
  removal defaults to keeping the local copy; nothing is deleted without an
  explicit choice.
- The write path reuses the interrupted-import state machine: a row is saved as
  `pending` with the content it may replace (`pendingFrom`) before the write, and
  the target hash becomes its baseline afterwards. A retry can overwrite only that
  exact content, and a Schedule write interrupted before registry publication
  replays its creation activity to finish it.

## Alternatives

- **Wait for a format `id` and `version`.** v1 tells authors not to use unknown
  fields and readers use strict schemas, so any new field breaks every older
  client at once. Relaxing readers to ignore unknown metadata is a prerequisite,
  and a version number only adds meaning once a source can be named beyond a local
  folder. Deferred, not rejected: a repository-path import would replace the
  folder-based origin with `{repo, path, ref}`.
- **Merge prompt text.** A three-way line merge over prose produces text nobody
  wrote. Conflicts are per resource, resolved by the person.
- **Stamp provenance onto the resources.** Roles, Prompt Shortcuts and Schedules
  would each need a schema field and reconciliation path for bookkeeping that is
  not their content.
- **Share installation records through the workspace.** Flock rows would survive a
  device change, but they become visible to teammates (including source URLs) and
  need row-level convergence. Deferred; the record is transport-agnostic.

## Consequences

- A renamed or re-titled folder no longer matches by itself. The import dialog
  shows the installations it might be and asks.
- Two different workflows from the same author that share a folder name, title and
  author list are indistinguishable. The review screen lists every resource before
  writing, so the mismatch is visible and cancellable.
- Receipts from before this change have whole-object baselines that can never match
  a content hash. They migrate with the baselines dropped: the first update reports
  differences instead of overwriting, and the next successful write records a
  comparable baseline.
- The record stays device-local. Another device imports the same folder as a new
  installation unless the content is identical, in which case resources are
  adopted rather than duplicated.

## Evidence

`model.test.ts` covers content projection, the three-way classification and receipt
migration; `workspace.test.ts` covers an in-place update that keeps an edit and
takes upstream for one resource, a settings change that does not fork, upstream
removal, identity repair after a folder rename, and adoption after the record was
lost. Legacy retry, scope-fencing and removal tests are unchanged and pass.
