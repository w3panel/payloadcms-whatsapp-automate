import { TENANT_FIELD } from '../tenants.js'
import { versionedCollectionDefaults } from '../compat.js'
import type { Access, CollectionConfig } from 'payload'
import type { WhatsAppEvent } from '../events.js'
import type { Runtime } from '../options.js'
import { EVENTS } from '../runtime.js'

export type WhatsAppEventStatus = 'failed' | 'processed' | 'processing' | 'received'

export type WhatsAppEventDoc = {
  /** Set with the `tenants` option. */
  tenantKey?: null | string
  attempts: number
  contactPhone?: null | string
  createdAt: string
  errorMessage?: null | string
  event: string
  eventKey: string
  id: number | string
  messageId?: null | string
  payload?: null | WhatsAppEvent
  status: WhatsAppEventStatus
  updatedAt: string
}

const closed: Access = () => false

/** Webhook inbox. Written only by the plugin. */
export const eventsCollection = (runtime: Runtime, read: Access = closed): CollectionConfig => ({
  ...versionedCollectionDefaults(),
  slug: EVENTS,
  labels: { plural: 'WhatsApp events', singular: 'WhatsApp event' },
  access: { create: closed, delete: closed, read, update: closed },
  admin: {
    defaultColumns: ['event', 'contactPhone', 'status', 'errorMessage', 'createdAt'],
    group: 'WhatsApp',
    useAsTitle: 'event',
  },
  defaultSort: '-createdAt',
  disableDuplicate: true,
  lockDocuments: false,
  fields: [
    { name: 'event', type: 'text', index: true, required: true },
    { name: 'eventKey', type: 'text', index: true, required: true, unique: true },
    { name: TENANT_FIELD, type: 'text', index: true, label: 'Tenant' },
    {
      name: 'status',
      type: 'select',
      defaultValue: 'received',
      index: true,
      options: ['received', 'processing', 'processed', 'failed'],
      required: true,
    },
    {
      name: 'contactPhone',
      type: 'text',
      admin: { description: 'Masked unless the app stores full phone numbers.' },
    },
    { name: 'messageId', type: 'text', index: true, label: 'Message ID on the server' },
    { name: 'attempts', type: 'number', defaultValue: 0, required: true },
    { name: 'errorMessage', type: 'text' },
    {
      // The full event, until it has been handled. Kept only when `logging.messageText` is on.
      name: 'payload',
      type: 'json',
      access: { read: () => runtime.logging.messageText && runtime.logging.phoneNumbers },
      admin: { condition: (data) => Boolean(data?.payload) },
    },
  ],
  timestamps: true,
})
