import type { Payload, PayloadRequest } from 'payload'
import type {
  MessageRequest,
  WhatsAppMessageDoc,
  WhatsAppMessageStatus,
} from '../collections/messages.js'
import { maskPhone, normalizePhone, WhatsAppInputError } from '../privacy.js'
import { getRuntime, MESSAGES, SEND_TASK } from '../runtime.js'
import { createOnce } from '../store.js'
import { forTenant, resolveTenant, tenantScoped } from '../tenants.js'

type SendArgs = {
  /** WhatsApp account on the server. Overrides `connection.account`. */
  account?: string
  /**
   * Identifies this message for good. A second call with the same key returns the first message
   * and sends nothing, whatever its content or status. Keep personal data out of it.
   */
  idempotencyKey: string
  payload: Payload
  /** Pass it inside hooks and endpoints: the message is then saved in the same transaction. */
  req?: PayloadRequest
  /**
   * Sends from this tenant's account, with the `tenants` option. Default: the tenant of `req`.
   * An idempotency key is unique within its tenant.
   */
  tenant?: string
  /** Phone number in any common format. */
  to: string
}

type Values = Record<string, number | string>

export type SendWhatsAppTemplateArgs = SendArgs & {
  /** Values for dynamic URL buttons, by button index. */
  buttonParams?: Values
  /** Value for a variable in a text header. `params` is used when it is empty. */
  headerParams?: Values
  /** Values by name, or by position: `{ '1': 'Asha' }`. */
  params?: Values
  template: string
}

export type SendWhatsAppTextArgs = SendArgs & { text: string }

export type SendWhatsAppResult =
  | { created: boolean; id: number | string; status: WhatsAppMessageStatus }
  | { created: false; id: null; status: 'disabled' }

const toStrings = (values: undefined | Values): Record<string, string> | undefined =>
  values && Object.fromEntries(Object.entries(values).map(([name, value]) => [name, String(value)]))

const required = (value: string, name: string, maxLength: number): string => {
  const trimmed = String(value ?? '').trim()
  if (!trimmed || trimmed.length > maxLength) {
    throw new WhatsAppInputError(`${name} must have between 1 and ${maxLength} characters`)
  }
  return trimmed
}

const enqueue = async (args: SendArgs, message: object): Promise<SendWhatsAppResult> => {
  const { payload, req } = args
  const shared = getRuntime(payload)
  const idempotencyKey = required(args.idempotencyKey, 'idempotencyKey', 255)
  if (shared.tenants && idempotencyKey.includes('|')) {
    // `|` separates a tenant from its keys, so a key with one could land on another tenant's.
    throw new WhatsAppInputError('idempotencyKey must not contain "|" when tenants are used')
  }
  const tenant = await resolveTenant(shared, args.tenant, req)
  const runtime = await forTenant(payload, shared, tenant)
  const request = {
    ...message,
    account: args.account?.trim() || runtime.account,
    phone: normalizePhone(args.to, runtime.defaultCountryCode),
  } as MessageRequest
  if (!runtime.enabled) return { created: false, id: null, status: 'disabled' }

  const { created, doc } = await createOnce<WhatsAppMessageDoc>(
    { payload, req },
    MESSAGES,
    'idempotencyKey',
    {
      account: request.account,
      attempts: 0,
      content: runtime.logging.messageText
        ? request.kind === 'text'
          ? request.text
          : JSON.stringify(request.params ?? {})
        : undefined,
      idempotencyKey: tenantScoped(tenant, idempotencyKey),
      kind: request.kind,
      recipient: runtime.logging.phoneNumbers ? request.phone : maskPhone(request.phone),
      request,
      status: 'queued',
      template: request.kind === 'template' ? request.template : undefined,
      tenantKey: tenant,
    },
  )
  if (created) {
    await payload.jobs.queue({
      // Internal work: Payload 4 checks `jobs.access.queue` unless told otherwise.
      overrideAccess: true,
      input: { messageId: String(doc.id) },
      queue: runtime.queue,
      req,
      task: SEND_TASK,
    })
  }
  return { created, id: doc.id, status: doc.status }
}

/** Queues an approved template message. Throws `WhatsAppInputError` when the input is invalid. */
export const sendWhatsAppTemplate = async (
  args: SendWhatsAppTemplateArgs,
): Promise<SendWhatsAppResult> =>
  enqueue(args, {
    buttonParams: toStrings(args.buttonParams),
    headerParams: toStrings(args.headerParams),
    kind: 'template',
    params: toStrings(args.params),
    template: required(args.template, 'template', 512),
  })

/**
 * Queues a text message. WhatsApp delivers these only within 24 hours of the customer's last
 * message. Throws `WhatsAppInputError` when the input is invalid.
 */
export const sendWhatsAppText = async (args: SendWhatsAppTextArgs): Promise<SendWhatsAppResult> =>
  enqueue(args, { kind: 'text', text: required(args.text, 'text', 4096) })
