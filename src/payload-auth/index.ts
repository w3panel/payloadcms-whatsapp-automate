import {
  type CollectionBeforeChangeHook,
  type CollectionConfig,
  type Config,
  type Endpoint,
  type Field,
  generatePayloadCookie,
  getFieldsToSign,
  jwtSign,
  type PayloadRequest,
  type Plugin,
} from 'payload'
import { addSessionToUser } from 'payload/shared'
import { json, readBody } from '../http.js'
import { maskPhone } from '../privacy.js'
import {
  checkWhatsAppVerification,
  isReturnUrl,
  randomToken,
  startWhatsAppVerification,
} from '../verify/core.js'
import { describeDevice } from '../verify/device.js'
import { signUpSettings, type WhatsAppSignUpOption } from '../verify/signup.js'
import { hasWhatsAppNumber, linkWhatsAppNumber } from '../verify/link.js'
import { PLUGIN_SLUG } from '../runtime.js'
import type { Runtime } from '../options.js'

export type WhatsAppPayloadAuthOptions = {
  /** The auth collection people sign in to. Default: the admin user collection. */
  collection?: string
  /** How a proven number is stored on the user. Default `+` and digits. */
  formatPhone?: (digits: string) => string
  /** Field holding the number. Added to the collection when it has none. Default `phoneNumber`. */
  phoneField?: string
  /**
   * Creates the account on a first sign-in with an unknown number, with a random password
   * nobody knows. On by default; `false`, or `WHATSAPP_SIGN_UP=false` in the environment,
   * answers `no_account` instead. In the admin user collection, whose accounts Payload trusts
   * by default, it is off unless this option turns it on.
   */
  signUp?: WhatsAppSignUpOption
  /** Field marking the number as proven. Added when missing. Default `phoneNumberVerified`. */
  verifiedField?: string
}

const PROVEN = 'whatsappNumberProven'
const MAX_BODY_BYTES = 4096

/**
 * A page of this site to link in the replies: on the `serverURL` or an origin in `csrf`. Not
 * the origin the request came to, which a Host header can set. Anything else could send
 * people to another site.
 */
const ownPage = (req: PayloadRequest, value: unknown): string | undefined | false => {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || !isReturnUrl(value)) return false
  const { config } = req.payload
  const origins = [config.serverURL, ...(config.csrf ?? [])]
    .filter((origin): origin is string => typeof origin === 'string' && URL.canParse(origin))
    .map((origin) => new URL(origin).origin)
  return origins.includes(new URL(value).origin) ? value : false
}

const hasField = (fields: Field[], name: string): boolean =>
  fields.some((field) => 'name' in field && field.name === name)

const attempt = async (
  req: PayloadRequest,
): Promise<
  undefined | { id: string; pollToken: string; purpose?: unknown; returnTo?: unknown }
> => {
  const body = await readBody(req, MAX_BODY_BYTES)
  if (!body) return undefined
  try {
    const { id, pollToken, purpose, returnTo } = JSON.parse(new TextDecoder().decode(body) || '{}')
    return { id: String(id ?? ''), pollToken: String(pollToken ?? ''), purpose, returnTo }
  } catch {
    return undefined
  }
}

/**
 * Sign in with WhatsApp, and add a WhatsApp number to a signed-in account, with Payload's own
 * auth. For projects on better-auth, use `./better-auth` instead.
 *
 * Add it after `whatsappAutomate`, which needs its `verification` option set:
 *
 * - `POST /api/whatsapp-automate/auth/start` with `{ purpose: 'sign-in' | 'link', returnTo? }`.
 *   `returnTo`, a page of this site, is linked in the WhatsApp replies
 * - `POST /api/whatsapp-automate/auth/status` with `{ id, pollToken }`. A sign-in ends here, in
 *   `signed_in` with Payload's auth cookie set, or `no_account`
 * - `POST /api/whatsapp-automate/auth/link` with `{ id, pollToken }`, for the signed-in user.
 *   Rarely needed: a link is finished when the sender replies YES, and `status` then answers
 *   `linked` or `number_in_use`
 */
export const whatsappPayloadAuth =
  (options: WhatsAppPayloadAuthOptions = {}): Plugin =>
  (config: Config): Config => {
    const slug = options.collection ?? config.admin?.user ?? 'users'
    const phoneField = options.phoneField ?? 'phoneNumber'
    const verifiedField = options.verifiedField ?? 'phoneNumberVerified'
    const formatPhone = options.formatPhone ?? ((digits: string) => `+${digits}`)
    const signUp = signUpSettings(options.signUp)
    // Payload's default access lets any account of the admin collection do everything.
    // Payload fills in `admin.user` only after plugins run: the first auth collection.
    const adminSlug =
      config.admin?.user ?? config.collections?.find((collection) => collection.auth)?.slug
    const mayCreate = signUp.enabled && (signUp.explicit || slug !== adminSlug)

    const fields = {
      collection: slug,
      context: { [PROVEN]: true },
      formatPhone,
      phoneField,
      verifiedField,
    }
    // A link is finished by the sender's YES, unless the app set its own way.
    const entry = config.custom?.[PLUGIN_SLUG] as { getRuntime?: () => Runtime } | undefined
    const verification = entry?.getRuntime?.().verification
    if (verification && !verification.onLink) {
      verification.onLink = ({ payload, phone, userId }) =>
        linkWhatsAppNumber({ ...fields, payload, phone, userId })
    }

    const target = config.collections?.find((collection) => collection.slug === slug)
    if (!target?.auth) {
      throw new Error(`payloadcms-whatsapp-automate: "${slug}" is not an auth collection`)
    }

    // Only this plugin may mark a number as proven, and a changed number is unproven again.
    const keepProofHonest: CollectionBeforeChangeHook = ({ context, data, originalDoc }) => {
      if (context[PROVEN]) return data
      const changed =
        data[phoneField] !== undefined && data[phoneField] !== originalDoc?.[phoneField]
      if (changed) return { ...data, [verifiedField]: false }
      if (data[verifiedField] === true && originalDoc?.[verifiedField] !== true) {
        return { ...data, [verifiedField]: false }
      }
      return data
    }

    const collection: CollectionConfig = {
      ...target,
      fields: [
        ...target.fields,
        ...(hasField(target.fields, phoneField)
          ? []
          : [{ name: phoneField, type: 'text', index: true, unique: true } satisfies Field]),
        ...(hasField(target.fields, verifiedField)
          ? []
          : [
              {
                name: verifiedField,
                type: 'checkbox',
                admin: { readOnly: true },
                defaultValue: false,
              } satisfies Field,
            ]),
      ],
      hooks: {
        ...target.hooks,
        beforeChange: [...(target.hooks?.beforeChange ?? []), keepProofHonest],
      },
    }

    const start: Endpoint = {
      method: 'post',
      path: '/whatsapp-automate/auth/start',
      handler: async (req) => {
        const body = await attempt(req)
        if (body?.purpose !== 'sign-in' && body?.purpose !== 'link') {
          return json({ error: 'purpose must be "sign-in" or "link"' }, 400)
        }
        const linking = body.purpose === 'link'
        if (linking && req.user?.collection !== slug) return json({ error: 'Unauthorized' }, 401)
        const returnTo = ownPage(req, body.returnTo)
        if (returnTo === false) return json({ error: 'returnTo must be a page of this site' }, 400)
        const started = await startWhatsAppVerification({
          device: describeDevice(req.headers.get('user-agent')),
          payload: req.payload,
          purpose: body.purpose,
          req,
          returnTo,
          userId: linking ? req.user!.id : undefined,
        })
        return json(started)
      },
    }

    const status: Endpoint = {
      method: 'post',
      path: '/whatsapp-automate/auth/status',
      handler: async (req) => {
        const { payload } = req
        const mine = await attempt(req)
        if (!mine) return json({ error: 'id and pollToken are required' }, 400)
        const state = await checkWhatsAppVerification({ ...mine, payload })
        // A link the sender's YES already finished, or one this page finished earlier.
        if (state.status === 'claimed' && state.purpose === 'link' && state.phone && state.userId) {
          const linked = await hasWhatsAppNumber({
            ...fields,
            payload,
            phone: state.phone,
            req,
            userId: state.userId,
          })
          return json(
            linked
              ? { phone: maskPhone(state.phone), status: 'linked' }
              : { status: 'number_in_use' },
          )
        }
        if (state.status !== 'verified') return json({ status: state.status })
        // Only when the YES could not finish it: the page asks the person and calls `link`.
        if (state.purpose === 'link') {
          return json({ phone: maskPhone(state.phone), status: 'verified' })
        }

        const claimed = await checkWhatsAppVerification({ ...mine, claim: true, payload })
        if (claimed.status !== 'verified') return json({ status: claimed.status })
        const collectionConfig = payload.collections[slug]!.config
        // Read straight from the database, as Payload's login does, to have the sessions too.
        // oxlint-disable-next-line typescript/no-explicit-any
        const findProven = async (): Promise<any> =>
          await payload.db.findOne({
            collection: slug,
            req,
            where: {
              and: [
                { [phoneField]: { equals: formatPhone(claimed.phone) } },
                { [verifiedField]: { equals: true } },
              ],
            },
          })
        let user = await findProven()
        const newAccount = !user
        if (!user) {
          if (!mayCreate) return json({ status: 'no_account' })
          let createdId: number | string | undefined
          try {
            const created = await payload.create({
              collection: slug,
              data: {
                email: signUp.email(claimed.phone),
                password: randomToken(),
                // A new account has no mail to verify: the proven number is its proof.
                ...(collectionConfig.auth.verify ? { _verified: true } : {}),
              },
              disableVerificationEmail: true,
              overrideAccess: true,
              req,
            })
            createdId = created.id
            // Only now do accounts that merely typed the number in give it up.
            const linked = await linkWhatsAppNumber({
              ...fields,
              payload,
              phone: claimed.phone,
              req,
              userId: created.id,
            })
            if (linked !== 'linked') throw new Error('The number is proven on another account')
          } catch (error) {
            payload.logger.error({
              err: error,
              msg: 'Could not create an account for a WhatsApp sign-in',
            })
            if (createdId !== undefined) {
              await payload
                .delete({ id: createdId, collection: slug, overrideAccess: true, req })
                .catch(() => undefined)
            }
            return json({ status: 'sign_up_failed' })
          }
          user = await findProven()
          if (!user) return json({ status: 'sign_up_failed' })
        }
        user.collection = slug
        user._strategy = 'local-jwt'

        const { sid } = await addSessionToUser({ collectionConfig, payload, req, user })
        for (const hook of collectionConfig.hooks?.beforeLogin ?? []) {
          user =
            (await hook({ collection: collectionConfig, context: req.context, req, user })) || user
        }
        const { exp, token } = await jwtSign({
          fieldsToSign: getFieldsToSign({ collectionConfig, email: user.email, sid, user }),
          secret: payload.secret,
          tokenExpiration: collectionConfig.auth.tokenExpiration,
        })
        req.user = user
        for (const hook of collectionConfig.hooks?.afterLogin ?? []) {
          user =
            (await hook({
              collection: collectionConfig,
              context: req.context,
              req,
              token,
              user,
            })) || user
        }
        const response = json({
          exp,
          status: 'signed_in',
          ...(newAccount ? { newAccount: true } : {}),
        })
        response.headers.set(
          'Set-Cookie',
          generatePayloadCookie({
            collectionAuthConfig: collectionConfig.auth,
            cookiePrefix: payload.config.cookiePrefix,
            token,
          }),
        )
        return response
      },
    }

    const link: Endpoint = {
      method: 'post',
      path: '/whatsapp-automate/auth/link',
      handler: async (req) => {
        const { payload, user } = req
        if (user?.collection !== slug) return json({ error: 'Unauthorized' }, 401)
        const mine = await attempt(req)
        if (!mine) return json({ error: 'id and pollToken are required' }, 400)
        const state = await checkWhatsAppVerification({ ...mine, payload })
        if (state.status !== 'verified') return json({ status: state.status })
        // Only the account that started it, so a leaked token cannot move the number elsewhere.
        if (state.purpose !== 'link' || state.userId !== String(user.id)) {
          return json({ error: 'Forbidden' }, 403)
        }
        const claimed = await checkWhatsAppVerification({ ...mine, claim: true, payload })
        if (claimed.status !== 'verified') return json({ status: claimed.status })

        const result = await linkWhatsAppNumber({
          ...fields,
          payload,
          phone: claimed.phone,
          req,
          userId: user.id,
        })
        if (result === 'number_in_use') return json({ status: 'number_in_use' })
        return json({ phone: maskPhone(claimed.phone), status: 'linked' })
      },
    }

    return {
      ...config,
      collections: config.collections!.map((item) => (item.slug === slug ? collection : item)),
      endpoints: [...(config.endpoints ?? []), start, status, link],
    }
  }
