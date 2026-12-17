import { afterEach, describe, expect, it } from 'bun:test'
import { checkWhatsAppConnection, sendWhatsAppTemplate } from '../../src'
import { PHONE, startApp, type TestApp } from './harness'

let app: TestApp
afterEach(() => app.destroy())

describe('plugin', () => {
  it('keeps the same schema when disabled', async () => {
    const shape = (current: TestApp) => [
      current.payload.config.collections.map(({ slug }) => slug),
      current.payload.config.jobs.tasks?.map(({ slug }) => slug),
    ]
    app = await startApp()
    const enabled = shape(app)
    await app.destroy()
    app = await startApp({ enabled: false })
    expect(shape(app)).toEqual(enabled)
    expect(enabled[1]).toEqual(['whatsapp:send', 'whatsapp:process-event', 'whatsapp:reconcile'])
  })

  it('sends from a collection hook with the same request', async () => {
    app = await startApp({}, [
      {
        slug: 'orders',
        fields: [{ name: 'phone', type: 'text' }],
        hooks: {
          afterChange: [
            async ({ doc, req }) => {
              await sendWhatsAppTemplate({
                idempotencyKey: `order:${doc.id}`,
                payload: req.payload,
                req,
                template: 'plain',
                to: doc.phone,
              })
            },
          ],
        },
      },
    ])
    await app.payload.create({ collection: 'orders', data: { phone: PHONE }, overrideAccess: true })
    await app.runJobs()
    expect(app.server.sends()).toHaveLength(1)
  })

  it('says when the plugin is missing', async () => {
    app = await startApp()
    const payload = { config: { custom: {} } } as never
    const send = sendWhatsAppTemplate({ idempotencyKey: 'x', payload, template: 'x', to: PHONE })
    await expect(send).rejects.toThrow('is not in this Payload config')
  })
})

describe('connection check', () => {
  it('reports a working connection', async () => {
    app = await startApp({ connection: { account: 'main' } })
    expect(await checkWhatsAppConnection(app.payload)).toEqual({
      account: { name: 'main', status: 'active', type: 'cloud_api' },
      ok: true,
      problems: [],
      supportsTemplates: true,
    })
    app.server.state.accountType = 'qr'
    expect((await checkWhatsAppConnection(app.payload)).supportsTemplates).toBe(false)
  })

  it('explains what is wrong', async () => {
    app = await startApp({ connection: { account: 'other' } })
    const problem = async () => (await checkWhatsAppConnection(app.payload)).problems[0]
    expect(await problem()).toBe('The server has no account named "other"')
    app.server.state.down = true
    expect(await problem()).toBe('WhatsMate request failed')
    await app.destroy()
    app = await startApp({ connection: { apiKey: 'wrong' } })
    expect(await problem()).toBe('Invalid API key (HTTP 401)')
  })
})
