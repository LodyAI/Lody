import { readMemberOffer, memberJoinPath } from '@/lib/e2ee-member-offer';
import { getAppOriginForUrlParsing, getAppShareOrigin } from '@/lib/app-location';
import { getAuthResponseError } from '@/lib/auth-response';
import { buildEmailVerificationCallbackUrl } from '@/lib/email-verification-callback';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { WorkspaceJoinRequestSurface } from '@/components/pages/workspace-join-request-surface';
import { signOutWithoutRedirect } from '../../lib/auth';
import { useAuthClient } from '../../providers/convex-provider';

export const Route = createFileRoute('/join/$token')({
  component: WorkspaceJoinRequestRoute,
});

export function WorkspaceJoinRequestRoute() {
  const { token } = Route.useParams();
  const navigate = useNavigate();
  const authClient = useAuthClient();

  const joinRedirect = () => {
    const offer = readMemberOffer(token);
    return offer ? memberJoinPath(offer) : `/join/${token}`;
  };

  const goToLogin = () => {
    void navigate({
      to: '/login',
      search: {
        redirect: joinRedirect(),
        view: 'email',
      },
    });
  };

  const signOutAndGoToLogin = () => {
    void (async () => {
      await signOutWithoutRedirect(authClient);
      goToLogin();
    })();
  };

  const sendEmailVerification = async () => {
    const session = await authClient.getSession();
    const targetEmail = session?.data?.user?.email?.trim().toLowerCase();
    if (!targetEmail) {
      throw new Error('missing_email');
    }
    const appOrigin = getAppOriginForUrlParsing();
    const baseUrl = import.meta.env.BASE_URL || '/';
    const basePath =
      baseUrl === '/' || baseUrl === './' || baseUrl === '.' ? '' : baseUrl.replace(/\/$/, '');
    const callbackURL = buildEmailVerificationCallbackUrl({
      callbackBaseUrl: getAppShareOrigin(),
      callbackPathname: `${basePath}/email-verified`,
      targetEmail,
      sourceSearchParams: new URLSearchParams({ redirect: joinRedirect() }),
      appOrigin,
      loginPathname: `${basePath}/login`,
    });
    const send = (
      authClient as {
        sendVerificationEmail?: (input: {
          email: string;
          callbackURL?: string;
        }) => Promise<unknown>;
      }
    ).sendVerificationEmail;
    if (typeof send !== 'function') {
      throw new Error('verification_unavailable');
    }
    const response = await send.call(authClient, { email: targetEmail, callbackURL });
    const authError = getAuthResponseError(response);
    if (authError) {
      throw new Error(authError.message ?? 'verification_failed');
    }
  };

  return (
    <WorkspaceJoinRequestSurface
      token={token}
      onSignInRequested={goToLogin}
      onEmailVerificationRequested={signOutAndGoToLogin}
      onSendEmailVerification={sendEmailVerification}
      onSwitchAccountRequested={signOutAndGoToLogin}
      onWorkspaceRequested={(workspaceSlug, workspaceId) => {
        if (workspaceSlug) {
          void navigate({
            to: '/$workspaceName/chat',
            params: { workspaceName: workspaceSlug },
          });
          return;
        }
        if (workspaceId) {
          void navigate({ to: '/workspace/e2ee/$workspaceId', params: { workspaceId } });
          return;
        }
        void navigate({ to: '/' });
      }}
      onHomeRequested={() => void navigate({ to: '/' })}
    />
  );
}
