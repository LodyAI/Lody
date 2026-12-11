import { describe, expect, it } from 'vitest';
import { MAX_NOTIFICATION_BODY_BYTES, MAX_NOTIFICATION_TITLE_BYTES } from '@lody/e2ee-core/protocol';
import { selectSealedNotificationContent } from '../src/lib/notifications/sealed-notification-content';

// Protected assumption: the text sealed into an encrypted-workspace push never carries the
// agent's reply preview (pending owner decision) and always fits the push payload budget.
describe('selectSealedNotificationContent', () => {
  it('omits the reply preview and keeps title, status and context', () => {
    const out = selectSealedNotificationContent('failed', {
      kind: 'conversation',
      conversationTitle: 'Fix login',
      projectName: 'web',
      pullRequestNumber: 7,
      replyPreview: 'SECRET-REPLY',
    });
    expect(out.title).toBe('Fix login');
    expect(out.body).toBe('Execution failed web PR #7');
    expect(JSON.stringify(out)).not.toContain('SECRET-REPLY');
  });

  it('truncates multibyte text to the sealed byte caps', () => {
    const out = selectSealedNotificationContent('succeeded', {
      kind: 'conversation',
      conversationTitle: 'あ'.repeat(150),
      projectName: 'あ'.repeat(60),
    });
    expect(new TextEncoder().encode(out.title).byteLength).toBeLessThanOrEqual(
      MAX_NOTIFICATION_TITLE_BYTES
    );
    expect(new TextEncoder().encode(out.body).byteLength).toBeLessThanOrEqual(
      MAX_NOTIFICATION_BODY_BYTES
    );
  });
});
