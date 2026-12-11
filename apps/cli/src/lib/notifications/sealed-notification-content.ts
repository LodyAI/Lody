import { Effect, Result } from 'effect';
import * as P from '@lody/e2ee-core/protocol';
import {
  formatNotification,
  notificationMessages,
  type NotificationEvent,
  type NotificationPresentation,
} from '@lody/shared/notifications';

/**
 * The single place that decides which text of an encrypted-workspace push is sealed
 * for the recipient's devices. Owner decision D3: the content equals an ordinary workspace
 * push (conversation title, status/project/PR context and the reply preview), truncated to
 * the sealed byte caps so the whole push stays under the 4 KB APNs limit.
 * Text is rendered in English because the sender does not know the recipient's language.
 */
export function selectSealedNotificationContent(
  event: NotificationEvent,
  presentation: NotificationPresentation | undefined
): P.NotificationBody {
  const text = formatNotification(event, presentation, (key) => notificationMessages.en[key]);
  return {
    title: truncateUtf8(text.title, P.MAX_NOTIFICATION_TITLE_BYTES),
    body: truncateUtf8(text.body, P.MAX_NOTIFICATION_BODY_BYTES),
  };
}

function truncateUtf8(value: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(value).byteLength <= maxBytes) return value;
  let out = '';
  for (const char of value) {
    if (encoder.encode(`${out}${char}…`).byteLength > maxBytes) break;
    out += char;
  }
  return `${out}…`;
}

export type SealPushNotificationInput = {
  scope: Pick<P.DocumentScope, 'genesis' | 'epoch'>;
  epochKey: P.Bytes.EpochKey;
  signer: Parameters<typeof P.sealNotificationContent>[0]['signer'];
  recipientUserId: string;
  eventId: string;
  content: P.NotificationBody;
};

/** Seal one notification and return the unpadded base64url frame the relay forwards.
 * Fails (never falls back to plaintext) when the text exceeds the caps or sealing fails. */
export function sealPushNotification(
  input: SealPushNotificationInput
): Effect.Effect<string, Error> {
  return Effect.gen(function* () {
    const plaintext = Result.getOrThrow(P.encodeNotificationBody(input.content));
    const additionalData = Result.getOrThrow(
      P.notificationBinding(input.recipientUserId, input.eventId)
    );
    const frame = yield* P.sealNotificationContent({
      scope: P.notificationScope(input.scope),
      epochKey: input.epochKey,
      signer: input.signer,
      plaintext,
      additionalData,
    });
    return Buffer.from(frame).toString('base64url');
  }).pipe(Effect.mapError(() => new Error('notification-seal-failed')));
}
