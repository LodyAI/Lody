import { describe, expect, it } from 'vitest';
import {
  buildPermissionSubjectRef,
  buildPrSubjectRef,
  isGenericInboxSettleAllowed,
  isPrGateHumanActionAllowed,
  parseBotInboxDomainRef,
  parsePermissionSubjectRef,
} from '../src/bot-inbox-domain';

describe('Bot Inbox domain refs', () => {
  it('parses domain prefixes and blocks generic settlement for domain cards', () => {
    const permissionRef = buildPermissionSubjectRef('sess_1', 'interaction-1');
    expect(permissionRef).toBe('interaction:sess_1:interaction-1');
    expect(parsePermissionSubjectRef(permissionRef)).toEqual({
      sessionId: 'sess_1',
      interactionId: 'interaction-1',
    });
    expect(parseBotInboxDomainRef('collab_request:req_1')).toEqual({
      kind: 'collab',
      id: 'req_1',
    });
    expect(
      isGenericInboxSettleAllowed({ kind: 'approval', subjectRef: 'collab_request:req_1' })
    ).toBe(false);
    expect(isGenericInboxSettleAllowed({ kind: 'permission', subjectRef: permissionRef })).toBe(
      false
    );
    expect(isGenericInboxSettleAllowed({ kind: 'decision' })).toBe(true);

    const autoPrCard = {
      kind: 'freeform' as const,
      subjectRef: buildPrSubjectRef('sess_child', 'https://github.com/LodyAI/Lody/pull/442'),
      subject: {
        kind: 'pr' as const,
        url: 'https://github.com/LodyAI/Lody/pull/442',
        headSha: '6feda94b',
      },
    };
    expect(isGenericInboxSettleAllowed(autoPrCard)).toBe(false);
    expect(isPrGateHumanActionAllowed(autoPrCard, 'approve_merge')).toBe(true);
    expect(isPrGateHumanActionAllowed(autoPrCard, 'dismiss')).toBe(true);
    expect(isPrGateHumanActionAllowed(autoPrCard, 'snooze')).toBe(true);
    expect(isPrGateHumanActionAllowed(autoPrCard, 'resolve')).toBe(false);
  });
});
