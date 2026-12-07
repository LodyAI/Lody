import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LoroDoc } from 'loro-crdt';
import { Mirror } from 'loro-mirror';
import {
  buildSessionTurnInputConfig,
  canonicalIntentJson,
  decodeE2eeIntentRecord,
  E2EE_INTENT_KIND,
  encodeE2eeIntentRecord,
  isMemberSignableInput,
  scheduleDeclarationMessageId,
  sessionDocSchema,
  turnExecutionContent,
  turnExecutionDigest,
} from '../src';

const config = buildSessionTurnInputConfig({
  inputBlocks: [{ type: 'text', text: 'Synthetic signed input' }],
  cliType: 'builtin',
  agentType: 'codex',
});

describe('encrypted execution intent', () => {
  it('pins the canonical content and digest every signer and verifier share', () => {
    expect(turnExecutionContent({ inputConfig: config })).toBe(
      '{"input":{"agentType":"codex","cliType":"builtin","inputBlocks":[{"text":"Synthetic signed input","type":"text"}],"prompt":"Synthetic signed input"},"v":1}'
    );
    expect(turnExecutionDigest({ inputConfig: config })).toBe(
      'f07f303a79e603e7ad3a24f68fcf46c5e192c8c1848a2370374741431518d4e3'
    );
    expect(
      turnExecutionDigest({
        inputConfig: config,
        derivedFrom: { sessionId: 'origin-session', userTurnId: 'origin-turn' },
      })
    ).toBe('1a64182ae66f7b8b65f153c58ba0f68b4cce6a7cbebeeeed96a53faec37bc7e5');
  });

  it('covers what runs, but not the resume a promotion supplies or key order', () => {
    const digest = turnExecutionDigest({ inputConfig: config });
    expect(turnExecutionDigest({ inputConfig: { ...config, resume: 'promoted' } })).toBe(digest);
    expect(
      turnExecutionDigest({ inputConfig: JSON.parse(canonicalIntentJson(config)) as unknown })
    ).toBe(digest);
    for (const changed of [
      { ...config, prompt: 'Other input', inputBlocks: [{ type: 'text', text: 'Other input' }] },
      { ...config, modelId: 'other-model' },
      { ...config, modeId: 'bypassPermissions' },
      { ...config, agentType: 'claude' },
      {
        ...config,
        replyTo: {
          target: { kind: 'coordinator_bubble' as const, turnId: 't-1', bubbleId: 'b-1' },
          threadRootId: 't-1:b-1',
          author: 'coordinator' as const,
          previewText: 'Need your decision',
        },
      },
    ])
      expect(turnExecutionDigest({ inputConfig: changed })).not.toBe(digest);
    expect(
      turnExecutionDigest({
        inputConfig: config,
        scheduleRun: { scheduleId: 's', turnId: 't', title: 'x' },
      })
    ).not.toBe(digest);
    expect(turnExecutionDigest({ inputConfig: undefined })).toBeUndefined();
    expect(turnExecutionDigest({ inputConfig: 'text' })).toBeUndefined();
    // An input that leaves its agent to the Session still signs exactly what it carries.
    const partial = turnExecutionDigest({ inputConfig: { prompt: 'partial', resume: 'any' } });
    expect(partial).toBe(turnExecutionDigest({ inputConfig: { prompt: 'partial' } }));
    expect(partial).not.toBe(turnExecutionDigest({ inputConfig: { prompt: 'other' } }));
  });

  it('enforces §14.1 canonical JSON key order and IEEE-754 number serialization', () => {
    expect(
      canonicalIntentJson({
        '10': 'ten',
        '2': 'two',
        '01': 'leading-zero',
        '4294967295': 'not-array-index',
        '4294967294': 'max-array-index',
        b: 1,
        a: -0,
        big: 1000000000000000128,
        omitted: undefined,
      })
    ).toBe(
      '{"2":"two","10":"ten","4294967294":"max-array-index","01":"leading-zero","4294967295":"not-array-index","a":0,"b":1,"big":1000000000000000100}'
    );
  });

  it('encodes a strict 170-byte v2 record (227 base64url chars) and survives a real document write', () => {
    const record = encodeE2eeIntentRecord({
      kind: E2EE_INTENT_KIND.memberInput,
      signerDeviceId: new Uint8Array(32).fill(7),
      ledgerPosition: 42,
      ledgerHead: new Uint8Array(32).fill(5),
      signature: new Uint8Array(96).fill(9),
    });
    expect(record).toHaveLength(227);
    expect(record.slice(0, 8)).toBe('AgEHBwcH');
    expect(decodeE2eeIntentRecord(record)).toEqual({
      kind: 1,
      signerDeviceId: new Uint8Array(32).fill(7),
      ledgerPosition: 42,
      ledgerHead: new Uint8Array(32).fill(5),
      signature: new Uint8Array(96).fill(9),
    });
    const v1Version = Buffer.from(record, 'base64url');
    v1Version[0] = 1;
    const overMaxPos = Buffer.from(record, 'base64url');
    overMaxPos.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 34);
    const kind4 = Buffer.from(record, 'base64url');
    kind4[1] = 4;
    for (const bad of [
      record.slice(1),
      `C${record.slice(1)}`,
      v1Version.toString('base64url'),
      `${record.slice(0, 226)}B`,
      overMaxPos.toString('base64url'),
      kind4.toString('base64url'),
      'hex',
      null,
    ])
      expect(decodeE2eeIntentRecord(bad)).toBeUndefined();
    expect(() =>
      encodeE2eeIntentRecord({
        kind: 1,
        signerDeviceId: new Uint8Array(31),
        ledgerPosition: 0,
        ledgerHead: new Uint8Array(32),
        signature: new Uint8Array(96),
      })
    ).toThrow('e2ee_intent_record_invalid');
    expect(() =>
      encodeE2eeIntentRecord({
        kind: 4 as never,
        signerDeviceId: new Uint8Array(32),
        ledgerPosition: 0,
        ledgerHead: new Uint8Array(32),
        signature: new Uint8Array(96),
      })
    ).toThrow('e2ee_intent_record_invalid');
    expect(() =>
      encodeE2eeIntentRecord({
        kind: 1,
        signerDeviceId: new Uint8Array(32),
        ledgerPosition: -1,
        ledgerHead: new Uint8Array(32),
        signature: new Uint8Array(96),
      })
    ).toThrow('e2ee_intent_record_invalid');
    expect(() =>
      encodeE2eeIntentRecord({
        kind: 1,
        signerDeviceId: new Uint8Array(32),
        ledgerPosition: 0,
        ledgerHead: new Uint8Array(32),
        signature: new Uint8Array(64),
      })
    ).toThrow('e2ee_intent_record_invalid');

    const doc = new LoroDoc();
    const mirror = new Mirror({ doc, schema: sessionDocSchema, ignoreUnknownProperties: true });
    try {
      mirror.setState((draft) => {
        draft.mq = [
          {
            task: 'Synthetic signed input',
            userId: 'display-account',
            userTurnId: 'queued-turn',
            timestamp: new Date(0).toISOString(),
            acpSessionConfig: config,
            e2eeIntent: record,
          } as never,
        ];
      });
      doc.commit();
      const copy = new LoroDoc();
      copy.import(doc.export({ mode: 'snapshot' }));
      const stored = (copy.toJSON() as { mq: { e2eeIntent: unknown }[] }).mq[0]!.e2eeIntent;
      expect(decodeE2eeIntentRecord(stored)).toEqual(decodeE2eeIntentRecord(record));
    } finally {
      mirror.dispose();
    }
  });

  it('lets a member sign every composer input, including attachment- or reference-only ones', () => {
    const composer = (inputBlocks: unknown[]) =>
      buildSessionTurnInputConfig({
        inputBlocks: inputBlocks as never,
        cliType: 'builtin',
        agentType: 'codex',
      });
    const image = {
      type: 'image',
      imageId: 'synthetic-image',
      mimeType: 'image/png',
      sizeBytes: 9,
    };
    const file = {
      type: 'file',
      transport: 'local',
      fileId: '/synthetic/notes.txt',
      fileName: 'notes.txt',
      mimeType: 'text/plain',
      sizeBytes: 7,
      sha256: 'a'.repeat(64),
      textPreview: false,
      uploadedAt: 1,
      machineId: 'synthetic-machine',
    };
    const reference = {
      type: 'comment_reference',
      source: 'lody',
      path: 'src/synthetic.ts',
      lineNumber: 3,
      side: 'additions',
      commentBody: 'Synthetic comment',
      authorName: 'Synthetic',
    };
    for (const blocks of [[{ type: 'text', text: 'hi' }], [image], [file], [reference]])
      expect(isMemberSignableInput(composer(blocks)), JSON.stringify(blocks)).toBe(true);
    // An input that names no agent is machine-authored; one with nothing to run is no input.
    expect(isMemberSignableInput({ prompt: 'synthetic' })).toBe(false);
    expect(isMemberSignableInput(composer([]))).toBe(false);
  });

  it('names schedule declarations by definition or manual run', () => {
    expect(scheduleDeclarationMessageId()).toBe('definition');
    expect(scheduleDeclarationMessageId('ab'.repeat(32))).toBe(`manual:${'ab'.repeat(32)}`);
  });

  it('commits agentConfigId into the execution digest when provided', () => {
    const legacyPayload = {
      inputBlocks: [{ type: 'text', text: 'Synthetic signed input' }] as const,
      cliType: 'builtin' as const,
      agentType: 'claude',
    };
    const withoutAgentConfig = buildSessionTurnInputConfig(legacyPayload);
    expect('agentConfigId' in withoutAgentConfig).toBe(false);
    expect(turnExecutionDigest({ inputConfig: withoutAgentConfig })).toBe(
      turnExecutionDigest({
        inputConfig: {
          prompt: 'Synthetic signed input',
          inputBlocks: [{ type: 'text', text: 'Synthetic signed input' }],
          cliType: 'builtin',
          agentType: 'claude',
        },
      })
    );

    const configWithAgent = buildSessionTurnInputConfig({
      ...legacyPayload,
      agentConfigId: 'cfg-claude-1' as never,
    });
    const configOtherAgent = buildSessionTurnInputConfig({
      ...legacyPayload,
      agentConfigId: 'cfg-claude-2' as never,
    });
    expect(turnExecutionDigest({ inputConfig: configWithAgent })).not.toBe(
      turnExecutionDigest({ inputConfig: withoutAgentConfig })
    );
    expect(turnExecutionDigest({ inputConfig: configWithAgent })).not.toBe(
      turnExecutionDigest({ inputConfig: configOtherAgent })
    );
    expect(turnExecutionContent({ inputConfig: configWithAgent })).toContain(
      '"agentConfigId":"cfg-claude-1"'
    );
  });

  it('cross-verifies the independent Python execution-intent-v2 test vector', () => {
    const vector = JSON.parse(
      readFileSync(
        new URL('../../e2ee-core/test/execution-intent-v2-vector.json', import.meta.url),
        'utf8'
      )
    ) as {
      canonicalJsonCases: ReadonlyArray<{
        name: string;
        input: unknown;
        canonicalJson: string;
        sha256: string;
      }>;
      validCases: ReadonlyArray<{
        name: string;
        kind: 1 | 2 | 3;
        signerDeviceId: string;
        normalizedContent: unknown;
        canonicalJson: string;
        contentDigest: string;
        ledgerPosition: number;
        ledgerHead: string;
        signature: string;
        recordHex: string;
        recordBase64url: string;
      }>;
      invalidCases: ReadonlyArray<{
        name: string;
        recordHex?: string;
        recordBase64url?: string;
      }>;
    };

    for (const c of vector.canonicalJsonCases) {
      const canonical = canonicalIntentJson(c.input);
      expect(canonical, c.name).toBe(c.canonicalJson);
      expect(createHash('sha256').update(canonical, 'utf8').digest('hex'), c.name).toBe(c.sha256);
    }

    for (const c of vector.validCases) {
      const canonical = canonicalIntentJson(c.normalizedContent);
      expect(canonical, c.name).toBe(c.canonicalJson);
      expect(createHash('sha256').update(canonical, 'utf8').digest('hex'), c.name).toBe(
        c.contentDigest
      );
      const encoded = encodeE2eeIntentRecord({
        kind: c.kind,
        signerDeviceId: new Uint8Array(Buffer.from(c.signerDeviceId, 'hex')),
        ledgerPosition: c.ledgerPosition,
        ledgerHead: new Uint8Array(Buffer.from(c.ledgerHead, 'hex')),
        signature: new Uint8Array(Buffer.from(c.signature, 'hex')),
      });
      expect(encoded, c.name).toBe(c.recordBase64url);
      expect(Buffer.from(encoded, 'base64url').toString('hex'), c.name).toBe(c.recordHex);
      expect(decodeE2eeIntentRecord(c.recordBase64url), c.name).toEqual({
        kind: c.kind,
        signerDeviceId: new Uint8Array(Buffer.from(c.signerDeviceId, 'hex')),
        ledgerPosition: c.ledgerPosition,
        ledgerHead: new Uint8Array(Buffer.from(c.ledgerHead, 'hex')),
        signature: new Uint8Array(Buffer.from(c.signature, 'hex')),
      });
    }

    const formatInvalidNames = new Set([
      'wrong-record-version-1',
      'out-of-bounds-kind-0',
      'out-of-bounds-kind-4',
      'out-of-bounds-ledger-position-2-pow-53',
      'non-canonical-base64url-trailing-bits',
      'padded-base64url-228-chars',
      'truncated-record-169b',
    ]);
    for (const c of vector.invalidCases) {
      if (!formatInvalidNames.has(c.name)) continue;
      const b64 = c.recordBase64url ?? Buffer.from(c.recordHex!, 'hex').toString('base64url');
      expect(decodeE2eeIntentRecord(b64), c.name).toBeUndefined();
    }
  });
});
