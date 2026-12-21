import type { BetterAuthPlugin } from 'better-auth'
import type { Payload } from 'payload'
import { APIError, createAuthEndpoint, getSessionFromCtx } from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import { maskPhone } from '../privacy.js'
import {
  checkWhatsAppVerification,
  isReturnUrl,
  startWhatsAppVerification,
} from '../verify/core.js'
import { describeDevice } from '../verify/device.js'
import { signUpSettings, type WhatsAppSignUpOption } from '../verify/signup.js'
import { attemptBody, startBody, type WhatsAppStatusReply } from './schema.js'

export type { WhatsAppStatusReply } from './schema.js'

export type WhatsAppAuthOptions = {
  /** The Payload instance that has the `whatsappAutomate` plugin with `verification` set. */
  getPayload: () => Payload | Promise<Payload>
  /** User field holding the number. Default `phoneNumber`, as better-auth's phone plugin names it. */
  phoneField?: string
  /** How a proven number is stored on the user. Default `+` and digits. */
  formatPhone?: (digits: string) => string
  /**
   * Creates the account on a first sign-in with an unknown number. On by default; `false`, or
   * `WHATSAPP_SIGN_UP=false` in the environment, answers `no_account` instead.
   */
  signUp?: WhatsAppSignUpOption
  /** User field that marks the number as proven. Default `phoneNumberVerified`. */
  verifiedField?: string
}

type UserRow = Record<string, unknown> & { id: string }

/**
 * Sign in with WhatsApp, and add a WhatsApp number to a signed-in account, for better-auth.
 *
 * The browser calls `start`, shows the link, and polls `status`. A sign-in completes inside
 * `status`, which sets the session cookie for the browser that started. A link is finished by
 * the sender's YES when the `verification.onLink` option is set (usually to
 * `linkWhatsAppNumber`), and `status` then answers `linked` or `number_in_use`. Without it, a
 * link stops at `verified` and the page completes it with `link`.
 *
 * An account is found only by a number already proven on it. A number nobody has proven gets a
 * new account, unless `signUp` is off, when it is answered with `no_account`.
 */
export const whatsappAuth = (options: WhatsAppAuthOptions) => {
  const phoneField = options.phoneField ?? 'phoneNumber'
  const verifiedField = options.verifiedField ?? 'phoneNumberVerified'
  const formatPhone = options.formatPhone ?? ((digits: string) => `+${digits}`)
  const signUp = signUpSettings(options.signUp)

  return {
    id: 'whatsapp',
    endpoints: {
      startWhatsApp: createAuthEndpoint(
        '/whatsapp/start',
        { body: startBody, method: 'POST' },
        async (ctx) => {
          const { purpose, returnTo } = ctx.body
          const session = purpose === 'link' ? await getSessionFromCtx(ctx) : null
          if (purpose === 'link' && !session) throw new APIError('UNAUTHORIZED')
          // Only a trusted origin is linked in the replies, as for better-auth's own callbacks.
          if (returnTo && (!isReturnUrl(returnTo) || !ctx.context.isTrustedOrigin(returnTo))) {
            throw new APIError('BAD_REQUEST', { message: 'returnTo must be a trusted origin' })
          }
          const started = await startWhatsAppVerification({
            device: describeDevice(ctx.headers?.get('user-agent') ?? null),
            payload: await options.getPayload(),
            purpose,
            returnTo,
            userId: session?.user.id,
          })
          return ctx.json(started)
        },
      ),

      whatsAppStatus: createAuthEndpoint(
        '/whatsapp/status',
        { body: attemptBody, method: 'POST' },
        async (ctx): Promise<WhatsAppStatusReply> => {
          const payload = await options.getPayload()
          const mine = ctx.body
          const state = await checkWhatsAppVerification({ ...mine, payload })
          // A link the sender's YES already finished, or one this page finished earlier.
          if (
            state.status === 'claimed' &&
            state.purpose === 'link' &&
            state.phone &&
            state.userId
          ) {
            const holders = await ctx.context.adapter.findMany<UserRow>({
              model: 'user',
              where: [
                { field: 'id', value: state.userId },
                { field: phoneField, value: formatPhone(state.phone) },
                { field: verifiedField, value: true },
              ],
              limit: 1,
            })
            return ctx.json(
              holders.length > 0
                ? { phone: maskPhone(state.phone), status: 'linked' as const }
                : { status: 'number_in_use' as const },
            )
          }
          if (state.status !== 'verified') return ctx.json({ status: state.status })
          // Only when the YES could not finish it: the page asks the person and calls `link`.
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
          let user = users[0]
          const newAccount = !user
          if (!user) {
            // An app that closed sign-up keeps it closed unless this plugin is told otherwise.
            const closed = ctx.context.options.emailAndPassword?.disableSignUp === true
            if (!signUp.enabled || (closed && !signUp.explicit)) {
              return ctx.json({ status: 'no_account' as const })
            }
            const phone = formatPhone(claimed.phone)
            let created: undefined | UserRow
            try {
              created = (await ctx.context.internalAdapter.createUser(
                {
                  email: signUp.email(claimed.phone),
                  emailVerified: false,
                  name: signUp.name(claimed.phone),
                },
                // Named to better-auth's `validateUserInfo` gate, which can still refuse it.
                { method: 'whatsapp' },
              )) as UserRow
              // Only now do accounts that typed the number in, never proving it, give it up.
              const holders = await ctx.context.adapter.findMany<UserRow>({
                model: 'user',
                where: [{ field: phoneField, value: phone }],
              })
              for (const holder of holders) {
                await ctx.context.internalAdapter.updateUser(holder.id, { [phoneField]: null })
              }
              user = (await ctx.context.internalAdapter.updateUser(created.id, {
                [phoneField]: phone,
                [verifiedField]: true,
              })) as UserRow
            } catch (error) {
              ctx.context.logger.error('Could not create an account for a WhatsApp sign-in', error)
              if (created) {
                await ctx.context.internalAdapter.deleteUser(created.id).catch(() => undefined)
              }
              return ctx.json({ status: 'sign_up_failed' as const })
            }
          }
          const session = await ctx.context.internalAdapter.createSession(user.id)
          if (!session) throw new APIError('INTERNAL_SERVER_ERROR')
          await setSessionCookie(ctx, { session, user: user as never })
          return ctx.json(
            newAccount
              ? { newAccount: true, status: 'signed_in' as const }
              : { status: 'signed_in' as const },
          )
        },
      ),

      linkWhatsApp: createAuthEndpoint(
        '/whatsapp/link',
        { body: attemptBody, method: 'POST' },
        async (ctx) => {
          const session = await getSessionFromCtx(ctx)
          if (!session) throw new APIError('UNAUTHORIZED')
          const payload = await options.getPayload()
          const mine = ctx.body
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
            if (holder[verifiedField] === true)
              return ctx.json({ status: 'number_in_use' as const })
            // Typed in on another account but never proven there, so it gives way to the proof.
            await ctx.context.internalAdapter.updateUser(holder.id, { [phoneField]: null })
          }
          await ctx.context.internalAdapter.updateUser(session.user.id, {
            [phoneField]: phone,
            [verifiedField]: true,
          })
          return ctx.json({ phone: maskPhone(claimed.phone), status: 'linked' as const })
        },
      ),
    },
  } satisfies BetterAuthPlugin
}
