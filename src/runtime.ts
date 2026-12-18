import type { Payload } from 'payload'
import type { Runtime } from './options.js'

export const PLUGIN_SLUG = '@wtree/payloadcms-whatsapp-automate'
export const MESSAGES = 'whatsapp-messages'
export const EVENTS = 'whatsapp-events'
export const VERIFICATIONS = 'whatsapp-verifications'
export const SEND_TASK = 'whatsapp:send'
export const PROCESS_EVENT_TASK = 'whatsapp:process-event'
export const RECONCILE_TASK = 'whatsapp:reconcile'

/** Work untouched for this long has lost its job, and the maintenance run picks it up. */
export const STALE_MS = 10 * 60_000

/**
 * The runtime is kept behind a function in Payload's server-only `config.custom`, so
 * serializing the config can never print the API key or secrets.
 */
export const getRuntime = (payload: Pick<Payload, 'config'>): Runtime => {
  const entry = payload.config.custom?.[PLUGIN_SLUG] as { getRuntime?: () => Runtime } | undefined
  if (!entry?.getRuntime) throw new Error(`${PLUGIN_SLUG} is not in this Payload config`)
  return entry.getRuntime()
}

/** Job inputs carry IDs as text; number-keyed databases need them back as numbers. */
export const toDatabaseId = (payload: Payload, id: string): number | string =>
  payload.db.defaultIDType === 'number' ? Number(id) : id

export const isoAfter = (ms: number): string => new Date(Date.now() + ms).toISOString()
