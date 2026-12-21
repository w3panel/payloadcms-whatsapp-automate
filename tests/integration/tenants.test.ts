import type { PayloadRequest } from 'payload'
import { afterEach, describe, expect, it } from 'bun:test'
import {
  checkWhatsAppConnection,
  defineWhatsAppTool,
  sendWhatsAppText,
  signWebhookBody,
  startWhatsAppVerification,
  type WhatsAppAutomateOptions,
  type WhatsAppTenantConnection,
} from '../../src'
import { API_KEY } from '../fakeServer'
import { PHONE, startApp, type TestApp, TOOLS_SECRET, WEBHOOK_SECRET } from './harness'

let app: TestApp
afterEach(() => app.destroy())

const SHOP_A = {
  account: 'shop-a',
  apiKey: API_KEY,
  baseUrl: 'https://shop-a.test',
  toolsSecret: 'shop-a-tools-0123456789',
  verificationNumber: '+971 50 000 0001',
  webhookSecret: 'shop-a-webhook-0123456789',
} satisfies WhatsAppTenantConnection
const SHOP_B = {
  account: 'shop-b',
  apiKey: API_KEY,
  baseUrl: 'https://shop-b.test',
  webhookSecret: 'shop-b-webhook-0123456789',
} satisfies WhatsAppTenantConnection
/** Uses the server's default account. */
const SHOP_D = {
  apiKey: API_KEY,
  baseUrl: 'https://shop-d.test',
} satisfies WhatsAppTenantConnection
const connections: Record<string, WhatsAppTenantConnection> = { a: SHOP_A, b: SHOP_B, d: SHOP_D }

const start = async (options: Partial<WhatsAppAutomateOptions> = {}) =>
  (app = await startApp({
    tenants: {
      connection: ({ tenant }) => connections[tenant],
      fromRequest: (req) => req.context?.tenant as string | undefined,
    },
    ...options,
  }))

const incoming = (content: string, messageId = 'm1') => ({
  data: {
    contact_id: 'c1',
    contact_name: 'Asha',
    contact_phone: PHONE,
    content,
    message_id: messageId,
    message_type: 'text',
    whatsapp_account: 'main',
  },
  event: 'message.incoming',
  timestamp: new Date().toISOString(),
})

const textOf = (body: Record<string, unknown>): string =>
  String((body.content as undefined | { body?: string })?.body ?? '')

const post = async (path: string, event: object, secret: string) => {
  const body = JSON.stringify(event)
  return app.call(path, {
    body,
    headers: { 'X-Webhook-Signature': await signWebhookBody(body, secret) },
  })
}

describe('tenants', () => {
  it("sends from each tenant's own server and account, with keys kept apart", async () => {
    await start()
    const send = (tenant?: string) =>
      sendWhatsAppText({
        idempotencyKey: 'order:1',
        payload: app.payload,
        tenant,
        text: 'Your order is ready',
        to: PHONE,
      })
    const [a, b, plain] = [await send('a'), await send('b'), await send()]
    expect([a.created, b.created, plain.created]).toEqual([true, true, true])
    expect((await send('a')).created).toBe(false)
    await app.runJobs()

    const messages = await app.find('whatsapp-messages')
    expect(
      messages.map(({ idempotencyKey, tenantKey }) => [idempotencyKey, tenantKey ?? null]),
    ).toEqual([
      ['a|order:1', 'a'],
      ['b|order:1', 'b'],
      ['order:1', null],
    ])
    const sends = app.server.sends().map(({ body, host }) => [host, body.whatsapp_account ?? null])
    expect(sends.sort()).toEqual([
      ['shop-a.test', 'shop-a'],
      ['shop-b.test', 'shop-b'],
      ['wa.test', null],
    ])
  })

  it('refuses a key with the tenant separator, so no send lands on a tenant row', async () => {
    await start()
    await expect(
      sendWhatsAppText({
        idempotencyKey: 'a|order:1',
        payload: app.payload,
        text: 'Hi',
        to: PHONE,
      }),
    ).rejects.toThrow('idempotencyKey')
  })

  it('takes the tenant from the request when the send names none', async () => {
    await start()
    const req = { context: { tenant: 'b' }, payload: app.payload } as unknown as PayloadRequest
    await sendWhatsAppText({
      idempotencyKey: 'k',
      payload: app.payload,
      req,
      text: 'Hi',
      to: PHONE,
    })
    expect((await app.find('whatsapp-messages'))[0]).toMatchObject({ tenantKey: 'b' })
  })

  it('fails a send for a tenant without WhatsApp, and never uses the default account', async () => {
    await start()
    await sendWhatsAppText({
      idempotencyKey: 'k',
      payload: app.payload,
      tenant: 'c',
      text: 'Hi',
      to: PHONE,
    })
    await app.runJobs()
    expect(app.server.sends()).toHaveLength(0)
    expect((await app.find('whatsapp-messages'))[0]).toMatchObject({
      errorCode: 'not_configured',
      status: 'queued',
      tenantKey: 'c',
    })
  })

  it("takes each tenant's webhook with its own secret", async () => {
    const seen: (string | undefined)[] = []
    await start({ on: { 'message.incoming': ({ tenant }) => void seen.push(tenant) } })
    const event = incoming('hello')
    expect((await post('/whatsapp-automate/webhook/a', event, WEBHOOK_SECRET)).status).toBe(401)
    expect((await post('/whatsapp-automate/webhook/a', event, SHOP_A.webhookSecret)).status).toBe(
      200,
    )
    // The same message ID in another tenant is another event.
    expect(
      await (await post('/whatsapp-automate/webhook/b', event, SHOP_B.webhookSecret)).json(),
    ).toEqual({
      duplicate: false,
      ok: true,
    })
    // A tenant without WhatsApp answers as a wrong secret does: outsiders cannot list tenants.
    expect((await post('/whatsapp-automate/webhook/c', event, WEBHOOK_SECRET)).status).toBe(401)
    expect((await post('/whatsapp-automate/webhook/a%20b', event, WEBHOOK_SECRET)).status).toBe(404)
    expect((await post('/whatsapp-automate/webhook', event, WEBHOOK_SECRET)).status).toBe(200)
    await app.runJobs()
    expect(seen.sort()).toEqual(['a', 'b', undefined])
  })

  it('proves a code only on the number of the tenant that started it', async () => {
    await start({ verification: { appName: 'Shop', number: '+91 98000 00000' } })
    const attempt = await startWhatsAppVerification({
      payload: app.payload,
      purpose: 'sign-in',
      tenant: 'a',
    })
    expect(attempt.link).toStartWith('https://wa.me/971500000001?')

    await post(
      '/whatsapp-automate/webhook/b',
      incoming(attempt.message, 'm1'),
      SHOP_B.webhookSecret,
    )
    await post('/whatsapp-automate/webhook', incoming(attempt.message, 'm2'), WEBHOOK_SECRET)
    await app.runJobs()
    const invalid = app.server.sends().map(({ body }) => textOf(body))
    expect(invalid).toHaveLength(2)
    expect(invalid.every((text) => text.includes('not valid'))).toBe(true)

    await post(
      '/whatsapp-automate/webhook/a',
      incoming(attempt.message, 'm3'),
      SHOP_A.webhookSecret,
    )
    await app.runJobs()
    const replies = app.server.sends()
    expect(replies).toHaveLength(3)
    expect(replies[2]?.host).toBe('shop-a.test')
    expect(textOf(replies[2]!.body)).toContain('Reply YES')
  })

  it("runs tools for a tenant with that tenant's secret", async () => {
    const whoAmI = defineWhatsAppTool({
      name: 'who',
      handler: ({ tenant }) => ({ tenant: tenant ?? null }),
    })
    await start({ tools: { items: [whoAmI], secret: TOOLS_SECRET } })
    const call = (path: string, secret: string) =>
      app.call(path, { body: '{}', headers: { Authorization: `Bearer ${secret}` } })
    expect((await call('/whatsapp-automate/tools/a/who', TOOLS_SECRET)).status).toBe(401)
    expect(await (await call('/whatsapp-automate/tools/a/who', SHOP_A.toolsSecret)).json()).toEqual(
      {
        tenant: 'a',
      },
    )
    expect((await call('/whatsapp-automate/tools/b/who', TOOLS_SECRET)).status).toBe(401)
    expect(await (await call('/whatsapp-automate/tools/who', TOOLS_SECRET)).json()).toEqual({
      tenant: null,
    })
  })

  it("checks a tenant's connection", async () => {
    await start()
    expect((await checkWhatsAppConnection(app.payload, { tenant: 'd' })).ok).toBe(true)
    expect((await checkWhatsAppConnection(app.payload, { tenant: 'a' })).problems).toEqual([
      'The server has no account named "shop-a"',
    ])
    expect((await checkWhatsAppConnection(app.payload, { tenant: 'c' })).problems[0]).toContain(
      'API key',
    )
  })

  it('adds no tenant paths without the option', async () => {
    app = await startApp()
    const event = incoming('hello')
    expect((await post('/whatsapp-automate/webhook/a', event, WEBHOOK_SECRET)).status).toBe(404)
  })
})
