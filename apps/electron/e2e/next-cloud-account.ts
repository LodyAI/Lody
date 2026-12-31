import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 25000 }
const OTHER_MEMBER_SENTINEL = 'other-member-k6-sentinel'

export interface NextCloudAccountE2eOptions {
  workspaceId: string
  email: string
  consoleLines?: string[]
}

/**
 * Verifies K6 read-only account queries (`accountProfile`, `accountEntitlement`,
 * `accountUsage`) through the real `CloudAccountDetails` UI and `MessagePort`
 * boundary. Confirms no unmasked email, no other member's usage sentinel, and
 * no write/billing actions cross the renderer boundary.
 */
export async function verifyNextCloudAccount(
  page: Page,
  options: NextCloudAccountE2eOptions
): Promise<void> {
  const { workspaceId, email, consoleLines } = options

  await page.evaluate(
    ({ rawEmail, sentinel }) => {
      const post = MessagePort.prototype.postMessage
      const ports = new WeakSet<MessagePort>()
      const lifetime = new AbortController()
      const pending = new Map<unknown, string>()
      const seen = new Set<string>()
      const requested: string[] = []
      const replies: Record<string, string> = {}
      let exposed = false
      const forbiddenKeys =
        /^(?:userId|token|session|password|cookie|byUser|image|portalUrl|checkoutUrl)$/i
      const inspect = (value: unknown): void => {
        if (typeof value === 'string') {
          if ((rawEmail && value.includes(rawEmail)) || value.includes(sentinel)) {
            exposed = true
          }
          return
        }
        if (!value || typeof value !== 'object') return
        for (const [key, item] of Object.entries(value)) {
          if (forbiddenKeys.test(key)) exposed = true
          inspect(item)
        }
      }
      Reflect.set(document, '__cloudAccountBoundary', () => ({
        exposed,
        requested: [...requested],
        seen: [...seen],
        replies
      }))
      const wrapped: typeof post = function (
        this: MessagePort,
        ...args: [
          message: Parameters<typeof post>[0],
          transfer?: Transferable[] | StructuredSerializeOptions
        ]
      ) {
        const packet = args[0]
        const command = packet?.params?.command
        const op = command?.action === 'nextCloud' ? String(command.payload?.op ?? '') : ''
        if (
          op === 'accountProfile' ||
          op === 'accountEntitlement' ||
          op === 'accountUsage' ||
          op === 'createCheckoutSession' ||
          op === 'createBillingPortalSession'
        ) {
          if (op === 'createCheckoutSession' || op === 'createBillingPortalSession') {
            exposed = true
          }
          inspect(command.payload)
          requested.push(op)
          pending.set(packet.id, op)
          if (!ports.has(this)) {
            ports.add(this)
            this.addEventListener(
              'message',
              ({ data }) => {
                const reqOp = pending.get(data?.id)
                if (!reqOp || data?.type !== 'rpc-response') return
                pending.delete(data.id)
                inspect(data)
                const reply = data.result?.reply?.data
                if (reply?.value) {
                  replies[reqOp] = 'ok'
                  seen.add(reqOp)
                } else {
                  // Never include a raw transport error or server payload in test output.
                  const code = reply?.error
                  replies[reqOp] = [
                    'unsupported',
                    'unauthorized',
                    'unconfirmed',
                    'invalidRequest',
                    'closed',
                    'stale',
                    'busy',
                    'budgetTooSmall'
                  ].includes(code)
                    ? code
                    : 'unknown'
                }
              },
              { signal: lifetime.signal }
            )
          }
        }
        return Reflect.apply(post, this, args)
      }
      Reflect.set(document, '__cloudAccountRestore', () => {
        lifetime.abort()
        MessagePort.prototype.postMessage = post
        Reflect.deleteProperty(document, '__cloudAccountBoundary')
        Reflect.deleteProperty(document, '__cloudAccountRestore')
      })
      MessagePort.prototype.postMessage = wrapped
    },
    { rawEmail: email, sentinel: OTHER_MEMBER_SENTINEL }
  )

  try {
    const requireReply = async (op: string, expected: 'ok' | 'unsupported') => {
      await expect
        .poll(
          () =>
            page.evaluate(
              (key) => Reflect.get(document, '__cloudAccountBoundary')().replies[key],
              op
            ),
          wait
        )
        .toBeDefined()
      const code = await page.evaluate(
        (key) => Reflect.get(document, '__cloudAccountBoundary')().replies[key],
        op
      )
      expect(code, `K6 ${op} reply`).toBe(expected)
    }
    const toggle = page.getByTestId('next-cloud-account-details-toggle')
    await expect(toggle).toBeVisible(wait)
    await expect(page.getByTestId('next-cloud-account-details')).toHaveCount(0)

    // Opening the panel must not auto-fetch any K6 endpoint.
    await toggle.click()
    const panel = page.getByTestId('next-cloud-account-details')
    await expect(panel).toBeVisible(wait)
    await expect(panel).toHaveAttribute('data-workspace-id', workspaceId)
    const beforeClick = await page.evaluate(
      () => Reflect.get(document, '__cloudAccountBoundary')() as { requested: string[] }
    )
    expect(beforeClick.requested).toEqual([])

    // Profile: masked email only, raw email never exposed.
    await page.getByTestId('next-cloud-account-load-profile').click()
    await requireReply('accountProfile', 'ok')
    const profileEl = page.getByTestId('next-cloud-account-profile')
    await expect(profileEl).toBeVisible(wait)
    expect(await profileEl.evaluate((el) => el.textContent?.includes('***@'))).toBe(true)

    // DesktopHost declares Billing and the fixture requires actual membership.
    await page.getByTestId('next-cloud-account-load-entitlement').click()
    await requireReply('accountEntitlement', 'ok')
    const entitlementEl = page.getByTestId('next-cloud-account-entitlement')
    const errorEl = page.getByTestId('next-cloud-account-details-error')
    await expect(entitlementEl).toBeVisible(wait)
    await expect(entitlementEl).toContainText('plus')
    await expect(entitlementEl).toContainText('stripe')

    // This trusted DesktopHost profile does not declare UsageAnalytics. Even
    // a server with a working endpoint cannot grant the renderer that capability.
    const rangeSelect = page.getByTestId('next-cloud-account-usage-range')
    await rangeSelect.selectOption('week')
    await expect(rangeSelect).toHaveValue('week')
    await page.getByTestId('next-cloud-account-load-usage').click()
    await requireReply('accountUsage', 'unsupported')
    const usageEl = page.getByTestId('next-cloud-account-usage')
    await expect(errorEl).toHaveAttribute('data-error', 'unsupported', wait)
    await expect(usageEl).toHaveCount(0)

    const boundary = await page.evaluate(
      () =>
        Reflect.get(document, '__cloudAccountBoundary')() as {
          exposed: boolean
          requested: string[]
          seen: string[]
        }
    )
    expect(
      boundary.exposed,
      'Unmasked email, other member, or forbidden billing field crossed boundary'
    ).toBe(false)
    expect(boundary.requested).toEqual(['accountProfile', 'accountEntitlement', 'accountUsage'])
    expect(boundary.seen).toEqual(['accountProfile', 'accountEntitlement'])

    const domLeaked = await page.evaluate(
      ({ rawEmail, sentinel }) => {
        const body = document.body.textContent ?? ''
        return (rawEmail.length > 0 && body.includes(rawEmail)) || body.includes(sentinel)
      },
      { rawEmail: email, sentinel: OTHER_MEMBER_SENTINEL }
    )
    expect(domLeaked, 'K6 account UI leaked raw email or other member sentinel').toBe(false)
    if (consoleLines) {
      const logLeaked = consoleLines.some(
        (line) => (email.length > 0 && line.includes(email)) || line.includes(OTHER_MEMBER_SENTINEL)
      )
      expect(logLeaked, 'Renderer console leaked raw email or other member sentinel').toBe(false)
    }

    await toggle.click()
    await expect(panel).toHaveCount(0)
    await toggle.click()
    await expect(panel).toBeVisible(wait)
    await expect(profileEl).toHaveCount(0)
    await expect(entitlementEl).toHaveCount(0)
    await expect(errorEl).toHaveCount(0)
    await toggle.click()
  } finally {
    await page
      .evaluate(() => {
        const restore = Reflect.get(document, '__cloudAccountRestore') as (() => void) | undefined
        restore?.()
      })
      .catch(() => undefined)
  }
}
