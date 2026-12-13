import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import module from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TS_BASELINE_COMMIT = '3878436b569d637749037c9a0eaf06d582f6c6ea';
const ROOST_TS_DIR =
  process.env.ROOST_TS_SRC_DIR ??
  '/Users/leon/.cargo/git/checkouts/roost-81897191ecef8d71/e607667/ts/src';

module.registerHooks({
  resolve(specifier, ctx, next) {
    if (
      specifier.endsWith('.js') &&
      ctx.parentURL &&
      ctx.parentURL.startsWith(pathToFileURL(ROOST_TS_DIR).href)
    ) {
      return next(specifier.slice(0, -3) + '.ts', ctx);
    }
    return next(specifier, ctx);
  },
});

const { encodeBatch, decodeBatch, encodeFrame, decodeFrame } = await import(
  pathToFileURL(resolve(ROOST_TS_DIR, 'codec.ts')).href
);
const { encodeJson, encodeUtf8 } = await import(
  pathToFileURL(resolve(ROOST_TS_DIR, 'json.ts')).href
);

// Standard BLAKE3 (single-chunk & multi-chunk) matching @noble/hashes & blake3 crate.
const BLAKE3_IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const MSG_PERM = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;

function rotr32(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function g(state, a, b, c, d, mx, my) {
  state[a] = (state[a] + state[b] + mx) >>> 0;
  state[d] = rotr32(state[d] ^ state[a], 16);
  state[c] = (state[c] + state[d]) >>> 0;
  state[b] = rotr32(state[b] ^ state[c], 12);
  state[a] = (state[a] + state[b] + my) >>> 0;
  state[d] = rotr32(state[d] ^ state[a], 8);
  state[c] = (state[c] + state[d]) >>> 0;
  state[b] = rotr32(state[b] ^ state[c], 7);
}

function compress(cv, blockBytes, blockLen, counter, flags) {
  const m = new Uint32Array(16);
  const blockView = new DataView(
    blockBytes.buffer,
    blockBytes.byteOffset,
    blockBytes.byteLength
  );
  for (let i = 0; i < 16; i++) {
    m[i] = i * 4 + 4 <= blockBytes.length ? blockView.getUint32(i * 4, true) : 0;
  }
  const s = new Uint32Array([
    cv[0],
    cv[1],
    cv[2],
    cv[3],
    cv[4],
    cv[5],
    cv[6],
    cv[7],
    BLAKE3_IV[0],
    BLAKE3_IV[1],
    BLAKE3_IV[2],
    BLAKE3_IV[3],
    Number(counter & 0xffffffffn),
    Number((counter >> 32n) & 0xffffffffn),
    blockLen,
    flags,
  ]);
  const msg = new Uint32Array(m);
  for (let r = 0; r < 7; r++) {
    g(s, 0, 4, 8, 12, msg[0], msg[1]);
    g(s, 1, 5, 9, 13, msg[2], msg[3]);
    g(s, 2, 6, 10, 14, msg[4], msg[5]);
    g(s, 3, 7, 11, 15, msg[6], msg[7]);
    g(s, 0, 5, 10, 15, msg[8], msg[9]);
    g(s, 1, 6, 11, 12, msg[10], msg[11]);
    g(s, 2, 7, 8, 13, msg[12], msg[13]);
    g(s, 3, 4, 9, 14, msg[14], msg[15]);
    if (r < 6) {
      const next = new Uint32Array(16);
      for (let i = 0; i < 16; i++) next[i] = msg[MSG_PERM[i]];
      msg.set(next);
    }
  }
  for (let i = 0; i < 8; i++) {
    s[i] ^= s[i + 8];
    s[i + 8] ^= cv[i];
  }
  return s;
}

function blake3Digest(input) {
  const stack = [];
  const totalLen = input.length;
  let chunkCounter = 0n;
  let pos = 0;

  const parentOutput = (left, right, flags) => {
    const block = new Uint8Array(64);
    const dv = new DataView(block.buffer);
    for (let i = 0; i < 8; i++) dv.setUint32(i * 4, left[i], true);
    for (let i = 0; i < 8; i++) dv.setUint32((i + 8) * 4, right[i], true);
    return { cv: BLAKE3_IV, block, blockLen: 64, counter: 0n, flags: PARENT | flags };
  };

  let rootOut = null;
  do {
    const chunkEnd = Math.min(pos + 1024, totalLen);
    let cv = new Uint32Array(BLAKE3_IV);
    let cPos = pos;
    let blockIdx = 0;
    let outNode = null;
    do {
      const bEnd = Math.min(cPos + 64, chunkEnd);
      const bLen = bEnd - cPos;
      const padded = new Uint8Array(64);
      padded.set(input.subarray(cPos, bEnd));
      let flags = 0;
      if (blockIdx === 0) flags |= CHUNK_START;
      if (bEnd === chunkEnd) flags |= CHUNK_END;
      if (bEnd === chunkEnd && chunkEnd === totalLen && stack.length === 0) {
        outNode = { cv, block: padded, blockLen: bLen, counter: chunkCounter, flags: flags | ROOT };
        break;
      }
      const res = compress(cv, padded, bLen, chunkCounter, flags);
      cv = res.subarray(0, 8);
      cPos = bEnd;
      blockIdx++;
    } while (cPos < chunkEnd);

    if (outNode) {
      rootOut = outNode;
      break;
    }

    let totalChunks = chunkCounter + 1n;
    while ((totalChunks & 1n) === 0n) {
      const left = stack.pop();
      if (totalChunks === BigInt(Math.ceil(totalLen / 1024)) && chunkEnd === totalLen && stack.length === 0) {
        rootOut = parentOutput(left, cv, ROOT);
        break;
      }
      const res = compress(BLAKE3_IV, parentOutput(left, cv, 0).block, 64, 0n, PARENT);
      cv = res.subarray(0, 8);
      totalChunks >>= 1n;
    }
    if (rootOut) break;
    stack.push(cv);
    if (chunkEnd === totalLen) {
      let cur = stack.pop();
      while (stack.length > 1) {
        const left = stack.pop();
        const res = compress(BLAKE3_IV, parentOutput(left, cur, 0).block, 64, 0n, PARENT);
        cur = res.subarray(0, 8);
      }
      const left = stack.pop();
      rootOut = parentOutput(left, cur, ROOT);
      break;
    }
    chunkCounter += 1n;
    pos = chunkEnd;
  } while (pos < totalLen);

  const words = compress(
    rootOut.cv,
    rootOut.block,
    rootOut.blockLen,
    rootOut.counter,
    rootOut.flags
  );
  const out = new Uint8Array(32);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) dv.setUint32(i * 4, words[i], true);
  return out;
}

// Verify official BLAKE3 test vectors before emitting fixtures.
assert.equal(
  Buffer.from(blake3Digest(new Uint8Array(0))).toString('hex'),
  'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262'
);
assert.equal(
  Buffer.from(blake3Digest(encodeUtf8('abc'))).toString('hex'),
  '6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85'
);

function varint(value) {
  let n = BigInt(value);
  const out = [];
  do {
    const low = Number(n & 127n);
    n >>= 7n;
    out.push(low | (n === 0n ? 0 : 128));
  } while (n !== 0n);
  return Uint8Array.from(out);
}

function toJsonValue(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
  if (typeof v === 'number') {
    if (Number.isInteger(v)) {
      return v >= 0 ? { kind: 'u64', value: BigInt(v) } : { kind: 'i64', value: BigInt(v) };
    }
    return { kind: 'f64', value: v };
  }
  if (Array.isArray(v)) return v.map(toJsonValue);
  const map = new Map();
  for (const [k, val] of Object.entries(v)) {
    if (val !== undefined) map.set(k, toJsonValue(val));
  }
  return map;
}

function fromJsonValue(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(fromJsonValue);
  if (v instanceof Map) {
    const out = {};
    for (const [k, val] of v.entries()) out[k] = fromJsonValue(val);
    return out;
  }
  if (typeof v === 'object' && 'kind' in v && 'value' in v) {
    return typeof v.value === 'bigint' ? Number(v.value) : v.value;
  }
  return v;
}

function nodeHash(stream, turnId, ownerPubkey, parents, contentJs) {
  const domain = encodeUtf8('loro-roost/node/v1\0');
  const streamBytes = encodeUtf8(stream);
  const jsonBytes = encodeJson(toJsonValue(contentJs));
  const chunks = [
    domain,
    varint(streamBytes.length),
    streamBytes,
    turnId,
    ownerPubkey,
    varint(parents.length),
  ];
  for (const p of parents) {
    chunks.push(p.id, p.hash);
  }
  chunks.push(varint(jsonBytes.length), jsonBytes);
  const preimage = Buffer.concat(chunks);
  return blake3Digest(preimage);
}

function makeTurnId(seqByte) {
  // Deterministic valid UUIDv7 bytes: 48-bit timestamp + ver=7 + rand_a + var=2 + rand_b.
  const b = new Uint8Array(16);
  b[0] = 0x01;
  b[1] = 0x9b;
  b[2] = 0x00;
  b[3] = 0x00;
  b[4] = 0x00;
  b[5] = seqByte;
  b[6] = 0x70;
  b[7] = 0x00;
  b[8] = 0x80;
  b[15] = seqByte;
  return b;
}

function generateFixture() {
  // Verify TS baseline commit exists locally in git history.
  const routingSource = execFileSync(
    'git',
    ['show', `${TS_BASELINE_COMMIT}:packages/shared/src/loro-streams-routing.ts`],
    { encoding: 'utf8' }
  );
  assert.ok(routingSource.includes('LORO_SESSION_HISTORY_STREAM_SEGMENT = \'sh\''));

  const workspaceId = 'ws-ts-fixture';
  const sessionId = 'sess-ts-fixture';
  const streamId = `${workspaceId}:sh:${sessionId}`;

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  const ownerPubkey = new Uint8Array(spkiDer.subarray(spkiDer.length - 32));
  const ownerHex = Buffer.from(ownerPubkey).toString('hex');

  const sealTurn = (turnId, parents, contentJs, initialSeq = 0n) => {
    const hash = nodeHash(streamId, turnId, ownerPubkey, parents, contentJs);
    const sig = new Uint8Array(sign(null, hash, privateKey));
    return {
      hash,
      sealUpdate: {
        turnId,
        seq: initialSeq,
        owner: ownerPubkey,
        operation: { kind: 'seal', hash },
        signature: sig,
      },
    };
  };

  // 1. User primary u-ts-1 (sealed at creation).
  const u1Id = makeTurnId(1);
  const u1Entry = {
    id: 'u-ts-1',
    role: 'user',
    userId: 'user-ts-alice',
    status: 'pending',
    read: false,
    timestamp: '2026-12-13T00:00:00.000Z',
    items: [{ type: 'text', text: 'hello from TS 🚀' }],
  };
  const u1Env = {
    lodyHistory: { version: '1', kind: 'message', businessId: 'u-ts-1', segmentId: 'primary' },
    content: u1Entry,
    attachments: [],
  };
  const u1Seal = sealTurn(u1Id, [], u1Env, 1n);
  const u1Batch = encodeBatch([
    {
      turnId: u1Id,
      seq: 0n,
      owner: ownerPubkey,
      operation: { kind: 'create', parents: [], content: toJsonValue(u1Env) },
    },
    u1Seal.sealUpdate,
  ]);

  // 2. Assistant primary a-ts-1 (unsealed initially, parent = u-ts-1).
  const a1Id = makeTurnId(2);
  const a1Parents = [{ id: u1Id, hash: u1Seal.hash }];
  const a1Entry = {
    id: 'a-ts-1',
    role: 'assistant',
    userTurnId: 'u-ts-1',
    timestamp: '2026-12-13T00:00:01.000Z',
    finished: false,
    items: [
      { type: 'text', text: 'a😀c' },
      {
        type: 'tool_call',
        toolCallId: 'tc-ts-1',
        title: 'Run shell',
        status: 'pending',
        permissionRequest: { requestId: 'perm-ts-1', toolCallId: 'tc-ts-1' },
      },
    ],
  };
  const a1Env = {
    lodyHistory: { version: '1', kind: 'message', businessId: 'a-ts-1', segmentId: 'primary' },
    content: a1Entry,
    attachments: [],
  };
  const a1Batch = encodeBatch([
    {
      turnId: a1Id,
      seq: 0n,
      owner: ownerPubkey,
      operation: { kind: 'create', parents: a1Parents, content: toJsonValue(a1Env) },
    },
  ]);

  // 3. Sealed permission_response segment response:<ownerHex>.
  const permId = makeTurnId(3);
  const permEnv = {
    lodyHistory: {
      version: '1',
      kind: 'permission_response',
      businessId: 'perm-ts-1',
      segmentId: `response:${ownerHex}`,
    },
    content: {
      assistantBusinessId: 'a-ts-1',
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    },
    attachments: [],
  };
  const permSeal = sealTurn(permId, [], permEnv, 1n);
  const permBatch = encodeBatch([
    {
      turnId: permId,
      seq: 0n,
      owner: ownerPubkey,
      operation: { kind: 'create', parents: [], content: toJsonValue(permEnv) },
    },
    permSeal.sealUpdate,
  ]);

  // 4. TS lody-message-state v1 overlay on a-ts-1 (scalar spliceText + spliceArray + set).
  const stateId = makeTurnId(4);
  const a1TurnHex = Buffer.from(a1Id).toString('hex');
  const stateEnv = {
    lodyHistory: {
      version: '1',
      kind: 'message',
      businessId: 'a-ts-1',
      segmentId: `state:${a1TurnHex}:${ownerHex}`,
    },
    content: {
      format: 'lody-message-state',
      version: 1,
      primaryTurnId: a1TurnHex,
      patches: [
        {
          kind: 'spliceText',
          path: [{ key: 'items' }, { index: 0 }, { key: 'text' }],
          index: 1,
          delete: 1,
          text: '🚀b',
        },
        {
          kind: 'spliceArray',
          path: [{ key: 'items' }],
          index: 2,
          delete: 0,
          valuesJson: JSON.stringify([{ type: 'thought', text: 'ts-checked' }]),
        },
        { kind: 'set', path: [{ key: 'finished' }], contentJson: 'true' },
      ],
    },
    attachments: [],
  };
  const stateSeal = sealTurn(stateId, [], stateEnv, 1n);
  const stateBatch = encodeBatch([
    {
      turnId: stateId,
      seq: 0n,
      owner: ownerPubkey,
      operation: { kind: 'create', parents: [], content: toJsonValue(stateEnv) },
    },
    stateSeal.sealUpdate,
  ]);

  // 5. User primary u-ts-2 (unsealed).
  const u2Id = makeTurnId(5);
  const u2Entry = {
    id: 'u-ts-2',
    role: 'user',
    status: 'pending',
    timestamp: '2026-12-13T00:00:02.000Z',
    items: [{ type: 'text', text: 'follow up' }],
  };
  const u2Env = {
    lodyHistory: { version: '1', kind: 'message', businessId: 'u-ts-2', segmentId: 'primary' },
    content: u2Entry,
    attachments: [],
  };
  const u2Batch = encodeBatch([
    {
      turnId: u2Id,
      seq: 0n,
      owner: ownerPubkey,
      operation: { kind: 'create', parents: [], content: toJsonValue(u2Env) },
    },
  ]);

  // 6. Supersession hiding u-ts-1 + replacement primary:edit-ts-1 for u-ts-1 (sealed).
  const supId = makeTurnId(6);
  const supParents = [{ id: u1Id, hash: u1Seal.hash }];
  const supEnv = {
    lodyHistory: {
      version: '1',
      kind: 'supersession',
      businessId: 'op-edit-ts-1',
      segmentId: 'supersession',
    },
    content: { version: '1', supersedes: [Buffer.from(u1Id).toString('hex')] },
    attachments: [],
  };
  const supSeal = sealTurn(supId, supParents, supEnv, 1n);

  const repId = makeTurnId(7);
  const repEntry = {
    id: 'u-ts-1',
    role: 'user',
    userId: 'user-ts-alice',
    status: 'handled',
    read: true,
    timestamp: '2026-12-13T00:00:03.000Z',
    items: [{ type: 'text', text: 'edited by TS ✨' }],
  };
  const repEnv = {
    lodyHistory: {
      version: '1',
      kind: 'message',
      businessId: 'u-ts-1',
      segmentId: 'primary:edit-ts-1',
    },
    content: repEntry,
    attachments: [],
  };
  const repSeal = sealTurn(repId, [], repEnv, 1n);
  const supAndRepBatch = encodeBatch([
    {
      turnId: supId,
      seq: 0n,
      owner: ownerPubkey,
      operation: { kind: 'create', parents: supParents, content: toJsonValue(supEnv) },
    },
    supSeal.sealUpdate,
    {
      turnId: repId,
      seq: 0n,
      owner: ownerPubkey,
      operation: { kind: 'create', parents: [], content: toJsonValue(repEnv) },
    },
    repSeal.sealUpdate,
  ]);

  // Expected visible transcript ordered by ascending TurnId (u1 superseded -> [a1, u2, rep1]).
  const expectedA1 = {
    id: 'a-ts-1',
    role: 'assistant',
    userTurnId: 'u-ts-1',
    timestamp: '2026-12-13T00:00:01.000Z',
    finished: true,
    items: [
      { type: 'text', text: 'a🚀bc' },
      {
        type: 'tool_call',
        toolCallId: 'tc-ts-1',
        title: 'Run shell',
        status: 'pending',
        permissionRequest: {
          requestId: 'perm-ts-1',
          toolCallId: 'tc-ts-1',
          outcome: { outcome: 'selected', optionId: 'allow_once' },
        },
      },
      { type: 'thought', text: 'ts-checked' },
    ],
  };

  const out = {
    source: {
      tsBaselineCommit: TS_BASELINE_COMMIT,
      roostTsCodecDir: 'loro-roost@e607667/ts/src',
      generatedWith: `node-${process.version}`,
    },
    workspaceId,
    sessionId,
    streamId,
    tsOwnerHex: ownerHex,
    turnIds: {
      user1: Buffer.from(u1Id).toString('hex'),
      assistant1: a1TurnHex,
      permission1: Buffer.from(permId).toString('hex'),
      state1: Buffer.from(stateId).toString('hex'),
      user2: Buffer.from(u2Id).toString('hex'),
      supersession1: Buffer.from(supId).toString('hex'),
      replacement1: Buffer.from(repId).toString('hex'),
    },
    batches_b64: [
      Buffer.from(u1Batch).toString('base64'),
      Buffer.from(a1Batch).toString('base64'),
      Buffer.from(permBatch).toString('base64'),
      Buffer.from(stateBatch).toString('base64'),
      Buffer.from(u2Batch).toString('base64'),
      Buffer.from(supAndRepBatch).toString('base64'),
    ],
    expectedVisible: [expectedA1, u2Entry, repEntry],
  };

  // Sanity decode every generated batch through @loro-dev/roost codec.ts.
  for (const b64 of out.batches_b64) {
    const frames = decodeBatch(Uint8Array.from(Buffer.from(b64, 'base64')));
    assert.ok(frames.length >= 1);
    for (const f of frames) {
      const roundtrip = encodeFrame(f);
      const again = decodeFrame(roundtrip);
      assert.equal(Buffer.from(again.turnId).toString('hex'), Buffer.from(f.turnId).toString('hex'));
    }
  }

  const outPath = resolve(dirname(fileURLToPath(import.meta.url)), 'ts_3878436b5_roost_interop.json');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`);
  console.log(`Generated ${outPath} (${out.batches_b64.length} TS batches)`);
}

function decodeRustBatches(b64Args) {
  const decoded = [];
  for (const b64 of b64Args) {
    const updates = decodeBatch(Uint8Array.from(Buffer.from(b64, 'base64')));
    for (const u of updates) {
      decoded.push({
        turnId: Buffer.from(u.turnId).toString('hex'),
        seq: Number(u.seq),
        owner: Buffer.from(u.owner).toString('hex'),
        kind: u.operation.kind,
        content: u.operation.kind === 'create' ? fromJsonValue(u.operation.content) : undefined,
        op:
          u.operation.kind === 'edit'
            ? {
                kind: u.operation.op.kind,
                path: u.operation.op.path.map((s) =>
                  'key' in s ? { key: s.key } : { index: Number(s.index) }
                ),
              }
            : undefined,
      });
    }
  }
  console.log(JSON.stringify(decoded, null, 2));
}

const args = process.argv.slice(2);
if (args[0] === '--generate') {
  generateFixture();
} else if (args[0] === '--decode') {
  const input =
    args[1] === '--stdin'
      ? JSON.parse(readFileSync(0, 'utf8'))
      : args.slice(1);
  decodeRustBatches(input);
} else {
  console.error('Usage: --generate | --decode <b64...>');
  process.exit(1);
}
