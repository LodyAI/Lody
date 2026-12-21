import { z } from 'zod';
import * as S from '@lody/shared';
import { requireCloudAuthBaseUrl } from './cloud-http-port';

const TokenResp = z
  .object({ requestToken: z.string().min(1), requesterUserId: z.string().min(1) })
  .strict();

export async function mintPreviewControlProof(
  intent: S.PreviewControlIntent,
  sessionToken: string | null
): Promise<S.PreviewControlProof> {
  const baseUrl = requireCloudAuthBaseUrl('remotePreview');
  if (!sessionToken) throw new Error('Sign in before managing a remote preview.');
  const { requesterUserId, ...req } = S.PreviewControlIntentSchema.parse(intent);
  const res = await fetch(new URL('/api/session-preview/request-token', baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
    body: JSON.stringify(req),
    signal: AbortSignal.timeout(10_000),
  });
  const op = intent.operation;
  const newer =
    op.action === 'ios-simulator' ||
    op.action === 'android-emulator' ||
    (op.action === 'revoke' && op.stopProcess);
  if (res.status === 400 && newer)
    throw new Error(
      'Preview authorization failed (400): the Cloud authorization service rejected the validated preview control protocol. Update the connected Cloud backend to the matching version.'
    );
  if (!res.ok) throw new Error(`Preview authorization failed (${res.status}).`);
  const { requestToken, requesterUserId: respUser } = TokenResp.parse(await res.json());
  if (respUser !== requesterUserId) throw new Error('Preview user identity changed.');
  return { runtimeNonce: intent.runtimeNonce, requestId: intent.requestId, requestToken };
}
