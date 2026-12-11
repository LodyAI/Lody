import { Result } from 'effect';
import type { EpochKey } from '../foundation/bytes';
import { ContentError } from '../foundation/errors';
import { parseContentFrame, type DocumentScope } from '../foundation/content-format';
import {
  deriveContentKey,
  disposeContentKey,
  exportContentKey,
  importContentKey,
  openContentAead,
} from '../crypto/content';

/** Fixed logical resource of the notification leaf; scope differs only by genesis and epoch. */
export const NOTIFICATION_RESOURCE = 'notification';
/** UTF-8 byte caps. Together with the 175-byte frame overhead they keep a sealed
 * notification (base64url) well below the 4096-byte APNs/FCM payload limits. */
export const MAX_NOTIFICATION_TITLE_BYTES = 240;
/** UTF-8 byte cap of the notification body; see `MAX_NOTIFICATION_TITLE_BYTES`. */
export const MAX_NOTIFICATION_BODY_BYTES = 600;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const fail = (code: string) => Result.fail(new ContentError({ code }));

/** Decrypted notification text. Display only; carries no authority. */
export interface NotificationBody {
  readonly title: string;
  readonly body: string;
}

const scopeOf = (scope: Pick<DocumentScope, 'genesis' | 'epoch'>) =>
  ({
    genesis: scope.genesis,
    epoch: scope.epoch,
    resource: NOTIFICATION_RESOURCE,
    purpose: 'notification',
  }) as const;

/** Plaintext JSON `{"v":1,"title":…,"body":…}`; rejects text over the byte caps
 * (callers truncate first so the choice of content stays outside this module). */
export function encodeNotificationBody(
  input: NotificationBody
): Result.Result<Uint8Array, ContentError> {
  if (typeof input?.title !== 'string' || typeof input.body !== 'string')
    return fail('invalid-notification-body');
  if (encoder.encode(input.title).byteLength > MAX_NOTIFICATION_TITLE_BYTES)
    return fail('notification-title-too-large');
  if (encoder.encode(input.body).byteLength > MAX_NOTIFICATION_BODY_BYTES)
    return fail('notification-body-too-large');
  return Result.succeed(
    encoder.encode(JSON.stringify({ v: 1, title: input.title, body: input.body }))
  );
}

/** Strict inverse of `encodeNotificationBody`. */
export function decodeNotificationBody(
  bytes: Uint8Array
): Result.Result<NotificationBody, ContentError> {
  return Result.gen(function* () {
    const value = yield* Result.try({
      try: () => JSON.parse(decoder.decode(bytes)) as unknown,
      catch: () => new ContentError({ code: 'invalid-notification-body' }),
    });
    const row = value as { v?: unknown; title?: unknown; body?: unknown } | null;
    if (
      !row ||
      typeof row !== 'object' ||
      row.v !== 1 ||
      typeof row.title !== 'string' ||
      typeof row.body !== 'string' ||
      encoder.encode(row.title).byteLength > MAX_NOTIFICATION_TITLE_BYTES ||
      encoder.encode(row.body).byteLength > MAX_NOTIFICATION_BODY_BYTES
    )
      return yield* fail('invalid-notification-body');
    return { title: row.title, body: row.body };
  });
}

const u16 = (n: number) => new Uint8Array([(n >> 8) & 0xff, n & 0xff]);

/** AEAD binding bytes: `"lody-notification/v1\0" ‖ u16be len ‖ recipientUserId ‖ u16be len ‖ eventId`
 * (UTF-8). Stops a relay from replaying a frame for another user or event. */
export function notificationBinding(
  recipientUserId: string,
  eventId: string
): Result.Result<Uint8Array, ContentError> {
  const recipient = encoder.encode(recipientUserId);
  const event = encoder.encode(eventId);
  if (
    !recipient.byteLength ||
    recipient.byteLength > 256 ||
    !event.byteLength ||
    event.byteLength > 256
  )
    return fail('invalid-notification-binding');
  const label = encoder.encode('lody-notification/v1\0');
  const out = new Uint8Array(label.length + 2 + recipient.length + 2 + event.length);
  let at = 0;
  for (const part of [label, u16(recipient.length), recipient, u16(event.length), event]) {
    out.set(part, at);
    at += part.length;
  }
  return Result.succeed(out);
}

/** The 32-byte notification subkey of one workspace epoch, for a host that must keep
 * only this key (for example an iOS notification extension) and never the epoch key.
 * Caller owns and wipes the bytes. Grants no authority and cannot open document content. */
export function deriveNotificationKey(
  scope: Pick<DocumentScope, 'genesis' | 'epoch'>,
  epochKey: EpochKey
): Result.Result<Uint8Array, ContentError> {
  const leaf = scopeOf(scope);
  return Result.flatMap(deriveContentKey(epochKey, leaf), (key) => {
    try {
      return exportContentKey(key, leaf);
    } finally {
      disposeContentKey(key);
    }
  });
}

/** AEAD-open a notification frame with only the subkey from `deriveNotificationKey`.
 * Does NOT verify the sender signature: any holder of the workspace epoch key could
 * have produced the frame, so treat the text as display-only. The relay, which has no
 * key, cannot forge or alter it. The frame's own epoch must equal `scope.epoch`. */
export function openNotificationContentWithKey(input: {
  readonly scope: Pick<DocumentScope, 'genesis' | 'epoch'>;
  readonly key: Uint8Array;
  readonly frame: Uint8Array;
  readonly recipientUserId: string;
  readonly eventId: string;
}): Result.Result<NotificationBody, ContentError> {
  return Result.gen(function* () {
    const leaf = scopeOf(input.scope);
    const parsed = yield* parseContentFrame(input.frame, 'notification');
    if (parsed.header.epoch !== input.scope.epoch)
      return yield* fail('notification-epoch-mismatch');
    const binding = yield* notificationBinding(input.recipientUserId, input.eventId);
    const key = yield* importContentKey(input.key, leaf);
    try {
      const plaintext = yield* openContentAead(
        key,
        { ...leaf, docEpoch: 0, signerDeviceId: parsed.header.signerDeviceId },
        parsed.nonce,
        parsed.ciphertext,
        binding
      );
      try {
        return yield* decodeNotificationBody(plaintext);
      } finally {
        plaintext.fill(0);
      }
    } finally {
      disposeContentKey(key);
    }
  });
}

/** Seal/open scope for the signed-frame functions: pass as `scope` with `resource` fixed. */
export const notificationScope = (
  scope: Pick<DocumentScope, 'genesis' | 'epoch'>
): DocumentScope => ({
  genesis: scope.genesis,
  epoch: scope.epoch,
  resource: NOTIFICATION_RESOURCE,
});
