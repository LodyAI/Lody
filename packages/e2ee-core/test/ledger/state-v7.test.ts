import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { Result } from 'effect';
import {
  decodeRetainedCbor,
  encodeRetainedCbor,
  type CborValue,
} from '../../src/internal/foundation/cbor';
import {
  MAX_SNAPSHOT_CHUNK_BYTES,
  assembleSnapshotV7,
  authorizationStateDigest,
  closedJoinLeaf,
  decodeRetainedStateV7,
  decodeSnapshotManifestV7,
  decodeSnapshotV7,
  deviceLeaf,
  encodeRetainedStateV7,
  encodeSnapshotV7,
  epochLeaf,
  maxSnapshotManifestBytes,
  membershipLeaf,
  merkleTreeHash,
  snapshotManifestV7,
  stateDigestInput,
  verifySnapshotChunkV7,
  type AuthorizationTables,
  type DeviceEntry,
  type RetainedStateV7,
} from '../../src/internal/ledger/state-v7';
import vector from '../ledger-v2-vector.json';

const ok = Result.getOrThrow;
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const unhex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));
const code = <A>(r: Result.Result<A, { readonly code: string }>) =>
  Result.isFailure(r) ? r.failure.code : 'ok';
const genesis = unhex(vector.genesis.recordHash);
const snapshotBytes = unhex(vector.snapshotV7.snapshotHex);
const expectedDigest = unhex(vector.snapshotV7.stateDigest);
const decoded = () => ok(decodeSnapshotV7(snapshotBytes)).tables;
const leavesOf = <T>(rows: readonly T[], f: (row: T) => Result.Result<Uint8Array, unknown>) =>
  rows.map((row) => hex(ok(f(row))));

/** Re-encodes edited tables (encode sorts and checks shape only), then decodes. */
const decodeEdited = (
  edit: (t: AuthorizationTables) => AuthorizationTables,
  options?: Parameters<typeof decodeSnapshotV7>[1]
) => decodeSnapshotV7(ok(encodeSnapshotV7(edit(decoded()))), options);
/** Edits the raw 18 snapshot fields, bypassing the encoder's sorting. */
const decodeRaw = (edit: (fields: CborValue[]) => void) => {
  const fields = [...(ok(decodeRetainedCbor(snapshotBytes)) as CborValue[])];
  edit(fields);
  return decodeSnapshotV7(ok(encodeRetainedCbor(fields)));
};
const withDevice = (
  t: AuthorizationTables,
  index: number,
  change: (d: DeviceEntry, all: readonly DeviceEntry[]) => DeviceEntry
): AuthorizationTables => ({
  ...t,
  devices: t.devices.map((d, i) => (i === index ? change(d, t.devices) : d)),
});
const swapRows = (table: Uint8Array, size: number, a: number, b: number) => {
  const out = new Uint8Array(table);
  out.set(table.subarray(a * size, (a + 1) * size), b * size);
  out.set(table.subarray(b * size, (b + 1) * size), a * size);
  return out;
};

describe('authorization-state digest (formats-v1 §6)', () => {
  it('computes RFC 9162 roots and the digest for every vector position', () => {
    expect(hex(merkleTreeHash([]))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
    for (const point of Object.values(vector.stateDigests)) {
      const roots = {
        membershipsRoot: merkleTreeHash(point.membershipsLeaves.map(unhex)),
        devicesRoot: merkleTreeHash(point.devicesLeaves.map(unhex)),
        closedJoinsRoot: merkleTreeHash(point.closedJoinsLeaves.map(unhex)),
        epochsRoot: unhex(point.epochsRoot),
      };
      expect(hex(roots.membershipsRoot)).toBe(point.membershipsRoot);
      expect(hex(roots.devicesRoot)).toBe(point.devicesRoot);
      expect(hex(roots.closedJoinsRoot)).toBe(point.closedJoinsRoot);
      if ('epochsLeaves' in point)
        expect(hex(merkleTreeHash(point.epochsLeaves.map(unhex)))).toBe(point.epochsRoot);
      const input = ok(
        stateDigestInput({
          genesis,
          position: point.position,
          head: unhex(point.head),
          rotationRequired: point.rotationRequired,
          capabilities: point.capabilities,
          ...roots,
        })
      );
      expect(hex(input)).toBe(point.stateDigestInputHex);
      const digest = sha256(
        new Uint8Array([...Buffer.from('lody-e2ee/state-digest/v1\0'), ...input])
      );
      expect(hex(digest)).toBe(point.stateDigest);
    }
  });

  it('rebuilds the vector leaves from table rows with the leaf encoders', () => {
    const t = decoded();
    const pos128 = vector.stateDigests.pos128;
    expect(leavesOf(t.memberships, membershipLeaf)).toEqual(pos128.membershipsLeaves);
    expect(leavesOf(t.devices, deviceLeaf)).toEqual(pos128.devicesLeaves);
    expect(leavesOf(t.closedJoins, closedJoinLeaf)).toEqual(pos128.closedJoinsLeaves);
    // Epochs 0..2 are unchanged between positions 14 and 128 (includes the tag 11 form).
    const pos14 = vector.stateDigests.pos14;
    expect(leavesOf(t.epochs.slice(0, 3), epochLeaf)).toEqual(pos14.epochsLeaves);
    expect(leavesOf(t.epochs.slice(0, 1), epochLeaf)).toEqual(
      vector.stateDigests.pos0.epochsLeaves
    );
    expect(hex(merkleTreeHash(t.epochs.map((e) => ok(epochLeaf(e)))))).toBe(pos128.epochsRoot);
    // At genesis the creator's (now still recorded) device leaf was the only active row.
    const creator = t.devices.find((d) => hex(d.deviceId) === vector.genesis.creatorDeviceId)!;
    expect(leavesOf([{ ...creator, active: true }], deviceLeaf)).toEqual(
      vector.stateDigests.pos0.devicesLeaves
    );
  });

  it('sorts unordered rows itself and rejects duplicate keys or epoch gaps', () => {
    const t = decoded();
    const shuffled = {
      ...t,
      memberships: [...t.memberships].reverse(),
      devices: [...t.devices].reverse(),
      closedJoins: [...t.closedJoins].reverse(),
      epochs: [...t.epochs].reverse(),
    };
    const digest = ok(authorizationStateDigest(shuffled));
    expect(hex(digest.stateDigest)).toBe(vector.snapshotV7.stateDigest);
    expect(hex(digest.stateDigestInput)).toBe(vector.stateDigests.pos128.stateDigestInputHex);
    expect(code(authorizationStateDigest({ ...t, devices: [...t.devices, t.devices[0]!] }))).toBe(
      'canonical'
    );
    expect(code(authorizationStateDigest({ ...t, epochs: t.epochs.slice(1) }))).toBe('canonical');
    const machine = t.devices.findIndex((d) => d.kind === 'machine');
    expect(
      code(authorizationStateDigest(withDevice(t, machine, (d) => ({ ...d, machine: undefined }))))
    ).toBe('canonical');
  });
});

describe('snapshot v7 (formats-v1 §7.1)', () => {
  it('decodes the vector, re-encodes it byte-identically and reproduces its digest', () => {
    const result = ok(decodeSnapshotV7(snapshotBytes, { expectedStateDigest: expectedDigest }));
    const t = result.tables;
    const counts = vector.snapshotV7.counts;
    expect({
      memberships: t.memberships.length,
      devices: t.devices.length,
      activeDevices: t.devices.filter((d) => d.active).length,
      machineBindings: t.devices.filter((d) => d.machine).length,
      closedJoins: t.closedJoins.length,
      epochs: t.epochs.length,
      abandonments: t.epochs.filter((e) => e.baseEpoch !== undefined).length,
    }).toEqual(counts);
    expect([t.position, hex(t.head)]).toEqual([vector.snapshotV7.position, vector.snapshotV7.head]);
    expect(hex(result.stateDigest)).toBe(vector.snapshotV7.stateDigest);
    expect(hex(ok(encodeSnapshotV7(t)))).toBe(vector.snapshotV7.snapshotHex);
    const reordered = { ...t, devices: [...t.devices].reverse() };
    expect(hex(ok(encodeSnapshotV7(reordered)))).toBe(vector.snapshotV7.snapshotHex);
  });

  it('accepts ascending deviceIds whose raw keys descend (positional columns are unsorted)', () => {
    const t = decoded();
    const descending = (keys: readonly Uint8Array[]) =>
      keys.some((k, i) => i > 0 && Buffer.compare(keys[i - 1]!, k) > 0);
    const active = t.devices.filter((d) => d.active);
    expect(descending(t.devices.map((d) => d.signingPublicKey))).toBe(true);
    expect(descending(active.map((d) => d.controlPublicKey!))).toBe(true);
    expect(descending(active.map((d) => d.encryptionPublicKey!))).toBe(true);
    expect(descending(active.map((d) => d.transportPublicKey!))).toBe(true);
  });

  it('checks capabilities before anything else', () => {
    // Unsupported capability wins over a broken device order.
    const broken = decodeRaw((f) => {
      f[6] = [1, 2, 3];
      f[8] = swapRows(f[8] as Uint8Array, 210, 0, 1);
    });
    expect(code(broken)).toBe('upgrade-required');
    expect(code(decodeSnapshotV7(snapshotBytes, { supportedCapabilities: new Set([1]) }))).toBe(
      'upgrade-required'
    );
    expect(code(decodeRaw((f) => (f[6] = [2, 1])))).toBe('canonical');
    expect(code(decodeRaw((f) => (f[0] = 6)))).toBe('unknown-version');
  });

  it('rejects broken ordering and alignment', () => {
    expect(code(decodeRaw((f) => (f[8] = swapRows(f[8] as Uint8Array, 210, 0, 1))))).toBe(
      'canonical'
    );
    expect(code(decodeRaw((f) => (f[7] = swapRows(f[7] as Uint8Array, 49, 0, 1))))).toBe(
      'canonical'
    );
    expect(code(decodeRaw((f) => (f[14] = swapRows(f[14] as Uint8Array, 48, 0, 1))))).toBe(
      'canonical'
    );
    // Missing machine binding for a historical machine device.
    const bindings = (f: CborValue[]) => f[9] as Uint8Array;
    const firstBindingLength = (b: Uint8Array) => 38 + ((b[36]! << 8) | b[37]!);
    expect(
      code(decodeRaw((f) => (f[9] = bindings(f).slice(firstBindingLength(bindings(f))))))
    ).toBe('canonical');
    // A binding pointing at a non-machine row.
    const t = decoded();
    const personal = t.devices.findIndex((d) => d.kind !== 'machine');
    expect(
      code(
        decodeRaw((f) => {
          const b = new Uint8Array(bindings(f));
          new DataView(b.buffer).setUint32(0, personal);
          f[9] = b;
        })
      )
    ).toBe('canonical');
    // Signing-key column one row short, active columns misaligned.
    expect(code(decodeRaw((f) => (f[10] = (f[10] as Uint8Array).slice(97))))).toBe('canonical');
    expect(code(decodeRaw((f) => (f[13] = (f[13] as Uint8Array).slice(32))))).toBe('canonical');
    expect(code(decodeRaw((f) => (f[16] = (f[16] as Uint8Array).slice(72))))).toBe('canonical');
  });

  it('enforces the structural invariants', () => {
    expect(code(decodeEdited((t) => ({ ...t, closedJoins: t.closedJoins.slice(1) })))).toBe(
      'canonical'
    );
    expect(
      code(
        decodeEdited((t) => ({
          ...t,
          memberships: t.memberships.map((m) => (m.role === 'admin' ? { ...m, role: 'owner' } : m)),
        }))
      )
    ).toBe('canonical');
    // Owner keeps only machine / retired devices.
    expect(
      code(
        decodeEdited((t) => {
          const owner = hex(t.memberships.find((m) => m.role === 'owner')!.membershipId);
          return {
            ...t,
            devices: t.devices.map((d) =>
              hex(d.membershipId) === owner && d.kind !== 'machine' && d.active
                ? {
                    ...d,
                    active: false,
                    controlPublicKey: undefined,
                    encryptionPublicKey: undefined,
                    transportPublicKey: undefined,
                  }
                : d
            ),
          };
        })
      )
    ).toBe('canonical');
    expect(
      code(
        decodeEdited((t) => {
          const owner = t.memberships.find((m) => m.role === 'owner')!;
          return {
            ...t,
            memberships: t.memberships.map((m) =>
              m.role === 'owner' ? m : { ...m, userId: owner.userId }
            ),
          };
        })
      )
    ).toBe('canonical');
    expect(
      code(
        decodeEdited((t) => ({
          ...t,
          epochs: t.epochs.map((e) =>
            e.epoch === 1 ? { ...e, commitment: t.epochs[0]!.commitment } : e
          ),
        }))
      )
    ).toBe('canonical');
    // Abandonment needs capability 2 and baseEpoch < epoch − 1.
    expect(code(decodeEdited((t) => ({ ...t, capabilities: [1] })))).toBe('canonical');
    expect(
      code(
        decodeEdited((t) => ({
          ...t,
          epochs: t.epochs.map((e) =>
            e.baseEpoch !== undefined ? { ...e, baseEpoch: e.epoch - 1 } : e
          ),
        }))
      )
    ).toBe('canonical');
  });

  it('rejects a later tag 11 back-link to an epoch an earlier link abandoned, as full replay does', () => {
    // The vector's tag 11 publishes epoch 2 from base 0, abandoning epoch 1.
    expect(decoded().epochs.find((e) => e.epoch === 2)?.baseEpoch).toBe(0);
    const withEpoch3 = (baseEpoch: number) => (t: AuthorizationTables) => ({
      // Appended as the next (current) epoch.
      ...t,
      epochs: [
        ...t.epochs,
        {
          epoch: t.epochs.length,
          commitment: new Uint8Array(32).fill(0xe3),
          packet: new Uint8Array(72).fill(3),
          baseEpoch,
        },
      ],
    });
    expect(code(decodeEdited(withEpoch3(0)))).toBe('ok');
    expect(code(decodeEdited(withEpoch3(1)))).toBe('canonical');
  });

  it('rejects two active devices with the same machineId', () => {
    const reactivate = (sameMachineId: boolean) =>
      decodeEdited((t) => {
        const live = t.devices.find((d) => d.kind === 'machine' && d.active)!;
        const retired = t.devices.findIndex((d) => d.kind === 'machine' && !d.active);
        return withDevice(t, retired, (d) => ({
          ...d,
          active: true,
          controlPublicKey: live.controlPublicKey,
          encryptionPublicKey: live.encryptionPublicKey,
          transportPublicKey: live.transportPublicKey,
          machine: {
            generationId: d.machine!.generationId,
            machineId: sameMachineId ? live.machine!.machineId : new Uint8Array([0x7a]),
          },
        }));
      });
    expect(code(reactivate(true))).toBe('canonical');
    // With a distinct machineId the structure passes and the borrowed keys fail their digests.
    expect(code(reactivate(false))).toBe('invalid-key');
  });

  it('caps active devices at 4,096 before any key work', () => {
    const owner = decoded().memberships.find((m) => m.role === 'owner')!;
    const synthetic = (active: number) => {
      const devices = new Uint8Array(active * 210);
      for (let i = 0; i < active; i++) {
        new DataView(devices.buffer).setUint32(i * 210, i);
        devices.set(owner.membershipId, i * 210 + 32);
        devices[i * 210 + 49] = 1;
      }
      return decodeSnapshotV7(
        ok(
          encodeRetainedCbor([
            7,
            genesis,
            1,
            0,
            genesis,
            false,
            [],
            new Uint8Array([...owner.membershipId, ...owner.userId, 1]),
            devices,
            new Uint8Array(0),
            new Uint8Array(active * 97),
            new Uint8Array(active * 2049),
            new Uint8Array(active * 1216),
            new Uint8Array(active * 32),
            new Uint8Array(0),
            new Uint8Array(32),
            new Uint8Array(0),
            new Uint8Array(0),
          ])
        )
      );
    };
    expect(code(synthetic(4097))).toBe('canonical');
    // At the cap the structure passes; the zero signing keys then fail strict P-384.
    expect(code(synthetic(4096))).toBe('invalid-key');
  });

  it('binds every key to its digests and deviceId', () => {
    const t = decoded();
    const retired = t.devices.findIndex((d) => !d.active);
    const active = t.devices.findIndex((d) => d.active);
    const otherRetired = t.devices.findIndex((d, i) => !d.active && i !== retired);
    // Valid P-384 points in the wrong rows: digest mismatch.
    expect(
      code(
        decodeEdited((x) =>
          withDevice(x, retired, (d, all) => ({
            ...d,
            signingPublicKey: all[otherRetired]!.signingPublicKey,
          }))
        )
      )
    ).toBe('invalid-key');
    // Off-curve signing key with a matching digest: strict preflight.
    const offCurve = new Uint8Array(97).fill(1);
    offCurve[0] = 4;
    expect(
      code(
        decodeEdited((x) =>
          withDevice(x, retired, (d) => ({
            ...d,
            signingPublicKey: offCurve,
            signingP384KeyDigest: sha256(offCurve),
          }))
        )
      )
    ).toBe('invalid-key');
    const flipped = (b: Uint8Array) => {
      const out = new Uint8Array(b);
      out[0]! ^= 1;
      return out;
    };
    expect(
      code(
        decodeEdited((x) =>
          withDevice(x, active, (d) => ({
            ...d,
            transportPublicKey: flipped(d.transportPublicKey!),
          }))
        )
      )
    ).toBe('invalid-key');
    // An active row whose deviceId does not hash from its keys (not referenced by a join).
    const joined = new Set(t.closedJoins.map((j) => hex(j.deviceId)));
    const unjoined = t.devices.findIndex((d) => d.active && !joined.has(hex(d.deviceId)));
    expect(
      code(
        decodeEdited((x) =>
          withDevice(x, unjoined, (d) => {
            const deviceId = new Uint8Array(d.deviceId);
            deviceId[31]! ^= 1;
            return { ...d, deviceId };
          })
        )
      )
    ).toBe('invalid-key');
  });

  it('enforces global component-key uniqueness', () => {
    const t = decoded();
    const retired = t.devices.findIndex((d) => !d.active);
    const other = t.devices.findIndex((d) => d.active);
    // Retired rows carry digests only, so uniqueness is the check that catches them.
    expect(
      code(
        decodeEdited((x) =>
          withDevice(x, retired, (d, all) => ({
            ...d,
            transportKeyDigest: all[other]!.transportKeyDigest,
          }))
        )
      )
    ).toBe('replay');
    expect(
      code(
        decodeEdited((x) =>
          withDevice(x, retired, (d) => ({ ...d, controlP384KeyDigest: d.signingP384KeyDigest }))
        )
      )
    ).toBe('replay');
    expect(
      code(
        decodeEdited((x) =>
          withDevice(x, retired, (d, all) => ({
            ...d,
            mlDsaKeyDigest: all[other]!.mlDsaKeyDigest,
          }))
        )
      )
    ).toBe('replay');
  });

  it('compares the recomputed digest with the expected checkpoint digest', () => {
    const wrong = new Uint8Array(expectedDigest);
    wrong[0]! ^= 1;
    expect(code(decodeSnapshotV7(snapshotBytes, { expectedStateDigest: wrong }))).toBe(
      'state-digest-mismatch'
    );
    expect(
      code(
        decodeEdited((t) => ({ ...t, rotationRequired: true }), {
          expectedStateDigest: expectedDigest,
        })
      )
    ).toBe('state-digest-mismatch');
  });
});

describe('snapshot chunking (formats-v1 §7.2)', () => {
  it('reproduces the vector manifest and verifies its single chunk', () => {
    const produced = ok(snapshotManifestV7(snapshotBytes, expectedDigest));
    expect(hex(produced.manifestBytes)).toBe(vector.snapshotV7.manifestHex);
    expect(produced.manifest.chunkDigests.map(hex)).toEqual(vector.snapshotV7.chunkDigests);
    const manifest = ok(
      decodeSnapshotManifestV7(produced.manifestBytes, vector.snapshotV7.totalBytes)
    );
    expect([manifest.totalBytes, manifest.chunkSize, manifest.totalChunks]).toEqual([
      vector.snapshotV7.totalBytes,
      vector.snapshotV7.chunkSize,
      vector.snapshotV7.totalChunks,
    ]);
    const assembled = ok(assembleSnapshotV7(manifest, produced.chunks));
    expect(
      hex(
        ok(decodeSnapshotV7(assembled, { expectedStateDigest: manifest.stateDigest })).stateDigest
      )
    ).toBe(vector.snapshotV7.stateDigest);
  });

  it('enforces the download budget on the manifest response and its totals', () => {
    const manifestBytes = unhex(vector.snapshotV7.manifestHex);
    expect(code(decodeSnapshotManifestV7(manifestBytes, vector.snapshotV7.totalBytes - 1))).toBe(
      'oversize'
    );
    // A many-chunk manifest exceeds the response cap for a small budget before decoding.
    const big = ok(
      snapshotManifestV7(new Uint8Array(3 * MAX_SNAPSHOT_CHUNK_BYTES), expectedDigest)
    );
    expect(big.manifestBytes.length).toBeGreaterThan(maxSnapshotManifestBytes(1000));
    expect(code(decodeSnapshotManifestV7(big.manifestBytes, 1000))).toBe('oversize');
    // Wrong chunk size or digest count.
    const fields = ok(decodeRetainedCbor(manifestBytes)) as CborValue[];
    const altered = (i: number, value: CborValue) =>
      decodeSnapshotManifestV7(
        ok(encodeRetainedCbor(fields.map((f, j) => (j === i ? value : f)))),
        vector.snapshotV7.totalBytes
      );
    expect(code(altered(3, 1024))).toBe('canonical');
    expect(code(altered(4, new Uint8Array(0)))).toBe('canonical');
    expect(code(altered(2, 0))).toBe('canonical');
  });

  it('verifies lengths and digests and reassembles multi-chunk snapshots in order', () => {
    const bytes = new Uint8Array(2 * MAX_SNAPSHOT_CHUNK_BYTES + 5);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i ^ (i >>> 21)) & 0xff; // chunks differ
    const produced = ok(snapshotManifestV7(bytes, expectedDigest));
    expect(produced.chunks.map((c) => c.length)).toEqual([
      MAX_SNAPSHOT_CHUNK_BYTES,
      MAX_SNAPSHOT_CHUNK_BYTES,
      5,
    ]);
    const manifest = ok(decodeSnapshotManifestV7(produced.manifestBytes, bytes.length));
    expect(manifest.totalChunks).toBe(3);
    expect(Buffer.compare(ok(assembleSnapshotV7(manifest, produced.chunks)), bytes)).toBe(0);
    const [c0, c1, c2] = produced.chunks;
    expect(code(verifySnapshotChunkV7(manifest, 2, c2!.subarray(1)))).toBe('canonical');
    expect(code(verifySnapshotChunkV7(manifest, 3, c2!))).toBe('canonical');
    const tampered = new Uint8Array(c1!);
    tampered[7]! ^= 1;
    expect(code(verifySnapshotChunkV7(manifest, 1, tampered))).toBe('checkpoint-mismatch');
    // Same-length chunks in the wrong slots fail their index-bound digest.
    expect(code(assembleSnapshotV7(manifest, [c1!, c0!, c2!]))).toBe('checkpoint-mismatch');
    expect(code(assembleSnapshotV7(manifest, [c0!, c1!]))).toBe('canonical');
  });
});

describe('retained state v7 (formats-v1 §8)', () => {
  const hashes = vector.recordHashes.slice(0, 129).map(unhex);
  const state = (): RetainedStateV7 => ({
    tables: decoded(),
    source: { kind: 'full-history' },
    hashesOffset: 0,
    hashes,
    epochPublications: [
      { epoch: 1, record: unhex(vector.records[10]!) },
      { epoch: 2, record: unhex(vector.records[11]!) },
    ],
  });
  const expected = {
    genesis,
    position: vector.snapshotV7.position,
    head: unhex(vector.snapshotV7.head),
    stateDigest: expectedDigest,
  };

  it('round-trips both verification sources', () => {
    const bytes = ok(encodeRetainedStateV7(state()));
    const restored = ok(decodeRetainedStateV7(bytes, expected));
    expect(hex(ok(encodeSnapshotV7(restored.tables)))).toBe(vector.snapshotV7.snapshotHex);
    expect(restored.hashes.map(hex)).toEqual(vector.recordHashes.slice(0, 129));
    expect(restored.epochPublications.map((p) => [p.epoch, hex(p.record)])).toEqual([
      [1, vector.records[10]],
      [2, vector.records[11]],
    ]);
    expect(hex(ok(encodeRetainedStateV7(restored)))).toBe(hex(bytes));

    const joined: RetainedStateV7 = {
      ...state(),
      source: {
        kind: 'checkpoint-join',
        anchorPosition: 14,
        anchorHead: unhex(vector.stateDigests.pos14.head),
        anchorStateDigest: unhex(vector.stateDigests.pos14.stateDigest),
      },
      hashesOffset: 14,
      hashes: hashes.slice(14),
      epochPublications: [],
    };
    const again = ok(decodeRetainedStateV7(ok(encodeRetainedStateV7(joined)), expected));
    expect(again.source).toEqual(joined.source);
    expect(again.hashesOffset).toBe(14);
  });

  it('restores its own export without re-running curve checks, keeping digest bindings', () => {
    const offCurve = new Uint8Array(97).fill(1);
    offCurve[0] = 4;
    const t = decoded();
    const retired = t.devices.findIndex((d) => !d.active);
    const tables = withDevice(t, retired, (d) => ({
      ...d,
      signingPublicKey: offCurve,
      signingP384KeyDigest: sha256(offCurve),
    }));
    expect(code(decodeSnapshotV7(ok(encodeSnapshotV7(tables))))).toBe('invalid-key');
    const bytes = ok(encodeRetainedStateV7({ ...state(), tables }));
    expect(code(decodeRetainedStateV7(bytes, { ...expected, stateDigest: undefined }))).toBe('ok');
    const mismatched = withDevice(t, retired, (d) => ({ ...d, signingPublicKey: offCurve }));
    expect(
      code(
        decodeRetainedStateV7(ok(encodeRetainedStateV7({ ...state(), tables: mismatched })), {
          ...expected,
          stateDigest: undefined,
        })
      )
    ).toBe('invalid-key');
  });

  it('restores tag 11 back-links and publication slots only as full replay established them', () => {
    const loose = { ...expected, stateDigest: undefined };
    const restore = (input: RetainedStateV7) =>
      code(decodeRetainedStateV7(ok(encodeRetainedStateV7(input)), loose));
    expect(restore(state())).toBe('ok');
    // A later link may not choose epoch 1, which the vector's tag 11 abandoned.
    const t = decoded();
    const link = (baseEpoch: number) => ({
      ...t,
      epochs: [
        ...t.epochs,
        {
          epoch: t.epochs.length,
          commitment: new Uint8Array(32).fill(0xe3),
          packet: new Uint8Array(72).fill(3),
          baseEpoch,
        },
      ],
    });
    expect(restore({ ...state(), tables: link(0) })).toBe('ok');
    expect(restore({ ...state(), tables: link(1) })).toBe('canonical');
    // Each slot holds its own epoch's publication: another verified record is not its original.
    const fields = ok(decodeRetainedCbor(ok(encodeRetainedStateV7(state())))) as CborValue[];
    const slot = (epoch: number, record: Uint8Array) => {
      const out = new Uint8Array(6 + record.length);
      new DataView(out.buffer).setUint32(0, epoch);
      new DataView(out.buffer).setUint16(4, record.length);
      out.set(record, 6);
      return out;
    };
    const r10 = unhex(vector.records[10]!),
      r11 = unhex(vector.records[11]!),
      r12 = unhex(vector.records[12]!);
    for (const [epoch, record] of [
      [1, r11],
      [2, r10],
      [1, r12],
    ] as const) {
      const copy = [...fields];
      copy[6] = slot(epoch, record);
      expect(code(decodeRetainedStateV7(ok(encodeRetainedCbor(copy)), loose))).toBe('canonical');
      expect(
        code(encodeRetainedStateV7({ ...state(), epochPublications: [{ epoch, record }] }))
      ).toBe('canonical');
    }
  });

  it('rejects mismatched expectations and malformed local fields', () => {
    const bytes = ok(encodeRetainedStateV7(state()));
    const otherGenesis = new Uint8Array(32).fill(9);
    expect(code(decodeRetainedStateV7(bytes, { ...expected, genesis: otherGenesis }))).toBe(
      'wrong-anchor'
    );
    expect(code(decodeRetainedStateV7(bytes, { ...expected, head: hashes[3]! }))).toBe(
      'checkpoint-mismatch'
    );
    expect(code(decodeRetainedStateV7(bytes, { ...expected, stateDigest: genesis }))).toBe(
      'state-digest-mismatch'
    );
    expect(
      code(decodeRetainedStateV7(bytes, { ...expected, supportedCapabilities: new Set([1]) }))
    ).toBe('upgrade-required');

    const fields = ok(decodeRetainedCbor(bytes)) as CborValue[];
    const altered = (edit: (f: CborValue[]) => void) => {
      const copy = [...fields];
      edit(copy);
      return code(decodeRetainedStateV7(ok(encodeRetainedCbor(copy)), expected));
    };
    expect(altered((f) => (f[0] = 6))).toBe('unknown-version');
    // hashesOffset + K − 1 must equal position.
    expect(altered((f) => (f[5] = (f[5] as Uint8Array).slice(32)))).toBe('checkpoint-mismatch');
    // Last hash must be head.
    expect(altered((f) => (f[5] = (f[5] as Uint8Array).slice(0, -32)))).toBe('checkpoint-mismatch');
    // joinAnchor shape follows verificationSource.
    expect(altered((f) => (f[2] = 1))).toBe('canonical');
    expect(altered((f) => (f[3] = [0, genesis, genesis]))).toBe('canonical');
    expect(altered((f) => (f[2] = 2))).toBe('canonical');

    const publication = (epoch: number, record: Uint8Array) => {
      const out = new Uint8Array(6 + record.length);
      new DataView(out.buffer).setUint32(0, epoch);
      new DataView(out.buffer).setUint16(4, record.length);
      out.set(record, 6);
      return out;
    };
    const r10 = unhex(vector.records[10]!);
    const r11 = unhex(vector.records[11]!);
    expect(
      altered((f) => (f[6] = new Uint8Array([...publication(2, r11), ...publication(1, r10)])))
    ).toBe('canonical');
    expect(altered((f) => (f[6] = publication(500, r10)))).toBe('canonical');
    // A publication whose record hash is not among the retained hashes.
    expect(altered((f) => (f[6] = publication(1, unhex(vector.records[129]!))))).toBe(
      'checkpoint-mismatch'
    );
    expect(altered((f) => (f[6] = publication(1, r10).slice(0, -1)))).toBe('canonical');

    // The encoder refuses what decode would refuse.
    expect(code(encodeRetainedStateV7({ ...state(), hashes: hashes.slice(1) }))).toBe(
      'checkpoint-mismatch'
    );
  });
});
