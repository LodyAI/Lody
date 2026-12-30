# Private session format v1

This opt-in layer covers one bound payload at a time. All lengths below count
bytes. Fixed identifiers are the decoded raw bytes of lowercase hexadecimal IDs.
The Lody-only fixture in `test/private-session-vector.json` is shared with the
Rust machine implementation in `apps/cli-rs`.

## Branches and delivery

| Name | Encoding |
| --- | --- |
| Owner | genesis[32], owner membership instance[16], user key version[16] |
| Pair | Owner, admitted machine device ID[32] |
| Session | Pair, u8 length, session ID (1–128 printable ASCII bytes excluding spaces), cut ID[16] |
| Delivery route | kind[1], personal sender ID[32], recipient ID[32], Owner (01) or Pair (02) or Session (03) |

Concatenate fields in order. Define D(label) as UTF-8 of
`lody-private-session/` + label + `/v1` + a single NUL. K(input,label,context)
is HKDF-SHA-256 with salt D(hkdf), info D(label) followed by context and
32 bytes of output. User key U and its version are independently random.
P = K(U,pair,Pair), S = K(P,read,Session). The initial cut is all zero.
Later cuts must use unique, accepted random 16-byte identifiers. Their
monotonic revisions belong to the owner's control history.

The existing X-Wing HPKE Base suite seals one 32-byte secret with info D(hpke)
and the route as AAD. The original is the route, encapsulation[1120],
ciphertext[48], and a low-S P-384 device signature[96] over D(delivery) and
all preceding bytes. Only an active personal device of the owner sends these
originals. A user key goes to the same membership's approved personal device,
a pair key to the exact machine, and a reading key to an approved personal
reader. The host must independently pin the route and check consent. Every
receiver verifies the signature and ledger before opening. The bootstrap
mailbox accepts only kinds 01 and 02.

## Streams

The ordinary signed workspace content frame still authenticates its author,
epoch, resource, purpose and Streams additional data. In a private binding the
payload inside that frame is:

```text
"LPS1" | user version[16] | cut[16] | nonce[24] | ciphertext | tag[16]
```

Use XChaCha20-Poly1305 with a random nonce. AAD is Session followed by
the existing encoded content context, including the frame epoch, docEpoch
zero, resource and purpose. The leaf is K(S || workspace epoch key,content,AAD).
Only the named machine and the owner's personal devices can author frames.
Opening a message does not authorize execution. Roost binds the session ID in
the resource. The host must pin the association of any other document to its
session. It must also keep workspace metadata, RPC, attachments, notifications
and other unbound copies out of the private channel until separately protected.

## Host responsibilities

Keep the installed keyring alive for the binding. Preserve signed ciphertext
before delivery. Retry unchanged originals after unknown outcomes. Keep using
the last installed cut while updates are pending. Install only verified,
durably accepted changes. Old keys remain available for historical reads.
A disconnected writer can keep writing data readable by a former recipient.
Ordinary workspace admission and epoch restrictions still apply.

To share a cut with the whole encrypted workspace, publish a signed workspace
document containing only S. Its resource is `private-share:` plus the lowercase
hex SHA-256 digest of Session, its purpose is doc-update and its additional data
is D(workspace-share). A reader also needs the applicable retained workspace
keys. Sharing a history with multiple cuts requires one S per included cut.
The host must commit an owner-approved policy before publishing any grant.
This module neither commits that policy nor supplies a public session directory.

## Routing and sharing

New private rooms use a canonical 122-character ID. Concatenate the literal
`ps1_`, the 32 lowercase hex characters of the owner's membership instance,
and unpadded base64url of version[16], machine device ID[32] and random[16].
These visible routing fields are hints. The ledger and the signatures on
deliveries and content authenticate the parties. A reserved ID with missing
or invalid keys never selects a workspace-only binding.

The history resource is `roost:<workspace>:sh:<id>`. The Loro resource
`doc:session-<id>` carries private queue and control state under
K(P,control,Session) with the zero cut. History grants exclude that key.

Sign D(policy) and the UTF-8 JSON array of genesis hex, session ID, revision,
previous request, request, audience, cuts and sender device ID. Identifiers
are lowercase hex, revisions start at one and the initial predecessor is
32 zeroes. Audience is a sorted list of unique membership IDs or the single
string workspace in an array. Each removal appends the new random request ID
to the cut list. Other changes preserve every cut. The application currently
limits the list to 128 cuts and the audience to 128 membership IDs. The
workspace mailbox stores one current signed snapshot and one set of encrypted
grants per destination. Each grant must match the committed request.
