import type { Copy } from './i18n'

export type ActiveComposeChoice = 'queue' | 'steer' | 'interruptAndSend'

export type ComposeMode =
  | { mode: 'send' }
  | { mode: 'queue' }
  | { mode: 'steer' | 'interruptAndSend'; expectedTurnId: string }

export interface QueueItem {
  queueItemId: string
  inputId: string
  text: string
  paused: boolean
  editing: boolean
  truncated: boolean
}

export interface QueueListPage {
  items: QueueItem[]
  next: string | null
}

/**
 * Resolves the send mode from user intent and the observed active turn id.
 * Never emits `steer` or `interruptAndSend` without a non-empty `expectedTurnId`.
 */
export function resolveComposeMode(
  choice: ActiveComposeChoice,
  activeTurnId: string | null
): ComposeMode {
  const expectedTurnId = activeTurnId?.trim() || ''
  if (!expectedTurnId) return { mode: 'send' }
  if (choice === 'steer' || choice === 'interruptAndSend') {
    return { mode: choice, expectedTurnId }
  }
  return { mode: 'queue' }
}

/** Reorders a single queue page after the server confirms `moveQueued`. */
export function applyConfirmedMove(
  items: QueueItem[],
  queueItemId: string,
  beforeQueueItemId: string | null,
  hasMorePages: boolean
): QueueItem[] {
  const idx = items.findIndex((row) => row.queueItemId === queueItemId)
  if (idx === -1) return items
  const moved = items[idx]
  if (!moved) return items
  const rest = items.filter((row) => row.queueItemId !== queueItemId)
  if (beforeQueueItemId === null) {
    return hasMorePages ? rest : [...rest, moved]
  }
  const targetIdx = rest.findIndex((row) => row.queueItemId === beforeQueueItemId)
  return targetIdx === -1 ? items : [...rest.slice(0, targetIdx), moved, ...rest.slice(targetIdx)]
}

export function isPermissionError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return /forbidden|denied|unauthorized|permission|not_allowed|access_denied|revoked|e2ee/.test(msg)
}

export function isUnknownOutcomeError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return /unconfirmed|unknown|timeout|timed out|closed|stale|disconnect/.test(msg)
}

const S3_EN = {
  modeLabel: 'Active turn send mode',
  modeQueue: 'Queue',
  modeSteer: 'Steer',
  modeInterrupt: 'Interrupt & send',
  actionQueue: 'Queue',
  actionSteer: 'Steer',
  actionInterrupt: 'Interrupt',
  boundTurnTitle: (turnId: string) => `Bound to active turn ${turnId.slice(0, 12)}`,
  queueToggle: 'Queue',
  queueTitle: 'Queued inputs',
  queueRefresh: 'Refresh',
  queueFirst: 'First',
  queueMore: 'Next page',
  queueLoading: 'Loading queue…',
  queueEmpty: 'Queue is empty.',
  queueNoPermission: 'No permission to access this queue.',
  queueLoadFailed: 'Could not load queue.',
  queueTagPaused: 'Paused',
  queueTagEditing: 'Editing',
  queueTagTruncated: 'Truncated',
  queueSendNow: 'Send now',
  queueSendingNow: 'Sending…',
  queueMoveUp: 'Move up',
  queueMoveDown: 'Move down',
  queueMoveEnd: 'Move to end',
  queueWithdraw: 'Withdraw',
  queueWithdrawing: 'Withdrawing…',
  queueWithdrawUnconfirmed: 'Withdraw not confirmed. Refresh queue to verify.',
  queueWithdrawUnknown: 'Outcome unconfirmed. Refresh queue to check.',
  queueWithdrawFailed: 'Could not withdraw item.',
  queueSendUnconfirmed: 'Immediate send not confirmed. Refresh queue to verify.',
  queueSendUnknown: 'Send outcome unconfirmed. Refresh queue before retrying.',
  queueSendFailed: 'Could not send queued item.',
  queueMoveUnconfirmed: 'Reorder not confirmed. Refresh queue to verify.',
  queueMoveUnknown: 'Reorder outcome unconfirmed. Refresh queue to check.',
  queueMoveFailed: 'Could not reorder queued item.'
}

const S3_ZH: typeof S3_EN = {
  modeLabel: '当前回合发送方式',
  modeQueue: '排队',
  modeSteer: '插话',
  modeInterrupt: '打断并发送',
  actionQueue: '排队',
  actionSteer: '插话',
  actionInterrupt: '打断发送',
  boundTurnTitle: (turnId: string) => `绑定当前回合 ${turnId.slice(0, 12)}`,
  queueToggle: '队列',
  queueTitle: '排队输入',
  queueRefresh: '刷新',
  queueFirst: '首页',
  queueMore: '下一页',
  queueLoading: '正在加载队列…',
  queueEmpty: '当前队列为空。',
  queueNoPermission: '无权限查看或操作此队列。',
  queueLoadFailed: '加载队列失败。',
  queueTagPaused: '已暂停',
  queueTagEditing: '编辑中',
  queueTagTruncated: '已截断',
  queueSendNow: '立即发送',
  queueSendingNow: '发送中…',
  queueMoveUp: '上移',
  queueMoveDown: '下移',
  queueMoveEnd: '移至末尾',
  queueWithdraw: '撤回',
  queueWithdrawing: '撤回中…',
  queueWithdrawUnconfirmed: '未确认撤回，请刷新队列核实。',
  queueWithdrawUnknown: '撤回结果未确认，请刷新核实。',
  queueWithdrawFailed: '撤回失败。',
  queueSendUnconfirmed: '未确认立即发送，请刷新队列核实。',
  queueSendUnknown: '发送结果未确认，请刷新核实，勿盲目重发。',
  queueSendFailed: '立即发送失败。',
  queueMoveUnconfirmed: '未确认移动，请刷新队列核实。',
  queueMoveUnknown: '移动结果未确认，请刷新核实。',
  queueMoveFailed: '移动队列项失败。'
}

export type S3Copy = typeof S3_EN

export function getS3Copy(copy: Copy): S3Copy {
  return copy.send === '发送' ? S3_ZH : S3_EN
}
