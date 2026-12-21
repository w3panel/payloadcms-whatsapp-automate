import { TENANT_FIELD } from '../tenants.js'
import { versionedCollectionDefaults } from '../compat.js'
import type { Access, CollectionConfig } from 'payload'
import type { Runtime } from '../options.js'
import { MESSAGES } from '../runtime.js'

export const MESSAGE_STATUSES = [
  'queued',
  'accepted',
  'sent',
  'delivered',
  'read',
  'failed',
  'unknown',
] as const

export type WhatsAppMessageStatus = (typeof MESSAGE_STATUSES)[number]

/** What is needed to send a message. Removed from the record once it is no longer needed. */
export type MessageRequest =
  | {
      account?: string
      buttonParams?: Record<string, string>
      headerParams?: Record<string, string>
      kind: 'template'
      params?: Record<string, string>
      phone: string
      template: string
    }
  | { account?: string; kind: 'text'; phone: string; text: string }

export type WhatsAppMessageDoc = {
  /** Set with the `tenants` option. */
  tenantKey?: null | string
  acceptedAt?: null | string
  account?: null | string
  attempts: number
  content?: null | string
  contactId?: null | string
  createdAt: string
  errorCode?: null | string
  errorMessage?: null | string
  id: number | string
  idempotencyKey: string
  kind: 'template' | 'text'
  lastAttemptAt?: null | string
  nextAttemptAt?: null | string
  recipient: string
  remoteId?: null | string
  request?: MessageRequest | null
  status: WhatsAppMessageStatus
  statusCheckedAt?: null | string
  template?: null | string
  updatedAt: string
}

const closed: Access = () => false

/** Outbox and message log. Written only by the plugin. */
export const messagesCollection = (runtime: Runtime, read: Access = closed): CollectionConfig => ({
  ...versionedCollectionDefaults(),
  slug: MESSAGES,
  labels: { plural: 'WhatsApp messages', singular: 'WhatsApp message' },
  access: { create: closed, delete: closed, read, update: closed },
  admin: {
    defaultColumns: ['recipient', 'template', 'status', 'errorMessage', 'createdAt'],
    group: 'WhatsApp',
    useAsTitle: 'idempotencyKey',
  },
  defaultSort: '-createdAt',
  disableDuplicate: true,
  lockDocuments: false,
  fields: [
    { name: 'idempotencyKey', type: 'text', index: true, required: true, unique: true },
    { name: TENANT_FIELD, type: 'text', index: true, label: 'Tenant' },
    {
      name: 'status',
      type: 'select',
      defaultValue: 'queued',
      index: true,
      options: [...MESSAGE_STATUSES],
      required: true,
    },
    { name: 'kind', type: 'select', options: ['template', 'text'], required: true },
    {
      name: 'recipient',
      type: 'text',
      admin: { description: 'Masked unless the app stores full phone numbers.' },
      required: true,
    },
    { name: 'template', type: 'text' },
    {
      name: 'content',
      type: 'textarea',
      access: { read: () => runtime.logging.messageText },
      admin: { condition: (data) => Boolean(data?.content) },
    },
    { name: 'account', type: 'text' },
    { name: 'attempts', type: 'number', defaultValue: 0, required: true },
    { name: 'lastAttemptAt', type: 'date', index: true },
    { name: 'nextAttemptAt', type: 'date' },
    { name: 'acceptedAt', type: 'date' },
    { name: 'statusCheckedAt', type: 'date' },
    { name: 'errorCode', type: 'text' },
    { name: 'errorMessage', type: 'text' },
    { name: 'remoteId', type: 'text', index: true, label: 'Message ID on the server' },
    { name: 'contactId', type: 'text', label: 'Contact ID on the server' },
    {
      // Holds the full phone number and message values, so it never leaves the server.
      name: 'request',
      type: 'json',
      access: { read: () => false },
      admin: { hidden: true },
    },
  ],
  timestamps: true,
})
