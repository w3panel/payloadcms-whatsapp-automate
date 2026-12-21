import type { Payload, PayloadRequest, Where } from 'payload'
import type {
  WhatsAppVerificationDoc,
  WhatsAppVerificationPurpose,
} from '../collections/verifications.js'
import type { Runtime } from '../options.js'
import { sha256Hex } from '../crypto.js'
import { normalizePhone, WhatsAppInputError } from '../privacy.js'
import { getRuntime, isoAfter, toDatabaseId, VERIFICATIONS } from '../runtime.js'
import { findOne, updateIf } from '../store.js'
import { forTenant, resolveTenant } from '../tenants.js'

// No 0, O, 1 or I: a code may be read aloud or retyped. 32 symbols, so a byte maps evenly.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 8

const encoder = new TextEncoder()
const hash = (value: string) => sha256Hex(encoder.encode(value).buffer as ArrayBuffer)

const randomCode = (): string =>
  [...crypto.getRandomValues(new Uint8Array(CODE_LENGTH))]
    .map((byte) => ALPHABET[byte & 31])
    .join('')

export const randomToken = (): string =>
  [...crypto.getRandomValues(new Uint8Array(32))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')

type Verification = NonNullable<Runtime['verification']>

const settings = (payload: Payload): Verification => {
  const { enabled, verification } = getRuntime(payload)
  if (!enabled || !verification) throw new Error('WhatsApp verification is not configured')
  return verification
}

const action = (purpose: WhatsAppVerificationPurpose, appName: string): string =>
  purpose === 'link' ? `connect this WhatsApp number to ${appName}` : `sign in to ${appName}`

export type StartWhatsAppVerificationArgs = {
  /** Shown to the sender when they are asked to confirm, such as "Chrome on Windows". */
  device?: string
  payload: Payload
  /** `link` adds the number to `userId`'s account. `sign-in` finds the account by number. */
  purpose: WhatsAppVerificationPurpose
  req?: PayloadRequest
  /**
   * The page to come back to, such as the sign-in page. The replies in WhatsApp link to it, so
   * a person on a phone taps once to return to the site. An absolute `http` or `https` URL that
   * your app chose: never take it from a request unchecked.
   */
  returnTo?: string
  /**
   * The tenant whose business number the code is sent to, with the `tenants` option. Default:
   * the tenant of `req`. Only a message to that tenant's number can prove the code.
   */
  tenant?: string
  /** The signed-in user, for `link`. */
  userId?: number | string
}

export type StartWhatsAppVerificationResult = {
  /** What the person sends on WhatsApp. Show it in case the link can't be opened. */
  code: string
  expiresAt: string
  id: string
  /** Opens WhatsApp with the message filled in. Missing when `verification.number` is not set. */
  link?: string
  message: string
  /** Proves a later call comes from the browser that started. Keep it out of URLs and logs. */
  pollToken: string
}

/**
 * Starts proving a WhatsApp number. The person sends `message` to the business number, and the
 * number it arrives from is the proven one. Nothing is sent to them, so this costs nothing and
 * works on a number connected by QR, which cannot send templates.
 */
export const startWhatsAppVerification = async ({
  device,
  payload,
  purpose,
  req,
  returnTo,
  tenant: named,
  userId,
}: StartWhatsAppVerificationArgs): Promise<StartWhatsAppVerificationResult> => {
  const { appName, prefix, ttlMs } = settings(payload)
  const shared = getRuntime(payload)
  const tenant = await resolveTenant(shared, named, req)
  const number = (await forTenant(payload, shared, tenant)).verification?.number
  if (purpose === 'link' && userId === undefined) {
    throw new Error('Linking a WhatsApp number needs the signed-in user')
  }
  if (returnTo !== undefined && !isReturnUrl(returnTo)) {
    throw new WhatsAppInputError('returnTo must be an absolute http or https URL')
  }
  const code = `${prefix}-${randomCode()}`
  const pollToken = randomToken()
  const expiresAt = isoAfter(ttlMs)
  const doc = await payload.create({
    collection: VERIFICATIONS,
    data: {
      codeHash: await hash(code),
      device: device?.slice(0, 80),
      expiresAt,
      pollHash: await hash(pollToken),
      purpose,
      // The parser's own form, so the reply holds exactly one link.
      returnTo: returnTo === undefined ? undefined : new URL(returnTo).href,
      status: 'pending',
      tenantKey: tenant,
      userId: userId === undefined ? undefined : String(userId),
    },
    depth: 0,
    overrideAccess: true,
    req,
  })
  const message = `${code} is my code to ${action(purpose, appName)}.`
  return {
    id: String(doc.id),
    code,
    expiresAt,
    link: number ? `https://wa.me/${number}?text=${encodeURIComponent(message)}` : undefined,
    message,
    pollToken,
  }
}

export type ReceiveWhatsAppMessageArgs = {
  /** The sender's contact ID on the server, kept with the result. */
  contactId?: string
  payload: Payload
  /** The sender's number as the server reports it. Never one the sender typed. */
  phone: string
  /** The tenant whose number received the message, with the `tenants` option. */
  tenant?: string
  text: string
}

export type ReceiveWhatsAppMessageResult = {
  /** False when the message has nothing to do with verification, so the chatbot should answer. */
  handled: boolean
  /** What to send back to the sender. */
  reply?: string
}

const INVALID =
  'That code is not valid or has expired. Please start again on the website to get a new one.'
/** Whether a URL can be linked in a reply: absolute, `http` or `https`, and not too long. */
export const isReturnUrl = (value: string): boolean => {
  // The URL parser drops line breaks and tabs, so text after a URL would still pass. Such a
  // value must never reach a message sent from the business number.
  // oxlint-disable-next-line no-control-regex
  if (value.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(value) || !URL.canParse(value)) {
    return false
  }
  const { protocol } = new URL(value)
  return protocol === 'https:' || protocol === 'http:'
}

const DONE = 'Confirmed. Go back to your browser to continue.'

/** A reply, with the way back to the site when the attempt has one. */
const withReturn = (reply: string, attempt: Pick<WhatsAppVerificationDoc, 'returnTo'>): string =>
  attempt.returnTo ? `${reply}\n\nGo back: ${attempt.returnTo}` : reply

/**
 * What to tell the sender once their number is proven. A link is finished here when the app
 * gave `onLink`, so the sender has nothing left to do. A sign-in always ends in the browser,
 * which is where the session has to land.
 */
const finish = async (
  payload: Payload,
  { appName, onLink }: Verification,
  attempt: Pick<WhatsAppVerificationDoc, 'id' | 'purpose' | 'returnTo' | 'tenantKey' | 'userId'>,
  phone: string,
): Promise<string> => {
  if (attempt.purpose !== 'link' || !onLink || !attempt.userId) return withReturn(DONE, attempt)
  let result: 'linked' | 'number_in_use'
  try {
    result = await onLink({
      payload,
      phone,
      tenant: attempt.tenantKey || undefined,
      userId: attempt.userId,
    })
  } catch (error) {
    // The attempt stays `verified`, so the page that started it can still finish the link.
    payload.logger.error({ err: error, msg: 'Could not link a verified WhatsApp number' })
    return withReturn(DONE, attempt)
  }
  await updateIf<WhatsAppVerificationDoc>(
    payload,
    VERIFICATIONS,
    { and: [{ id: { equals: attempt.id } }, { status: { equals: 'verified' } }] },
    { status: 'claimed' },
  )
  return withReturn(
    result === 'linked'
      ? `Done. This WhatsApp number is now connected to ${appName}.`
      : `This WhatsApp number is already connected to another ${appName} account, so nothing was changed.`,
    attempt,
  )
}

/**
 * Looks at one incoming WhatsApp message. A message with a code proves the sender's number for
 * that attempt. With `confirm` on, the sender is first told what the code does and must reply
 * YES, which stops someone being talked into sending a stranger's code.
 *
 * With `onLink` set, a link is completed here and the sender is told so.
 *
 * Safe to call again for the same message: the answer is the same.
 */
export const receiveWhatsAppMessage = async ({
  contactId,
  payload,
  phone,
  tenant,
  text,
}: ReceiveWhatsAppMessageArgs): Promise<ReceiveWhatsAppMessageResult> => {
  const verification = settings(payload)
  const { appName, confirm, prefix } = verification
  const code = new RegExp(`(?:^|[^A-Z0-9])(${prefix}-[A-Z2-9]{${CODE_LENGTH}})(?![A-Z0-9])`, 'i')
    .exec(text)?.[1]
    ?.toUpperCase()
  const word = text
    .trim()
    .toLowerCase()
    .replace(/[.!\s]+$/, '')
  const answer = /^(yes|y|confirm)$/.test(word) ? 'yes' : /^(no|n|cancel)$/.test(word) ? 'no' : null
  if (!code && !answer) return { handled: false }

  let sender: string
  try {
    sender = normalizePhone(phone, getRuntime(payload).defaultCountryCode)
  } catch {
    // WhatsApp can hide a number behind an ID. Without the number there is nothing to prove.
    if (!code) return { handled: false }
    return {
      handled: true,
      reply: 'We could not read your WhatsApp number, so we cannot verify it from this chat.',
    }
  }
  const now = new Date().toISOString()

  if (code) {
    const found = await findOne<WhatsAppVerificationDoc>({ payload }, VERIFICATIONS, {
      codeHash: { equals: await hash(code) },
    })
    // A code works only on the number of the tenant that started it.
    if (!found || (found.tenantKey || undefined) !== tenant || found.expiresAt <= now) {
      return { handled: true, reply: INVALID }
    }
    const prompt =
      `You are about to ${action(found.purpose, appName)}` +
      `${found.device ? ` on ${found.device}` : ''}. Reply YES to confirm. ` +
      'If you did not start this yourself, reply NO.'

    if (found.status === 'pending') {
      const updated = await updateIf<WhatsAppVerificationDoc>(
        payload,
        VERIFICATIONS,
        { and: [{ id: { equals: found.id } }, { status: { equals: 'pending' } }] },
        { contactId, phone: sender, status: confirm ? 'received' : 'verified' },
      )
      if (updated) {
        return {
          handled: true,
          reply: confirm ? prompt : await finish(payload, verification, found, sender),
        }
      }
    }
    // The same message again, or a second one from the same sender.
    const current =
      (await findOne<WhatsAppVerificationDoc>({ payload }, VERIFICATIONS, {
        id: { equals: found.id },
      })) ?? found
    if (current.phone !== sender) return { handled: true, reply: INVALID }
    if (current.status === 'received') return { handled: true, reply: prompt }
    if (current.status === 'verified' || current.status === 'claimed') {
      return { handled: true, reply: withReturn(DONE, current) }
    }
    return { handled: true, reply: INVALID }
  }

  const { docs } = await payload.find({
    collection: VERIFICATIONS,
    depth: 0,
    limit: 1,
    overrideAccess: true,
    pagination: false,
    sort: '-updatedAt',
    where: {
      and: [
        { phone: { equals: sender } },
        { status: { equals: 'received' } },
        tenant ? { tenantKey: { equals: tenant } } : { tenantKey: { exists: false } },
        { expiresAt: { greater_than: now } },
      ],
    },
  })
  const waiting = docs[0] as undefined | WhatsAppVerificationDoc
  // An ordinary "yes" in a chat, with nothing waiting for it.
  if (!waiting) return { handled: false }
  const updated = await updateIf<WhatsAppVerificationDoc>(
    payload,
    VERIFICATIONS,
    { and: [{ id: { equals: waiting.id } }, { status: { equals: 'received' } }] },
    { status: answer === 'yes' ? 'verified' : 'rejected' },
  )
  if (!updated) return { handled: false }
  return {
    handled: true,
    reply:
      answer === 'yes'
        ? await finish(payload, verification, waiting, sender)
        : 'Cancelled. Nothing was changed and nobody was signed in.',
  }
}

export type CheckWhatsAppVerificationArgs = {
  /**
   * Uses the result up: the first call that finds it `verified` gets the phone number, and every
   * later one gets `claimed`. Claim before signing someone in, so a result works once.
   */
  claim?: boolean
  id: string
  payload: Payload
  pollToken: string
}

export type CheckWhatsAppVerificationResult =
  | {
      /** Digits with the country code, without `+`. */
      phone: string
      purpose: WhatsAppVerificationPurpose
      status: 'verified'
      /** The tenant that started it, with the `tenants` option. */
      tenant?: string
      userId?: string
    }
  | {
      /** For a link, so the page can tell whether the number was added. */
      phone?: string
      purpose?: WhatsAppVerificationPurpose
      status: 'claimed'
      tenant?: string
      userId?: string
    }
  | { status: 'expired' | 'pending' | 'received' | 'rejected' | 'unknown' }

/** Reads where an attempt stands, for the browser that started it. */
export const checkWhatsAppVerification = async ({
  claim = false,
  id,
  payload,
  pollToken,
}: CheckWhatsAppVerificationArgs): Promise<CheckWhatsAppVerificationResult> => {
  settings(payload)
  if (!/^[\w-]{1,64}$/.test(id) || !/^[\da-f]{64}$/.test(pollToken)) return { status: 'unknown' }
  const databaseId = toDatabaseId(payload, id)
  if (typeof databaseId === 'number' && !Number.isSafeInteger(databaseId)) {
    return { status: 'unknown' }
  }
  // Both must match in the query, so a wrong token learns nothing about the attempt.
  const mine: Where[] = [
    { id: { equals: databaseId } },
    { pollHash: { equals: await hash(pollToken) } },
  ]
  const found = await findOne<WhatsAppVerificationDoc>({ payload }, VERIFICATIONS, { and: mine })
  if (!found) return { status: 'unknown' }
  if (found.status === 'rejected') return { status: 'rejected' }
  if (found.status === 'claimed') {
    return {
      phone: found.phone ?? undefined,
      purpose: found.purpose,
      status: 'claimed',
      tenant: found.tenantKey || undefined,
      userId: found.userId ?? undefined,
    }
  }
  if (found.expiresAt <= new Date().toISOString()) return { status: 'expired' }
  if (found.status !== 'verified' || !found.phone) {
    return { status: found.status === 'received' ? 'received' : 'pending' }
  }
  if (claim) {
    const claimed = await updateIf<WhatsAppVerificationDoc>(
      payload,
      VERIFICATIONS,
      { and: [...mine, { status: { equals: 'verified' } }] },
      { status: 'claimed' },
    )
    if (!claimed) return { status: 'claimed' }
  }
  return {
    phone: found.phone,
    purpose: found.purpose,
    status: 'verified',
    tenant: found.tenantKey || undefined,
    userId: found.userId ?? undefined,
  }
}
