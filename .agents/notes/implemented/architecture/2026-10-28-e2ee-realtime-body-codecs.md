# Realtime body codecs

Status: implemented
Translation: current

[中文](2026-10-28-e2ee-realtime-body-codecs.zh.md)

## Abstract

The realtime encryption primitives and host execution journal do not define
application request or response bodies. The RPC package owns the binary request,
response, error and presence layouts as pure codecs with bounded decoding and
independent Python vectors. Encrypted dispatch and feature RPC use the request,
response and error codecs on every transport; the presence codec has no product
caller. Resource encoding, transport, authority and execution are separate modules.

## Responsibility and decisions

The [primitives decision](2026-10-26-e2ee-realtime-content-primitives.md) deliberately
leaves application codecs to integration. The RPC package owns this pure body
codec rather than expanding `sealDocument` or adding product DTOs to the core.
The codecs have no lifecycle or I/O. Plain-workspace envelopes are separate.

The field order comes from the [M5 wire draft](https://github.com/LodyAI/Lody/pull/1894): version zero, fixed 16-byte IDs, safe u64 timestamps, text16 method/code,
bytes32 method payloads, and response digest/kind/u32 sequence. Response kinds
are progress, terminal success and terminal error; error payloads must satisfy
the nested code/detail codec. Method parameters, results and error details remain
exact opaque bytes for the authorized method codec. No JSON normalization occurs.

1 MiB bounds the **whole sealed RPC frame**. Content v1 adds 175 bytes, so a body is
at most 1,048,401 bytes; content v0 had reserved 143. This is stricter than the
draft's 1 MiB plaintext table. Presence keeps that draft's 64 KiB body
limit and positive TTL at most 60 seconds. Both encode and decode reject invalid
sizes, versions, integers, kinds and text. Advertised lengths are checked against
the remaining bounded view before copying, and returned bytes own their storage,
including for offset Node Buffer inputs. Diagnostics contain no input values.

Strict parsing is preferable to permissive JSON envelopes here: it preserves
the signed bytes and rejects ambiguity before method dispatch. Changing
the core's generic content maximum would incorrectly restrict document content.
This module instead applies only the realtime profile bounds.

## Integration boundary and public evidence

```text
method DTO bytes -> body codec -> purpose-8/9 sealing
                -> authenticated dispatch and feature RPC
```

The codecs implement no authority or execution gate. [Streams dispatch](2026-10-28-e2ee-streams-dispatch.md)
and [iroh transport](2026-11-10-e2ee-iroh-transport.md) own transport, the
[journal](2026-10-26-e2ee-realtime-journal.md) owns retained originals and freshness,
and the [execution claim](2026-10-28-encrypted-agent-execution-claim.md) owns the single
start shared with Meta/history.

Resource encoding is also separate, in
[`e2ee-resource.ts`](../../../../packages/loro-streams-rpc/src/e2ee-resource.ts). It is
`rpc:` plus unpadded base64url over the ledger's 1..256 strict UTF-8 machineId bytes,
instead of the draft's 1..128 printable-ASCII machineId, which conflicted with the ledger.

## Evidence and limits

`tests/fixtures/generate-e2ee-wire.py` uses Python's independent `struct` and
`hashlib` implementations to generate synthetic fixed vectors. The [owning suite](../../../../packages/loro-streams-rpc/tests/e2ee-wire.test.ts)
checks exact bytes, all vector truncations, trailing bytes, unknown versions/kinds,
oversized/forged lengths, integer/text/identity bounds, exact frame-size limits,
presence TTL and buffer ownership.

These tests do not cover a real gateway, native iroh, packaged platforms or latency.
The byte layout is also recorded in [formats v1 §12](../../../../specs/e2ee/formats-v1.md#12-realtime-rpc-frames).
