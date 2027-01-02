# Built-in Session settings

All features default off, except `compactWhenIdle`, which defaults on for active Bot
sessions (`chat`, `channel`, and `trigger`, excluding archived, settled, and one-shot
`collab_request` sessions) until explicitly turned off. Call `lody_automation` with:

```json
{
  "command": {
    "type": "configure",
    "settings": {
      "recoverCapacity": true,
      "compactWhenIdle": {
        "contextTokens": 300000,
        "cacheTtlMs": 600000,
        "leadTimeMs": 60000
      }
    }
  }
}
```

Only include the features the user requested. This patches this Session's settings;
omitted fields retain their value. Inspect with `{command: {type: "settings"}}`.
Exact defaults and limits are in `skill://lody-automations/references/commands.schema.json`.

| Setting                   | Behavior                                                                                                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `recoverCapacity: true`   | Preserve interrupted native work after a structured quota failure or Codex model overload and attempt recovery when eligible. A reset time triggers a recheck, not assumed capacity. Model overload permits up to three attempts with increasing delays. Original conversation, release and permission boundaries still apply.   |
| `compactWhenIdle: {...}`  | After a completed turn reaches `contextTokens`, schedule native compaction before the prompt cache expires, provided the same turn remains idle and the adapter supports `/compact`. Agents that report cache facts (Sorbet) supply the real deadline; otherwise the `cacheTtlMs` estimate applies. New input invalidates maintenance. |
| `archiveAfterMerge: true` | Checks the currently linked PR on enablement, even if it already merged. Does not replay past events. Once the group settles, rechecks that the same PR is still linked and merged before archiving.                                 |
| `autoDeliver: {...}`      | Auto delivery for this Session's current PR, explained below.                                                                                                                                                                        |

## Auto delivery

`autoDeliver: {"fixCi": true, "resolveConflicts": true, "merge": true}` hands this
Session's current GitHub pull request or GitLab merge request to Lody. Defaults: `fixCi`
and `resolveConflicts` true, and `merge` true as well; pass `merge: false` when the user
did not ask for the merge.
Without a PR/MR, Lody first sends the Create PR/MR request. It then waits for PR/MR
observations and, while the Session group is idle, sends the same Fix CI, Resolve
Conflicts or merge request as the Info Bar buttons (including GitHub Merge Queue and
GitLab Merge Train check failures, and proceeding after 60 seconds when a repository
reports no CI checks). Lody requests each repair at most three times and one merge per
head commit. It stops and shows the reason when limits run out, the host requires review
or an up-to-date branch (outside a merge queue), the PR/MR closes, or a request pushed
no new commit. Merging turns the setting off. The progress appears in the conversation
and sidebar; Session Stop pauses it. Encrypted workspaces reject it because they do not
observe pull or merge requests.

Times are milliseconds. `cacheTtlMs` is an operator estimate, not a detected Provider
cache expiry or a guaranteed discount; agents that publish cache facts (Sorbet reports the
real deadline in its usage metadata) take precedence over the estimate. `leadTimeMs` must
be shorter than `cacheTtlMs`, including when using its default. The `settings` reply also
carries a read-only `compactWhenIdleDetection` snapshot (context usage, latest reported
prompt-cache facts with `observedAt`, and native `/compact` capability); the Session UI
uses it to match a new threshold to 80% of the detected window (capped at 300k) and to show
the detected facts in the row's hover details. Explicit stored values always win.

Disable a feature by setting it to `false`, including `compactWhenIdle: false`.
Disabling prevents new submissions; inspect `activities` and cancel the returned
activity ID for already accepted work. Settings persist until changed, unlike
one-shot JS registrations. Recurring scheduled tasks continue to use Lody Schedules.
