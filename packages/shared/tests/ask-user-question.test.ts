import { describe, expect, it } from 'vitest';
import type { CreateElicitationRequest } from '@agentclientprotocol/sdk';
import { Loro } from 'loro-crdt';
import { createSessionMirror } from '../src/session-mirror';
import type { SessionId } from '../src/ids';

import {
  buildAskUserQuestionElicitationResponse,
  createAskUserQuestionPermissionOutcome,
  extractAskUserQuestionAnswersFromOutcome,
  getAskUserQuestionDisplayTitle,
  getAskUserQuestionAnswerKey,
  parseAskUserQuestionElicitationRequest,
  parseAskUserQuestionPermissionMeta,
  stripAskUserQuestionAutoResolveMeta,
} from '../src/acp/ask-user-question';
import { markAssistantTurnFinished } from '../src/session-data/assistant-finalize';
import type { SessionEntry } from '../src/session-data/domain';

describe('AskUserQuestion permission metadata', () => {
  const meta = {
    claudeCode: {
      requestType: 'askUserQuestion',
      askUserQuestion: {
        version: 1,
        allowCustomAnswer: true,
        questions: [
          {
            question: 'Which database should we use?',
            header: 'Database',
            options: [
              { label: 'Postgres', description: 'Use PostgreSQL' },
              { label: 'SQLite', description: 'Use SQLite', preview: 'sqlite.db' },
            ],
            multiSelect: false,
          },
        ],
      },
    },
  };

  it('uses stable answer keys without overwriting duplicate question text', () => {
    const questions = [
      {
        question: 'Which option?',
        header: 'Database',
        options: [],
        multiSelect: false,
      },
      {
        question: 'Which option?',
        header: 'Runtime',
        options: [],
        multiSelect: false,
      },
      {
        question: 'Which option?',
        header: 'Runtime',
        options: [],
        multiSelect: false,
      },
    ];

    expect(getAskUserQuestionAnswerKey(questions, 0)).toBe('Database');
    expect(getAskUserQuestionAnswerKey(questions, 1)).toBe('1');
    expect(getAskUserQuestionAnswerKey(questions, 2)).toBe('2');
  });

  it('accepts legacy Claude answers for a Core question request', () => {
    const coreMeta = parseAskUserQuestionPermissionMeta({
      lody: {
        elicitation: {
          version: 1,
          questions: [
            {
              id: 'question_0',
              question: 'Which database should we use?',
              header: 'Database',
              options: [{ label: 'Postgres' }],
              multiSelect: false,
            },
          ],
        },
      },
    })!;

    expect(
      extractAskUserQuestionAnswersFromOutcome(coreMeta, {
        _meta: {
          claudeCode: {
            askUserQuestion: {
              answers: { 'Which database should we use?': 'Postgres' },
            },
          },
        },
      })
    ).toEqual({ question_0: 'Postgres' });
  });

  it('accepts legacy Codex answers for a Core question request', () => {
    const coreMeta = parseAskUserQuestionPermissionMeta({
      lody: {
        elicitation: {
          version: 1,
          questions: [
            {
              id: 'next_step',
              question: 'What next?',
              header: 'Next step',
              options: [{ label: 'Ship' }],
              multiSelect: false,
            },
          ],
        },
      },
    })!;

    expect(
      extractAskUserQuestionAnswersFromOutcome(coreMeta, {
        _meta: {
          codex: {
            requestUserInput: {
              answers: { next_step: { answers: ['Ship'] } },
            },
          },
        },
      })
    ).toEqual({ next_step: 'Ship' });
  });
});

describe('AskUserQuestion form elicitation bridge (Claude >= 0.44.0)', () => {
  // Mirrors `askUserQuestionsToCreateRequest` from acp-extension-claude 0.44.0:
  // a single-question form carries the prompt on `message`, encodes the option
  // description as `${label} — ${description}` in the enum title, and appends a
  // free-text `customAnswer` field.
  const singleRequest = {
    mode: 'form',
    sessionId: 's1',
    toolCallId: 'tc1',
    message: 'Which database should we use?',
    requestedSchema: {
      type: 'object',
      properties: {
        question_0: {
          type: 'string',
          title: 'Database',
          description: 'Legacy field description',
          oneOf: [
            { const: 'Postgres', title: 'Postgres — Use PostgreSQL' },
            { const: 'SQLite', title: 'SQLite' },
          ],
        },
        customAnswer: {
          type: 'string',
          title: 'Other',
          description: 'Type your own answer instead of choosing an option above (optional).',
        },
      },
    },
  } as unknown as CreateElicitationRequest;

  it('carries a custom (non-option) answer through the same field', () => {
    const elicitation = parseAskUserQuestionElicitationRequest(singleRequest)!;
    const outcome = createAskUserQuestionPermissionOutcome('answer', {
      'Which database should we use?': 'CockroachDB',
    });
    expect(buildAskUserQuestionElicitationResponse(elicitation, { outcome })).toEqual({
      action: 'accept',
      content: { question_0: 'CockroachDB' },
    });
  });

  // Multi-question forms put the prompt in each field `description` and use an
  // array `items.anyOf` for multi-select questions.
  const multiRequest = {
    mode: 'form',
    sessionId: 's1',
    toolCallId: 'tc2',
    message: 'Please answer the following questions.',
    requestedSchema: {
      type: 'object',
      properties: {
        question_0: {
          type: 'string',
          title: 'Database',
          description: 'Which database?',
          oneOf: [
            { const: 'Postgres', title: 'Postgres' },
            { const: 'SQLite', title: 'SQLite' },
          ],
        },
        question_1: {
          type: 'array',
          title: 'Constraints',
          description: 'Which constraints matter?',
          items: {
            anyOf: [
              { const: 'Docker', title: 'Docker' },
              { const: 'Offline', title: 'Offline' },
            ],
          },
        },
        customAnswer: { type: 'string', title: 'Other', description: 'optional' },
      },
    },
  } as unknown as CreateElicitationRequest;

  it('maps multi-question answers (including arrays) to their fields', () => {
    const elicitation = parseAskUserQuestionElicitationRequest(multiRequest)!;
    const outcome = createAskUserQuestionPermissionOutcome('answer', {
      'Which database?': 'Postgres',
      'Which constraints matter?': ['Docker', 'Offline'],
    });
    expect(buildAskUserQuestionElicitationResponse(elicitation, { outcome })).toEqual({
      action: 'accept',
      content: { question_0: 'Postgres', question_1: ['Docker', 'Offline'] },
    });
  });

  it('maps cancellation and the cancel option to a cancel action', () => {
    const elicitation = parseAskUserQuestionElicitationRequest(singleRequest)!;
    expect(
      buildAskUserQuestionElicitationResponse(elicitation, { outcome: { outcome: 'cancelled' } })
    ).toEqual({ action: 'cancel' });
    const cancelOutcome = createAskUserQuestionPermissionOutcome('cancel', {});
    expect(
      buildAskUserQuestionElicitationResponse(elicitation, { outcome: cancelOutcome })
    ).toEqual({ action: 'cancel' });
  });

  it('declines non-AskUserQuestion elicitations', () => {
    expect(
      parseAskUserQuestionElicitationRequest({
        mode: 'url',
        sessionId: 's1',
        url: 'https://example.com',
        message: 'Open this',
        elicitationId: 'e1',
      } as unknown as CreateElicitationRequest)
    ).toBeNull();
    // A form with only free-text fields (no enum-backed questions) is not an
    // AskUserQuestion form.
    expect(
      parseAskUserQuestionElicitationRequest({
        mode: 'form',
        sessionId: 's1',
        message: 'What is your name?',
        requestedSchema: {
          type: 'object',
          properties: { name: { type: 'string', title: 'Name' } },
        },
      } as unknown as CreateElicitationRequest)
    ).toBeNull();
  });
});

describe('AskUserQuestion form elicitation bridge (Lody extension)', () => {
  const request = {
    mode: 'form',
    sessionId: 's1',
    toolCallId: 'request-user-input-1',
    message: 'Input requested',
    requestedSchema: {
      type: 'object',
      properties: {
        next_step: {
          type: 'string',
          title: 'Next step',
          description: 'How should I proceed?',
          oneOf: [
            {
              const: 'Revise plan',
              title: 'Revise plan',
              description: 'Review edge cases first',
            },
            { const: 'Start implementation', title: 'Start implementation' },
          ],
          _meta: { lody: { elicitation: { version: 1, secret: false } } },
        },
        next_step__other: {
          type: 'string',
          title: 'Other',
          description: 'Type your own answer instead of choosing an option above.',
          _meta: {
            lody: {
              elicitation: { version: 1, customAnswerFor: 'next_step', secret: false },
            },
          },
        },
        api_key: {
          type: 'string',
          title: 'API key',
          description: 'Which API key should I use?',
          _meta: { lody: { elicitation: { version: 1, secret: true } } },
        },
      },
      required: ['api_key'],
    },
    _meta: { lody: { elicitation: { version: 1, autoResolveAfterSeconds: 60 } } },
  } as unknown as CreateElicitationRequest;

  it.each(['choice', 'free text'])(
    'preserves a single Core %s question through history and its answer',
    (kind) => {
      const main = request.requestedSchema.properties.next_step;
      const singleRequest = {
        ...request,
        requestedSchema: {
          type: 'object',
          properties: {
            next_step:
              kind === 'choice'
                ? main
                : {
                    type: 'string',
                    title: 'Next step',
                    description: 'How should I proceed?',
                  },
          },
        },
      } as unknown as CreateElicitationRequest;
      const parsed = parseAskUserQuestionElicitationRequest(singleRequest)!;
      expect(parsed.meta.questions[0]).toMatchObject({
        id: 'next_step',
        header: 'Next step',
        question: 'How should I proceed?',
        options:
          kind === 'choice'
            ? [
                { label: 'Revise plan', description: 'Review edge cases first' },
                { label: 'Start implementation' },
              ]
            : [],
      });
      const doc = new Loro();
      const open = (document: Loro) =>
        createSessionMirror({
          doc: document,
          initialState: { session: { id: 'single-question' as SessionId }, history: [] },
        });
      const mirror = open(doc);
      mirror.historyWriter.append({
        id: 'turn',
        role: 'assistant',
        timestamp: '2026-10-13T00:00:00Z',
        items: [
          {
            type: 'tool_call',
            toolCallId: 'ask',
            status: 'pending',
            permissionRequest: {
              requestId: 'request',
              options: [],
              _meta: { lody: { elicitation: { version: 1, questions: parsed.meta.questions } } },
            },
          },
        ],
      });
      const answers = { next_step: kind === 'choice' ? 'Revise plan' : 'Keep the patch small' };
      const outcome = createAskUserQuestionPermissionOutcome('answer', answers, parsed.meta);
      expect(mirror.historyWriter.respondPermission('request', outcome)).toBe(true);
      const reopened = new Loro();
      reopened.import(doc.export({ mode: 'snapshot' }));
      const replay = open(reopened);
      const item = replay.historyWriter.read('turn')?.items?.[0];
      if (item?.type !== 'tool_call') throw new Error('Missing persisted question');
      const restored = parseAskUserQuestionPermissionMeta(item.permissionRequest?._meta)!;
      expect(restored.questions).toEqual(parsed.meta.questions);
      expect(getAskUserQuestionDisplayTitle(item.permissionRequest?._meta)).toBe(
        'How should I proceed?'
      );
      expect(
        extractAskUserQuestionAnswersFromOutcome(restored, item.permissionRequest?.outcome)
      ).toEqual(answers);
      expect(
        buildAskUserQuestionElicitationResponse(parsed, {
          outcome: item.permissionRequest!.outcome!,
        })
      ).toEqual({ action: 'accept', content: answers });
      replay.dispose();
      mirror.dispose();
    }
  );

  it('parses options, free text, secrets, Other fields, and automatic resolution', () => {
    expect(parseAskUserQuestionElicitationRequest(request)).toEqual({
      meta: {
        source: 'lody',
        version: 1,
        allowCustomAnswer: true,
        questions: [
          {
            id: 'next_step',
            question: 'How should I proceed?',
            header: 'Next step',
            options: [
              { label: 'Revise plan', description: 'Review edge cases first' },
              { label: 'Start implementation' },
            ],
            multiSelect: false,
            allowCustomAnswer: true,
          },
          {
            id: 'api_key',
            question: 'Which API key should I use?',
            header: 'API key',
            options: [],
            multiSelect: false,
            allowCustomAnswer: true,
            isSecret: true,
          },
        ],
      },
      fieldKeys: ['next_step', 'api_key'],
      customFieldKeys: ['next_step__other', undefined],
      autoResolutionMs: 60_000,
    });
  });

  it('writes custom choices to the linked Other field', () => {
    const elicitation = parseAskUserQuestionElicitationRequest(request)!;
    const outcome = createAskUserQuestionPermissionOutcome(
      'answer',
      { next_step: 'Use a smaller patch', api_key: 'secret-value' },
      elicitation.meta
    );
    expect(buildAskUserQuestionElicitationResponse(elicitation, { outcome })).toEqual({
      action: 'accept',
      content: {
        next_step__other: 'Use a smaller patch',
        api_key: 'secret-value',
      },
    });
  });
});

describe('Core answer notes', () => {
  const question = {
    type: 'string',
    title: 'Approach',
    enum: ['Small change', 'None of the above'],
  };
  const note = (target: unknown, extra = {}) => ({
    type: 'string',
    title: 'Context',
    description: 'Explain constraints',
    _meta: { lody: { elicitation: { version: 1, noteFor: target, ...extra } } },
  });
  const request = (properties: Record<string, unknown>) =>
    ({
      mode: 'form',
      sessionId: 's1',
      message: 'Choose an approach',
      requestedSchema: { type: 'object', properties, required: ['approach'] },
    }) as unknown as CreateElicitationRequest;
  const parse = () =>
    parseAskUserQuestionElicitationRequest(
      request({
        approach: question,
        approach_note: note('approach', { secret: true }),
      })
    )!;

  it.each(['Small change', 'None of the above'])(
    'retains %s and its independent secret note',
    (choice) => {
      const parsed = parse();
      expect(parsed.meta.questions).toEqual([
        {
          id: 'approach',
          question: 'Choose an approach',
          header: 'Approach',
          options: [{ label: 'Small change' }, { label: 'None of the above' }],
          multiSelect: false,
          allowCustomAnswer: false,
          note: {
            fieldId: 'approach_note',
            title: 'Context',
            description: 'Explain constraints',
            isSecret: true,
          },
        },
      ]);
      const answers = { approach: choice, approach_note: 'Keep the API' };
      const outcome = createAskUserQuestionPermissionOutcome('answer', answers, parsed.meta);
      expect(extractAskUserQuestionAnswersFromOutcome(parsed.meta, outcome)).toEqual(answers);
      expect(buildAskUserQuestionElicitationResponse(parsed, { outcome })).toEqual({
        action: 'accept',
        content: answers,
      });
    }
  );

  it.each([undefined, '', '   ', ['not a string']])(
    'omits empty or non-string notes: %j',
    (value) => {
      const parsed = parse();
      const outcome = createAskUserQuestionPermissionOutcome(
        'answer',
        {
          approach: 'Small change',
          ...(value === undefined ? {} : { approach_note: value }),
        },
        parsed.meta
      );
      expect(buildAskUserQuestionElicitationResponse(parsed, { outcome })).toEqual({
        action: 'accept',
        content: { approach: 'Small change' },
      });
    }
  );

  it('does not infer suffix associations across multiple questions', () => {
    const parsed = parseAskUserQuestionElicitationRequest(
      request({
        approach: question,
        approach_note: question,
        context: note('approach'),
        approach_note_note: note('approach_note'),
      })
    )!;
    const answers = {
      approach: 'Small change',
      approach_note: 'None of the above',
      context: 'First',
      approach_note_note: 'Second',
    };
    expect(
      buildAskUserQuestionElicitationResponse(parsed, {
        outcome: createAskUserQuestionPermissionOutcome('answer', answers, parsed.meta),
      })
    ).toEqual({ action: 'accept', content: answers });
  });

  it('keeps multi-select arrays and free-text questions separate from string notes', () => {
    const parsed = parseAskUserQuestionElicitationRequest(
      request({
        approach: { type: 'array', items: { enum: ['A', 'B'] } },
        n: note('approach'),
        free: { type: 'string' },
      })
    )!;
    expect(parsed.meta.questions[0]?.allowCustomAnswer).toBe(false);
    expect(parsed.meta.questions[1]?.allowCustomAnswer).toBe(true);
    expect(
      buildAskUserQuestionElicitationResponse(parsed, {
        outcome: createAskUserQuestionPermissionOutcome(
          'answer',
          { approach: ['A', 'B'], n: 'Both', free: 'Text' },
          parsed.meta
        ),
      })
    ).toEqual({ action: 'accept', content: { approach: ['A', 'B'], n: 'Both', free: 'Text' } });
  });

  it('rejects unsupported note versions and required notes', () => {
    expect(
      parseAskUserQuestionElicitationRequest(
        request({ approach: question, n: note('approach', { version: 2 }) })
      )
    ).toBeNull();
    const invalid = request({ approach: note('main'), main: question });
    expect(parseAskUserQuestionElicitationRequest(invalid)).toBeNull();
  });

  it.each([
    { approach: question, n: note('missing') },
    { approach: question, n: note('n') },
    { approach: question, n: note('approach'), n2: note('n') },
    { approach: question, n: note('approach'), n2: note('approach') },
    { approach: question, n: note('approach', { customAnswerFor: 'approach' }) },
    { approach: question, n: note('') },
    { approach: question, n: note(1) },
    { approach: question, n: { ...note('approach'), type: 'array' } },
    {
      approach: question,
      n: note('other'),
      other: {
        type: 'string',
        _meta: { lody: { elicitation: { version: 1, customAnswerFor: 'approach' } } },
      },
    },
    { approach: question, '': note('approach') },
  ])('rejects malformed associations %#', (properties) => {
    expect(parseAskUserQuestionElicitationRequest(request(properties))).toBeNull();
  });

  it('preserves custom replacement and note as different fields', () => {
    const parsed = parseAskUserQuestionElicitationRequest(
      request({
        approach: question,
        n: note('approach'),
        other: {
          type: 'string',
          _meta: { lody: { elicitation: { version: 1, customAnswerFor: 'approach' } } },
        },
      })
    )!;
    expect(
      buildAskUserQuestionElicitationResponse(parsed, {
        outcome: createAskUserQuestionPermissionOutcome(
          'answer',
          { approach: 'Custom', n: 'Context' },
          parsed.meta
        ),
      })
    ).toEqual({ action: 'accept', content: { other: 'Custom', n: 'Context' } });
    expect(
      buildAskUserQuestionElicitationResponse(parsed, { outcome: { outcome: 'cancelled' } })
    ).toEqual({ action: 'cancel' });
  });

  it.each([true, false])(
    'persists and reopens notes through the history writer (notes=%s)',
    (withNote) => {
      const parsed = parse();
      if (!withNote) delete parsed.meta.questions[0]!.note;
      const doc = new Loro();
      const open = (document: Loro) =>
        createSessionMirror({
          doc: document,
          initialState: { session: { id: 'notes' as SessionId }, history: [] },
        });
      const mirror = open(doc);
      const metadata = { lody: { elicitation: { version: 1, questions: parsed.meta.questions } } };
      mirror.historyWriter.append({
        id: 'turn',
        role: 'assistant',
        timestamp: '2026-09-20T00:00:00Z',
        items: [
          {
            type: 'tool_call',
            toolCallId: 'ask',
            status: 'pending',
            permissionRequest: { requestId: 'request', options: [], _meta: metadata },
          },
        ],
      });
      const answers = {
        approach: 'Small change',
        ...(withNote ? { approach_note: 'Private context' } : {}),
      };
      expect(
        mirror.historyWriter.respondPermission(
          'request',
          createAskUserQuestionPermissionOutcome('answer', answers, parsed.meta)
        )
      ).toBe(true);
      const reopened = new Loro();
      reopened.import(doc.export({ mode: 'snapshot' }));
      const replay = open(reopened);
      const item = replay.historyWriter.read('turn')?.items?.[0];
      if (item?.type !== 'tool_call') throw new Error('Missing persisted question');
      const restored = parseAskUserQuestionPermissionMeta(item.permissionRequest?._meta)!;
      expect(restored.questions).toEqual(parsed.meta.questions);
      expect(
        extractAskUserQuestionAnswersFromOutcome(restored, item.permissionRequest?.outcome)
      ).toEqual(answers);
      replay.dispose();
      mirror.dispose();
    }
  );

  it.each([
    'duplicate question',
    'missing question id',
    'empty question id',
    'duplicate note',
    'later question collision',
  ])('rejects %s in persisted question metadata before reading answers', (invalid) => {
    const parsed = parse();
    const first = parsed.meta.questions[0]!;
    const second = { ...first, id: 'second', note: { fieldId: 'second_note' } };
    parsed.meta.questions.push(second);
    if (invalid === 'duplicate question') second.id = first.id!;
    if (invalid === 'missing question id') delete first.id;
    if (invalid === 'empty question id') first.id = ' ';
    if (invalid === 'duplicate note') second.note.fieldId = first.note!.fieldId;
    if (invalid === 'later question collision') first.note!.fieldId = second.id;
    const outcome = createAskUserQuestionPermissionOutcome(
      'answer',
      {
        approach: 'Small change',
        approach_note: 'First',
        second: 'None of the above',
        second_note: 'Second',
      },
      parsed.meta
    );
    expect(
      parseAskUserQuestionPermissionMeta({
        lody: { elicitation: { version: 1, questions: parsed.meta.questions } },
      })
    ).toBeNull();
    expect(extractAskUserQuestionAnswersFromOutcome(parsed.meta, outcome)).toBeNull();
  });
});

describe('Droid AskUser form', () => {
  // Synthetic inputs follow the form generated by the official Droid 1.1.0 CLI.
  const droidRequest = () => ({
    mode: 'form',
    sessionId: 'synthetic-session',
    message: 'Droid needs your answers to continue.',
    requestedSchema: {
      type: 'object',
      properties: {
        question_1: {
          type: 'string',
          title: 'Database',
          description: 'Which database?',
          oneOf: [
            { const: 'option_0', title: 'PostgreSQL' },
            { const: 'option_1', title: 'SQLite' },
            { const: 'other', title: 'Other answer' },
          ],
        },
        question_1_other: { type: 'string', title: 'Database: Other answer' },
        question_2: {
          type: 'array',
          title: 'Features',
          description: 'Which features?',
          items: {
            anyOf: [
              { const: 'option_0', title: 'Search' },
              { const: 'option_1', title: 'Export' },
              { const: 'other', title: 'Other answer' },
            ],
          },
        },
        question_2_other: { type: 'string', title: 'Features: Other answer' },
        question_3: { type: 'string', title: 'Name', description: 'Name the project.' },
      },
      required: ['question_1', 'question_2', 'question_3'],
    },
  });
  const parseDroid = (request: ReturnType<typeof droidRequest>) =>
    parseAskUserQuestionElicitationRequest(request as unknown as CreateElicitationRequest);

  it('presents each actual question and visible labels, and returns selected IDs', () => {
    const elicitation = parseDroid(droidRequest())!;
    expect(elicitation.meta.questions).toMatchObject([
      {
        id: 'question_1',
        question: 'Which database?',
        options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }],
        multiSelect: false,
      },
      {
        id: 'question_2',
        question: 'Which features?',
        options: [{ label: 'Search' }, { label: 'Export' }],
        multiSelect: true,
      },
      { id: 'question_3', question: 'Name the project.', options: [], multiSelect: false },
    ]);
    const answer = createAskUserQuestionPermissionOutcome(
      'answer',
      {
        question_1: 'PostgreSQL',
        question_2: ['Search', 'Export'],
        question_3: 'Sample',
      },
      elicitation.meta
    );
    expect(buildAskUserQuestionElicitationResponse(elicitation, { outcome: answer })).toEqual({
      action: 'accept',
      content: {
        question_1: 'option_0',
        question_2: ['option_0', 'option_1'],
        question_3: 'Sample',
      },
    });
  });

  it('retains the displayed questions and selected answers through durable permission history', () => {
    const elicitation = parseDroid(droidRequest())!;
    const open = (doc: Loro) =>
      createSessionMirror({
        doc,
        initialState: { session: { id: 'droid-question' as SessionId }, history: [] },
      });
    const doc = new Loro();
    const mirror = open(doc);
    mirror.historyWriter.append({
      id: 'turn',
      role: 'assistant',
      timestamp: '2026-11-03T00:00:00Z',
      items: [
        {
          type: 'tool_call',
          toolCallId: 'ask',
          status: 'pending',
          permissionRequest: {
            requestId: 'request',
            options: [],
            _meta: { lody: { elicitation: { version: 1, questions: elicitation.meta.questions } } },
          },
        },
      ],
    });
    const answers = { question_1: 'SQLite', question_2: ['Export'], question_3: 'Example' };
    const outcome = createAskUserQuestionPermissionOutcome('answer', answers, elicitation.meta);
    expect(mirror.historyWriter.respondPermission('request', outcome)).toBe(true);
    const restoredDoc = new Loro();
    restoredDoc.import(doc.export({ mode: 'snapshot' }));
    const item = open(restoredDoc).historyWriter.read('turn')?.items?.[0];
    if (item?.type !== 'tool_call') throw new Error('Missing persisted question');
    const restored = parseAskUserQuestionPermissionMeta(item.permissionRequest?._meta)!;
    expect(restored.questions).toEqual(elicitation.meta.questions);
    expect(
      extractAskUserQuestionAnswersFromOutcome(restored, item.permissionRequest?.outcome)
    ).toEqual(answers);
    expect(
      buildAskUserQuestionElicitationResponse(elicitation, {
        outcome: item.permissionRequest!.outcome!,
      })
    ).toEqual({
      action: 'accept',
      content: { question_1: 'option_1', question_2: ['option_1'], question_3: 'Example' },
    });
  });

  it('encodes custom text in the companion field, including alongside multiselect choices', () => {
    const elicitation = parseDroid(droidRequest())!;
    const answer = createAskUserQuestionPermissionOutcome(
      'answer',
      {
        question_1: 'DuckDB',
        question_2: ['Search', 'Import'],
        question_3: 'Sample',
      },
      elicitation.meta
    );
    expect(buildAskUserQuestionElicitationResponse(elicitation, { outcome: answer })).toEqual({
      action: 'accept',
      content: {
        question_1: 'other',
        question_1_other: 'DuckDB',
        question_2: ['option_0', 'other'],
        question_2_other: 'Import',
        question_3: 'Sample',
      },
    });
  });

  it('cancels missing, blank, duplicated or ambiguous answers rather than submitting an invalid response', () => {
    const elicitation = parseDroid(droidRequest())!;
    for (const answers of [
      { question_1: 'PostgreSQL' },
      { question_1: 'PostgreSQL', question_2: ['Search', 'Search'], question_3: 'Sample' },
      { question_1: 'PostgreSQL', question_2: ['One', 'Two'], question_3: 'Sample' },
      { question_1: 'PostgreSQL', question_2: ['Search'], question_3: ' ' },
    ]) {
      expect(
        buildAskUserQuestionElicitationResponse(elicitation, {
          outcome: createAskUserQuestionPermissionOutcome('answer', answers, elicitation.meta),
        })
      ).toEqual({ action: 'cancel' });
    }
  });

  it('declines incomplete and ambiguous Droid forms instead of misinterpreting them', () => {
    const missingCompanion = droidRequest();
    Object.assign(missingCompanion.requestedSchema.properties.question_1_other, { type: 'number' });
    expect(parseDroid(missingCompanion)).toBeNull();
    const duplicateLabels = droidRequest();
    duplicateLabels.requestedSchema.properties.question_1.oneOf[1].title = 'PostgreSQL';
    expect(parseDroid(duplicateLabels)).toBeNull();
  });
});

describe('Antigravity ask_question form', () => {
  // Synthetic values follow the native agy 1.5.9 form contract.
  const request = () => ({
    mode: 'form' as const,
    message: 'The agent has 2 questions.',
    requestedSchema: {
      type: 'object' as const,
      properties: {
        q1: {
          type: 'string',
          title: 'Which format?',
          oneOf: [
            { const: '1', title: 'JSON' },
            { const: '2', title: 'CSV' },
          ],
        },
        q1_other: { type: 'string', title: 'Other' },
        q2: {
          type: 'array',
          title: 'Which features?',
          items: {
            anyOf: [
              { const: '1', title: 'Search' },
              { const: '2', title: 'Export' },
            ],
          },
        },
        q2_other: { type: 'string', title: 'Other' },
      },
    },
  });
  const parse = (value = request()) =>
    parseAskUserQuestionElicitationRequest(
      value as unknown as CreateElicitationRequest,
      'antigravity'
    );

  it('displays prompts and labels and translates selections back to native IDs', () => {
    const elicitation = parse()!;
    expect(elicitation.meta.questions).toEqual([
      {
        id: 'q1',
        header: '',
        question: 'Which format?',
        options: [{ label: 'JSON' }, { label: 'CSV' }],
        multiSelect: false,
        allowCustomAnswer: true,
      },
      {
        id: 'q2',
        header: '',
        question: 'Which features?',
        options: [{ label: 'Search' }, { label: 'Export' }],
        multiSelect: true,
        allowCustomAnswer: true,
      },
    ]);
    const outcome = createAskUserQuestionPermissionOutcome(
      'answer',
      { q1: 'CSV', q2: ['Search', 'Export'] },
      elicitation.meta
    );
    expect(buildAskUserQuestionElicitationResponse(elicitation, { outcome })).toEqual({
      action: 'accept',
      content: { q1: '2', q2: ['1', '2'] },
    });
  });

  it('keeps custom answers separate from selected IDs and cancels incomplete answers', () => {
    const elicitation = parse()!;
    const reply = (answers: Record<string, string | string[]>) =>
      buildAskUserQuestionElicitationResponse(elicitation, {
        outcome: createAskUserQuestionPermissionOutcome('answer', answers, elicitation.meta),
      });
    expect(reply({ q1: 'XML', q2: ['Search', 'Import'] })).toEqual({
      action: 'accept',
      content: { q1_other: 'XML', q2: ['1'], q2_other: 'Import' },
    });
    expect(reply({ q1: 'JSON' })).toEqual({ action: 'cancel' });
    expect(reply({ q1: 'JSON', q2: ['Search', 'Search'] })).toEqual({ action: 'cancel' });
    expect(
      buildAskUserQuestionElicitationResponse(elicitation, { outcome: { outcome: 'cancelled' } })
    ).toEqual({ action: 'cancel' });
  });

  it('retains readable questions and answers across persisted document import', () => {
    const elicitation = parse()!;
    const open = (doc: Loro) =>
      createSessionMirror({
        doc,
        initialState: {
          session: { id: 'agy-question' as SessionId },
          history: [],
        },
      });
    const doc = new Loro();
    const mirror = open(doc);
    mirror.historyWriter.append({
      id: 'turn',
      role: 'assistant',
      timestamp: '2026-11-15T00:00:00Z',
      items: [
        {
          type: 'tool_call',
          toolCallId: 'ask',
          status: 'pending',
          permissionRequest: {
            requestId: 'request',
            options: [],
            _meta: { lody: { elicitation: { version: 1, questions: elicitation.meta.questions } } },
          },
        },
      ],
    });
    const answers = { q1: 'CSV', q2: ['Export'] };
    expect(
      mirror.historyWriter.respondPermission(
        'request',
        createAskUserQuestionPermissionOutcome('answer', answers, elicitation.meta)
      )
    ).toBe(true);
    const peer = new Loro();
    peer.import(doc.export({ mode: 'snapshot' }));
    const item = open(peer).historyWriter.read('turn')?.items?.[0];
    if (item?.type !== 'tool_call') throw new Error('Missing question');
    const restored = parseAskUserQuestionPermissionMeta(item.permissionRequest?._meta)!;
    expect(restored.questions).toEqual(elicitation.meta.questions);
    expect(
      extractAskUserQuestionAnswersFromOutcome(restored, item.permissionRequest?.outcome)
    ).toEqual(answers);
    expect(
      buildAskUserQuestionElicitationResponse(elicitation, {
        outcome: item.permissionRequest!.outcome!,
      })
    ).toEqual({ action: 'accept', content: { q1: '2', q2: ['2'] } });
  });

  it('declines ambiguous native forms without changing legacy or Core interpretation', () => {
    const duplicate = request();
    duplicate.requestedSchema.properties.q1.oneOf[1].title = 'JSON';
    expect(parse(duplicate)).toBeNull();
    const malformed = request();
    malformed.requestedSchema.properties.q2_other.type = 'number';
    expect(parse(malformed)).toBeNull();
    const generic = parseAskUserQuestionElicitationRequest(
      request() as unknown as CreateElicitationRequest
    )!;
    expect(generic.meta.questions[0]?.options[0]?.label).toBe('1');
    const core = parseAskUserQuestionElicitationRequest(
      {
        mode: 'form',
        message: 'Input requested',
        _meta: { lody: { elicitation: { version: 1 } } },
        requestedSchema: {
          type: 'object',
          properties: {
            pick: { type: 'string', description: 'Which path?', enum: ['Left', 'Right'] },
          },
        },
      },
      'antigravity'
    );
    expect(core?.meta.questions[0]?.question).toBe('Which path?');
  });
});

describe('AskUserQuestion async delivery and auto-resolve stripping', () => {
  it('preserves codex.delivery async on elicitation and permission metadata', () => {
    const elicitation = parseAskUserQuestionElicitationRequest({
      mode: 'form',
      message: 'Input requested',
      _meta: {
        lody: { elicitation: { version: 1 } },
        codex: { delivery: 'async' },
      },
      requestedSchema: {
        type: 'object',
        properties: {
          next: {
            type: 'string',
            title: 'Next',
            description: 'Which step?',
            oneOf: [
              { const: 'a', title: 'A' },
              { const: 'b', title: 'B' },
            ],
          },
        },
      },
    } as unknown as CreateElicitationRequest);
    expect(elicitation?.delivery).toBe('async');

    const parsed = parseAskUserQuestionPermissionMeta({
      lody: { elicitation: { version: 1, questions: elicitation!.meta.questions } },
      codex: { delivery: 'async' },
    });
    expect(parsed?.delivery).toBe('async');
  });

  it('strips auto-resolve deadline fields while preserving codex.delivery and questions, returning same ref when unchanged', () => {
    const untouched = {
      codex: { delivery: 'async' },
      lody: { elicitation: { version: 1, questions: [] } },
    };
    expect(stripAskUserQuestionAutoResolveMeta(untouched)).toBe(untouched);

    const withDeadlines = {
      lody: {
        elicitation: {
          version: 1,
          autoResolveAtEpochSeconds: 123,
          autoResolveAfterSeconds: 60,
          questions: [{ question: 'Pick', header: 'Pick', options: [], multiSelect: false }],
        },
      },
      'ai.lody/elicitation': {
        version: 1,
        autoResolveAtEpochSeconds: 123,
        autoResolveAfterSeconds: 60,
      },
      codex: {
        delivery: 'async',
        requestUserInput: {
          version: 1,
          autoResolveAt: 123000,
          autoResolveAfterSeconds: 60,
          questions: [],
        },
      },
    };
    const stripped = stripAskUserQuestionAutoResolveMeta(withDeadlines)!;
    expect(stripped).not.toBe(withDeadlines);
    expect((stripped.lody as { elicitation: Record<string, unknown> }).elicitation).toEqual({
      version: 1,
      questions: [{ question: 'Pick', header: 'Pick', options: [], multiSelect: false }],
    });
    expect(stripped['ai.lody/elicitation']).toEqual({ version: 1 });
    expect(stripped.codex).toEqual({
      delivery: 'async',
      requestUserInput: { version: 1, questions: [] },
    });
  });

  it('preserves unanswered async questions only when preserveAsyncQuestions is true', () => {
    const makeHistory = (): SessionEntry[] => [
      {
        id: 'assistant-1',
        role: 'assistant',
        timestamp: '2027-01-01T00:00:00.000Z',
        items: [
          {
            type: 'tool_call',
            toolCallId: 'async-q',
            status: 'pending',
            permissionRequest: {
              requestId: 'req-async',
              options: [
                { kind: 'allow_once', name: 'Submit answers', optionId: 'answer' },
                { kind: 'reject_once', name: 'Cancel', optionId: 'cancel' },
              ],
              _meta: {
                codex: { delivery: 'async' },
                lody: {
                  elicitation: {
                    version: 1,
                    questions: [
                      {
                        id: 'q',
                        header: 'Q',
                        question: 'Pick one?',
                        options: [{ label: 'One' }],
                        multiSelect: false,
                      },
                    ],
                  },
                },
              },
            },
          },
          {
            type: 'tool_call',
            toolCallId: 'normal-perm',
            status: 'pending',
            permissionRequest: {
              requestId: 'req-perm',
              options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }],
            },
          },
        ],
      },
    ];

    const defaultClosed = markAssistantTurnFinished(makeHistory(), {
      turnId: 'assistant-1',
      endedAt: 1000,
    });
    expect(
      (defaultClosed[0] as Extract<SessionEntry, { role: 'assistant' }>).items.map((item) =>
        item.type === 'tool_call' ? item.permissionRequest?.outcome : undefined
      )
    ).toEqual([{ outcome: 'cancelled' }, { outcome: 'cancelled' }]);

    const explicitFalse = markAssistantTurnFinished(makeHistory(), {
      turnId: 'assistant-1',
      endedAt: 1000,
      preserveAsyncQuestions: false,
    });
    expect(
      (explicitFalse[0] as Extract<SessionEntry, { role: 'assistant' }>).items.map((item) =>
        item.type === 'tool_call' ? item.permissionRequest?.outcome : undefined
      )
    ).toEqual([{ outcome: 'cancelled' }, { outcome: 'cancelled' }]);

    const preserved = markAssistantTurnFinished(makeHistory(), {
      turnId: 'assistant-1',
      endedAt: 1000,
      preserveAsyncQuestions: true,
    });
    expect(
      (preserved[0] as Extract<SessionEntry, { role: 'assistant' }>).items.map((item) =>
        item.type === 'tool_call' ? item.permissionRequest?.outcome : undefined
      )
    ).toEqual([undefined, { outcome: 'cancelled' }]);
  });
});
