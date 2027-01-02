import { describe, expect, it } from 'vitest';
import {
  createBotQuestionDoc,
  normalizeBotQuestionDoc,
  settleBotQuestionDoc,
  toAskUserQuestionMeta,
} from '../src/bot-question';

const questionInput = {
  id: 'q_1',
  sessionId: 'sess_1',
  questions: [
    {
      id: 'target',
      header: 'Target',
      question: 'Which target should deploy?',
      options: [{ label: 'Staging' }, { label: 'Production' }],
      multiSelect: false,
    },
  ],
  createdAt: 1000,
};

describe('Bot inline question contract', () => {
  it('creates open questions, validates answers, and maps to AskUserQuestion meta', () => {
    const doc = createBotQuestionDoc(questionInput);
    expect(doc.status).toBe('open');
    expect(doc.questions).toHaveLength(1);
    const meta = toAskUserQuestionMeta(doc);
    expect(meta).toMatchObject({
      source: 'lody',
      version: 1,
      allowCustomAnswer: true,
      questions: [{ id: 'target', header: 'Target', multiSelect: false }],
    });
    expect(() => createBotQuestionDoc({ ...questionInput, questions: [] })).toThrow(
      /Invalid Bot question/
    );
    expect(() =>
      createBotQuestionDoc({
        ...questionInput,
        questions: [{ ...questionInput.questions[0], options: [{ label: 'Only one' }] }],
      })
    ).toThrow(/Invalid Bot question/);
  });

  it('settles answered/skipped/withdrawn questions and rejects invalid transitions', () => {
    const doc = createBotQuestionDoc(questionInput);
    expect(() => settleBotQuestionDoc(doc, { status: 'answered', answers: {} }, 2000)).toThrow(
      /requires an answer/
    );
    const answered = settleBotQuestionDoc(
      doc,
      { status: 'answered', answers: { target: 'Staging' }, note: 'ship it' },
      2000
    );
    expect(answered).toMatchObject({
      status: 'answered',
      answers: { target: 'Staging' },
      note: 'ship it',
      settledAt: 2000,
    });
    expect(() =>
      settleBotQuestionDoc(answered, { status: 'answered', answers: { target: 'Staging' } }, 3000)
    ).toThrow(/already settled/);
    const withdrawn = settleBotQuestionDoc(doc, { status: 'withdrawn' }, 2500);
    expect(withdrawn.status).toBe('withdrawn');
    expect(withdrawn.answers).toBeUndefined();
  });

  it('requires explicit optional flags for skipped questions', () => {
    const doc = createBotQuestionDoc({
      ...questionInput,
      questions: [{ ...questionInput.questions[0], optional: true }],
    });
    expect(settleBotQuestionDoc(doc, { status: 'skipped' }, 2000).status).toBe('skipped');
    expect(normalizeBotQuestionDoc({ ...doc, status: 'open', settledAt: 2000 })).toBeUndefined();
  });
});
