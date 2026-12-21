import type { Payload, Where } from 'payload'
import type { WhatsAppEventDoc } from './collections/events.js'
import type { WhatsAppMessageDoc } from './collections/messages.js'
import type { Runtime } from './options.js'
import { queueCheck, queueSend } from './outbox/deliver.js'
import {
  EVENTS,
  isoAfter,
  MESSAGES,
  PROCESS_EVENT_TASK,
  STALE_MS,
  VERIFICATIONS,
} from './runtime.js'
import { updateIf } from './store.js'

const BATCH = 50
const DAY_MS = 86_400_000

const findStale = async <TDoc>(payload: Payload, collection: string, where: Where) =>
  (
    await payload.find({
      collection,
      depth: 0,
      limit: BATCH,
      overrideAccess: true,
      pagination: false,
      sort: 'updatedAt',
      where: { and: [{ updatedAt: { less_than: isoAfter(-STALE_MS) } }, where] },
    })
  ).docs as TDoc[]

/**
 * Maintenance: gives records whose job was lost a new one, and deletes old records. Each record
 * is touched first, so the next run does not queue it again straight away.
 */
export const sweep = async (payload: Payload, runtime: Runtime): Promise<void> => {
  if (!runtime.enabled) return
  const touch = (collection: string, doc: { id: number | string; updatedAt: string }) =>
    updateIf(
      payload,
      collection,
      { and: [{ id: { equals: doc.id } }, { updatedAt: { equals: doc.updatedAt } }] },
      {},
    )

  const unsent = await findStale<WhatsAppMessageDoc>(payload, MESSAGES, {
    and: [
      { status: { equals: 'queued' } },
      {
        or: [
          { nextAttemptAt: { exists: false } },
          { nextAttemptAt: { less_than: isoAfter(-STALE_MS) } },
        ],
      },
    ],
  })
  for (const message of unsent) {
    if (await touch(MESSAGES, message)) await queueSend(payload, runtime, message)
  }

  const unchecked = await findStale<WhatsAppMessageDoc>(payload, MESSAGES, {
    and: [{ status: { in: ['unknown', 'accepted'] } }, { statusCheckedAt: { exists: false } }],
  })
  for (const message of unchecked) {
    if (await touch(MESSAGES, message)) await queueCheck(payload, runtime, message, 0)
  }

  const unhandled = await findStale<WhatsAppEventDoc>(payload, EVENTS, {
    status: { in: ['received', 'processing'] },
  })
  for (const event of unhandled) {
    // `processing` is left untouched: its age is what allows another worker to claim it.
    if (event.status === 'processing' || (await touch(EVENTS, event))) {
      await payload.jobs.queue({
        // Internal work: Payload 4 checks `jobs.access.queue` unless told otherwise.
        overrideAccess: true,
        input: { eventId: String(event.id) },
        queue: runtime.queue,
        task: PROCESS_EVENT_TASK,
      })
    }
  }

  // A verification is useless once it has expired, and it holds a phone number.
  await payload.delete({
    collection: VERIFICATIONS,
    overrideAccess: true,
    where: { expiresAt: { less_than: isoAfter(-DAY_MS) } },
  })

  const { eventsDays, messagesDays } = runtime.retention
  const expired: [string, number | undefined, string[]][] = [
    [MESSAGES, messagesDays, ['accepted', 'sent', 'delivered', 'read', 'failed', 'unknown']],
    [EVENTS, eventsDays, ['processed', 'failed']],
  ]
  for (const [collection, days, statuses] of expired) {
    if (days === undefined) continue
    await payload.delete({
      collection,
      overrideAccess: true,
      where: {
        and: [{ createdAt: { less_than: isoAfter(-days * DAY_MS) } }, { status: { in: statuses } }],
      },
    })
  }
}
