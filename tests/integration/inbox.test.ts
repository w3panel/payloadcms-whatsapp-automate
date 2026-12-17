import { afterEach, describe, expect, it } from 'bun:test'
import {
  sendWhatsAppTemplate,
  signWebhookBody,
  type WhatsAppAutomateOptions,
  type WhatsAppEvent,
} from '../../src'
import { PHONE, startApp, type TestApp, WEBHOOK_SECRET } from './harness'

let app: TestApp
afterEach(() => app.destroy())

const start = async (options?: Partial<WhatsAppAutomateOptions>) => (app = await startApp(options))

const incoming = (over: Record<string, unknown> = {}) => ({
  data: {
    contact_id: 'c1',
    contact_name: 'Asha',
    contact_phone: PHONE,
    content: 'I need help',
    message_id: 'm1',
    message_type: 'text',
    whatsapp_account: 'main',
  },
  event: 'message.incoming',
  timestamp: new Date().toISOString(),
  ...over,
})

const post = async (event: object | string, signature?: null | string) => {
  const body = typeof event === 'string' ? event : JSON.stringify(event)
  const header = signature === undefined ? await signWebhookBody(body, WEBHOOK_SECRET) : signature
  return app.call('/whatsapp-automate/webhook', {
    body,
    headers: header ? { 'X-Webhook-Signature': header } : {},
  })
}

describe('webhook endpoint', () => {
  it('stores a signed event, answers at once and handles it in a job', async () => {
    const seen: WhatsAppEvent[] = []
    await start({ on: { 'message.incoming': ({ event }) => void seen.push(event) } })
    const response = await post(incoming())
    expect([response.status, await response.json()]).toEqual([200, { duplicate: false, ok: true }])
    expect(seen).toHaveLength(0)

    await app.runJobs()
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ data: { content: 'I need help' }, type: 'message.incoming' })
    expect((await app.find('whatsapp-events'))[0]).toMatchObject({
      contactPhone: '********3210',
      messageId: 'm1',
      payload: null,
      status: 'processed',
    })
  })

  it('handles a repeated delivery once', async () => {
    let runs = 0
    await start({ on: { 'message.incoming': () => void runs++, test: () => void runs++ } })
    await Promise.all([post(incoming()), post(incoming()), post(incoming())])
    await app.runJobs()
    expect(await (await post(incoming())).json()).toEqual({ duplicate: true, ok: true })
    await app.runJobs()
    expect(runs).toBe(1)

    // Events without a message ID are recognised by their exact body.
    const test = incoming({ data: { test: true }, event: 'test' })
    await post(test)
    await post(test)
    await post(incoming({ data: { test: false }, event: 'test' }))
    await app.runJobs()
    expect(runs).toBe(3)
  })

  it('refuses requests it cannot trust or use', async () => {
    await start()
    const body = JSON.stringify(incoming())
    const signature = await signWebhookBody(body, WEBHOOK_SECRET)
    expect((await post(body, null)).status).toBe(401)
    expect((await post(body, await signWebhookBody(body, 'some-other-secret'))).status).toBe(401)
    expect((await post(body.replace('help', 'cash'), signature)).status).toBe(401)
    expect((await post('not json')).status).toBe(400)
    expect((await post({ event: 'x' })).status).toBe(400)
    expect((await post(incoming({ timestamp: '2026-01-01T00:00:00Z' }))).status).toBe(400)
    expect((await post(incoming({ data: { content: 'x'.repeat(1_100_000) } }))).status).toBe(413)
    expect(await app.find('whatsapp-events')).toHaveLength(0)
  })

  it('refuses everything without a secret', async () => {
    await start({ webhook: {} })
    expect((await post(incoming())).status).toBe(503)
  })

  it('retries a failing handler without logging personal data', async () => {
    let runs = 0
    await start({
      on: {
        'message.incoming': () => {
          if (++runs === 1) throw new Error(`Could not reach ${PHONE}`)
        },
      },
    })
    await post(incoming())
    await app.runJobs()
    expect((await app.find('whatsapp-events'))[0]).toMatchObject({
      errorMessage: 'Could not reach ********3210',
      status: 'failed',
    })
    expect(JSON.stringify(await app.find('payload-jobs'))).not.toContain(PHONE)
    await app.skipWait()
    expect(runs).toBe(2)
    expect((await app.find('whatsapp-events'))[0]).toMatchObject({
      errorMessage: null,
      status: 'processed',
    })
  })

  it('marks an outgoing message as sent', async () => {
    await start()
    await sendWhatsAppTemplate({
      idempotencyKey: 'order:1',
      payload: app.payload,
      template: 'plain',
      to: PHONE,
    })
    await app.runJobs()
    const data = { ...incoming().data, message_id: app.server.messages[0]!.id }
    await post(incoming({ data, event: 'message.sent' }))
    await app.runJobs()
    expect((await app.find('whatsapp-messages'))[0]!.status).toBe('sent')
  })
})
