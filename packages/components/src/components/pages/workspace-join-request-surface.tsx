import { E2eeMemberJoinSurface } from './e2ee-member-join';
import { readMemberOfferWithSecret } from '@/lib/e2ee-member-offer';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCloudMutation, useCloudQueryState, usePlatformCapability } from '@lody/platform/react';
import { useStableSession } from '@/hooks/useStableSession';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  WorkspaceJoinRequestPage,
  type WorkspaceJoinPageState,
} from './workspace-join-request-page';

export interface WorkspaceJoinRequestSurfaceProps {
  token: string;
  onSignInRequested: () => void;
  onEmailVerificationRequested: () => void;
  onSendEmailVerification?: () => Promise<void> | void;
  onSwitchAccountRequested?: () => void;
  onWorkspaceRequested: (workspaceSlug: string | null, workspaceId?: string) => void;
  onHomeRequested: () => void;
}

/**
 * Route-agnostic join-request flow for lightweight hosted entry points.
 *
 * Navigation stays with the host so this surface never imports the product
 * router, route tree, workspace runtime, or Flock document implementation.
 */
function OrdinaryWorkspaceJoinRequestSurface({
  token,
  onSignInRequested,
  onEmailVerificationRequested,
  onWorkspaceRequested,
  onHomeRequested,
}: WorkspaceJoinRequestSurfaceProps) {
  const { t } = useTranslation();
  const {
    data: session,
    isPending: sessionPending,
    isRetrying: sessionRetrying,
    isOptimistic: sessionOptimistic,
  } = useStableSession();
  const joinRequestsAvailable = usePlatformCapability('teamSharing');
  const {
    data: preview,
    error: previewError,
    retry: retryPreview,
  } = useCloudQueryState(cloudOperations.workspaceJoinRequests.getLinkPreview, { token });
  const submitRequest = useCloudMutation(cloudOperations.workspaceJoinRequests.submitRequest);
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const available = preview?.status === 'available' ? preview : null;
  let state: WorkspaceJoinPageState = 'loading';
  if (!joinRequestsAvailable || preview?.status === 'unavailable') state = 'unavailable';
  else if (previewError) state = 'error';
  else if (available && !session?.user) state = 'auth_required';
  else if (available?.viewer?.alreadyMember) state = 'already_member';
  else if (available?.viewer && !available.viewer.emailVerified) state = 'verification_required';
  else if (available?.viewer?.request?.status === 'pending') state = 'pending';
  else if (available?.viewer?.request?.status === 'approved') state = 'approved';
  else if (available?.viewer?.request?.status === 'rejected') state = 'rejected';
  else if (available?.viewer) state = 'form';
  if (sessionPending || sessionRetrying || sessionOptimistic) state = 'loading';
  if (submitting) state = 'submitting';

  useEffect(() => {
    if (available?.viewer?.request?.status === 'rejected' && !reason) {
      setReason(available.viewer.request.reason);
    }
  }, [available?.viewer?.request, reason]);

  return (
    <WorkspaceJoinRequestPage
      state={state}
      workspaceName={available?.workspaceName}
      currentEmail={session?.user?.email}
      reason={reason}
      submitError={submitError}
      onReasonChange={(next) => {
        setReason(next);
        if (submitError) setSubmitError(null);
      }}
      onContinue={onSignInRequested}
      onVerifyEmail={onEmailVerificationRequested}
      onSubmit={() => {
        void (async () => {
          setSubmitting(true);
          setSubmitError(null);
          try {
            await submitRequest({ token, reason });
          } catch (error) {
            console.error('Failed to submit workspace join request:', error);
            setSubmitError(t('joinRequest.submitFailed'));
          } finally {
            setSubmitting(false);
          }
        })();
      }}
      onOpenWorkspace={() => onWorkspaceRequested(available?.workspaceSlug ?? null)}
      onRetry={previewError ? retryPreview : undefined}
      onBackHome={onHomeRequested}
    />
  );
}

export function WorkspaceJoinRequestSurface(props: WorkspaceJoinRequestSurfaceProps) {
  return <JoinInvitationSession key={props.token} {...props} />;
}
function JoinInvitationSession(props: WorkspaceJoinRequestSurfaceProps) {
  const [parsed] = useState(() => readMemberOfferWithSecret(props.token));
  if (parsed)
    return <E2eeMemberJoinSurface {...props} offer={parsed.offer} linkSecret={parsed.linkSecret} />;
  return <OrdinaryWorkspaceJoinRequestSurface {...props} />;
}
