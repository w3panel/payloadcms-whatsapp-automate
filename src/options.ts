import type { Access, Payload } from 'payload'
import type { WhatsAppTenantsOptions } from './tenants.js'
import type { WhatsMateClientOptions } from './client.js'
import type { WhatsAppEventHandlers } from './events.js'
import type { WhatsAppTool } from './tools.js'
import { createWhatsMateClient, type WhatsMateClient } from './client.js'

export type WhatsAppAutomateOptions = {
  access?: {
    /** Who can read the message log and event inbox. Nobody by default. */
    read?: Access
  }
  /** Where to send. Only `apiKey` is needed for the default server. */
  connection?: {
    /** Name of the WhatsApp account on the server. Its default account is used when empty. */
    account?: string
    /** Allow a plain `http://` server, for example on a private network. */
    allowInsecureHttp?: boolean
  } & WhatsMateClientOptions
  /** `false` sends nothing and registers no endpoints. Collections stay, so the schema is stable. */
  enabled?: boolean
  jobs?: {
    /** Attempts per message, counting only requests that certainly did not go through. Default 5. */
    maxAttempts?: number
    /** Payload jobs queue. Default `whatsapp`. */
    queue?: string
    /** Cron for the maintenance run. Uses Payload job schedules, which add a stats global. */
    sweepCron?: string
  }
  logging?: {
    /** Keep message text and template values after sending, and event content after handling. */
    messageText?: boolean
    /** Store full phone numbers in the logs instead of masked ones. */
    phoneNumbers?: boolean
  }
  /** Handlers for webhook events. They can run more than once for an event. */
  on?: WhatsAppEventHandlers
  phone?: {
    /** Digits, such as `91`. Added to numbers written without a country code. */
    defaultCountryCode?: string
  }
  /** Days to keep finished records, applied by the maintenance run. Kept forever when empty. */
  retention?: { eventsDays?: number; messagesDays?: number }
  /**
   * One WhatsApp account per tenant, such as each store of a multi-store app. Each message,
   * event and verification keeps its tenant, and uses that tenant's connection and secrets.
   * `connection`, `webhook.secret`, `tools.secret` and `verification.number` stay the defaults
   * for work without a tenant.
   */
  tenants?: WhatsAppTenantsOptions
  tools?: {
    items: WhatsAppTool[]
    /** Bearer token the flow must send. Tools answer 503 while it is empty. */
    secret?: string
  }
  /**
   * Lets people prove a WhatsApp number by sending a code to the business number. Off when
   * left out. See `startWhatsAppVerification`.
   */
  verification?: {
    /** Named in the messages, such as "HappenCare". Default "this site". */
    appName?: string
    /**
     * Answer verification messages from the `message.incoming` webhook. Default true. Turn it
     * off when a chatbot flow calls `whatsappVerificationTool` instead.
     */
    autoReply?: boolean
    /** Letters before the code, such as `HC`. Default `WA`. */
    codePrefix?: string
    /**
     * Ask the sender to reply YES before the number counts as proven. Default true. Without it,
     * someone talked into sending a stranger's code would sign that stranger in.
     */
    confirm?: boolean
    /** The business WhatsApp number, with country code. Used to build the `wa.me` link. */
    number?: string
    /**
     * Adds a proven number to the account as soon as the sender confirms, so nobody has to go
     * back to the page that started. Usually `linkWhatsAppNumber`. `whatsappPayloadAuth` sets
     * it for you. Without it, or when it throws, the page finishes the link itself.
     */
    onLink?: WhatsAppLinkHandler
    /** Minutes a code works for. Default 10. */
    ttlMinutes?: number
  }
  webhook?: {
    /** The secret set on the server's webhook. The endpoint answers 503 while it is empty. */
    secret?: string
  }
}

export type WhatsAppLinkHandler = (args: {
  payload: Payload
  /** The proven number: digits with the country code, without `+`. */
  phone: string
  /** The tenant the attempt was started for, with the `tenants` option. */
  tenant?: string
  /** The account that started the attempt. */
  userId: string
}) => 'linked' | 'number_in_use' | Promise<'linked' | 'number_in_use'>

export type Runtime = {
  account?: string
  client: WhatsMateClient
  /** Connection settings that every tenant shares. */
  clientDefaults: { allowInsecureHttp?: boolean; fetch?: typeof fetch; timeoutMs?: number }
  defaultCountryCode?: string
  enabled: boolean
  logging: { messageText: boolean; phoneNumbers: boolean }
  maxAttempts: number
  on: WhatsAppEventHandlers
  queue: string
  retention: { eventsDays?: number; messagesDays?: number }
  /** The tenant this runtime belongs to. Empty for the defaults. */
  tenant?: string
  tenants?: WhatsAppTenantsOptions
  tools: Map<string, WhatsAppTool>
  toolsSecret?: string
  verification?: {
    appName: string
    autoReply: boolean
    confirm: boolean
    /** Digits only. */
    number?: string
    onLink?: WhatsAppLinkHandler
    prefix: string
    ttlMs: number
  }
  webhookSecret?: string
}

const fail = (message: string): never => {
  throw new Error(`payloadcms-whatsapp-automate: ${message}`)
}

const clean = (value: string | undefined): string | undefined => value?.trim() || undefined

export const secret = (value: string | undefined, name: string): string | undefined => {
  const trimmed = clean(value)
  if (trimmed && trimmed.length < 16) fail(`${name} must have at least 16 characters`)
  return trimmed
}

export const serverUrl = (
  value: string | undefined,
  allowInsecureHttp = false,
): string | undefined => {
  const trimmed = clean(value)
  if (!trimmed) return undefined
  if (!URL.canParse(trimmed)) fail('connection.baseUrl is not a valid URL')
  const { hostname, protocol } = new URL(trimmed)
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(hostname)
  if (protocol !== 'https:' && !(protocol === 'http:' && (local || allowInsecureHttp))) {
    fail('connection.baseUrl must use https, because it carries the API key')
  }
  return trimmed
}

/** Digits only, with the country code. */
export const businessNumber = (value: string | undefined, name: string): string | undefined => {
  const number = clean(value)?.replace(/\D/g, '')
  if (number !== undefined && !/^[1-9]\d{7,14}$/.test(number)) {
    fail(`${name} must be a phone number with its country code`)
  }
  return number
}

const days = (value: number | undefined, name: string, minimum: number): number | undefined => {
  if (value !== undefined && !(value >= minimum)) fail(`${name} must be at least ${minimum}`)
  return value
}

/**
 * Checks and normalizes options. Values missing from the environment are allowed, because
 * builds often run without them. Values that are present but wrong stop the app from starting.
 */
export const normalizeOptions = (options: WhatsAppAutomateOptions): Runtime => {
  const { connection = {}, jobs, logging, phone, retention, tools, verification, webhook } = options

  const countryCode = clean(phone?.defaultCountryCode)?.replace(/^\+/, '')
  if (countryCode && !/^[1-9]\d{0,2}$/.test(countryCode)) {
    fail('phone.defaultCountryCode must be a country code such as "91"')
  }
  const maxAttempts = jobs?.maxAttempts ?? 5
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    fail('jobs.maxAttempts must be a whole number of at least 1')
  }
  const { timeoutMs } = connection
  if (timeoutMs !== undefined && !(timeoutMs > 0 && timeoutMs <= 60_000)) {
    // Unanswered sends are checked after two minutes, and must have ended by then.
    fail('connection.timeoutMs must be between 1 and 60000')
  }
  const prefix = clean(verification?.codePrefix)?.toUpperCase() ?? 'WA'
  if (!/^[A-Z]{1,6}$/.test(prefix)) fail('verification.codePrefix must be 1 to 6 letters')
  const ttlMinutes = verification?.ttlMinutes ?? 10
  if (!(ttlMinutes >= 1 && ttlMinutes <= 60)) fail('verification.ttlMinutes must be 1 to 60')
  const number = businessNumber(verification?.number, 'verification.number')
  const toolMap = new Map((tools?.items ?? []).map((tool) => [tool.name, tool]))
  if (toolMap.size !== (tools?.items.length ?? 0)) fail('tool names must be unique')

  return {
    account: clean(connection.account),
    client: createWhatsMateClient({
      apiKey: clean(connection.apiKey),
      baseUrl: serverUrl(connection.baseUrl, connection.allowInsecureHttp),
      fetch: connection.fetch,
      timeoutMs,
    }),
    clientDefaults: {
      allowInsecureHttp: connection.allowInsecureHttp,
      fetch: connection.fetch,
      timeoutMs,
    },
    defaultCountryCode: countryCode,
    enabled: options.enabled ?? true,
    logging: {
      messageText: logging?.messageText ?? false,
      phoneNumbers: logging?.phoneNumbers ?? false,
    },
    maxAttempts,
    on: options.on ?? {},
    queue: jobs?.queue ?? 'whatsapp',
    retention: {
      // Longer than the webhook's age limit, so a deleted event cannot be replayed.
      eventsDays: days(retention?.eventsDays, 'retention.eventsDays', 2),
      messagesDays: days(retention?.messagesDays, 'retention.messagesDays', 2),
    },
    tenants: options.tenants,
    toolsSecret: secret(tools?.secret, 'tools.secret'),
    tools: toolMap,
    verification: verification && {
      appName: clean(verification.appName) ?? 'this site',
      autoReply: verification.autoReply ?? true,
      confirm: verification.confirm ?? true,
      number,
      onLink: verification.onLink,
      prefix,
      ttlMs: ttlMinutes * 60_000,
    },
    webhookSecret: secret(webhook?.secret, 'webhook.secret'),
  }
}
