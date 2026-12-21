import type { Payload, Where } from 'payload'
import type {
  MessageRequest,
  WhatsAppMessageDoc,
  WhatsAppMessageStatus,
} from '../collections/messages.js'
import type { Runtime } from '../options.js'
import { WhatsMateError, type WhatsMateMessage } from '../client.js'
import { redact } from '../privacy.js'
import { MESSAGES, toDatabaseId } from '../runtime.js'
import { forTenant } from '../tenants.js'
import { findOne, updateIf } from '../store.js'
import { queueCheck, queueSend } from './deliver.js'

/** How far the server's clock may differ from ours when matching a message to an attempt. */
const CLOCK_TOLERANCE_MS = 120_000
/** A similar message this close before the attempt leaves doubt, so nothing is sent again. */
const DOUBT_WINDOW_MS = 3_600_000

const RANK: Record<string, number> = { accepted: 1, sent: 2, delivered: 3, read: 4, failed: 5 }

/** Moves a message forward to a status the server reported, never backward. */
export const applyRemoteStatus = async (
  payload: Payload,
  message: WhatsAppMessageDoc,
  status: string,
  error?: string,
): Promise<WhatsAppMessageStatus> => {
  const next = (status === 'pending' ? 'accepted' : status) as WhatsAppMessageStatus
  const earlier = Object.keys(RANK).filter((name) => RANK[name]! < (RANK[next] ?? 0))
  if (!earlier.length) return message.status
  const updated = await updateIf<WhatsAppMessageDoc>(
    payload,
    MESSAGES,
    { and: [{ id: { equals: message.id } }, { status: { in: earlier } }] },
    {
      status: next,
      ...(next === 'failed'
        ? { errorCode: 'delivery_failed', errorMessage: redact(error || 'Delivery failed') }
        : {}),
    },
  )
  return updated?.status ?? message.status
}

/** The body the server stores for a template message, or undefined when it has no such template. */
const renderTemplate = async (
  runtime: Runtime,
  request: Extract<MessageRequest, { kind: 'template' }>,
): Promise<string | undefined> => {
  const { templates } = await runtime.client.listTemplates({ limit: 100, search: request.template })
  return templates
    .find((template) => template.name === request.template)
    ?.body_content.replace(
      /\{\{\s*([^{}]+?)\s*\}\}/g,
      (placeholder, name: string) => request.params?.[name] ?? placeholder,
    )
}

type Finding =
  | { remote: WhatsMateMessage; result: 'found' }
  /** Nothing on the server can be this message, so it is safe to send. */
  | { result: 'not_sent' }
  /** Cannot tell. Sending again could reach the customer twice. */
  | { reason: string; result: 'unclear' }

/**
 * Looks for a message whose send had no clear answer. The server has no idempotency key, so
 * this compares recent outgoing messages and treats every doubt as "may have been sent".
 */
const findUnknown = async (
  payload: Payload,
  runtime: Runtime,
  message: WhatsAppMessageDoc,
): Promise<Finding> => {
  const request = message.request
  if (!request || !message.lastAttemptAt) return { reason: 'no request data', result: 'unclear' }

  // The server creates the contact before it records a message.
  const contact = await runtime.client.findContact(request.phone)
  if (!contact) return { result: 'not_sent' }

  const { hasMore, messages } = await runtime.client.listRecentMessages(contact.id)
  const attemptedAt = Date.parse(message.lastAttemptAt)
  const outgoing = messages.filter(
    (remote) =>
      remote.direction === 'outgoing' &&
      remote.message_type === request.kind &&
      Date.parse(remote.created_at) >= attemptedAt - DOUBT_WINDOW_MS,
  )

  const known = outgoing.length
    ? await payload.find({
        collection: MESSAGES,
        depth: 0,
        limit: outgoing.length,
        overrideAccess: true,
        pagination: false,
        where: {
          and: [
            { remoteId: { in: outgoing.map((remote) => remote.id) } },
            // Server IDs are unique only on one server, and tenants can use different ones.
            message.tenantKey
              ? { tenantKey: { equals: message.tenantKey } }
              : { tenantKey: { exists: false } },
          ],
        },
      })
    : { docs: [] }
  const knownIds = new Set((known.docs as unknown as WhatsAppMessageDoc[]).map((d) => d.remoteId))
  const unclaimed = outgoing.filter((remote) => !knownIds.has(remote.id))

  // A template comes back rendered and without its name. If ours would render differently than
  // expected, it must still count as possible, so every template message does.
  const expected = request.kind === 'text' ? request.text : await renderTemplate(runtime, request)
  const matches = (remote: WhatsMateMessage) =>
    expected !== undefined && remote.content?.body?.trim() === expected.trim()
  const possible = request.kind === 'text' ? unclaimed.filter(matches) : unclaimed

  if (!possible.length) {
    const oldest = messages[0]
    const reachesBack =
      !hasMore || (oldest && Date.parse(oldest.created_at) < attemptedAt - DOUBT_WINDOW_MS)
    return reachesBack
      ? { result: 'not_sent' }
      : { reason: 'too many newer messages to be sure', result: 'unclear' }
  }

  const [match, ...others] = possible.filter(matches)
  const sameTime =
    match && Math.abs(Date.parse(match.created_at) - attemptedAt) <= CLOCK_TOLERANCE_MS
  if (!sameTime || others.length) {
    return { reason: 'similar messages exist on the server', result: 'unclear' }
  }
  return { remote: match, result: 'found' }
}

const settleUnknown = async (
  payload: Payload,
  runtime: Runtime,
  message: WhatsAppMessageDoc,
): Promise<WhatsAppMessageStatus> => {
  const finding = await findUnknown(payload, runtime, message)
  const where: Where = {
    and: [
      { id: { equals: message.id } },
      { status: { equals: 'unknown' } },
      { attempts: { equals: message.attempts } },
    ],
  }
  if (finding.result === 'found') {
    const { remote } = finding
    const accepted = await updateIf<WhatsAppMessageDoc>(payload, MESSAGES, where, {
      acceptedAt: remote.created_at,
      contactId: remote.contact_id,
      errorCode: null,
      errorMessage: null,
      remoteId: remote.id,
      request: null,
      status: 'accepted',
    })
    if (!accepted) return message.status
    return applyRemoteStatus(payload, accepted, remote.status, remote.error_message)
  }

  if (finding.result === 'unclear') {
    await updateIf<WhatsAppMessageDoc>(payload, MESSAGES, where, {
      errorCode: 'unconfirmed',
      errorMessage: `Not sent again: ${finding.reason}`,
    })
    return 'unknown'
  }

  const retry = message.attempts < runtime.maxAttempts
  const updated = await updateIf<WhatsAppMessageDoc>(
    payload,
    MESSAGES,
    where,
    retry
      ? { nextAttemptAt: null, status: 'queued' }
      : {
          errorCode: 'not_sent',
          errorMessage: 'The server has no record of this message',
          request: null,
          status: 'failed',
        },
  )
  if (updated && retry) await queueSend(payload, runtime, updated)
  return updated?.status ?? message.status
}

/** Reads one message's status from the server, and looks again later until it is final. */
export const checkMessage = async (
  payload: Payload,
  shared: Runtime,
  input: { attempt: number; check: number; messageId: string },
): Promise<'skipped' | WhatsAppMessageStatus> => {
  if (!shared.enabled) return 'skipped'
  const message = await findOne<WhatsAppMessageDoc>({ payload }, MESSAGES, {
    id: { equals: toDatabaseId(payload, input.messageId) },
  })
  // A newer attempt has its own checks.
  if (!message || message.attempts !== input.attempt) return 'skipped'
  const runtime = await forTenant(payload, shared, message.tenantKey)

  // Marked first, so the maintenance run leaves messages alone that already have checks.
  await updateIf<WhatsAppMessageDoc>(
    payload,
    MESSAGES,
    { id: { equals: message.id } },
    { statusCheckedAt: new Date().toISOString() },
  )

  let status = message.status
  try {
    if (status === 'unknown') {
      status = await settleUnknown(payload, runtime, message)
    } else if ((status === 'accepted' || status === 'sent') && message.contactId) {
      const { messages } = await runtime.client.listRecentMessages(message.contactId)
      const remote = messages.find((candidate) => candidate.id === message.remoteId)
      if (remote) {
        status = await applyRemoteStatus(payload, message, remote.status, remote.error_message)
      }
    }
  } catch (error) {
    // The server is unreachable or refused: nothing was learned, so look again later.
    if (!(error instanceof WhatsMateError)) throw error
    payload.logger.warn({
      code: error.code,
      msg: 'WhatsApp status check failed',
      tenant: message.tenantKey ?? undefined,
    })
  }
  if (status === 'unknown' || status === 'accepted' || status === 'sent') {
    await queueCheck(payload, runtime, message, input.check + 1)
  }
  return status
}
