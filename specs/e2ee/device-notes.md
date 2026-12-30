# Encrypted workspace device notes

Status: approved · [approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#implemented-state-as-of-2026-12-23)
Translation: current

[中文](device-notes.zh.md)

## Scenario

The change log and the device list name devices by an opaque ID. A person deciding
what to approve or revoke needs "iPhone 16 Pro · iOS 26.1, approved Dec 10, 19:47".

## Decision

Device notes live in the workspace's own encrypted, synced content. The approving
device records what its approval page showed and when. The server can neither read
nor change a note. The ledger and the pairing formats do not change.

The owner chose this on 2026-12-10 over keeping labels and times on the server, which
would have added another place where the server must be trusted, and asked that the
approval page show the same details. The owner accepted these limits:

- The server can withhold the document. Devices then show their ID and ledger type,
  never a wrong name.
- Any member who can write to the workspace could change a note.
- An existing device adds its own name the next time it opens the workspace.
- A device approved before notes existed shows no time. No time is ever invented.

## Guarantees

- Notes are display text. They never affect verification, authorization, key delivery,
  the choice of a revocation target, or the safety code. The device ID stays available
  wherever a note is shown.
- Labels are untrusted: bounded, one line, rendered as plain text. Notes contain no IP
  address or location.
- Writing a note never blocks, delays or undoes an approval. A failed write is retried.
- Labels stored on the server never name a device in the approval page, the notes, the
  change log, the device list or the revoke confirmation.
- A revoked device keeps its note.

## Document format

One Flock document per encrypted workspace, ID `{workspaceId}:dn`, protected like every
other content room (resource `flock:{workspaceId}:dn`, model `flock`). It exists only in
encrypted workspaces. It is not kept live: a client opens it to show devices or to write.

`deviceId` is the full ledger deviceId, 64 lowercase hex digits (formats-v1 §3.2).

| Key                        | Value                                         | Written by                      |
| -------------------------- | --------------------------------------------- | ------------------------------- |
| `["approved", <deviceId>]` | `{ "v": 1, "label"?: string, "at": integer }` | The approving device            |
| `["self", <deviceId>]`     | `{ "v": 1, "label": string }`                 | The device itself, without time |

- `at` is the approver's clock at the approval, in Unix milliseconds, 1 to 8.64e15.
- `label` is at most 128 UTF-16 code units. Writers and readers both clean it: runs of
  control characters and line or paragraph separators become a space, format characters
  (Unicode `Cf`) and unpaired surrogates are removed, whitespace is collapsed and
  trimmed, and the text is cut without splitting a character. An empty result means no
  label.
- A label joins its known parts with `·`: device name, model, browser, then OS and
  version. Examples: `iPhone 16 Pro · iOS 26.1`, `MacBook-Pro · macOS 26.1`,
  `Chrome · macOS`. Browsers report neither an OS version nor a hardware model.
- Writers turn a hardware code into its marketing name (`iPhone17,1` is `iPhone 16 Pro`).
  A code they do not know keeps only its family: `iPhone19,1` becomes `iPhone`, and
  likewise `iPad` and `iPod`. Any other model text is used as it is.

**Reading.** The name is `approved.label`, otherwise `self.label`. The time is only
`approved.at`. Ignore unknown key families, other `v` values, malformed rows and unknown
fields. The short form of a device ID is its first 8 digits on every surface.

**Writing.** Sync the document first, write a row only if its key is absent, then sync
again. Write an `approved` row only once the verified ledger contains the device, and
none if the approver's verified ledger already contained it at the approval. Write
a `self` row only for this device and only when neither row has a label. Guests cannot
write. If the write fails, keep the note locally and retry; an approval may cover
workspaces that are not open, whose notes wait until each is opened. Where the native
engine owns the document, opening it pulls and the engine delivers the commit. That pull
is time-limited, so a late approver can then replace an earlier approver's row.

The label also fills the existing authenticated `deviceName` of an account pairing
request (formats-v1 §17.1), so the approval page, the note and the log show one text. Approval
pages clean it before showing it.

## What each approval knows

| Path                        | Label on the approval page                   | `approved` row |
| --------------------------- | -------------------------------------------- | -------------- |
| Account pairing by code     | Yes, authenticated by the pairing code       | Label and time |
| Phone scans a computer's QR | Yes, authenticated by the scanned code       | Label and time |
| Automatic request           | Yes, once the pairing code has been verified | Label and time |
| Agent on the same computer  | Not needed: it is this computer              | Label and time |
| Remote machine by command   | No: its claim carries no name                | Time only      |
| New member's first device   | No: a join request names no device           | Time only      |
| Workspace creator's device  | No approval                                  | None           |
| Recovery and cloud machines | No device page                               | None           |

Where a page shows a label, it also shows when the request was made, marks the label as
provided by the requesting device, and does both before the person can approve. Retrying a
delivery is not a new approval: the time of the approval that signed stays.

A device with a time but no label adds its own name in a `self` row. Showing a name
before approving a remote machine or a new member needs a format change and is not part
of this decision.

## Limits

- The text before a pairing code is verified comes from the relay and is marked as
  unverified. It is replaced by the authenticated label before approval is possible.
- A device revoked before its waiting note was written keeps no note.
- Outside an open workspace notes cannot be read, so IDs are shown.

## Evidence

`packages/shared/src/e2ee-device-notes.ts` owns the format;
`packages/components/src/lib/e2ee-device-notes.ts` owns waiting notes and retries;
`apps/cli/src/lib/e2ee/machine-device-note.ts` owns a machine's own row. Tests beside
them cover precedence, retry, malformed rows and label cleaning. A row is about 130 to
150 bytes before encryption with a typical label and at most about 500; a document with
100 devices and both rows measured about 6 KB as a Flock file. Each device has at
most two rows. The format rules above describe the TypeScript clients. The Rust client has
its own label cleaning and counts the 128 limit in code points.
