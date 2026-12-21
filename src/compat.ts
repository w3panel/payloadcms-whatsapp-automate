import type { CollectionConfig } from 'payload'
import * as payloadModule from 'payload'

/**
 * Payload 3 and 4 differences the plugin adapts to, so one build serves both:
 *
 * - Payload 4 adds collection `authorship` (createdBy and updatedBy fields). The plugin's
 *   collections opt out: they are written by jobs and webhooks, not by people.
 *
 * Detected by an export only Payload 4 has.
 */
export const isPayload4 = 'createCreatedByField' in payloadModule

/** Collection options that exist only in Payload 4. */
export const versionedCollectionDefaults = (): Partial<CollectionConfig> =>
  isPayload4 ? ({ authorship: false } as unknown as Partial<CollectionConfig>) : {}
