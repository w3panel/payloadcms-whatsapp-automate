import type { Payload, PayloadRequest } from 'payload'
import { toDatabaseId } from '../runtime.js'

export type LinkWhatsAppNumberArgs = {
  /** The auth collection. Default `users`. */
  collection?: string
  /** Passed to the updates, for hooks that guard the fields. */
  context?: Record<string, unknown>
  /** How a proven number is stored on the user. Default `+` and digits. */
  formatPhone?: (digits: string) => string
  payload: Payload
  /** The proven number: digits with the country code, without `+`. */
  phone: string
  /** Field holding the number. Default `phoneNumber`. */
  phoneField?: string
  req?: PayloadRequest
  userId: number | string
  /** Field marking the number as proven. Default `phoneNumberVerified`. */
  verifiedField?: string
}

export type LinkWhatsAppNumberResult = 'linked' | 'number_in_use'

/**
 * Puts a proven WhatsApp number on an account. A number proven on another account stays there.
 * One only typed in on another account, never proven, gives way to the proof.
 *
 * Safe to call again: the same number on the same account is `linked` again.
 */
export const linkWhatsAppNumber = async ({
  collection = 'users',
  context,
  formatPhone = (digits) => `+${digits}`,
  payload,
  phone,
  phoneField = 'phoneNumber',
  req,
  userId,
  verifiedField = 'phoneNumberVerified',
}: LinkWhatsAppNumberArgs): Promise<LinkWhatsAppNumberResult> => {
  const number = formatPhone(phone)
  const holders = await payload.find({
    collection,
    depth: 0,
    overrideAccess: true,
    pagination: false,
    req,
    where: { [phoneField]: { equals: number } },
  })
  for (const holder of holders.docs as Record<string, unknown>[]) {
    if (String(holder.id) === String(userId)) continue
    if (holder[verifiedField] === true) return 'number_in_use'
    await payload.update({
      id: holder.id as number | string,
      collection,
      context,
      data: { [phoneField]: null },
      overrideAccess: true,
      req,
    })
  }
  await payload.update({
    id: toDatabaseId(payload, String(userId)),
    collection,
    context,
    data: { [phoneField]: number, [verifiedField]: true },
    overrideAccess: true,
    req,
  })
  return 'linked'
}

/** Whether the account now holds this number as proven. */
export const hasWhatsAppNumber = async ({
  collection = 'users',
  formatPhone = (digits) => `+${digits}`,
  payload,
  phone,
  phoneField = 'phoneNumber',
  req,
  userId,
  verifiedField = 'phoneNumberVerified',
}: Omit<LinkWhatsAppNumberArgs, 'context'>): Promise<boolean> => {
  const { totalDocs } = await payload.count({
    collection,
    overrideAccess: true,
    req,
    where: {
      and: [
        { id: { equals: toDatabaseId(payload, String(userId)) } },
        { [phoneField]: { equals: formatPhone(phone) } },
        { [verifiedField]: { equals: true } },
      ],
    },
  })
  return totalDocs > 0
}
