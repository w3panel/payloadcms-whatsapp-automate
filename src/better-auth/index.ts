import type { BetterAuthPlugin } from 'better-auth'
import type { Payload } from 'payload'
import { APIError, createAuthEndpoint, getSessionFromCtx } from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import { maskPhone } from '../privacy.js'
import { checkWhatsAppVerification, startWhatsAppVerification } from '../verify/core.js'

export type WhatsAppAuthOptions = {
  /** The Payload instance that has the `whatsappAutomate` plugin with `verification` set. */
  getPayload: () => Payload | Promise<Payload>
  /** User field holding the number. Default `phoneNumber`, as better-auth's phone plugin names it. */
  phoneField?: string
  /** How a proven number is stored on the user. Default `+` and digits. */
  formatPhone?: (digits: string) => string
  /** User field that marks the number as proven. Default `phoneNumberVerified`. */
  verifiedField?: string
}

type UserRow = Record<string, unknown> & { id: string }

/** "Chrome on Windows" from a User-Agent, for the confirmation message. Rough on purpose. */
const describeDevice = (userAgent: null | string): string | undefined => {
  if (!userAgent) return undefined
  const browser = /Edg\//.test(userAgent)
    ? 'Edge'
    : /OPR\//.test(userAgent)
      ? 'Opera'
      : /Firefox\//.test(userAgent)
        ? 'Firefox'
        : /Chrome\//.test(userAgent)
          ? 'Chrome'
          : /Safari\//.test(userAgent)
            ? 'Safari'
            : undefined
  const system = /iPhone|iPad/.test(userAgent)
    ? 'iPhone or iPad'
    : /Android/.test(userAgent)
      ? 'Android'
      : /Windows/.test(userAgent)
        ? 'Windows'
        : /Mac OS X/.test(userAgent)
          ? 'Mac'
          : /Linux/.test(userAgent)
            ? 'Linux'
            : undefined
  if (browser && system) return `${browser} on ${system}`
  return browser ?? system
}

const attempt = (body: unknown): { id: string; pollToken: string } => {
  const { id, pollToken } = (body ?? {}) as Record<string, unknown>
  if (typeof id !== 'string' || typeof pollToken !== 'string') {
    throw new APIError('BAD_REQUEST', { message: 'id and pollToken are required' })
  }
  return { id, pollToken }
}

/**
 * Sign in with WhatsApp, and add a WhatsApp number to a signed-in account, for better-auth.
 *
 * The browser calls `start`, shows the link, and polls `status`. A sign-in completes inside
 * `status`, which sets the session cookie for the browser that started. A link stops at
 * `verified` so the page can show the number, and completes with `link`.
 *
 * An account is found only by a number already proven on it. A number nobody has is answered
 * with `no_account`: creating accounts is left to the app.
 */
export const whatsappAuth = (options: WhatsAppAuthOptions) => {
  const phoneField = options.phoneField ?? 'phoneNumber'
  const verifiedField = options.verifiedField ?? 'phoneNumberVerified'
  const formatPhone = options.formatPhone ?? ((digits: string) => `+${digits}`)

  return {
    id: 'whatsapp',
    endpoints: {
      startWhatsApp: createAuthEndpoint('/whatsapp/start', { method: 'POST' }, async (ctx) => {
        const purpose = (ctx.body as { purpose?: unknown } | undefined)?.purpose
        if (purpose !== 'sign-in' && purpose !== 'link') {
          throw new APIError('BAD_REQUEST', { message: 'purpose must be "sign-in" or "link"' })
        }
        const session = purpose === 'link' ? await getSessionFromCtx(ctx) : null
        if (purpose === 'link' && !session) throw new APIError('UNAUTHORIZED')
        const started = await startWhatsAppVerification({
          device: describeDevice(ctx.headers?.get('user-agent') ?? null),
          payload: await options.getPayload(),
          purpose,
          userId: session?.user.id,
        })
        return ctx.json(started)
      }),

      whatsAppStatus: createAuthEndpoint('/whatsapp/status', { method: 'POST' }, async (ctx) => {
        const payload = await options.getPayload()
        const mine = attempt(ctx.body)
        const state = await checkWhatsAppVerification({ ...mine, payload })
        if (state.status !== 'verified') return ctx.json({ status: state.status })
        // A link waits for the person to see the number and agree.
        if (state.purpose === 'link') {
          return ctx.json({ phone: maskPhone(state.phone), status: 'verified' as const })
        }

        const claimed = await checkWhatsAppVerification({ ...mine, claim: true, payload })
        if (claimed.status !== 'verified') return ctx.json({ status: claimed.status })
        const users = await ctx.context.adapter.findMany<UserRow>({
          model: 'user',
          where: [
            { field: phoneField, value: formatPhone(claimed.phone) },
            { field: verifiedField, value: true },
          ],
          limit: 1,
        })
        const user = users[0]
        if (!user) return ctx.json({ status: 'no_account' as const })
        const session = await ctx.context.internalAdapter.createSession(user.id)
        if (!session) throw new APIError('INTERNAL_SERVER_ERROR')
        await setSessionCookie(ctx, { session, user: user as never })
        return ctx.json({ status: 'signed_in' as const })
      }),

      linkWhatsApp: createAuthEndpoint('/whatsapp/link', { method: 'POST' }, async (ctx) => {
        const session = await getSessionFromCtx(ctx)
        if (!session) throw new APIError('UNAUTHORIZED')
        const payload = await options.getPayload()
        const mine = attempt(ctx.body)
        const state = await checkWhatsAppVerification({ ...mine, payload })
        if (state.status !== 'verified') return ctx.json({ status: state.status })
        // Only the account that started it, so a leaked token cannot move the number elsewhere.
        if (state.purpose !== 'link' || state.userId !== String(session.user.id)) {
          throw new APIError('FORBIDDEN')
        }
        const claimed = await checkWhatsAppVerification({ ...mine, claim: true, payload })
        if (claimed.status !== 'verified') return ctx.json({ status: claimed.status })

        const phone = formatPhone(claimed.phone)
        const holders = await ctx.context.adapter.findMany<UserRow>({
          model: 'user',
          where: [{ field: phoneField, value: phone }],
        })
        for (const holder of holders) {
          if (holder.id === session.user.id) continue
          if (holder[verifiedField] === true) return ctx.json({ status: 'number_in_use' as const })
          // Typed in on another account but never proven there, so it gives way to the proof.
          await ctx.context.internalAdapter.updateUser(holder.id, { [phoneField]: null })
        }
        await ctx.context.internalAdapter.updateUser(session.user.id, {
          [phoneField]: phone,
          [verifiedField]: true,
        })
        return ctx.json({ phone: maskPhone(claimed.phone), status: 'linked' as const })
      }),
    },
  } satisfies BetterAuthPlugin
}
