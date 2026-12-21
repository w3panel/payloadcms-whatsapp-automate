import type { Endpoint, PayloadRequest } from 'payload'
import type { WhatsAppEventDoc } from '../collections/events.js'
import type { WhatsAppEvent } from '../events.js'
import type { Runtime } from '../options.js'
import { sha256Hex, verifyWebhookSignature } from '../crypto.js'
import { json, readBody } from '../http.js'
import { maskPhone } from '../privacy.js'
import { EVENTS, PROCESS_EVENT_TASK } from '../runtime.js'
import { createOnce } from '../store.js'
import { forTenant, routeTenant, tenantScoped } from '../tenants.js'

const MAX_BODY_BYTES = 1024 * 1024
/** Stops an old signed event from being replayed after its record has been deleted. */
const MAX_AGE_MS = 24 * 3_600_000

const parseEvent = (body: ArrayBuffer): undefined | WhatsAppEvent => {
  try {
    const { data, event, timestamp } = JSON.parse(new TextDecoder().decode(body))
    const valid =
      typeof event === 'string' &&
      /^[\w.-]{1,100}$/.test(event) &&
      typeof timestamp === 'string' &&
      Number.isFinite(Date.parse(timestamp)) &&
      typeof data === 'object' &&
      data !== null &&
      !Array.isArray(data)
    return valid ? { data, timestamp, type: event } : undefined
  } catch {
    return undefined
  }
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined

/**
 * Stores a signed event and queues its handler. The server gives up after about 6 seconds.
 * With the `tenants` option, `/webhook/<tenant>` takes each tenant's events with its own secret.
 */
export const webhookEndpoints = (shared: Runtime): Endpoint[] =>
  [
    '/whatsapp-automate/webhook',
    ...(shared.tenants ? ['/whatsapp-automate/webhook/:tenant'] : []),
  ].map((path) => ({ method: 'post', path, handler: async (req) => receive(shared, req) }))

const receive = async (shared: Runtime, req: PayloadRequest): Promise<Response> => {
  {
    const tenant = routeTenant(req)
    if (tenant === null) return json({ error: 'Not found' }, 404)
    const runtime = await forTenant(req.payload, shared, tenant)
    // For a tenant, the same answer as a wrong secret, so outsiders cannot list tenants.
    if (!runtime.webhookSecret) {
      return tenant
        ? json({ error: 'Invalid signature' }, 401)
        : json({ error: 'Webhook is not configured' }, 503)
    }
    const body = await readBody(req, MAX_BODY_BYTES)
    if (!body) return json({ error: 'Body is too large' }, 413)
    const signature = req.headers.get('x-webhook-signature')
    if (!(await verifyWebhookSignature(body, signature, runtime.webhookSecret))) {
      return json({ error: 'Invalid signature' }, 401)
    }
    const event = parseEvent(body)
    if (!event) return json({ error: 'Invalid event' }, 400)
    if (Math.abs(Date.now() - Date.parse(event.timestamp)) > MAX_AGE_MS) {
      return json({ error: 'Event is too old' }, 400)
    }

    // Events have no ID. A message event happens once per message; for others, the server's
    // retries repeat the exact body.
    const messageId = text(event.data.message_id)
    const phone = text(event.data.contact_phone)
    const { payload } = req
    const { created, doc } = await createOnce<WhatsAppEventDoc>({ payload }, EVENTS, 'eventKey', {
      attempts: 0,
      contactPhone: phone && (runtime.logging.phoneNumbers ? phone : maskPhone(phone)),
      event: event.type,
      eventKey: tenantScoped(
        tenant,
        messageId && event.type.startsWith('message.')
          ? `${event.type}:${messageId}`
          : `${event.type}:${await sha256Hex(body)}`,
      ),
      messageId,
      payload: event,
      status: 'received',
      tenantKey: tenant,
    })
    // An event stored by an earlier request that then failed may have no job yet.
    if (created || (doc.status === 'received' && doc.attempts === 0)) {
      await payload.jobs.queue({
        // Internal work: Payload 4 checks `jobs.access.queue` unless told otherwise.
        overrideAccess: true,
        input: { eventId: String(doc.id) },
        queue: runtime.queue,
        task: PROCESS_EVENT_TASK,
      })
    }
    return json({ duplicate: !created, ok: true })
  }
}
