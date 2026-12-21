import { maskPhone, redact } from './privacy.js'

/** Delivery states reported by the server for a message. */
export type RemoteMessageStatus = 'delivered' | 'failed' | 'pending' | 'read' | 'received' | 'sent'

// Wire types keep the server's own field names. Only fields the plugin relies on are listed.
export type WhatsMateAccount = {
  connection_type: string
  display_name?: string
  id: string
  is_default_outgoing: boolean
  name: string
  phone_number?: string
  status: string
}

export type WhatsMateTemplate = {
  body_content: string
  category: string
  header_content: string
  header_type: string
  id: string
  language: string
  name: string
  status: string
  whatsapp_account: string
}

export type WhatsMateContact = {
  id: string
  /** Masked when the server's phone masking setting is on. */
  phone_number: string
  service_window_open?: boolean
  whatsapp_account?: string
}

export type WhatsMateMessage = {
  contact_id: string
  content?: { body?: string } | null
  created_at: string
  direction: 'incoming' | 'outgoing'
  error_message?: string
  id: string
  message_type: string
  status: RemoteMessageStatus
}

/**
 * `not_sent`: the request certainly did not take effect. `unknown`: it may have, for example
 * after a timeout, so a send must be checked before it is repeated.
 */
export type WhatsMateErrorOutcome = 'not_sent' | 'unknown'

export class WhatsMateError extends Error {
  override name = 'WhatsMateError'
  readonly code: string
  readonly outcome: WhatsMateErrorOutcome
  readonly retryable: boolean
  readonly retryAfterMs?: number
  readonly status?: number

  constructor(
    message: string,
    details: {
      code: string
      outcome: WhatsMateErrorOutcome
      retryable?: boolean
      retryAfterMs?: number
      status?: number
    },
  ) {
    super(redact(message))
    this.code = details.code
    this.outcome = details.outcome
    this.retryable = details.retryable ?? false
    this.retryAfterMs = details.retryAfterMs
    this.status = details.status
  }
}

/** The server used when no `baseUrl` is given. */
export const DEFAULT_SERVER_URL = 'https://automation.technewwings.com'

export type WhatsMateClientOptions = {
  apiKey?: string
  /** Default `https://automation.technewwings.com`. */
  baseUrl?: string
  fetch?: typeof fetch
  /** Covers the whole request, including reading the response. Default 15 seconds. */
  timeoutMs?: number
}

export type SendTemplateInput = {
  account?: string
  buttonParams?: Record<string, string>
  headerParams?: Record<string, string>
  params?: Record<string, string>
  /** Digits only, with country code. */
  phone: string
  template: string
}

export type SendTextInput = { account?: string; contactId: string; text: string }

type RequestOptions = {
  body?: unknown
  method?: 'GET' | 'POST'
  query?: Record<string, number | string | undefined>
}

/** Failures that happen before a connection exists, as reported by Node (undici) and Bun. */
const NOT_CONNECTED = new Set([
  'ConnectionRefused',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
])

const errorCode = (error: unknown): string | undefined => {
  const { cause, code } = error as { cause?: { code?: unknown }; code?: unknown }
  return [code, cause?.code].find((value): value is string => typeof value === 'string')
}

const retryAfterMs = (header: null | string): number | undefined => {
  const seconds = Number(header)
  return header && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined
}

const statusError = (status: number, message: string, headers: Headers): WhatsMateError => {
  const details = { outcome: 'not_sent', status } as const
  if (status >= 500 || status === 408) {
    // Often a proxy speaking for a server that may have handled the request.
    return new WhatsMateError(message, { code: 'server_error', outcome: 'unknown', status })
  }
  if (status === 429) {
    return new WhatsMateError(message, {
      ...details,
      code: 'rate_limited',
      retryable: true,
      retryAfterMs: retryAfterMs(headers.get('retry-after')),
    })
  }
  if (status === 401 || status === 403) {
    // Retried, so messages survive a short gap while an API key or role is being fixed.
    return new WhatsMateError(message, { ...details, code: 'unauthorized', retryable: true })
  }
  if (status < 400) return new WhatsMateError(message, { ...details, code: 'redirected' })
  return new WhatsMateError(message, { ...details, code: 'rejected' })
}

/** Typed client for the HTTP API of a WhatsMate or Whatomate server. */
export const createWhatsMateClient = (options: WhatsMateClientOptions) => {
  const request = async <T>(path: string, init: RequestOptions = {}): Promise<T> => {
    const apiKey = options.apiKey?.trim()
    const baseUrl = options.baseUrl?.trim() || DEFAULT_SERVER_URL
    if (!apiKey) {
      throw new WhatsMateError('The WhatsMate API key is not set', {
        code: 'not_configured',
        outcome: 'not_sent',
        retryable: true,
      })
    }
    const url = new URL(baseUrl.replace(/\/+$/, '') + path)
    for (const [key, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }

    let response: Response
    let text: string
    try {
      response = await (options.fetch ?? fetch)(url.toString(), {
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        headers: {
          Accept: 'application/json',
          'X-API-Key': apiKey,
          ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        method: init.method ?? 'GET',
        // Following a redirect could hand the API key to another host.
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      })
      text = await response.text()
    } catch (error) {
      const notConnected = NOT_CONNECTED.has(errorCode(error) ?? '')
      const timedOut = (error as Error)?.name === 'TimeoutError'
      throw new WhatsMateError(
        timedOut ? 'The WhatsMate server did not answer in time' : 'WhatsMate request failed',
        {
          code: timedOut ? 'timeout' : 'network_error',
          outcome: notConnected ? 'not_sent' : 'unknown',
          retryable: notConnected,
        },
      )
    }

    let envelope: { data?: unknown; message?: unknown; status?: unknown } | undefined
    try {
      envelope = JSON.parse(text)
    } catch {
      // Handled below: proxies answer with HTML.
    }
    if (!response.ok) {
      const message = typeof envelope?.message === 'string' ? envelope.message : 'Request failed'
      throw statusError(response.status, `${message} (HTTP ${response.status})`, response.headers)
    }
    if (envelope?.status !== 'success') {
      throw new WhatsMateError('The WhatsMate server sent an unexpected response', {
        code: 'invalid_response',
        outcome: 'unknown',
        status: response.status,
      })
    }
    return envelope.data as T
  }

  const sent = (message: undefined | WhatsMateMessage): WhatsMateMessage => {
    if (message?.id) return message
    throw new WhatsMateError('The WhatsMate server did not return a message ID', {
      code: 'invalid_response',
      outcome: 'unknown',
    })
  }

  return {
    /** Whether the server is up. Does not check the API key. */
    health: () => request<{ service?: string; status: string }>('/health'),

    /** WhatsApp numbers connected to the server. Needs `accounts:read`. */
    listAccounts: async (): Promise<WhatsMateAccount[]> =>
      (await request<{ accounts?: WhatsMateAccount[] }>('/api/accounts')).accounts ?? [],

    /** Asks the server to check an account's credentials with Meta. */
    testAccount: (accountId: string) =>
      request<{ error?: string; success: boolean; warning?: string }>(
        `/api/accounts/${encodeURIComponent(accountId)}/test`,
        { method: 'POST' },
      ),

    listTemplates: async (
      query: {
        account?: string
        limit?: number
        page?: number
        search?: string
        status?: string
      } = {},
    ): Promise<{ templates: WhatsMateTemplate[]; total: number }> => {
      const data = await request<{ templates?: WhatsMateTemplate[]; total?: number }>(
        '/api/templates',
        { query },
      )
      return { templates: data.templates ?? [], total: data.total ?? 0 }
    },

    /** Finds a contact by its full number, also when the server masks phone numbers. */
    findContact: async (phone: string): Promise<undefined | WhatsMateContact> => {
      const data = await request<{ contacts?: WhatsMateContact[] }>('/api/contacts', {
        query: { limit: 100, search: phone },
      })
      const contacts = data.contacts ?? []
      const exact = contacts.find((contact) => contact.phone_number === phone)
      if (exact) return exact
      // The search matched every digit, and the mask has one character per digit.
      const masked = contacts.filter((contact) => contact.phone_number === maskPhone(phone))
      if (masked.length > 1) {
        throw new WhatsMateError('Several contacts match this masked phone number', {
          code: 'ambiguous_contact',
          outcome: 'not_sent',
        })
      }
      return masked[0]
    },

    /** Needs `contacts:write`. Templates do not need this: the server adds their contact. */
    createContact: (phone: string, account?: string): Promise<WhatsMateContact> =>
      request('/api/contacts', {
        body: { phone_number: phone, whatsapp_account: account },
        method: 'POST',
      }),

    /** Accepted is not sent: the server answers `pending` and sends in the background. */
    sendTemplate: async (input: SendTemplateInput): Promise<WhatsMateMessage> =>
      sent(
        await request('/api/messages/template', {
          body: {
            account_name: input.account,
            button_params: input.buttonParams,
            header_params: input.headerParams,
            phone_number: input.phone,
            template_name: input.template,
            template_params: input.params,
          },
          method: 'POST',
        }),
      ),

    sendText: async (input: SendTextInput): Promise<WhatsMateMessage> =>
      sent(
        await request(`/api/contacts/${encodeURIComponent(input.contactId)}/messages`, {
          body: {
            content: { body: input.text },
            type: 'text',
            whatsapp_account: input.account,
          },
          method: 'POST',
        }),
      ),

    /**
     * A contact's newest messages, oldest first.
     *
     * The plain listing marks the conversation as read and can send read receipts to the
     * customer. Cursor listing does not, and a cursor that matches no message returns the
     * newest page, so this always passes an all-zero `before_id`.
     */
    listRecentMessages: async (
      contactId: string,
      limit = 100,
    ): Promise<{ hasMore: boolean; messages: WhatsMateMessage[] }> => {
      const data = await request<{ has_more?: boolean; messages?: WhatsMateMessage[] }>(
        `/api/contacts/${encodeURIComponent(contactId)}/messages`,
        { query: { before_id: '00000000-0000-0000-0000-000000000000', limit } },
      )
      return { hasMore: data.has_more ?? false, messages: data.messages ?? [] }
    },
  }
}

export type WhatsMateClient = ReturnType<typeof createWhatsMateClient>
