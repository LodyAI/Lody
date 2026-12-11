import { describe, expect, it } from 'vitest';
import { MAX_NOTIFICATION_BODY_BYTES, MAX_NOTIFICATION_TITLE_BYTES } from '@lody/e2ee-core/protocol';
import { selectSealedNotificationContent } from '../src/lib/notifications/sealed-notification-content';

// Protected assumption: the text sealed into an encrypted-workspace push carries the same
// fields as an ordinary push (including the reply preview) and always fits the push payload budget.
describe('selectSealedNotificationContent', () => {
  it('keeps title, status, context and the reply preview like an ordinary push', () => {
    const out = selectSealedNotificationContent('failed', {
      kind: 'conversation',
      conversationTitle: 'Fix login',
      projectName: 'web',
      pullRequestNumber: 7,
      replyPreview: 'SECRET-REPLY',
    });
    expect(out.title).toBe('Fix login');
    expect(out.body).toBe('Execution failed web PR #7\nSECRET-REPLY');
  });

  it('truncates multibyte text to the sealed byte caps', () => {
    const out = selectSealedNotificationContent('succeeded', {
      kind: 'conversation',
      conversationTitle: 'あ'.repeat(150),
      projectName: 'あ'.repeat(60),
      replyPreview: 'あ'.repeat(200),
    });
    expect(new TextEncoder().encode(out.title).byteLength).toBeLessThanOrEqual(
      MAX_NOTIFICATION_TITLE_BYTES
    );
    expect(new TextEncoder().encode(out.body).byteLength).toBeLessThanOrEqual(
      MAX_NOTIFICATION_BODY_BYTES
    );
  });
});
