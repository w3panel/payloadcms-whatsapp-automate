import type { Payload, PayloadRequest } from 'payload'
import type { WhatsAppEventDoc } from '../collections/events.js'
import type { WhatsAppMessageDoc } from '../collections/messages.js'
import type { WhatsAppMessageEventData } from '../events.js'
import type { Runtime } from '../options.js'
import { sendWhatsAppText } from '../outbox/enqueue.js'
import { applyRemoteStatus } from '../outbox/reconcile.js'
import { redact } from '../privacy.js'
import { EVENTS, MESSAGES, STALE_MS, toDatabaseId } from '../runtime.js'
import { findOne, updateIf } from '../store.js'
import { receiveWhatsAppMessage } from '../verify/core.js'

/** Replies to a verification code, or a YES/NO answer to one. Other messages are left alone. */
const answerVerification = async (
  payload: Payload,
  data: WhatsAppMessageEventData,
  req: PayloadRequest,
  tenant: string | undefined,
): Promise<void> => {
  if (data.direction === 'outgoing' || typeof data.content !== 'string') return
  const { handled, reply } = await receiveWhatsAppMessage({
    contactId: data.contact_id,
    payload,
    phone: data.contact_phone,
    tenant,
    text: data.content,
  })
  if (!handled || !reply) return
  await sendWhatsAppText({
    // One reply per incoming message, however often the event is retried.
    idempotencyKey: `verification-reply:${data.message_id}`,
    payload,
    req,
    tenant,
    text: reply,
    to: `+${data.contact_phone.replace(/\D/g, '')}`,
  })
}

/** Runs the app's handler for one stored event. Throws when it fails, so the job is retried. */
export const processEvent = async (
  payload: Payload,
  runtime: Runtime,
  eventId: string,
  req: PayloadRequest,
): Promise<'processed' | 'skipped'> => {
  if (!runtime.enabled) return 'skipped'
  const id = toDatabaseId(payload, eventId)
  const stored = await findOne<WhatsAppEventDoc>({ payload }, EVENTS, { id: { equals: id } })
  if (!stored?.payload || stored.status === 'processed') return 'skipped'

  const attempts = stored.attempts + 1
  const abandonedBefore = new Date(Date.now() - STALE_MS).toISOString()
  const claimed = await updateIf<WhatsAppEventDoc>(
    payload,
    EVENTS,
    {
      and: [
        { id: { equals: id } },
        { attempts: { equals: stored.attempts } },
        {
          or: [
            { status: { in: ['received', 'failed'] } },
            // Its worker died while handling it.
            { updatedAt: { less_than: abandonedBefore } },
          ],
        },
      ],
    },
    { attempts, status: 'processing' },
  )
  if (!claimed) return 'skipped'

  const finish = (data: Partial<WhatsAppEventDoc>) =>
    updateIf<WhatsAppEventDoc>(
      payload,
      EVENTS,
      { and: [{ id: { equals: id } }, { attempts: { equals: attempts } }] },
      data,
    )

  const event = stored.payload
  const tenant = stored.tenantKey || undefined
  try {
    if (event.type === 'message.sent') {
      const { message_id: remoteId } = event.data as WhatsAppMessageEventData
      const message = await findOne<WhatsAppMessageDoc>({ payload }, MESSAGES, {
        and: [
          { remoteId: { equals: remoteId } },
          tenant ? { tenantKey: { equals: tenant } } : { tenantKey: { exists: false } },
        ],
      })
      if (message) await applyRemoteStatus(payload, message, 'sent')
    }
    if (event.type === 'message.incoming' && runtime.verification?.autoReply) {
      await answerVerification(payload, event.data as WhatsAppMessageEventData, req, tenant)
    }
    const handler = Object.hasOwn(runtime.on, event.type) ? runtime.on[event.type] : undefined
    await handler?.({ event, payload, req, tenant })
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error))
    await finish({ errorMessage: message, status: 'failed' })
    // A new error: Payload logs it with its cause and stack, which could hold personal data.
    throw new Error(`WhatsApp event handler for "${event.type}" failed: ${message}`)
  }

  await finish({
    errorMessage: null,
    status: 'processed',
    ...(runtime.logging.messageText && runtime.logging.phoneNumbers ? {} : { payload: null }),
  })
  return 'processed'
}
