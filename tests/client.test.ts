import { describe, expect, it } from 'bun:test'
import { createWhatsMateClient, DEFAULT_SERVER_URL, WhatsMateError } from '../src'
import { API_KEY, createFakeServer, timeoutError } from './fakeServer'

const PHONE = '919876543210'

const clientWith = (respond: () => Promise<Response> | Response) =>
  createWhatsMateClient({
    apiKey: API_KEY,
    baseUrl: 'https://wa.test',
    fetch: (async () => respond()) as unknown as typeof fetch,
  })

const errorFrom = async (promise: Promise<unknown>): Promise<WhatsMateError> => {
  const error = await promise.then(
    () => undefined,
    (caught) => caught,
  )
  expect(error).toBeInstanceOf(WhatsMateError)
  return error
}

const template = { params: { '1': 'Asha', '2': '5 pm' }, phone: PHONE, template: 'greeting' }

describe('WhatsMate client', () => {
  it('sends the API key and unwraps the response', async () => {
    const calls: [string, RequestInit][] = []
    const client = createWhatsMateClient({
      apiKey: API_KEY,
      baseUrl: 'https://wa.test/base/',
      fetch: (async (url: string, init: RequestInit) => {
        calls.push([url, init])
        return Response.json({ data: { id: 'm1', status: 'pending' }, status: 'success' })
      }) as unknown as typeof fetch,
    })
    expect((await client.sendTemplate(template)).id).toBe('m1')
    const [url, init] = calls[0]!
    expect(url).toBe('https://wa.test/base/api/messages/template')
    expect(new Headers(init.headers).get('x-api-key')).toBe(API_KEY)
    expect(init.redirect).toBe('manual')
    expect(JSON.parse(String(init.body))).toEqual({
      phone_number: PHONE,
      template_name: 'greeting',
      template_params: { '1': 'Asha', '2': '5 pm' },
    })
  })

  it.each([
    [400, 'not_sent', false],
    [404, 'not_sent', false],
    [302, 'not_sent', false],
    [401, 'not_sent', true],
    [403, 'not_sent', true],
    [429, 'not_sent', true],
    [408, 'unknown', false],
    [500, 'unknown', false],
    [502, 'unknown', false],
    [524, 'unknown', false],
  ] as const)('treats HTTP %i as %s (retryable: %p)', async (status, outcome, retryable) => {
    const client = clientWith(() => new Response('<html>', { status }))
    const error = await errorFrom(client.sendTemplate(template))
    expect([error.outcome, error.retryable, error.status]).toEqual([outcome, retryable, status])
  })

  it('reads Retry-After', async () => {
    const client = clientWith(
      () => new Response('{}', { headers: { 'Retry-After': '42' }, status: 429 }),
    )
    expect((await errorFrom(client.sendTemplate(template))).retryAfterMs).toBe(42_000)
  })

  it('only calls a network failure "not sent" when it never connected', async () => {
    const failing = (error: unknown) => clientWith(() => Promise.reject(error))
    const refused = Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } })
    expect((await errorFrom(failing(refused).sendTemplate(template))).outcome).toBe('not_sent')
    const reset = Object.assign(new Error('x'), { code: 'ECONNRESET' })
    expect((await errorFrom(failing(reset).sendTemplate(template))).outcome).toBe('unknown')
    const timeout = await errorFrom(failing(timeoutError()).sendTemplate(template))
    expect([timeout.code, timeout.outcome]).toEqual(['timeout', 'unknown'])
  })

  it('times out a server that does not answer', async () => {
    const server = Bun.serve({ fetch: () => new Promise<Response>(() => {}), port: 0 })
    const client = createWhatsMateClient({
      apiKey: API_KEY,
      baseUrl: `http://localhost:${server.port}`,
      timeoutMs: 50,
    })
    expect((await errorFrom(client.sendTemplate(template))).code).toBe('timeout')
    await server.stop(true)
  })

  it.each([['not json'], ['{"status":"success","data":{}}'], ['{"status":"error"}']])(
    'does not trust a 200 with body %p',
    async (body) => {
      const error = await errorFrom(clientWith(() => new Response(body)).sendTemplate(template))
      expect([error.code, error.outcome]).toEqual(['invalid_response', 'unknown'])
    },
  )

  it('uses the TechNewWings server when no URL is given', async () => {
    const urls: string[] = []
    const client = createWhatsMateClient({
      apiKey: API_KEY,
      baseUrl: ' ',
      fetch: (async (url: string) => {
        urls.push(String(url))
        return Response.json({ data: { status: 'ok' }, status: 'success' })
      }) as unknown as typeof fetch,
    })
    await client.health()
    expect(urls[0]?.startsWith(`${DEFAULT_SERVER_URL}/`)).toBe(true)
    expect(DEFAULT_SERVER_URL).toBe('https://automation.technewwings.com')
  })

  it('reports missing configuration without a request', async () => {
    const error = await errorFrom(createWhatsMateClient({}).health())
    expect([error.code, error.outcome]).toEqual(['not_configured', 'not_sent'])
  })

  it('masks phone numbers the server repeats in errors', async () => {
    const client = clientWith(() =>
      Response.json({ message: `Bad number +${PHONE}`, status: 'error' }, { status: 400 }),
    )
    expect((await errorFrom(client.sendTemplate(template))).message).toBe(
      'Bad number ********3210 (HTTP 400)',
    )
  })

  it('finds contacts by exact number, also when the server masks them', async () => {
    const server = createFakeServer()
    const client = createWhatsMateClient({
      apiKey: API_KEY,
      baseUrl: 'https://wa.test',
      fetch: server.fetch,
    })
    server.contactByPhone(`1${PHONE}`)
    expect(await client.findContact(PHONE)).toBeUndefined()
    const { id } = server.contactByPhone(PHONE)
    expect((await client.findContact(PHONE))?.id).toBe(id)
    server.state.maskPhones = true
    expect((await client.findContact(PHONE))?.id).toBe(id)
  })

  it('lists messages without marking the conversation as read', async () => {
    const server = createFakeServer()
    const client = createWhatsMateClient({
      apiKey: API_KEY,
      baseUrl: 'https://wa.test',
      fetch: server.fetch,
    })
    const { id } = server.contactByPhone(PHONE)
    server.addMessage(id, { direction: 'incoming', status: 'received' })
    expect((await client.listRecentMessages(id)).messages).toHaveLength(1)
    expect(server.messages[0]!.readByUs).toBe(false)
  })
})
