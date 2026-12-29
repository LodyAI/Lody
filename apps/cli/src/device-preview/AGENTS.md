# Device preview

CLI ancestor contracts apply. This directory owns the shared device-preview lifecycle,
viewer, authenticated gateway and transport. Platform adapters own native protocols.

- Keep operations and endpoint cleanup isolated by platform and main conversation, keyed per `(ownerSessionId, deviceKey)` so one session can stream multiple distinct devices concurrently without aborting siblings; acquire and release local proxy endpoints using the real `sessionId` and `endpointId`. Authorize both the requesting child and its parent before sharing the parent binding; reject cross-machine or nested parents. Child cleanup never closes the parent preview. Browser is an independent owner.
- Revoke inputs and join native cleanup before releasing the machine-wide device lease.
  Failed cleanup must not release an unsafe device or block unrelated devices.
- Local viewers work offline. Remote endpoints require exact platform-specific signed
  operations; never reinterpret an iOS proof as Android authority. Encrypted controls
  carry live authority through metadata and serialized-start waits; withdrawal refuses
  new device work without fencing another caller.
- Only fixed typed controls cross the private viewer boundary. Never expose raw ADB,
  native URLs, shell commands or credentials through workspace data.
- Encoded frames preserve reference order; bound every queue. Platform adapters validate
  their native packets before shared flow control, and recovery never replays input.

- A viewer status read without an operation ID prefers the most recent active stream over stopped siblings (so stopping one device never masks another), then an idle-resumable capture (rejoining cleanup and reacquiring its lease before resuming), then the most recent terminal operation. Agent reads, operation polls, explicit Stop, native failures and failed cleanup never resume automatically.
