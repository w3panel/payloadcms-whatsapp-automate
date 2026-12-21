import { randomUUID } from 'node:crypto'
import type { WhatsMateMessage } from '../src'

type Stored = { contact: string; readByUs: boolean } & WhatsMateMessage

export const API_KEY = 'whm_0123456789abcdef0123456789abcdef'
const CURSOR = '00000000-0000-0000-0000-000000000000'

/**
 * Stands in for a WhatsMate server, with the behaviour the plugin depends on: sends answer
 * `pending`, contacts are matched by the exact number, and a plain message listing marks the
 * conversation as read.
 */
export const createFakeServer = () => {
  const contacts = new Map<string, { id: string; phone_number: string }>()
  const messages: Stored[] = []
  const requests: { body: Record<string, unknown>; host: string; method: string; path: string }[] =
    []
  const templates = [
    { name: 'greeting', body_content: 'Hello {{1}}, see you at {{2}}.', status: 'APPROVED' },
    { name: 'plain', body_content: 'Your order is ready.', status: 'APPROVED' },
    { name: 'draft', body_content: 'Not approved', status: 'PENDING' },
  ]
  /** Runs before or instead of the normal handling of the next message sends. */
  const script: ((handle: () => Response) => Promise<Response> | Response)[] = []
  const state = { accountType: 'cloud_api', down: false, maskPhones: false }

  const ok = (data: unknown) => Response.json({ data, status: 'success' })
  const fail = (status: number, message: string, headers?: Record<string, string>) =>
    Response.json({ data: null, message, status: 'error' }, { headers, status })

  const contactByPhone = (phone: string) => {
    const existing = contacts.get(phone)
    if (existing) return existing
    const contact = { id: randomUUID(), phone_number: phone }
    contacts.set(phone, contact)
    return contact
  }

  const addMessage = (contact: string, over: Partial<Stored>): Stored => {
    const message: Stored = {
      contact,
      contact_id: contact,
      content: { body: '' },
      created_at: new Date().toISOString(),
      direction: 'outgoing',
      id: randomUUID(),
      message_type: 'text',
      readByUs: false,
      status: 'pending',
      ...over,
    }
    messages.push(message)
    return message
  }

  // oxlint-disable-next-line typescript/no-explicit-any
  const handleSend = (path: string, body: Record<string, any>): Response => {
    if (path === '/api/messages/template') {
      const template = templates.find(({ name }) => name === body.template_name)
      if (!template) return fail(404, 'Template not found')
      if (template.status !== 'APPROVED') return fail(400, 'Template is not approved')
      const rendered = template.body_content.replace(
        /\{\{(.+?)\}\}/g,
        (_, name: string) => body.template_params?.[name] ?? '',
      )
      const contact = contactByPhone(body.phone_number)
      return ok(addMessage(contact.id, { content: { body: rendered }, message_type: 'template' }))
    }
    const contactId = path.split('/')[3]!
    if (![...contacts.values()].some(({ id }) => id === contactId)) {
      return fail(404, 'Contact not found')
    }
    return ok(addMessage(contactId, { content: { body: body.content.body } }))
  }

  const handle = async (input: string, init: RequestInit): Promise<Response> => {
    if (state.down) throw Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' })
    const url = new URL(input)
    const path = url.pathname
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(String(init.body)) : {}
    requests.push({ body, host: url.host, method, path })
    if (path === '/health') return ok({ status: 'ok' })
    if (new Headers(init.headers).get('x-api-key') !== API_KEY) return fail(401, 'Invalid API key')

    if (path === '/api/accounts') {
      return ok({
        accounts: [
          {
            connection_type: state.accountType,
            id: 'acc-1',
            is_default_outgoing: true,
            name: 'main',
            status: 'active',
          },
        ],
      })
    }
    if (path === '/api/accounts/acc-1/test') return ok({ success: true })
    if (path === '/api/templates') return ok({ templates, total: templates.length })
    if (path === '/api/contacts' && method === 'GET') {
      const found = [...contacts.values()]
        .filter(({ phone_number }) => phone_number.includes(url.searchParams.get('search') ?? ''))
        .map((contact) => ({
          ...contact,
          phone_number: state.maskPhones
            ? contact.phone_number.replace(/.(?=.{4})/g, '*')
            : contact.phone_number,
        }))
      return ok({ contacts: found, total: found.length })
    }
    if (path === '/api/contacts') return ok(contactByPhone(body.phone_number))
    if (method === 'POST') {
      const next = script.shift()
      return next ? next(() => handleSend(path, body)) : handleSend(path, body)
    }

    const contactId = path.split('/')[3]!
    const own = messages.filter(({ contact }) => contact === contactId)
    if (url.searchParams.get('before_id') !== CURSOR) for (const m of own) m.readByUs = true
    const limit = Number(url.searchParams.get('limit'))
    return ok({ has_more: own.length >= limit, messages: own.slice(-limit), total: own.length })
  }

  return {
    addMessage,
    contactByPhone,
    fail,
    fetch: handle as unknown as typeof fetch,
    messages,
    requests,
    script,
    state,
    sends: () => requests.filter(({ method, path }) => method === 'POST' && /message/.test(path)),
  }
}

export type FakeServer = ReturnType<typeof createFakeServer>

/** What `fetch` throws when `AbortSignal.timeout` fires. */
export const timeoutError = () => new DOMException('The operation timed out.', 'TimeoutError')
