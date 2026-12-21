import { afterEach, describe, expect, it } from 'bun:test'
import { sendWhatsAppTemplate, sendWhatsAppText, type WhatsAppAutomateOptions } from '../../src'
import { deliverMessage } from '../../src/outbox/deliver'
import { getRuntime } from '../../src/runtime'
import { timeoutError } from '../fakeServer'
import { PHONE, startApp, type TestApp } from './harness'

let app: TestApp
afterEach(() => app.destroy())

const start = async (options?: Partial<WhatsAppAutomateOptions>) => (app = await startApp(options))

const sendTemplate = (over: Partial<Parameters<typeof sendWhatsAppTemplate>[0]> = {}) =>
  sendWhatsAppTemplate({
    idempotencyKey: 'order:1',
    params: { '1': 'Asha', '2': '5 pm' },
    payload: app.payload,
    template: 'greeting',
    to: '98765 43210',
    ...over,
  })

const message = async () => (await app.find('whatsapp-messages'))[0]!

describe('sending', () => {
  it('queues, sends and records a template', async () => {
    await start()
    expect(await sendTemplate()).toMatchObject({ created: true, status: 'queued' })
    expect(app.server.sends()).toHaveLength(0)

    await app.runJobs()
    expect(app.server.sends()).toHaveLength(1)
    expect(app.server.sends()[0]!.body).toMatchObject({
      phone_number: PHONE,
      template_name: 'greeting',
      template_params: { '1': 'Asha', '2': '5 pm' },
    })
    expect(await message()).toMatchObject({
      attempts: 1,
      remoteId: app.server.messages[0]!.id,
      status: 'accepted',
    })
  })

  it('sends text, creating the contact when needed', async () => {
    await start({ connection: { account: 'main' } })
    await sendWhatsAppText({ idempotencyKey: 't1', payload: app.payload, text: 'Hi', to: PHONE })
    await app.runJobs()
    expect(app.server.messages[0]).toMatchObject({ content: { body: 'Hi' }, message_type: 'text' })
    expect(app.server.sends()[0]!.body.whatsapp_account).toBe('main')
    expect((await message()).status).toBe('accepted')
  })

  it('sends once per idempotency key', async () => {
    await start()
    const first = await sendTemplate()
    expect(await sendTemplate({ template: 'plain' })).toEqual({ ...first, created: false })
    await app.runJobs()
    expect(await sendTemplate()).toMatchObject({ created: false, status: 'accepted' })
    await app.runJobs()
    expect(app.server.sends()).toHaveLength(1)
  })

  it('sends once when the same key is queued at the same moment', async () => {
    await start()
    const results = await Promise.all(Array.from({ length: 5 }, () => sendTemplate()))
    expect(new Set(results.map(({ id }) => id)).size).toBe(1)
    await app.runJobs()
    expect(app.server.sends()).toHaveLength(1)
  })

  it('sends once when several workers pick up the same message', async () => {
    await start()
    const { id } = await sendTemplate()
    const runtime = getRuntime(app.payload)
    const results = await Promise.all(
      Array.from({ length: 8 }, () => deliverMessage(app.payload, runtime, String(id))),
    )
    expect(results.filter((result) => result === 'accepted')).toHaveLength(1)
    expect(app.server.sends()).toHaveLength(1)
  })

  it('rejects invalid input', async () => {
    await start()
    await expect(sendTemplate({ to: 'nobody' })).rejects.toThrow('Invalid phone number')
    await expect(sendTemplate({ idempotencyKey: ' ' })).rejects.toThrow('idempotencyKey')
    expect(await app.find('whatsapp-messages')).toHaveLength(0)
  })

  it('sends nothing when disabled', async () => {
    await start({ enabled: false })
    expect(await sendTemplate()).toEqual({ created: false, id: null, status: 'disabled' })
    expect((await app.call('/whatsapp-automate/webhook')).status).toBe(404)
    expect(await app.find('whatsapp-messages')).toHaveLength(0)
  })
})

describe('privacy', () => {
  const stored = async () =>
    JSON.stringify([await app.find('whatsapp-messages'), await app.find('payload-jobs')])

  it('keeps no phone number or content after sending', async () => {
    await start()
    await sendTemplate()
    expect((await message()).recipient).toBe('********3210')
    await app.runJobs()
    expect(await stored()).not.toContain(PHONE)
    expect(await stored()).not.toContain('Asha')
  })

  it('keeps them when the app asks for it', async () => {
    await start({ logging: { messageText: true, phoneNumbers: true } })
    await sendTemplate()
    await app.runJobs()
    expect(await message()).toMatchObject({ content: '{"1":"Asha","2":"5 pm"}', recipient: PHONE })
  })

  it('is closed by default, and never exposes the stored request', async () => {
    await start()
    await sendTemplate()
    const read = () => app.payload.find({ collection: 'whatsapp-messages', overrideAccess: false })
    await expect(read()).rejects.toThrow()
    await app.destroy()

    await start({ access: { read: () => true } })
    await sendTemplate()
    const { docs } = await read()
    expect(docs).toHaveLength(1)
    expect(JSON.stringify(docs)).not.toContain(PHONE)
    const create = app.payload.create({
      collection: 'whatsapp-messages',
      data: { idempotencyKey: 'x', kind: 'text', recipient: 'x' },
      overrideAccess: false,
    })
    await expect(create).rejects.toThrow()
  })

  it('keeps secrets out of the serialized config', async () => {
    await start()
    expect(JSON.stringify(app.payload.config.custom)).not.toContain('whm_')
  })
})

describe('failures that certainly did not send', () => {
  it('gives up at once when the server rejects the message', async () => {
    await start()
    await sendTemplate({ template: 'draft' })
    await app.runJobs()
    expect(await message()).toMatchObject({
      errorCode: 'rejected',
      errorMessage: 'Template is not approved (HTTP 400)',
      request: null,
      status: 'failed',
    })
    await app.skipWait()
    expect(app.server.sends()).toHaveLength(1)
  })

  it('retries later when the server is unreachable', async () => {
    await start()
    app.server.state.down = true
    await sendTemplate()
    await app.runJobs()
    const waiting = await message()
    expect(waiting).toMatchObject({ attempts: 1, errorCode: 'network_error', status: 'queued' })
    expect(Date.parse(waiting.nextAttemptAt)).toBeGreaterThan(Date.now() + 20_000)

    app.server.state.down = false
    await app.skipWait()
    expect(await message()).toMatchObject({ attempts: 2, errorCode: null, status: 'accepted' })
    expect(app.server.messages).toHaveLength(1)
  })

  it('waits as long as a rate limit asks', async () => {
    await start()
    app.server.script.push(() => app.server.fail(429, 'Slow down', { 'Retry-After': '600' }))
    await sendTemplate()
    await app.runJobs()
    expect(Date.parse((await message()).nextAttemptAt)).toBeGreaterThan(Date.now() + 590_000)
  })

  it('fails after the last attempt', async () => {
    await start({ jobs: { maxAttempts: 2 } })
    app.server.state.down = true
    await sendTemplate()
    await app.runJobs()
    await app.skipWait()
    expect(await message()).toMatchObject({ attempts: 2, request: null, status: 'failed' })
  })
})

describe('sends without a clear answer', () => {
  /** The server handles the message, but its answer never arrives. */
  const answerLost = (handle: () => Response) => {
    handle()
    throw timeoutError()
  }
  /** The request never reaches the server. */
  const requestLost = () => {
    throw timeoutError()
  }

  it('does not resend a message the server already has', async () => {
    await start()
    app.server.script.push(answerLost)
    await sendTemplate()
    await app.runJobs()
    expect(await message()).toMatchObject({ errorCode: 'timeout', status: 'unknown' })

    app.server.messages[0]!.status = 'delivered'
    await app.skipWait()
    expect(await message()).toMatchObject({
      errorCode: null,
      remoteId: app.server.messages[0]!.id,
      request: null,
      status: 'delivered',
    })
    expect(app.server.sends()).toHaveLength(1)
  })

  it('sends again once the server shows it has no such message', async () => {
    await start()
    app.server.script.push(requestLost)
    await sendTemplate()
    await app.runJobs()
    expect((await message()).status).toBe('unknown')
    await app.skipWait()
    expect(await message()).toMatchObject({ attempts: 2, status: 'accepted' })
    expect(app.server.messages).toHaveLength(1)
  })

  it('treats a gateway error like a timeout', async () => {
    await start()
    app.server.script.push((handle) => {
      handle()
      return new Response('<html>Bad gateway', { status: 502 })
    })
    await sendTemplate()
    await app.runJobs()
    expect((await message()).status).toBe('unknown')
    await app.skipWait()
    expect((await message()).status).toBe('accepted')
    expect(app.server.messages).toHaveLength(1)
  })

  it('stays unknown while the server cannot be asked', async () => {
    await start()
    app.server.script.push(requestLost)
    await sendTemplate()
    await app.runJobs()
    app.server.state.down = true
    await app.skipWait()
    expect((await message()).status).toBe('unknown')
    app.server.state.down = false
    await app.skipWait()
    expect((await message()).status).toBe('accepted')
    expect(app.server.messages).toHaveLength(1)
  })

  it('does not send again when another message could be this one', async () => {
    await start()
    const contact = app.server.contactByPhone(PHONE)
    app.server.script.push(requestLost)
    await sendTemplate()
    await app.runJobs()
    app.server.addMessage(contact.id, {
      content: { body: 'Some other template' },
      message_type: 'template',
    })
    await app.skipWait()
    expect(await message()).toMatchObject({ errorCode: 'unconfirmed', status: 'unknown' })
    expect(app.server.sends()).toHaveLength(1)
  })

  it('does not send again when the server clock is off', async () => {
    await start()
    app.server.script.push(answerLost)
    await sendTemplate()
    await app.runJobs()
    app.server.messages[0]!.created_at = new Date(Date.now() - 1_800_000).toISOString()
    await app.skipWait()
    expect((await message()).status).toBe('unknown')
    expect(app.server.sends()).toHaveLength(1)
  })

  it('tells two lost messages to one person apart', async () => {
    await start()
    app.server.script.push(answerLost, answerLost)
    await sendTemplate()
    await sendTemplate({ idempotencyKey: 'order:2', template: 'plain' })
    await app.runJobs()
    await app.skipWait()
    const saved = await app.find('whatsapp-messages')
    expect(saved.map(({ status }) => status)).toEqual(['accepted', 'accepted'])
    const bodyOf = (id: string) => app.server.messages.find((m) => m.id === id)?.content?.body
    expect(saved.map(({ remoteId }) => bodyOf(remoteId))).toEqual([
      'Hello Asha, see you at 5 pm.',
      'Your order is ready.',
    ])
    expect(app.server.sends()).toHaveLength(2)
  })

  it('checks a message whose worker died while sending', async () => {
    await start()
    // This worker never gets to record anything after the server has the message.
    app.server.script.push((handle) => {
      handle()
      return new Promise<Response>(() => {})
    })
    const { id } = await sendTemplate()
    void deliverMessage(app.payload, getRuntime(app.payload), String(id))
    while (!app.server.messages.length) await Bun.sleep(5)
    expect((await message()).status).toBe('unknown')
    await app.skipWait()
    expect((await message()).status).toBe('accepted')
    expect(app.server.messages).toHaveLength(1)
  })
})

describe('status checks', () => {
  it('follows a message to delivery without reading the conversation', async () => {
    await start()
    await sendTemplate()
    await app.runJobs()
    const remote = app.server.messages[0]!
    const incoming = app.server.addMessage(remote.contact, { direction: 'incoming' })

    remote.status = 'sent'
    await app.skipWait()
    expect((await message()).status).toBe('sent')
    remote.status = 'delivered'
    await app.skipWait()
    expect((await message()).status).toBe('delivered')
    expect(incoming.readByUs).toBe(false)
  })

  it('records a delivery failure', async () => {
    await start()
    await sendTemplate()
    await app.runJobs()
    Object.assign(app.server.messages[0]!, {
      error_message: `(131026) ${PHONE} is not on WhatsApp`,
      status: 'failed',
    })
    await app.skipWait()
    expect(await message()).toMatchObject({
      errorCode: 'delivery_failed',
      errorMessage: '(131026) ********3210 is not on WhatsApp',
      status: 'failed',
    })
    expect(app.server.sends()).toHaveLength(1)
  })

  it('stops looking after the last check', async () => {
    await start()
    await sendTemplate()
    await app.runJobs()
    for (let check = 0; check < 8; check++) await app.skipWait()
    expect(await app.find('payload-jobs', { completedAt: { exists: false } })).toHaveLength(0)
    expect((await message()).status).toBe('accepted')
  })
})

describe('maintenance', () => {
  const age = async (collection: string, data: object) => {
    for (const { id } of await app.find(collection)) {
      await app.payload.db.updateOne({ id, collection, data: data as Record<string, unknown> })
    }
  }
  const sweep = async () => {
    await app.payload.jobs.queue({
      input: {},
      overrideAccess: true,
      queue: 'whatsapp',
      task: 'whatsapp:reconcile',
    })
    await app.runJobs()
  }
  const hourAgo = () => new Date(Date.now() - 3_600_000).toISOString()

  it('sends a message whose job was lost', async () => {
    await start()
    await sendTemplate()
    await app.payload.delete({ collection: 'payload-jobs', overrideAccess: true, where: {} })
    await sweep()
    expect(app.server.sends()).toHaveLength(0)
    await age('whatsapp-messages', { updatedAt: hourAgo() })
    await sweep()
    expect(app.server.sends()).toHaveLength(1)
  })

  it('deletes finished records after the retention period, but never unsent ones', async () => {
    await start({ retention: { messagesDays: 30 } })
    await sendTemplate()
    await app.runJobs()
    app.server.state.down = true
    await sendTemplate({ idempotencyKey: 'order:2' })
    await app.runJobs()
    await age('whatsapp-messages', {
      createdAt: new Date(Date.now() - 31 * 86_400_000).toISOString(),
    })
    await sweep()
    const left = await app.find('whatsapp-messages')
    expect(left.map(({ idempotencyKey }) => idempotencyKey)).toEqual(['order:2'])
  })
})
