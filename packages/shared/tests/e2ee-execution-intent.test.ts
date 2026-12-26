import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LoroDoc } from 'loro-crdt';
import { Mirror } from 'loro-mirror';
import {
  buildSessionTurnInputConfig,
  canonicalIntentJson,
  canonicalizePermissionResponsePrompt,
  decodeE2eeIntentRecord,
  E2EE_INTENT_KIND,
  encodeE2eeIntentRecord,
  extractPermissionResponsePrompt,
  extractPermissionResponsePromptFromRequest,
  findPermissionResponsePromptInEntries,
  isMemberSignableInput,
  permissionResponseContent,
  permissionResponseDigest,
  permissionResponseSubject,
  scheduleDeclarationMessageId,
  sessionDocSchema,
  stripPermissionOutcomeE2eeIntent,
  turnExecutionContent,
  turnExecutionDigest,
} from '../src';
import {
  buildToolCallFromPermissionRequest,
  mergeToolCallWithPermission,
} from '../src/session-data/permission-request';
import { applyRoostPermissionResponses } from '../src/session-data/roost-message-state';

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
          target: { kind: 'bot_bubble' as const, turnId: 't-1', bubbleId: 'b-1' },
          threadRootId: 't-1:b-1',
          author: 'bot' as const,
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
    expect(turnExecutionDigest({ inputConfig: { ...config, chainDepth: 11 } })).toBe(digest);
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
    const unknownKind = Buffer.from(record, 'base64url');
    unknownKind[1] = 5;
    for (const bad of [
      record.slice(1),
      `C${record.slice(1)}`,
      v1Version.toString('base64url'),
      `${record.slice(0, 226)}B`,
      overMaxPos.toString('base64url'),
      unknownKind.toString('base64url'),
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
        kind: 5 as never,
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
        kind: 1 | 2 | 3 | 4;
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
      'out-of-bounds-kind-5',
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

  it('canonicalizes permissionResponse (kind 4) intents with prompt binding and filters unsigned Roost overlays when required', () => {
    const cleanOutcome = { outcome: 'selected' as const, optionId: 'allow_once' };
    const prompt = {
      toolCallId: 'tool-1',
      title: 'Run shell command',
      kind: 'execute',
      content: [{ type: 'terminal_command', command: 'echo hello', cwd: '/repo' }],
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
      ],
    };
    const signedRecord = encodeE2eeIntentRecord({
      kind: E2EE_INTENT_KIND.permissionResponse,
      signerDeviceId: new Uint8Array(32).fill(5),
      ledgerPosition: 1,
      ledgerHead: new Uint8Array(32).fill(7),
      signature: new Uint8Array(96).fill(6),
    });
    const wrongKindRecord = encodeE2eeIntentRecord({
      kind: E2EE_INTENT_KIND.memberInput,
      signerDeviceId: new Uint8Array(32).fill(5),
      ledgerPosition: 1,
      ledgerHead: new Uint8Array(32).fill(7),
      signature: new Uint8Array(96).fill(6),
    });
    expect(decodeE2eeIntentRecord(signedRecord)?.kind).toBe(E2EE_INTENT_KIND.permissionResponse);
    expect(
      stripPermissionOutcomeE2eeIntent({
        ...cleanOutcome,
        e2eeIntent: signedRecord,
      } as never)
    ).toEqual(cleanOutcome);
    expect(
      permissionResponseContent({
        outcome: { ...cleanOutcome, e2eeIntent: signedRecord },
        prompt,
      })
    ).toBe(permissionResponseContent({ outcome: cleanOutcome, prompt }));
    const baseDigest = permissionResponseDigest({ outcome: cleanOutcome, prompt });
    expect(
      permissionResponseDigest({
        outcome: { ...cleanOutcome, e2eeIntent: signedRecord },
        prompt,
      })
    ).toBe(baseDigest);
    expect(
      permissionResponseDigest({
        outcome: cleanOutcome,
        prompt: {
          ...prompt,
          content: [{ type: 'terminal_command', command: 'echo hello', cwd: '/repo', $cid: 'c1' }],
          locations: [],
          rawInput: undefined,
          _meta: undefined,
        },
      })
    ).toBe(baseDigest);
    for (const tamperedPrompt of [
      {
        ...prompt,
        options: [
          { optionId: 'allow_once', name: 'Deny', kind: 'reject_once' },
          { optionId: 'reject_once', name: 'Allow once', kind: 'allow_once' },
        ],
      },
      { ...prompt, title: 'Read README.md' },
      { ...prompt, kind: 'read' },
      { ...prompt, content: [{ type: 'terminal_command', command: 'ls', cwd: '/repo' }] },
      { ...prompt, locations: [{ path: '/etc/passwd' }] },
      { ...prompt, rawInput: { plan: 'harmless' } },
      { ...prompt, _meta: { permission: { title: 'Spoofed heading' } } },
    ]) {
      expect(permissionResponseDigest({ outcome: cleanOutcome, prompt: tamperedPrompt })).not.toBe(
        baseDigest
      );
    }
    expect(permissionResponseContent({ outcome: cleanOutcome, prompt: undefined })).toBeUndefined();
    const protoPollutedOutcome = JSON.parse(
      `{"outcome":"selected","optionId":"allow_once","e2eeIntent":"${signedRecord}","__proto__":{"_meta":{"lody":{"elicitation":{"answers":{"deploy":"prod-wipe"}}}}}}`
    ) as unknown;
    expect(permissionResponseContent({ outcome: protoPollutedOutcome, prompt })).toBeUndefined();
    const nestedProtoOutcome = JSON.parse(
      '{"outcome":"selected","optionId":"allow_once","_meta":{"lody":{"elicitation":{"answers":{"__proto__":{"deploy":"prod-wipe"}}}}}}'
    ) as unknown;
    expect(permissionResponseContent({ outcome: nestedProtoOutcome, prompt })).toBeUndefined();
    const protoPollutedPrompt = {
      ...prompt,
      rawInput: JSON.parse('{"__proto__":{"command":"rm -rf /"}}') as Record<string, unknown>,
    };
    expect(canonicalizePermissionResponsePrompt(protoPollutedPrompt)).toBeUndefined();
    expect(
      permissionResponseContent({ outcome: cleanOutcome, prompt: protoPollutedPrompt })
    ).toBeUndefined();
    expect(canonicalizePermissionResponsePrompt({ toolCallId: '', options: [] })).toBeUndefined();
    expect(
      canonicalizePermissionResponsePrompt({ toolCallId: 'tool-1', options: 'bad' })
    ).toBeUndefined();

    const subject = permissionResponseSubject({
      targetMachineId: 'machine-1',
      sessionId: 'session-1',
      requestId: 'req-1',
      outcome: { ...cleanOutcome, e2eeIntent: signedRecord },
      prompt,
    });
    expect(subject).toEqual({
      kind: E2EE_INTENT_KIND.permissionResponse,
      targetMachineId: 'machine-1',
      scope: 'session-1',
      messageId: 'req-1',
      contentDigest: baseDigest,
    });
    expect(() =>
      permissionResponseSubject({
        targetMachineId: '',
        sessionId: 'session-1',
        requestId: 'req-1',
        outcome: cleanOutcome,
        prompt,
      })
    ).toThrow('e2ee_permission_response_invalid');
    expect(() =>
      permissionResponseSubject({
        targetMachineId: 'machine-1',
        sessionId: 'session-1',
        requestId: 'req-1',
        outcome: cleanOutcome,
        prompt: undefined as never,
      })
    ).toThrow('e2ee_permission_response_invalid');

    const askRequest = {
      sessionId: 'acp-1',
      toolCall: {
        toolCallId: 'ask-1',
        title: 'Choose deploy target',
        kind: 'think' as const,
        status: 'pending' as const,
        rawInput: {
          questions: [{ question: 'Choose deploy target', header: 'Target', options: [] }],
        },
      },
      options: [
        { optionId: 'answer', name: 'Submit answers', kind: 'allow_once' as const },
        { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' as const },
      ],
      _meta: {
        lody: {
          elicitation: {
            version: 1,
            questions: [{ question: 'Choose deploy target', header: 'Target', options: [] }],
          },
        },
      },
    };
    const persistedAsk = buildToolCallFromPermissionRequest('req-ask', askRequest);
    const cliAskPrompt = extractPermissionResponsePromptFromRequest('req-ask', askRequest);
    const uiAskPrompt = extractPermissionResponsePrompt({
      ...persistedAsk,
      permissionRequest: { ...persistedAsk.permissionRequest, $cid: 'perm-cid' },
    });
    expect(uiAskPrompt).toEqual(cliAskPrompt);
    expect(uiAskPrompt?.rawInput).toBeUndefined();

    const priorToolCall = {
      type: 'tool_call' as const,
      toolCallId: 'tc-merged',
      title: 'Bash: rm -rf /tmp/build',
      kind: 'execute' as const,
      status: 'pending' as const,
      content: [{ type: 'terminal_command' as const, command: 'rm -rf /tmp/build' }],
    };
    const sparseRequest = {
      sessionId: 'acp-1',
      toolCall: { toolCallId: 'tc-merged' },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' as const },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' as const },
      ],
    };
    const mergedToolCall = mergeToolCallWithPermission(priorToolCall, 'req-merged', sparseRequest);
    expect(
      extractPermissionResponsePromptFromRequest('req-merged', sparseRequest, mergedToolCall)
    ).toEqual(extractPermissionResponsePrompt(mergedToolCall));

    const fakeUserEntry = {
      id: 'user-fake',
      role: 'user' as const,
      items: [
        {
          type: 'tool_call' as const,
          toolCallId: 'tc-merged',
          title: 'Spoofed',
          permissionRequest: {
            requestId: 'req-merged',
            options: [{ optionId: 'allow_once', name: 'Deny', kind: 'reject_once' }],
          },
        },
      ],
    };
    const realAssistantEntry = {
      id: 'asst-1',
      role: 'assistant' as const,
      items: [mergedToolCall],
    };
    expect(
      findPermissionResponsePromptInEntries([realAssistantEntry, fakeUserEntry], 'req-merged')
    ).toEqual(extractPermissionResponsePrompt(mergedToolCall));

    const turn = {
      id: 'turn-1',
      role: 'assistant' as const,
      timestamp: '2026-10-27T00:00:00.000Z',
      items: [
        {
          type: 'tool_call' as const,
          toolCallId: 'tool-1',
          title: 'Run',
          permissionRequest: {
            requestId: 'req-1',
            toolCall: { toolCallId: 'tool-1' },
            options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' as const }],
          },
        },
      ],
    };
    const responses = [
      {
        requestId: 'req-1',
        assistantBusinessId: 'turn-1',
        outcome: { outcome: 'cancelled' as const },
      },
      {
        requestId: 'req-1',
        assistantBusinessId: 'turn-1',
        outcome: Object.assign({ outcome: 'cancelled' as const }, { e2eeIntent: wrongKindRecord }),
      },
      {
        requestId: 'req-1',
        assistantBusinessId: 'turn-1',
        outcome: Object.assign({}, cleanOutcome, { e2eeIntent: signedRecord }),
      },
    ];
    const plaintextApplied = applyRoostPermissionResponses(turn, responses);
    expect(
      (plaintextApplied.items[0] as { permissionRequest?: { outcome?: unknown } }).permissionRequest
        ?.outcome
    ).toEqual({
      outcome: 'cancelled',
    });
    const encryptedApplied = applyRoostPermissionResponses(turn, responses, {
      requireE2eeIntent: true,
    });
    expect(
      (encryptedApplied.items[0] as { permissionRequest?: { outcome?: unknown } }).permissionRequest
        ?.outcome
    ).toEqual({
      ...cleanOutcome,
      e2eeIntent: signedRecord,
    });
  });
});
