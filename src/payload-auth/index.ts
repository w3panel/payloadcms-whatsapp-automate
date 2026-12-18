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
import { checkWhatsAppVerification, startWhatsAppVerification } from '../verify/core.js'
import { describeDevice } from '../verify/device.js'

export type WhatsAppPayloadAuthOptions = {
  /** The auth collection people sign in to. Default: the admin user collection. */
  collection?: string
  /** How a proven number is stored on the user. Default `+` and digits. */
  formatPhone?: (digits: string) => string
  /** Field holding the number. Added to the collection when it has none. Default `phoneNumber`. */
  phoneField?: string
  /** Field marking the number as proven. Added when missing. Default `phoneNumberVerified`. */
  verifiedField?: string
}

const PROVEN = 'whatsappNumberProven'
const MAX_BODY_BYTES = 4096

const hasField = (fields: Field[], name: string): boolean =>
  fields.some((field) => 'name' in field && field.name === name)

const attempt = async (
  req: PayloadRequest,
): Promise<undefined | { id: string; pollToken: string; purpose?: unknown }> => {
  const body = await readBody(req, MAX_BODY_BYTES)
  if (!body) return undefined
  try {
    const { id, pollToken, purpose } = JSON.parse(new TextDecoder().decode(body) || '{}')
    return { id: String(id ?? ''), pollToken: String(pollToken ?? ''), purpose }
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
 * - `POST /api/whatsapp-automate/auth/start` with `{ purpose: 'sign-in' | 'link' }`
 * - `POST /api/whatsapp-automate/auth/status` with `{ id, pollToken }`. A sign-in ends here, in
 *   `signed_in` with Payload's auth cookie set, or `no_account`
 * - `POST /api/whatsapp-automate/auth/link` with `{ id, pollToken }`, for the signed-in user
 */
export const whatsappPayloadAuth =
  (options: WhatsAppPayloadAuthOptions = {}): Plugin =>
  (config: Config): Config => {
    const slug = options.collection ?? config.admin?.user ?? 'users'
    const phoneField = options.phoneField ?? 'phoneNumber'
    const verifiedField = options.verifiedField ?? 'phoneNumberVerified'
    const formatPhone = options.formatPhone ?? ((digits: string) => `+${digits}`)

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
        const started = await startWhatsAppVerification({
          device: describeDevice(req.headers.get('user-agent')),
          payload: req.payload,
          purpose: body.purpose,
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
        if (state.status !== 'verified') return json({ status: state.status })
        // A link waits for the person to see the number and agree.
        if (state.purpose === 'link') {
          return json({ phone: maskPhone(state.phone), status: 'verified' })
        }

        const claimed = await checkWhatsAppVerification({ ...mine, claim: true, payload })
        if (claimed.status !== 'verified') return json({ status: claimed.status })
        const collectionConfig = payload.collections[slug]!.config
        // Read straight from the database, as Payload's login does, to have the sessions too.
        let user = (await payload.db.findOne({
          collection: slug,
          req,
          where: {
            and: [
              { [phoneField]: { equals: formatPhone(claimed.phone) } },
              { [verifiedField]: { equals: true } },
            ],
          },
          // oxlint-disable-next-line typescript/no-explicit-any
        })) as any
        if (!user) return json({ status: 'no_account' })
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
        const response = json({ exp, status: 'signed_in' })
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

        const phone = formatPhone(claimed.phone)
        const holders = await payload.find({
          collection: slug,
          depth: 0,
          overrideAccess: true,
          pagination: false,
          req,
          where: { [phoneField]: { equals: phone } },
        })
        for (const holder of holders.docs as Record<string, unknown>[]) {
          if (String(holder.id) === String(user.id)) continue
          if (holder[verifiedField] === true) return json({ status: 'number_in_use' })
          // Typed in on another account but never proven there, so it gives way to the proof.
          await payload.update({
            id: holder.id as number | string,
            collection: slug,
            data: { [phoneField]: null },
            overrideAccess: true,
            req,
          })
        }
        await payload.update({
          id: user.id,
          collection: slug,
          context: { [PROVEN]: true },
          data: { [phoneField]: phone, [verifiedField]: true },
          overrideAccess: true,
          req,
        })
        return json({ phone: maskPhone(claimed.phone), status: 'linked' })
      },
    }

    return {
      ...config,
      collections: config.collections!.map((item) => (item.slug === slug ? collection : item)),
      endpoints: [...(config.endpoints ?? []), start, status, link],
    }
  }
