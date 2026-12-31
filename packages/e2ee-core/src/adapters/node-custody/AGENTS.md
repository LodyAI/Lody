# Node key custody

`CLAUDE.md` is a symlink to this file. Parent core rules apply.

- This host-only entry is never imported by protocol, host or browser barrels.
- Keep existing blob domains, AAD, publication and rewrap formats unchanged. Device
  originals use the formats-v1 §10.2 layout: a 112-byte body (transport Ed25519 PKCS#8,
  X-Wing seed, signature seed) under `lody-e2ee/local-device/v2\0` AAD bound to the
  deviceId; opening recomputes that deviceId from the seeds and fails corrupt otherwise.
  The former 80-byte v1 layout is not read or converted. A preparation exposes a scoped
  `ledgerSigner` so a new workspace's genesis can be signed before retention; it closes
  on retain, discard or custody close, and the retained device opens its own.
  Electron and CLI qualify their own KEK wrappers; generic custody never guesses OS backends.
  Retained device handles live until custody closes, so `openDevice` reuses the device it
  decoded from the same original bytes instead of opening new handles on every call; a
  changed original is decoded and checked again.
- File protection admits machine identities only. Personal devices require OS protection.
  The CLI owns file permissions and Windows ACL checks. It always selects file protection;
  a directory whose retained marker says `os-keystore` fails `identity-lost` with its
  originals untouched.
- An explicit Scope owns the KEK and native promises. Stop admission, await actual
  in-flight operations, then release stores and wipe owned buffers. No timers/PID lock takeover.
- No arbitrary signing or secret export in IPC. Expose only purpose-limited product operations.
  The two key handoffs are `withTransportSeed`, for the native iroh opener
  ([transport rules](../../../../iroh-native/AGENTS.md)), and `withEngineDeviceKey`, for the
  local native engine keyring's content writer. Each passes the retained device seed
  only to that one consumer in the same host and wipes it after the consumer settles.
  Missing/corrupt originals are not permission to replace a device or key.

Device access credentials are independent 32-byte random values, protected with the
existing KEK under `lody-e2ee/local-device-credential/v1\0` plus genesis and the
device's 32-byte deviceId. `prepareDeviceCredential` publishes once; `deviceCredential` only reopens
an existing original. Neither changes device/epoch formats or exports a content key.

Credential files are named `device-credential-<genesis>-<deviceId>.sealed` (lowercase
hex). Credentials named by the former Ed25519 signing key are not read, converted or
deleted; encrypted development data is recreated for the post-quantum key set. New identities
publish separate originals and never reuse another identity's credential.

Missing KEKs with surviving originals return identity-lost; access/mode failures
return permissions for explicit repair. Host reset archives a closed identity as a
whole before opening independent custody; generic custody never replaces originals.

Terminal credential-confirmed member removal may call `forgetDevice` only after
workspace users drain. Compare the exact retained transport public key; a later identity
is spared. The credential goes with the retained device's deviceId; without a
retained device it cannot be attributed and stays. Keep shared KEK and other workspaces. This exception never permits
ordinary failure/cache cleanup or unknown outcomes to discard originals.
