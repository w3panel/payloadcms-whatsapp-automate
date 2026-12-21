import { TENANT_FIELD } from '../tenants.js'
import { versionedCollectionDefaults } from '../compat.js'
import type { Access, CollectionConfig } from 'payload'
import { VERIFICATIONS } from '../runtime.js'

export type WhatsAppVerificationPurpose = 'link' | 'sign-in'

/**
 * `pending`: waiting for the code to arrive on WhatsApp. `received`: it arrived and the sender
 * was asked to confirm. `verified`: the number is proven. `claimed`: the app used the result.
 */
export type WhatsAppVerificationStatus =
  | 'claimed'
  | 'pending'
  | 'received'
  | 'rejected'
  | 'verified'

export type WhatsAppVerificationDoc = {
  /** Set with the `tenants` option. */
  tenantKey?: null | string
  codeHash: string
  contactId?: null | string
  createdAt: string
  device?: null | string
  /** The page to go back to, linked in the replies. */
  returnTo?: null | string
  expiresAt: string
  id: number | string
  phone?: null | string
  pollHash: string
  purpose: WhatsAppVerificationPurpose
  status: WhatsAppVerificationStatus
  updatedAt: string
  userId?: null | string
}

const closed: Access = () => false

/**
 * One row per attempt to prove a WhatsApp number. Closed to every API, the admin included: a row
 * holds a phone number, and its hashes decide who is signed in.
 */
export const verificationsCollection = (): CollectionConfig => ({
  ...versionedCollectionDefaults(),
  slug: VERIFICATIONS,
  labels: { plural: 'WhatsApp verifications', singular: 'WhatsApp verification' },
  access: { create: closed, delete: closed, read: closed, update: closed },
  admin: { hidden: true },
  disableDuplicate: true,
  lockDocuments: false,
  fields: [
    { name: 'codeHash', type: 'text', index: true, required: true, unique: true },
    { name: TENANT_FIELD, type: 'text', index: true, label: 'Tenant' },
    { name: 'pollHash', type: 'text', required: true },
    { name: 'purpose', type: 'select', options: ['sign-in', 'link'], required: true },
    {
      name: 'status',
      type: 'select',
      defaultValue: 'pending',
      index: true,
      options: ['pending', 'received', 'verified', 'claimed', 'rejected'],
      required: true,
    },
    { name: 'userId', type: 'text' },
    { name: 'phone', type: 'text', index: true },
    { name: 'contactId', type: 'text' },
    { name: 'device', type: 'text' },
    { name: 'returnTo', type: 'text' },
    { name: 'expiresAt', type: 'date', index: true, required: true },
  ],
  timestamps: true,
})
