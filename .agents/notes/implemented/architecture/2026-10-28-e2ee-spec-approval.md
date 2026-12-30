# E2EE Spec approval scope

Status: implemented
Translation: current

[中文](2026-10-28-e2ee-spec-approval.zh.md)

## Abstract

Owner Zixuan Chen (zxch3n) approved the listed E2EE Spec revisions on 2026-10-28 and the exact client custody Spec revision below on 2026-10-29. The permission ledger approval covers only confirmed or implemented portions; unresolved format details require separate review before ledger v1 is frozen. Desktop custody requires real-device acceptance before product activation. Client custody approval establishes intent, not platform acceptance. On 2026-10-31 the owner approved the recovery vault Spec revision recorded below, on 2026-11-01 the account-wide personal device pairing increments, and on 2026-11-02 the machine sharing Spec. A [2026-12-03 proposal](2026-12-03-e2ee-pq-signatures-and-checkpoints.md) would change several decisions approved below: snapshot join, retained `possess/v2` and the recovery package format, client custody's pure-JavaScript keys, the iroh EndpointId rule and six-digit automatic pairing; these approvals stand until revised Specs are approved.

## Decision

The owner approved [atomic removal](../../../../specs/e2ee/atomic-removal.md), [publisher key recoverability](../../../../specs/e2ee/publisher-key-recoverability.md), [snapshot join](../../../../specs/e2ee/snapshot-join.md), and [desktop custody](../../../../specs/e2ee/desktop-custody.md). Before product activation, real-device acceptance must verify packaged Electron with actual system keychains on macOS and Windows.

The [permission ledger](../../../../specs/e2ee/permission-ledger.zh.md) is approved only for confirmed or implemented portions. Section 9 and fields and parameters marked pending confirmation, review, or decision are excluded; ledger v1 needs a separate format review before freezing. The [recovery vault](../../../../specs/e2ee/recovery-vault.md) remains draft and outside the MVP. Approval does not establish product activation or device acceptance.

On 2026-10-28, owner Zixuan Chen (zxch3n), through the E2EE coordinator, additionally approved tag 9 capability declarations, capability 1 and tag 10 removal as implemented. This includes the existing 1–16 strictly ascending nonzero u32 codes, existing length limits, and stopping at an unsupported declaration with `upgrade-required`. This decision follows the [pre-freeze review](https://github.com/LodyAI/Lody/pull/2026); recovery format questions and §9 remain outside this approval.

On 2026-10-28, owner Zixuan Chen (zxch3n), through the E2EE coordinator, approved retaining tag 4 recovery and `possess/v2` bytes without changing genesis; recovery generation and trusted ledger material belong in the encrypted recovery package, while the trust anchor is independently confirmed. The owner also approved recovery package `formatVersion: 1` and the acceptance gates: independently confirm the anchor, import the recovery keys, actually decrypt the current-epoch envelope, and check its commitment. These are format boundaries, not approval of the whole [recovery vault Spec](../../../../specs/e2ee/recovery-vault.md); the vault remains draft and outside the MVP. The [format review](https://github.com/LodyAI/Lody/pull/2026) records the byte layout and evidence. On 2026-10-31, the owner, through the E2EE coordinator, also accepted that both recovery private keys are exactly the 48-byte RFC 8410 PKCS#8 encodings for Ed25519 and X25519 ([#2124](https://github.com/LodyAI/Lody/pull/2124)); other encodings are rejected. This is a package-format boundary only; the vault Spec remains draft.

## Web and mobile custody authorization

On 2026-10-29, owner Zixuan Chen (zxch3n), as relayed by the E2EE coordinator in the implementation assignment, approved trusting server-delivered Web code with honest UI/documentation disclosure; a persisted non-extractable AES-GCM KEK wrapping pure-JS Ed25519/X25519 keys; device-bound mobile protection available after first unlock; and desktop reapproval after storage loss, reinstall or uncertain installation. Persistent protection is required: there is no plaintext fallback or automatic replacement identity. Ledger v1 and its bytes remain unchanged.

Native curve-only custody was not chosen because browser/native curve availability must not raise the iOS/iPadOS 16.4 floor. Non-extractability is not isolation from application code, a malicious server, XSS or browser compromise. This records the authorized public decision scope only; it includes no private task or deployment record. The exact client custody revision approval is recorded below. Implementation, platform acceptance, deployment and recovery-vault approval are separate; desktop real-keychain acceptance remains required.

## Client custody revision approval

On 2026-10-29, owner Zixuan Chen (zxch3n) explicitly approved the client custody Spec at revision `e1e3b5a10f65d94655d097cd262f008a35c2688e`, as relayed by the E2EE coordinator for [PR #2038](https://github.com/LodyAI/Lody/pull/2038). The approved [English text](https://github.com/LodyAI/Lody/blob/e1e3b5a10f65d94655d097cd262f008a35c2688e/specs/e2ee/client-custody.md) has Git blob `d2a817abf5ccf10d72496e6fa3b453ca74e37de2`; the approved [Chinese text](https://github.com/LodyAI/Lody/blob/e1e3b5a10f65d94655d097cd262f008a35c2688e/specs/e2ee/client-custody.zh.md) has Git blob `af4b5d9842b96101f1fa38d2cf0909780e552517`. The owner confirmed these five scope points:

1. Web application code can unwrap and use private keys. Trust in server-delivered code is accepted and disclosed; a non-extractable KEK does not isolate keys from that code.
2. Mobile protection is available after first unlock, without biometric approval per use. Android makes no TEE or StrongBox guarantee.
3. In-place recovery is allowed only when retained evidence confirms the same interrupted installation. Otherwise require new desktop approval and atomic identity replacement, retaining the old receipt and unresolved originals.
4. Ordinary logout and cache cleanup retain identity and unresolved originals.
5. Ledger v1 and its bytes stay unchanged. Spec approval is not implementation, deployment or real-device acceptance, and does not approve the recovery vault.

The approval metadata and links added after this revision do not change its technical text. The [current Spec](../../../../specs/e2ee/client-custody.md) records this approval; actual native keychain/keystore, first-unlock, minimum-OS and device acceptance remain separate evidence.

On 2026-10-29, owner Zixuan Chen, through the E2EE coordinator, approved shortening E2EE content-token validity to 480 seconds as the launch mitigation: 480 seconds plus 60 seconds of JWT leeway plus one 300-second SSE lifetime gives a nominal 840-second budget. The remaining 60 seconds is headroom, not a bound on buffering, upstream waits/retries, clock error or storage commit. Strict gateway expiry is deferred and does not block launch. This documentation records the decision, not private-backend deployment or real-gateway acceptance. Independent removal and later manual rotation retain the approved tag 10 semantics.

## Device revocation retention exception

On 2026-10-31, owner Zixuan Chen (zxch3n), through the E2EE coordinator, approved extending the ordinary key-retention exception to a credential-confirmed revocation of this device, at revision `145c7a5e61e71b04f8b89e7801b01bb0fcccd9fc`. The approved texts are [desktop custody](https://github.com/LodyAI/Lody/blob/145c7a5e61e71b04f8b89e7801b01bb0fcccd9fc/specs/e2ee/desktop-custody.md) (blob `cbfc986784d7fe89a162bf0fd29f16b76124574a`, Chinese `7cecb36a44e25ba814110fc68240ff3c80ec4c61`), [client custody](https://github.com/LodyAI/Lody/blob/145c7a5e61e71b04f8b89e7801b01bb0fcccd9fc/specs/e2ee/client-custody.md) (blob `d19dd471113d3f61ef5451a414761e21b1552898`, Chinese `1ea279bfd0abd707a78c053c46cc5f416611364c`) and the [whitepaper](https://github.com/LodyAI/Lody/blob/145c7a5e61e71b04f8b89e7801b01bb0fcccd9fc/specs/e2ee/whitepaper.md) paragraphs on self-device revocation and deletion (blob `dd0aab07ada8c2220cd0fae4beb80d2b894b49b8`, Chinese `fcb311aa398f0f9fb6a883d311039ac2e8266ddc`). Scope: only the exact typed revocation result qualifies; cleanup erases only this device's workspace identity, content and keys, keeps the membership and the member's other devices, and allows pairing again with a new identity. Ordinary failures still never authorize deletion. This is honest-client cleanup, not secure erasure of earlier copies. The rationale is in [desktop device revocation](2026-10-30-e2ee-desktop-device-revocation.md).

## Recovery vault desktop integration

On 2026-10-31, owner Zixuan Chen (zxch3n), as relayed by the E2EE coordinator, explicitly approved the recovery vault Spec at revision `cd752bbfff7a8cb11f11570ed6b76853075d9565` ([PR #2123](https://github.com/LodyAI/Lody/pull/2123)). The approved [English text](https://github.com/LodyAI/Lody/blob/cd752bbfff7a8cb11f11570ed6b76853075d9565/specs/e2ee/recovery-vault.md) has Git blob `b380514af1a0b43f9d26f93cbe0419717596a2f6`; the approved [Chinese text](https://github.com/LodyAI/Lody/blob/cd752bbfff7a8cb11f11570ed6b76853075d9565/specs/e2ee/recovery-vault.zh.md) has Git blob `23a1cd28ea6451858844859c31405bad66b95bb0`. The approved revision is `cd752bbf`; later changes to the Spec are editorial only (approval metadata and wording that the Spec is approved). The approval covers the six desktop integration decisions:

1. One vault and one recovery file per account.
2. V may be retained on a desktop only behind per-use user presence (macOS Keychain user-presence access control; Windows Hello or a credential prompt). This is an exception for V alone; without platform support the user supplies the file and V is never stored silently.
3. R's access credential is HKDF-SHA256 over R's 32-byte Ed25519 seed, with salt = genesis hash and info = `lody-e2ee/recovery-credential/v1\0` followed by R's signing public key. The SHA-256 of that credential is registered through the existing `credentialHash`. The package format is unchanged.
4. Passkey PRF uses a native macOS 15+ AuthenticationServices module with a Lody `webcredentials:` associated domain, AASA and an embedded provisioning profile, after native dependency review. A real ceremony must report PRF enabled with a 32-byte `results.first`; there is no fallback.
5. The exact 48-byte RFC 8410 PKCS#8 package key encoding.
6. A successful restore notifies the account's active devices and email; there is no forced R replacement, owner approval or cooldown.

Approval establishes intent only, not implementation, deployment or real-device acceptance. The private backend gap remains: no `e2eeRecoveryVault` storage, Recovery credential registration, R-authenticated mailbox access or restore notification. The recovery vault remains outside the MVP.

## Whitepaper 2026-10-31 revision

On 2026-10-31, owner Zixuan Chen (zxch3n), as relayed by the E2EE coordinator, approved the [whitepaper](../../../../specs/e2ee/whitepaper.md) revision of [PR #2145](https://github.com/LodyAI/Lody/pull/2145) at commit `7efe3f2c05253a98bb5f8c3034c26b48f7a165a0`. The approved [English text](https://github.com/LodyAI/Lody/blob/7efe3f2c05253a98bb5f8c3034c26b48f7a165a0/specs/e2ee/whitepaper.md) has Git blob `4421440f723aa15171a2c6a71ee10be9b6829ccd`; the approved [Chinese text](https://github.com/LodyAI/Lody/blob/7efe3f2c05253a98bb5f8c3034c26b48f7a165a0/specs/e2ee/whitepaper.zh.md) has Git blob `a324c87d687adfa5a11617064eada76005f4633c`.

The scope is the alignment found by a three-way read-only audit of the whitepaper against `main` (audit `c990a689` plus #2143), together with new statements of current behavior:

- Web personal-device custody per the approved client custody Spec; the recovery vault (approved 2026-10-31) and desktop custody approvals, with their implementation limits.
- The Streams epoch-key provider, snapshot join and safety-code UI status, history versus execution permission (#2143), and billing and disabled legacy interfaces.
- An owner decision on rotation, favoring availability and backend cost: when the current key is installed, new content uses the verified current epoch. After a new epoch is published, a device without the current key may keep sealing at its latest retained published epoch for at most 15 minutes; after that, new writes fail and can be retried. The backend does not enforce the content epoch. Removed or revoked devices may read new content sealed at the old epoch during that window.

Machine sharing plan A is outside this revision. Approval records intent, not implementation, deployment or real-device acceptance; the 15-minute grace is implemented separately.

## Account-wide personal device pairing

On 2026-11-01, owner Zixuan Chen (zxch3n), as relayed by the E2EE coordinator, explicitly approved the account-wide personal device pairing increments of [PR #2182](https://github.com/LodyAI/Lody/pull/2182) at revision `65db7d694a6979a0dc8e380815ca033eeddb958c`.

| File                                                                                                                                                | Approved Git blob                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [`specs/e2ee-foundations.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee-foundations.md)               | `e43047a7ff7c05de6b256f7fb3a5b43318bfbdde` |
| [`specs/e2ee-foundations.zh.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee-foundations.zh.md)         | `01f22d4d70465eb6604452b397eed51f97e6a2d9` |
| [`specs/e2ee/desktop-custody.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee/desktop-custody.md)       | `2c37197221c7cdb962592c84f8e107b6f8a26840` |
| [`specs/e2ee/desktop-custody.zh.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee/desktop-custody.zh.md) | `c4b74bd01d78df7b1f01a43e114c7435d20c358d` |
| [`specs/e2ee/client-custody.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee/client-custody.md)         | `422a7ffd3b25e4ecc4c04849c1746526d77257d8` |
| [`specs/e2ee/client-custody.zh.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee/client-custody.zh.md)   | `7f0ce06045376377a086d821f70bfcc8625ca03b` |
| [`specs/e2ee/whitepaper.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee/whitepaper.md)                 | `3b15f26057a3b4616d22ca172853faba1e80ece8` |
| [`specs/e2ee/whitepaper.zh.md`](https://github.com/LodyAI/Lody/blob/65db7d694a6979a0dc8e380815ca033eeddb958c/specs/e2ee/whitepaper.zh.md)           | `dddb0b50c023d3b9474d88afccbef4f94e84a83e` |

The approved revision is `65db7d69`. Later commits change only approval metadata in these files: increment headings and status lines, the whitepaper's approved-revision line, approval links, and the section anchors that follow the renamed headings. They do not change the approved requirements.

The scope covers these points:

- **Starting a request.** Opening an encrypted workspace without an identity starts a request automatically on desktop and mobile. Web requires the user to choose "Request access".
- **Pairing string.** A one-time 128-bit secret is shown as a QR code and a 28-character Crockford base32 string. Request and approval HMACs derived from it detect any key substituted by the service.
- **Approvers.** Any active personal device of the same user may approve. Machines and recovery devices may not.
- **Before signing.**
  - The approver shows a fixed warning.
  - The confirmation names the target device and lists the workspaces to join, each deselectable.
  - The device name is labeled as provided by the requester, and the location as an approximate server estimate.
- **After approval.** The user's devices and the account email receive a "new device added" notice with a revoke link.
- **Ghost-pairing limit.** The threat model states that the holder of the secret cannot tell an attacker's device the user was talked into approving from the user's own device.
- **Expiry and one-time use.**
  - Each client checks the request's MAC-covered expiry, at most 10 minutes, and persists the terminal states and used secrets it knows.
  - Requests are rate-limited per account.
  - One-time use is guaranteed only within local state plus that expiry.
- **One approval for the account.** Approval signs the existing per-workspace personal `AdmitDevice` records. The batch is journaled and resumable, never re-signs, and has no cross-workspace atomicity.
- **Manual pairing** uses the same string.
- **Client custody.** Mobile may start automatically and Web requires explicit confirmation. Any personal device may approve.

Approval records intent only, not implementation, deployment or real-device acceptance. Revocation and removal semantics are unchanged.

## Recovery vault passkey unlock and trust anchor

On 2026-11-06, owner Zixuan Chen (zxch3n), as relayed by the E2EE coordinator, approved [PR #2343](https://github.com/LodyAI/Lody/pull/2343) at head `dec61678ac7b63ebf7768a6986c1844b5f278ce9`. Their words were "批准 2343" (approve 2343). The approved files are:

| File                                                                                                                                                    | Git blob                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [`specs/e2ee/recovery-vault.md`](https://github.com/LodyAI/Lody/blob/dec61678ac7b63ebf7768a6986c1844b5f278ce9/specs/e2ee/recovery-vault.md)             | `adc4a96b31fc9eef0f0935d9f7a4001ec01145fb` |
| [`specs/e2ee/recovery-vault.zh.md`](https://github.com/LodyAI/Lody/blob/dec61678ac7b63ebf7768a6986c1844b5f278ce9/specs/e2ee/recovery-vault.zh.md)       | `7709935680e641a5537168b5b3c326cdf7fd0af0` |
| [`specs/e2ee/permission-ledger.zh.md`](https://github.com/LodyAI/Lody/blob/dec61678ac7b63ebf7768a6986c1844b5f278ce9/specs/e2ee/permission-ledger.zh.md) | `211f81d09c67da2dd8e78586aab0e7ce2c273948` |
| [`specs/e2ee/whitepaper.md`](https://github.com/LodyAI/Lody/blob/dec61678ac7b63ebf7768a6986c1844b5f278ce9/specs/e2ee/whitepaper.md)                     | `b7834f7922281ca5901cd98740294126fc346647` |
| [`specs/e2ee/whitepaper.zh.md`](https://github.com/LodyAI/Lody/blob/dec61678ac7b63ebf7768a6986c1844b5f278ce9/specs/e2ee/whitepaper.zh.md)               | `83fca1fe454e4c9bc8ef0c6bdd86be302b79ecae` |

Later commits change only approval metadata in these files, and align the whitepaper's passkey wording and the client custody status line with the approved recovery vault text.

The scope covers these points:

- **Passkey unlock** on macOS, iPhone and Web. The RP host is `vault.lody.ai`; Web is an isolated unlock-only surface after macOS and iPhone, and it also accepts the recovery file; the feature requires iOS 18.4.
- **Authenticators.** Standard WebAuthn with PRF and no allow-list. A registration that reports no PRF is refused with a plain message and a pointer to the recovery file. Lody promises and tests only iCloud Keychain.
- **Trust anchor.** The genesis inside an authenticated recovery package is the anchor, and the user saves nothing extra. This replaces independent confirmation. Ledger verification and the current-epoch commitment check stay.
- **Accepted residual risk.** A hostile operator or a Lody account takeover, plus a user tricked into a file or passkey the attacker made, can present a fake workspace. It never reaches the real keys.
- **Timing.** Recovery and passkey work proceed in parallel, behind default-off gates.

Ledger records and `formatVersion: 1` do not change. Approval records intent only, not implementation, deployment or real-device acceptance.

## Ledger user ID is the account ID

On 2026-11-06T19:47:07Z, the owner (Lody account `js7cxcb4nzj3dpht6gc9vq8n517xznbm`, message `ac3cc04f-be5d-4497-b9e6-e144bc7171f5`), as relayed by the E2EE coordinator (session `b12f1597`), approved [PR #2365](https://github.com/LodyAI/Lody/pull/2365) at head `0d35850c1b4dd1d9ed50ed39f51222ad740c60cb`. Their words were "批准 #2365，#2374 用别的办法" (approve #2365; use another approach for #2374). This record covers only the #2365 part. The approved files are:

| File                                                                                                                                                    | Git blob                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [`specs/e2ee/permission-ledger.zh.md`](https://github.com/LodyAI/Lody/blob/0d35850c1b4dd1d9ed50ed39f51222ad740c60cb/specs/e2ee/permission-ledger.zh.md) | `30b77b2ccedfdb6ef8a744e4c9565e962f082c68` |
| [`specs/e2ee/whitepaper.md`](https://github.com/LodyAI/Lody/blob/0d35850c1b4dd1d9ed50ed39f51222ad740c60cb/specs/e2ee/whitepaper.md)                     | `ca583dec691023aa7d8aa0a8226335b7422e83b6` |
| [`specs/e2ee/whitepaper.zh.md`](https://github.com/LodyAI/Lody/blob/0d35850c1b4dd1d9ed50ed39f51222ad740c60cb/specs/e2ee/whitepaper.zh.md)               | `ddd77ddccf0b83f6f89f927124cd101fe743a5c1` |

Later commits change only approval metadata in these files.

The scope is the ledger user ID passages of the whitepaper and `permission-ledger`, and the encoding rule in the [decision](2026-11-06-e2ee-ledger-user-id.md):

- **Meaning.** The stable ledger user ID encodes the account ID. It names an account and does not prove who holds a signing key.
- **Encoding.** 32 bytes: byte 0 is the character count, then lowercase Crockford base32 characters at 5 bits each, most significant bit first, with zero fill. It freezes when production first enables encrypted workspace creation.

Ledger records and their format do not change. Approval records intent only, not implementation, deployment or real-device acceptance.

## Recovery vault whole-vault replacement

On 2026-11-06, owner Zixuan Chen (zxch3n) approved [PR #2374](https://github.com/LodyAI/Lody/pull/2374) at head `5484218fd5157af1fd1d637865934db852e1cd96` in their own session `b12f1597-06ba-4a6e-944c-0395a7d58542` (account `js7cxcb4nzj3dpht6gc9vq8n517xznbm`, message `01a255e1-459c-4d10-947c-0210f3bcc9b1`) at 2026-11-06T18:22:22.775Z. Their words were "批准，16 份" (approve, 16). The approved files are:

| File                                                                                                                                                    | Git blob                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [`specs/e2ee/recovery-vault.md`](https://github.com/LodyAI/Lody/blob/5484218fd5157af1fd1d637865934db852e1cd96/specs/e2ee/recovery-vault.md)             | `86953c0ea01020a5db93071e0dc1cf77eb0cb07b` |
| [`specs/e2ee/recovery-vault.zh.md`](https://github.com/LodyAI/Lody/blob/5484218fd5157af1fd1d637865934db852e1cd96/specs/e2ee/recovery-vault.zh.md)       | `3793c3de37195c93c4dcc294e1f89b608e40f758` |
| [`specs/e2ee/whitepaper.md`](https://github.com/LodyAI/Lody/blob/5484218fd5157af1fd1d637865934db852e1cd96/specs/e2ee/whitepaper.md)                     | `e00735bcb501e5de1d95c440baa57b0e0b5c4a09` |
| [`specs/e2ee/whitepaper.zh.md`](https://github.com/LodyAI/Lody/blob/5484218fd5157af1fd1d637865934db852e1cd96/specs/e2ee/whitepaper.zh.md)               | `a6362be095169d3840d81bac7f4f832b364ad5e7` |

The closeout commit changes only approval metadata in these files and synchronizes the whitepaper with the same approved whole-vault replacement meaning; it does not change the approved requirements.

The scope covers these points:

- **Whole-vault replacement.** A user who lost the recovery file, or suspects it leaked, replaces the whole vault from a working personal device. The device creates and reopens the new file, admits and envelope-tests a new R in every workspace it can act on, revokes the old Rs through the ledger, then retires the old vault and makes the new one current. Routine replacement still needs V.
- **States and the 16 limit.** A vault is `current`, `replacing` or `retired`; an account has at most one `current` and one `replacing`. Retired vaults count against a separate limit of 16, the number the owner approved; beyond that, replacement is refused until cleanup exists. Retired ciphertext stays readable and no entry is removed.
- **Authority.** Retiring needs only the signed-in owner and a new index. A hijacked login can reserve, abandon and switch, but cannot revoke an R, read a vault, forge a package or stop the old file from opening. Restore ignores product state and is judged by the ledger.
- **What the old file can still do.** For replaced workspaces, the old file can no longer admit devices or receive new keys, but anyone with the old file and the account can still open the keys it already has until rotation. Replacement does not erase copies. Passkeys must be enrolled again.
- **Limits.** The flow needs a working personal device; a working passkey can restore one first. Workspaces the device cannot act on are named and may keep the old R. Ledger format and `formatVersion: 1` are unchanged, the flow is default-off, and the recovery vault remains outside the MVP. Approval records intent only, not implementation, deployment or real-device acceptance.

## Execution freshness during a backend outage

On 2026-11-07, owner Zixuan Chen (zxch3n) answered the open questions of [PR #2381](https://github.com/LodyAI/Lody/pull/2381) at head `eb0bb74d66905b59be7745ccf2386ce00bc49cfd` in their own session `b12f1597-06ba-4a6e-944c-0395a7d58542`, message `d1041859-25c8-47de-9dbc-96a8bd4e81f1`. The closeout commit writes those answers into [`specs/e2ee/execution-freshness-outage.md`](../../../../specs/e2ee/execution-freshness-outage.md) (blob `4d74fbbdf51b89def934b1f052870f4b68ee4c32` at that head), adds its Chinese version and sets its status.

The scope covers these points:

- **Windows.** When the latest ledger read gets no answer, the machine keeps deciding from its local verified ledger: reads by its own member for 24 hours, execution by its own member for 4 hours. Requests from other members stay at 15 minutes.
- **Outage or refusal.** No reply, a timeout, a 5xx, a 429 and a server error with no business error code count as an outage. Removed, revoked and unauthorized end the window at once. A reply the client cannot understand is treated as a refusal.
- **Expired sign-in.** Revised on 2026-11-07 by the owner in the same session, in message `042a6021-a85e-4ce1-973b-a32cf3a92e78` (04:29:38 UTC): it ends the window like unauthorized, because the service reports both the same way. Their first answer counted it as an outage.
- **Visibility.** The user sees a notice while a window is in use.
- **Consequence.** The longer bound replaces the 15-minute worst case for the same member's reads and execution, as the Spec's "Changed bound" section states. The implementation updates the 15-minute passages in the whitepaper and foundations to this meaning under this approval.

Nothing here implements the change or approves the implementation.

## Machine sharing

On 2026-11-02, owner Zixuan Chen (zxch3n) approved the [machine sharing Spec](../../../../specs/e2ee/machine-sharing.md) by merging [PR #2228](https://github.com/LodyAI/Lody/pull/2228) as merge commit `9b24c65eed8ff5a6459827e0df88acfbd38692d0`. The approved [English text](https://github.com/LodyAI/Lody/blob/9b24c65eed8ff5a6459827e0df88acfbd38692d0/specs/e2ee/machine-sharing.md) has Git blob `37ce21f8e5a3db433b38ac0d2701fcacf6408080`; the approved [Chinese text](https://github.com/LodyAI/Lody/blob/9b24c65eed8ff5a6459827e0df88acfbd38692d0/specs/e2ee/machine-sharing.zh.md) has Git blob `c6377547e8dd34c2bc9fbc1d64117cf568aa6d56`. Later changes that only record this approval are editorial. The scope includes the owner's decision that withdrawal blocks new starts and further authorized actions without forcibly terminating running commands, and the 2026-10-28 acceptance that withdrawal has no strict upper bound if the server keeps withholding newer policies. Approval records intent, not deployment or two-member product acceptance.

## Browser self-unlock

On 2026-11-09 owner Zixuan Chen (zxch3n) approved recommendations in [#2489](https://github.com/LodyAI/Lody/pull/2489), exact head `07e231ceb86e20c8c849458e187639b0fbca16b6`, in source session `7feb7ec5-71fe-459f-a102-8f179831f131`, human message `3ebc9d48-2c78-4265-a60e-a1581194216e`. Lody history verified the human author and preceding PR recommendation table. Scope: PRF passkey plus recovery file, vault reuse, isolated C→ordinary Web B, coexisting device approval and recommended limits. Password plus Secret Key was not selected. First sign-in may create an empty vault; workspace recovery still requires admitted-device R enrollment and a real decryption test. This grants no Web workspace-creation capability. Approval is not implementation, deployment or device acceptance.

## Same-origin Web recovery

On 2026-11-10, owner Zixuan Chen (zxch3n) approved the RP/same-origin revision of [#2489](https://github.com/LodyAI/Lody/pull/2489) at exact head `47a15a00e313085e43aac1d4668016dbf8319b44` in the [source session](lody://session/7feb7ec5-71fe-459f-a102-8f179831f131?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm). Lody history verified human message `82150e0c-a3d6-4680-9193-75088329657b` at `2026-11-10T04:58:51.568Z`, whose complete text was “批准” (approve). The preceding question explicitly asked approval of #2489's change from `vault.lody.ai` to `lody.ai`, in-client Web recovery, and the stated trust costs.

This supersedes only the earlier dedicated-RP/isolated-Web direction: Mac/iOS/Web use RP `lody.ai`; opening with passkey or recovery file, creating the first file and adding passkeys happen in the Web client, without an isolated page or cross-page handoff. Accepted costs are root/subdomain/marketing/analytics code being able to request the parent RP's ceremony, with system confirmation/user verification still required, and future login passkeys needing a different RP and compatible origin. Different login RPs do not prevent compromised subdomains from requesting the parent RP. Native associations remain webcredentials-only; App Links are not restored.

The approved revision retains personal-computer consent, the empty-vault versus workspace-backup distinction, no browser-first encrypted-workspace creation, and latest-only pre-production formats. This commit changes approval metadata only. Feature gates remain default-off; other PR heads/statuses, implementation acceptance, deployment and real-device validation are not approved by this record.

## Iroh preferred route

On 2026-11-10, owner Zixuan Chen (zxch3n) approved the iroh revision of [PR #2517](https://github.com/LodyAI/Lody/pull/2517) at exact head `4d7b46d41165e062f8b0ed942a7e5c2fa088d4b9` in the [source session](lody://session/f30b51f2-390b-43b6-852d-76f4305015a4?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm). Lody history verified human message `9dad904b-6ef4-4e56-bd63-63e1f896cee8` at `2026-11-10T14:25:58.868Z`, whose text was “批准 spec 修订” (approve the Spec revision), after the session had presented the revision and the draft status of `specs/e2ee-foundations.md`. Approved blobs at that head: `specs/e2ee-foundations.md` `bc7fb0d4644296e1b43f4d08e97bc5581415803c`, `specs/e2ee-foundations.zh.md` `52a657f085c0bcf3c50c08f7ad9d0418df5dbbb0`, `specs/e2ee/whitepaper.md` `b16c90a918f2c642a9eb9446a42b336e3a90fc2d`, `specs/e2ee/whitepaper.zh.md` `c8ca5e5062e112f30597f716671bf4302badb819`.

The scope: route order iroh → encrypted Streams RPC → durable dispatch with the same originals, authorization and actual-start claim; EndpointId equals the workspace ledger device key, handed to the native host only, signing only TLS and relay handshakes; reachability by naming every configured relay with no address publication and Convex unchanged; n0's public relays as the interim configuration, accepting that n0 observes device public keys, IP addresses and who communicates, with rate limits and no availability guarantee; Streams RPC retained until every supported platform has migrated, and browser iroh out of scope. This commit changes approval metadata only; implementation acceptance, relay deployment and Streams retirement are not approved by this record.

## Mobile seed handoff

On 2026-11-10, owner Zixuan Chen (zxch3n) approved the mobile revision of [PR #2528](https://github.com/LodyAI/Lody/pull/2528) at exact head `122dfeaf1e88d7c2bb872d4206213e91e0bb6ae1` in the [source session](lody://session/f30b51f2-390b-43b6-852d-76f4305015a4?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm), at about `2026-11-10T16:52Z`. The answer was given in that session's question dialog, which is not stored as a separate Lody history message: the owner selected “批准 (Recommended)” (approve) to a question that stated the earlier “no seed in a WebView” wording, the option B handoff and its cost. Approved blobs at that head: `specs/e2ee-foundations.md` `5aa7066c4ae3fe8c1b2161a506664c693d5985ae`, `specs/e2ee-foundations.zh.md` `4e9f09ef3cb4c9c70395ac41a5c19cf049980cfa`.

The scope: on mobile the WebView portable host hands the device seed once per session to one purpose-limited native plugin (open, connection status, send, receive) that never returns it, with bridge logging off; the accepted cost is one unwipeable JavaScript string of the seed until garbage collection; mobile is dial-only with port mapping off. This commit changes approval metadata only; the native plugins, simulator and device acceptance are not approved by this record.

## Recovery file service locator

On 2026-11-23, owner Zixuan Chen (zxch3n) chose option A for decision D6 in the [source session](lody://session/49b4cef2-3589-4485-97ca-a906de23fba4?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm). Lody history verified human message `a8a43efa-dfa1-4a18-8bdb-8a1862afb9d9` at `2026-11-23T08:45:42.976Z`, whose complete text was “A”. The preceding question explained that desktop wrote the Convex deployment URL and mobile/Web the account ID into `serviceLocator`, that core did not compare it, and recommended option A: every platform writes the stable product site origin (`https://lody.ai`, or the self-hosted `SITE_URL` origin) and `openRecoveryVault` rejects a mismatch.

The approved [recovery vault](../../../../specs/e2ee/recovery-vault.md#recovery-material-and-ciphertext) revision defines that canonical origin, exact comparison before any vault read, refusal without a usable site origin, and rejection without migration of earlier development files, which the question noted have no production users. The file format, ledger and `formatVersion: 1` are unchanged. Feature gates, deployment and device acceptance are not approved by this record.

## GA control plane, outage and explicit email approval

On 2026-11-24, owner Zixuan Chen (zxch3n) approved items 1–3 of the GA specification closeout in the [source session](lody://session/49b4cef2-3589-4485-97ca-a906de23fba4?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm). Lody history verified human message `6d05abc4-cf74-4244-9093-10868393ed30` at `2026-11-23T16:35:46.389Z` (account `js7cxcb4nzj3dpht6gc9vq8n517xznbm`), whose relevant selections were `1 按推荐 / 2 A / 3 A` (plus `6 A` retaining production activation gates), following assistant prompt `assistant:3e48bb40-9e9f-4e46-9eed-fa78cbe60fe4` and the owner's earlier clarification `4d3a0d78-0d63-4bcc-8990-20d924d8ecd0` at `2026-11-23T16:19:44.895Z` regarding v1 forward-compatibility wording and explicit email approval.

The approved scope covers:

1. **Explicit approval for email invitations & `invitation-trust` deferral.** Unattended automatic admission for email invitations is disabled across all clients and native/portable hosts (`approveMemberJoin` accepts only `'explicit'` and rejects `'automatic'` with `invalid-input`). Both email and link invitations require explicit Owner/Admin approval. [Invitation trust](../../../../specs/e2ee/invitation-trust.md) (persistent "unverified" email marks and 128-bit fragment-secret self-delivered link auto-admission) remains `draft` and is deferred Post-GA without changing ledger v1 format.
2. **Control-plane availability, foundations increments & v1 backward-compatibility baseline.** Approved [control-plane availability](../../../../specs/e2ee/control-plane-availability.md) (Capability 2 tag 11 `abandonEpoch`, host `10/hr, 30/day` self-service rate limits, ledger `32` active / `128` lifetime device quota, and low-order/non-canonical X25519 key rejection) together with [`specs/e2ee-foundations.md`](../../../../specs/e2ee-foundations.md) and its inline increments (`machine-sharing`, `derivedWork`, 6-digit current-workspace automatic pairing, and instant QR join). At production launch of encrypted workspace creation, existing v1 record encodings, hashes, and verification rules lock as a backward-compatibility baseline rather than stopping future evolution; further protocol changes proceed strictly forward via monotonic tag 9 capability declarations or ReInit ledger links.
3. **Execution freshness outage windows.** Approved [execution freshness during a backend outage](../../../../specs/e2ee/execution-freshness-outage.md) as implemented for GA: CLI `lody daemon status` displays the outage notice, while desktop and mobile UI outage banners are explicitly deferred Post-GA.

Production activation gates (`developerMode`, `activation: 'control-only'`) and real-device acceptance remain gated separately.

## Post-quantum signatures and checkpointed ledger (whitepaper 0.21)

On 2026-12-04, owner Zixuan Chen (zxch3n) approved the whitepaper 0.21 revision and its companion Spec revisions in [PR #3782](https://github.com/LodyAI/Lody/pull/3782), in the [source session](lody://session/d02d493a-0eb2-460e-847c-3505e6fed35e?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm). Lody history verified human message `9a2d485a-371b-43c7-b8da-0cf07f9f44c3` at `2026-12-04T07:15:33.244Z`, which began “都批准了” (all approved) in reply to a request to approve whitepaper 0.21 and the companion Specs. Earlier messages in the same session accepted that the native engine receives only the derived device P-384 key (`f405e021-a25d-4eed-83e4-7ac0776e16e2`, `2026-12-04T06:45:16.461Z`) and chose the recommended options for declaring capability 2 at creation and letting Guests register their own recovery device R (`e67c91bd-64a3-4484-8b8e-c244098376b8`, `2026-12-04T07:01:55.319Z`, “都按推荐”).

The approved scope covers:

1. **Whitepaper 0.21** ([whitepaper](../../../../specs/e2ee/whitepaper.md), following the 0.20 X-Wing revision) and the decisions of the [post-quantum proposal](2026-12-03-e2ee-pq-signatures-and-checkpoints.md): composite ML-DSA-65 + ECDSA-P384 control signatures, separate ECDSA-P384 device signatures, deviceId fingerprints, possession evidence off the ledger, checkpoints at positions that are multiples of 129 with per-path join anchors, code-only automatic pairing, fork claims in execution intents, no JavaScript fallback for private-key operations, the native engine receiving only the derived device P-384 key, and new workspaces declaring capability 2, under which Guests may admit their own recovery device R but never machines.
2. **Companion Spec revisions**: [foundations](../../../../specs/e2ee-foundations.md), [checkpoint joins](../../../../specs/e2ee/snapshot-join.md), [invitation trust](../../../../specs/e2ee/invitation-trust.md) (still deferred post-GA), [recovery vault](../../../../specs/e2ee/recovery-vault.md), [client custody](../../../../specs/e2ee/client-custody.md), [desktop custody](../../../../specs/e2ee/desktop-custody.md), [machine sharing](../../../../specs/e2ee/machine-sharing.md), [atomic removal](../../../../specs/e2ee/atomic-removal.md), [control-plane availability](../../../../specs/e2ee/control-plane-availability.md), the [permission ledger](../../../../specs/e2ee/permission-ledger.zh.md), the [native engine](../../../../specs/native-engine-cloud-e2ee.md), the [Roost stream format](../../../../specs/roost-streams-format.md) and [host identity keys](../../../../specs/host-identity-keys.md).

The same message asked that later steps of this program proceed without further approval requests unless a new, undecided major decision arises. The exact byte layouts of phase 1 are a separate draft. Approval records intent only, not implementation, deployment, the external audit or real-device acceptance.

## Encrypted workspaces out of system backups (superseded 2026-12-06)

> Superseded on 2026-12-06 by [Encrypted workspaces kept in system backups](#encrypted-workspaces-kept-in-system-backups) below.

On 2026-12-05, owner Zixuan Chen (zxch3n) approved the native engine Spec's §6 revision in [PR #3885](https://github.com/LodyAI/Lody/pull/3885), in the [coordinating session](lody://session/b7a0d88b-afb5-4367-b00a-b44d020ef809?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm). Lody history verified human message `00d6f423-6c07-4882-9840-148538ac90dd` at `2026-12-05T10:34:35.554Z`, “都按推荐” (all as recommended). It answered assistant message `assistant:47c16774-6336-4704-8e14-2787b7771f31`, whose decision 3 recommended approving #3885. That decision included its stated cost.

The approved scope covered:

1. **§6 of the [native engine Spec](../../../../specs/native-engine-cloud-e2ee.md).** "Local plaintext" included SQLite write-ahead logs and system backups. An encrypted workspace's local stores were excluded from system backups on macOS. Local workspaces were never excluded.
2. **The accepted cost.** An encrypted workspace's edits that had not reached the server were no longer in any system backup, so a disk failure before upload lost them.

Ordinary cloud workspaces stayed backed up as recommended. The follow-up layout changes originally recorded in PR #3885 were cancelled when the decision was reversed on 2026-12-06.

## Native engine Prompt Shortcuts, Code Collab and Today

On 2026-12-06, owner Zixuan Chen (zxch3n) approved §9 of the [native engine Spec](../../../../specs/native-engine-cloud-e2ee.md#9-prompt-shortcuts-the-code-collab-file-index-and-today-pages) at revision `b866c7b857607469164425d6def351a6e6860f25` (English blob `20daa87a419b493cf0ca6fac329371d9710230f2`, Chinese blob `88d18a9831cc1d0925b4b61dc05dac4c3b470f3e`) in the [handover coordinating session](lody://session/887b3ffa-0af5-4c5f-9c07-21a476caa773?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm). Lody history verified human message `adad1feb-c193-4085-83c0-d2be77f52234` at `2026-12-06T05:10:09.661Z`, “都批准” (approve both), replying to `assistant:inbox:completion:2855`.

The approved scope covers §9 of the native engine Spec: moving Prompt Shortcuts, the Code Collab file index, and Today pages onto the native engine under the same default-off switch, keeping existing stream IDs and wire formats for Web/mobile interoperability, preserving workspace-member read and write-role checks in main, keeping device-local Shortcut rooms local with handoff-file write-back, enforcing 180-day file index room expiry, and routing Today pages via fixed-tail stream mapping. Approval records intent only; user-facing enablement switches and default-on rollout remain gated separately.

## Encrypted workspaces kept in system backups

On 2026-12-06, owner Zixuan Chen (zxch3n) reversed the 2026-12-05 system backup exclusion requirement in the [handover coordinating session](lody://session/887b3ffa-0af5-4c5f-9c07-21a476caa773?workspace=jh72yg4msgbn3rzzfbtxxeb1rn84zhhm). Lody history verified human message `7ef14b3f-c4f2-4544-b8af-6b949d1d7701` at `2026-12-06T14:22:16.107Z`, stating that E2EE's primary goal is protecting data in transit and against cloud compromise or MITM rather than compromised user devices, that local data availability outweighs backup-leak threat models, and that encrypted workspace local stores should remain in OS system backups.

The approved scope covers:

1. **§6 of the [native engine Spec](../../../../specs/native-engine-cloud-e2ee.md)** and **[conversation search Spec](../../../../specs/conversation-search.md)**: local stores and search indexes (including encrypted workspaces) are not excluded from OS system backups such as Time Machine.
2. **Code and roadmap cleanup**: removing the macOS Time Machine exclusion mechanism added in PR #3885 (while retaining PR #3885's separate `session/file-send-local` plaintext handoff guard) and cancelling the per-namespace backup-exclusion layout follow-ups (`M6.20` in `loro-dev/loro-repo`, plus schedules/automations backup-exclusion splits).

## Implemented state as of 2026-12-23

On 2026-12-23, the owner, working as zxch3n, approved the E2EE design as it is implemented, in the [source session](lody://session/25c32936-7ad5-4bf6-971e-1aadd8078b05). Asked about the records still waiting for confirmation, the owner answered: “就按照最新的吧，反正现在实现的就都是审批了” (go with the latest; whatever is implemented now is approved). Asked separately about conversation sharing, the owner answered that it is already live.

The approved scope is what `main` implemented at `1fa79d4bd2679963dc2ec848bd9abde352534dfa`, as the Specs describe it there:

1. **[Whitepaper](../../../../specs/e2ee/whitepaper.md)**: the revisions of 2026-11-11, 2026-12-03 and 2026-12-22, which were still waiting for confirmation.
2. **[Formats](../../../../specs/e2ee/formats-v1.md)**: the byte layouts, including cloud machines (ledger tags 14–16, §4.8).
3. **[Checkpoint joins](../../../../specs/e2ee/snapshot-join.md)**, **[device notes](../../../../specs/e2ee/device-notes.md)** and **[conversation sharing](../../../../specs/session-sharing.md)**.
4. **[Recovery vault](../../../../specs/e2ee/recovery-vault.md)**: the 2026-10-31 approval continues to apply after the key derivation and replacement flow were corrected to match the code.
5. **[One-line machine install](../../../../specs/e2ee/one-line-machine-install.md)** and the **[native engine Spec](../../../../specs/native-engine-cloud-e2ee.md)**: only the implemented parts. Both stay drafts because they also describe unfinished work.

| Spec | English blob | Chinese blob |
| --- | --- | --- |
| `specs/e2ee/formats-v1.md` | `2b4ddbae` | `c2939df0` |
| `specs/e2ee/snapshot-join.md` | `852847e2` | `3478d76d` |
| `specs/e2ee/device-notes.md` | `97439b2b` | `e45816e3` |
| `specs/e2ee/recovery-vault.md` | `edd714ba` | `7bf9178b` |
| `specs/e2ee/one-line-machine-install.md` | `03718458` | `d534f74a` |
| `specs/native-engine-cloud-e2ee.md` | `4a672000` | `f49417ba` |
| `specs/session-sharing.md` | `b253fb58` | `bf524455` |

Not covered: unimplemented steps, open questions, and anything a Spec marks as a known gap. A known gap stays a defect against the Spec and does not become approved behavior. Also not covered is the sentence “This guarantee covers Members and Guests, not Admins” in [control-plane availability](../../../../specs/e2ee/control-plane-availability.md): it was added on 2026-12-22 to describe the code, and whether to limit Admin records is still open. The approval does not establish an internal security review, an external audit or real-device acceptance.

## Content plaintext size limit removed

On 2026-12-25, the owner asked in the [source session](lody://session/1f509d43-e0be-4f73-ab67-058fc156d897) to remove the 16 MiB content plaintext limit instead of raising it: “我觉得不用限制，限制反而容易出问题，直接放开就好了” (no limit is needed; the limit itself causes problems, just open it up).

The approved scope is §11's plaintext size sentence in [Formats](../../../../specs/e2ee/formats-v1.md) (English blob `715d328e`, Chinese blob `0fec1a57`) and the matching checks. Frame bytes are unchanged. Clients released before this change still reject content above 16 MiB. The rationale is in [content crypto](2026-10-11-e2ee-content-crypto.md).

## Sealed RPC size limits removed

On 2026-12-25, after an audit listed size limits that only made the app fail, the owner asked in the [source session](lody://session/1f509d43-e0be-4f73-ab67-058fc156d897) to remove them: “都直接去掉吧，看起来似乎都是没用的乱加的限制” (remove them all directly; they look like useless, arbitrary limits).

The scope recorded here is §19.2's `sealed` length rule in [Formats](../../../../specs/e2ee/formats-v1.md) (English blob `9a2d5d7c`, Chinese blob `7bb277d0`) and the matching checks. The default maximum was sized for passwords and tokens but also carried encrypted Agent probe results, so a result above about 12 KB could not be returned. Envelope bytes are unchanged. Builds released before this change still reject envelopes above their own maximum.

## Lifetime device, password change and sharing list limits removed

In the [source session](lody://session/1f509d43-e0be-4f73-ab67-058fc156d897) on 2026-12-25, the owner was shown three limits written into the Specs, with a recommendation to keep the lifetime device caps, and answered: “都直接去掉吧，看起来似乎都是没用的乱加的限制” (remove them all directly; they look like useless, arbitrary limits). The recommendation was therefore not adopted.

| Removed limit | Why it is not needed |
| --- | --- |
| 128 device admissions per membership and 512 cloud-machine admissions per workspace, counting removed ones | The active caps (32, 64 and 4,096) bound what a member can occupy, and the host's byte quota bounds ledger growth. A member who often replaces a machine key would have run out. |
| Eight recovery passwords per vault | It only fixed the number of slots an unlocking device reads. The index revision bounds that scan instead. |
| 4,096 projects, 4,096 sessions and 256 KiB per machine-sharing policy | The host bounds the frame it stores. |

The approved scope is the matching sentences in [Formats](../../../../specs/e2ee/formats-v1.md) §1.1, §4.5, §4.8, §7.1 and §18.2, [control-plane availability](../../../../specs/e2ee/control-plane-availability.md), [recovery vault](../../../../specs/e2ee/recovery-vault.md) and the [whitepaper](../../../../specs/e2ee/whitepaper.md). Active caps and record bytes are unchanged.

Builds released before this change reject data beyond the old limits: the whole ledger after a 129th or 513th admission, the vault after a ninth password, and a longer sharing policy. For the ledger, the hosted backend is the gate: while it is built with the old verifier it refuses such a record before commit, so it moves to the new one only after supported clients have. The vault and sharing cases have no such gate.
