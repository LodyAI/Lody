import { isLocalWorkspaceId } from '@lody/shared/platform-kind'
import { ProductWindowIpcService } from '../product-window-ipc-service'
import { closeDesktopE2eeAccount } from '../../services/e2ee-account-runtime'
import { productWindows } from '../../window-state'
import { getIpcContext, IpcMethod } from 'electron-ipc-decorator'
import {
  ElectronDevEmailPasswordSignInInputSchema,
  type ElectronDevEmailPasswordSignInInput
} from '@lody/shared/electron-ipc'
import { assertProductWindowSender } from '../assert-sender'
import { getIpcServiceDeps } from '../ipc-service-deps'
import {
  dropAllWorkspaceConversationSearch,
  dropWorkspaceConversationSearch
} from './native-workspace-meta-ipc'

function organizationIdFromPayload(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const record = payload as { organizationId?: unknown; workspaceId?: unknown }
  if (typeof record.organizationId === 'string' && record.organizationId) {
    return record.organizationId
  }
  if (typeof record.workspaceId === 'string' && record.workspaceId) {
    return record.workspaceId
  }
  return undefined
}

function assertAuthSender(): void {
  const { event } = getIpcContext()
  assertProductWindowSender(event)
}

const workspaceSelections = new WeakMap<
  Electron.WebContents,
  { organizationId?: string; organizationSlug?: string }
>()

export class AuthIpc extends ProductWindowIpcService {
  static override readonly groupName = 'auth'

  @IpcMethod()
  async startLogin() {
    assertAuthSender()
    await getIpcServiceDeps().authService.startLogin()
  }

  @IpcMethod()
  getLoginState() {
    assertAuthSender()
    return getIpcServiceDeps().authService.login.getState()
  }

  @IpcMethod()
  async signInWithDevEmailPassword(payload: ElectronDevEmailPasswordSignInInput) {
    assertAuthSender()
    const input = ElectronDevEmailPasswordSignInInputSchema.parse(payload)
    return await getIpcServiceDeps().authService.signInWithDevEmailPassword(input)
  }

  @IpcMethod()
  async signOut() {
    assertAuthSender()
    const sender = getIpcContext().event.sender
    for (const window of productWindows) {
      if (window.webContents !== sender) window.destroy()
    }
    await dropAllWorkspaceConversationSearch().catch(() => {})
    const { appServerRuntime, authService, cliService } = getIpcServiceDeps()
    await appServerRuntime?.prepareSignOut().catch(() => {})
    try {
      await closeDesktopE2eeAccount({ signOut: () => authService.signOut() })
    } finally {
      if (appServerRuntime?.isHostControlActive) {
        await appServerRuntime.finishSignOut().catch(() => {})
      } else {
        await cliService.terminateAutoStart().catch(() => {})
      }
    }
  }

  @IpcMethod()
  async getSession(options?: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.getSession(options)
  }

  @IpcMethod()
  async listOrganizations(options?: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.listOrganizations(options)
  }

  @IpcMethod()
  async getActiveOrganization(options?: unknown) {
    assertAuthSender()
    const sender = getIpcContext().event.sender
    const url = new URL(sender.getURL())
    const path = url.protocol === 'file:' ? url.hash.slice(1) : url.pathname
    const slug = path.split('/')[1]?.split('?')[0]
    // The account knows nothing about local workspaces, and their ids stay on this computer.
    if (slug && isLocalWorkspaceId(slug)) return { data: null, error: null }
    const query =
      workspaceSelections.get(sender) ??
      (slug && !['onboarding', 'sign-in', 'login'].includes(slug)
        ? { organizationSlug: slug }
        : undefined)
    return await getIpcServiceDeps().authService.getActiveOrganization(options, query)
  }

  @IpcMethod()
  async changeEmail(payload: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.changeEmail(payload)
  }

  @IpcMethod()
  async listAccounts(options?: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.listAccounts(options)
  }

  @IpcMethod()
  async updateUser(payload: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.updateUser(payload)
  }

  @IpcMethod()
  async changePassword(payload: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.changePassword(payload)
  }

  @IpcMethod()
  async requestPasswordReset(payload: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.requestPasswordReset(payload)
  }

  @IpcMethod()
  async convexToken(options?: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.convexToken(options)
  }

  @IpcMethod()
  async crossDomainVerifyOneTimeToken(payload: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.crossDomainVerifyOneTimeToken(payload)
  }

  @IpcMethod()
  async getInvitation(payload: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.organizationGetInvitation(payload)
  }

  @IpcMethod()
  async acceptInvitation(payload: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.organizationAcceptInvitation(payload)
  }

  @IpcMethod()
  async listInvitations(payload?: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.organizationListInvitations(payload)
  }

  @IpcMethod()
  async inviteMember(payload: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.organizationInviteMember(payload)
  }

  @IpcMethod()
  async cancelInvitation(payload: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.organizationCancelInvitation(payload)
  }

  @IpcMethod()
  async removeMember(payload: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.organizationRemoveMember(payload)
  }

  @IpcMethod()
  async updateMemberRole(payload: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.organizationUpdateMemberRole(payload)
  }

  @IpcMethod()
  async setActive(payload: unknown) {
    assertAuthSender()
    const id = (payload as { organizationId?: unknown } | null)?.organizationId
    if (typeof id !== 'string' || !id) throw new Error('Invalid organization id')
    const sender = getIpcContext().event.sender
    const query = { organizationId: id }
    const previous = workspaceSelections.get(sender)
    workspaceSelections.set(sender, query)
    let accepted = false
    try {
      const result = await getIpcServiceDeps().authService.getActiveOrganization(payload, query)
      accepted =
        typeof result === 'object' &&
        result !== null &&
        'data' in result &&
        Boolean(result.data) &&
        !('error' in result && result.error != null)
      return result
    } finally {
      if (!accepted && workspaceSelections.get(sender) === query) {
        if (previous) workspaceSelections.set(sender, previous)
        else workspaceSelections.delete(sender)
      }
    }
  }

  @IpcMethod()
  async updateOrganization(payload: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.organizationUpdate(payload)
  }

  @IpcMethod()
  async createOrganization(payload: unknown) {
    assertAuthSender()
    return await getIpcServiceDeps().authService.organizationCreate(payload)
  }

  @IpcMethod()
  async deleteOrganization(payload: unknown) {
    assertAuthSender()
    const organizationId = organizationIdFromPayload(payload)
    const result = await getIpcServiceDeps().authService.organizationDelete(payload)
    if (organizationId) {
      await dropWorkspaceConversationSearch(organizationId).catch(() => {})
    }
    return result
  }

  @IpcMethod()
  async leaveOrganization(payload: unknown) {
    assertAuthSender()
    const organizationId = organizationIdFromPayload(payload)
    const result = await getIpcServiceDeps().authService.organizationLeave(payload)
    if (organizationId) {
      await dropWorkspaceConversationSearch(organizationId).catch(() => {})
    }
    return result
  }
}
