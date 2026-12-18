import type { WhatsAppVerificationPurpose } from '../collections/verifications.js'

type Result<T> = { issues: { message: string; path: string[] }[] } | { value: T }

/**
 * A Standard Schema written by hand, so the plugin needs no schema library. better-auth reads
 * the request body type from it, which is what types the client's calls.
 */
const schema = <T>(validate: (value: Record<string, unknown>) => Result<T>) => ({
  '~standard': {
    types: undefined as unknown as { input: T; output: T },
    validate: (value: unknown): Result<T> => validate((value ?? {}) as Record<string, unknown>),
    vendor: 'payloadcms-whatsapp-automate',
    version: 1 as const,
  },
})

const required = (path: string) => ({ issues: [{ message: 'Required', path: [path] }] })

export const startBody = schema<{ purpose: WhatsAppVerificationPurpose }>(({ purpose }) =>
  purpose === 'sign-in' || purpose === 'link'
    ? { value: { purpose } }
    : { issues: [{ message: 'Must be "sign-in" or "link"', path: ['purpose'] }] },
)

export type AttemptBody = { id: string; pollToken: string }

export const attemptBody = schema<AttemptBody>(({ id, pollToken }) => {
  if (typeof id !== 'string' || !id) return required('id')
  if (typeof pollToken !== 'string' || !pollToken) return required('pollToken')
  return { value: { id, pollToken } }
})

/** What `/whatsapp/status` answers. */
export type WhatsAppStatusReply =
  | { phone: string; status: 'linked' | 'verified' }
  | {
      status:
        | 'claimed'
        | 'number_in_use'
        | 'expired'
        | 'no_account'
        | 'pending'
        | 'received'
        | 'rejected'
        | 'signed_in'
        | 'unknown'
    }
