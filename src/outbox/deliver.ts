import type { Payload } from 'payload'
import type { MessageRequest, WhatsAppMessageDoc } from '../collections/messages.js'
import type { Runtime } from '../options.js'
import { type WhatsMateClient, WhatsMateError, type WhatsMateMessage } from '../client.js'
import { isoAfter, MESSAGES, RECONCILE_TASK, SEND_TASK, toDatabaseId } from '../runtime.js'
import { findOne, updateIf } from '../store.js'
import { forTenant } from '../tenants.js'

/**
 * When to look up a message's status, in seconds after the previous look. The first one also
 * settles `unknown` messages, so it must be well past the request timeout.
 */
export const CHECK_DELAYS = [120, 600, 3600, 21_600, 86_400]

export const queueCheck = async (
  payload: Payload,
  runtime: Runtime,
  message: Pick<WhatsAppMessageDoc, 'attempts' | 'id'>,
  check: number,
): Promise<void> => {
  const delay = CHECK_DELAYS[check]
  if (delay === undefined) return
  await payload.jobs.queue({
    // Internal work: Payload 4 checks `jobs.access.queue` unless told otherwise.
    overrideAccess: true,
    input: { attempt: message.attempts, check, messageId: String(message.id) },
    queue: runtime.queue,
    task: RECONCILE_TASK,
    waitUntil: new Date(Date.now() + delay * 1000),
  })
}

export const queueSend = async (
  payload: Payload,
  runtime: Runtime,
  message: Pick<WhatsAppMessageDoc, 'id' | 'nextAttemptAt'>,
): Promise<void> => {
  await payload.jobs.queue({
    // Internal work: Payload 4 checks `jobs.access.queue` unless told otherwise.
    overrideAccess: true,
    input: { messageId: String(message.id) },
    queue: runtime.queue,
    task: SEND_TASK,
    waitUntil: message.nextAttemptAt ? new Date(message.nextAttemptAt) : undefined,
  })
}

/** 30 seconds, doubling up to an hour. */
const backoffMs = (attempt: number) => Math.min(30_000 * 2 ** (attempt - 1), 3_600_000)

/** Looking up a contact sends nothing, so any failure here leaves the message certainly unsent. */
const contactFor = async (client: WhatsMateClient, phone: string, account?: string) => {
  try {
    return (await client.findContact(phone)) ?? (await client.createContact(phone, account))
  } catch (error) {
    if (error instanceof WhatsMateError && error.outcome === 'unknown') {
      throw new WhatsMateError(`Contact lookup failed: ${error.message}`, {
        code: 'contact_lookup_failed',
        outcome: 'not_sent',
        retryable: true,
      })
    }
    throw error
  }
}

const send = async (
  client: WhatsMateClient,
  request: MessageRequest,
): Promise<WhatsMateMessage> => {
  if (request.kind === 'template') return client.sendTemplate(request)
  const contact = await contactFor(client, request.phone, request.account)
  return client.sendText({ account: request.account, contactId: contact.id, text: request.text })
}

export type DeliveryResult = 'accepted' | 'failed' | 'retrying' | 'skipped' | 'unknown'

/** Sends one queued message. Safe to run twice: only one run can claim an attempt. */
export const deliverMessage = async (
  payload: Payload,
  shared: Runtime,
  messageId: string,
): Promise<DeliveryResult> => {
  if (!shared.enabled) return 'skipped'
  const id = toDatabaseId(payload, messageId)
  const message = await findOne<WhatsAppMessageDoc>({ payload }, MESSAGES, { id: { equals: id } })
  if (message?.status !== 'queued' || !message.request) return 'skipped'
  if (message.nextAttemptAt && Date.parse(message.nextAttemptAt) > Date.now()) return 'skipped'
  const runtime = await forTenant(payload, shared, message.tenantKey)

  // Claim the attempt as `unknown` before calling the server. If this worker dies mid-request,
  // the message is already in the state that gets checked instead of sent again.
  const attempts = message.attempts + 1
  const claimed = await updateIf<WhatsAppMessageDoc>(
    payload,
    MESSAGES,
    {
      and: [
        { id: { equals: id } },
        { status: { equals: 'queued' } },
        { attempts: { equals: message.attempts } },
      ],
    },
    {
      attempts,
      errorCode: null,
      errorMessage: null,
      lastAttemptAt: new Date().toISOString(),
      nextAttemptAt: null,
      status: 'unknown',
      statusCheckedAt: null,
    },
  )
  if (!claimed) return 'skipped'

  const settle = (data: Partial<WhatsAppMessageDoc>) =>
    updateIf<WhatsAppMessageDoc>(
      payload,
      MESSAGES,
      {
        and: [
          { id: { equals: id } },
          { status: { equals: 'unknown' } },
          { attempts: { equals: attempts } },
        ],
      },
      data,
    )

  // Queued before sending for the same reason. If it cannot be queued, nothing has been sent.
  try {
    await queueCheck(payload, runtime, claimed, 0)
  } catch (error) {
    await settle({ attempts: message.attempts, status: 'queued' })
    throw error
  }

  try {
    const remote = await send(runtime.client, message.request)
    await settle({
      acceptedAt: new Date().toISOString(),
      contactId: remote.contact_id,
      remoteId: remote.id,
      request: null,
      status: 'accepted',
    })
    return 'accepted'
  } catch (error) {
    if (!(error instanceof WhatsMateError)) throw error
    const details = { errorCode: error.code, errorMessage: error.message }
    if (error.outcome === 'unknown') {
      await settle(details)
      return 'unknown'
    }
    if (!error.retryable || attempts >= runtime.maxAttempts) {
      await settle({ ...details, request: null, status: 'failed' })
      return 'failed'
    }
    const queued = await settle({
      ...details,
      nextAttemptAt: isoAfter(error.retryAfterMs ?? backoffMs(attempts)),
      status: 'queued',
    })
    if (queued) await queueSend(payload, runtime, queued)
    return 'retrying'
  }
}
