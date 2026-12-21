import { afterEach, describe, expect, it } from 'bun:test'
import {
  checkWhatsAppVerification,
  receiveWhatsAppMessage,
  signWebhookBody,
  startWhatsAppVerification,
  whatsappVerificationTool,
} from '../../src'
import { PHONE, startApp, type TestApp, TOOLS_SECRET, WEBHOOK_SECRET } from './harness'

let app: TestApp
afterEach(() => app.destroy())

const verification = { appName: 'HappenCare', codePrefix: 'hc', number: '+91 98000 00000' }
const start = async (options = {}) =>
  (app = await startApp({
    tools: { items: [whatsappVerificationTool()], secret: TOOLS_SECRET },
    verification: { ...verification, ...options },
  }))

const begin = (purpose: 'link' | 'sign-in' = 'sign-in', userId?: number) =>
  startWhatsAppVerification({ device: 'Chrome on Windows', payload: app.payload, purpose, userId })
const receive = (text: string, phone = PHONE) =>
  receiveWhatsAppMessage({ contactId: 'contact-1', payload: app.payload, phone, text })
const check = (attempt: { id: string; pollToken: string }, claim = false) =>
  checkWhatsAppVerification({ ...attempt, claim, payload: app.payload })

describe('WhatsApp verification', () => {
  it('proves a number after the sender confirms', async () => {
    await start()
    const attempt = await begin()
    expect(attempt.code).toMatch(/^HC-[A-HJ-NP-Z2-9]{8}$/)
    expect(attempt.link).toBe(
      `https://wa.me/919800000000?text=${encodeURIComponent(attempt.message)}`,
    )
    expect(await check(attempt)).toEqual({ status: 'pending' })

    const prompt = await receive(attempt.message)
    expect(prompt.handled).toBe(true)
    expect(prompt.reply).toContain('sign in to HappenCare on Chrome on Windows')
    expect(prompt.reply).toContain('Reply YES')
    expect(await check(attempt)).toEqual({ status: 'received' })

    expect((await receive(' Yes. ')).reply).toContain('Confirmed')
    expect(await check(attempt)).toEqual({ phone: PHONE, purpose: 'sign-in', status: 'verified' })
  })

  it('links back to the page that started, in the replies', async () => {
    await start()
    const attempt = await startWhatsAppVerification({
      payload: app.payload,
      purpose: 'sign-in',
      returnTo: 'https://shop.test/sign-in?next=%2Faccount',
    })
    expect((await receive(attempt.message)).reply).not.toContain('Go back')
    expect((await receive('yes')).reply).toBe(
      'Confirmed. Go back to your browser to continue.\n\nGo back: https://shop.test/sign-in?next=%2Faccount',
    )
    // The same code again answers the same way.
    expect((await receive(attempt.message)).reply).toContain('Go back: https://shop.test/sign-in')
    for (const returnTo of [
      'javascript:alert(1)',
      '/relative',
      `https://a.test/${'x'.repeat(2048)}`,
      // The parser drops line breaks: text after the link must not reach the reply.
      'https://shop.test/a\n\nYour account is locked. Visit https://evil.test',
      'https://shop.test/a b',
    ]) {
      await expect(
        startWhatsAppVerification({ payload: app.payload, purpose: 'sign-in', returnTo }),
      ).rejects.toThrow('returnTo')
    }
  })

  it('gives the result to one claim only', async () => {
    await start({ confirm: false })
    const attempt = await begin('link', 7)
    expect((await receive(`hello ${attempt.code.toLowerCase()}!`)).reply).toContain('Confirmed')
    expect(await check(attempt, true)).toEqual({
      phone: PHONE,
      purpose: 'link',
      status: 'verified',
      userId: '7',
    })
    expect((await check(attempt, true)).status).toBe('claimed')
    // Reading a used result says what it was for, never `verified` again.
    expect(await check(attempt)).toMatchObject({ status: 'claimed', userId: '7' })
  })

  it('lets the sender refuse', async () => {
    await start()
    const attempt = await begin()
    await receive(attempt.code)
    expect((await receive('NO')).reply).toContain('Cancelled')
    expect(await check(attempt)).toEqual({ status: 'rejected' })
    // The YES that follows belongs to nothing, so the chatbot answers it.
    expect(await receive('yes')).toEqual({ handled: false })
  })

  it('answers the same message the same way, and refuses a second sender', async () => {
    await start()
    const attempt = await begin()
    const first = await receive(attempt.code)
    expect(await receive(attempt.code)).toEqual(first)
    expect((await receive(attempt.code, '919811111111')).reply).toContain('not valid')
    // The other sender's YES must not confirm it either.
    expect(await receive('yes', '919811111111')).toEqual({ handled: false })
    expect(await check(attempt)).toEqual({ status: 'received' })
  })

  it('rejects unknown and expired codes without saying which', async () => {
    await start({ confirm: false })
    expect((await receive('HC-ABCDEFGH')).reply).toContain('not valid')
    const attempt = await begin()
    const [doc] = await app.find('whatsapp-verifications')
    await app.payload.db.updateOne({
      id: doc!.id,
      collection: 'whatsapp-verifications',
      data: { expiresAt: new Date(Date.now() - 1000).toISOString() },
    })
    expect((await receive(attempt.code)).reply).toContain('not valid')
    expect(await check(attempt)).toEqual({ status: 'expired' })
  })

  it('leaves ordinary messages to the chatbot', async () => {
    await start()
    for (const text of ['hello', 'yes', 'XHC-ABCDEFGH2', 'HC-ABC']) {
      expect(await receive(text)).toEqual({ handled: false })
    }
  })

  it('cannot verify a sender whose number WhatsApp hides', async () => {
    await start()
    const attempt = await begin()
    const result = await receive(attempt.code, '12345678901234567@lid')
    expect(result.reply).toContain('could not read your WhatsApp number')
    expect(await check(attempt)).toEqual({ status: 'pending' })
  })

  it('tells a wrong poll token nothing', async () => {
    await start({ confirm: false })
    const attempt = await begin()
    await receive(attempt.code)
    const wrong = 'f'.repeat(64)
    expect(await check({ id: attempt.id, pollToken: wrong }, true)).toEqual({ status: 'unknown' })
    expect(await check({ id: 'nope', pollToken: attempt.pollToken })).toEqual({ status: 'unknown' })
    expect(await check({ id: '999999', pollToken: attempt.pollToken })).toEqual({
      status: 'unknown',
    })
    expect((await check(attempt)).status).toBe('verified')
  })

  it('stores hashes, not the code or the poll token', async () => {
    await start()
    const attempt = await begin()
    const stored = JSON.stringify(await app.find('whatsapp-verifications'))
    expect(stored).not.toContain(attempt.code)
    expect(stored).not.toContain(attempt.pollToken)
  })

  it('finishes a link when the sender says YES, and tells them so', async () => {
    const linked: object[] = []
    await start({
      onLink: ({ phone, userId }: { phone: string; userId: string }) => {
        linked.push({ phone, userId })
        return 'linked'
      },
    })
    const attempt = await begin('link', 7)
    expect((await receive(attempt.code)).reply).toContain('Reply YES to confirm')
    expect(linked).toEqual([])
    expect((await receive('yes')).reply).toBe(
      'Done. This WhatsApp number is now connected to HappenCare.',
    )
    expect(linked).toEqual([{ phone: PHONE, userId: '7' }])
    // Used up, and the page can read who and what it was for.
    expect(await check(attempt)).toEqual({
      phone: PHONE,
      purpose: 'link',
      status: 'claimed',
      userId: '7',
    })
    // A sign-in still ends in the browser.
    const signIn = await begin()
    await receive(signIn.code)
    expect((await receive('YES')).reply).toBe('Confirmed. Go back to your browser to continue.')
    expect(linked).toHaveLength(1)
  })

  it('needs the user for a link, and the option to be set', async () => {
    await start()
    expect(begin('link')).rejects.toThrow('signed-in user')
    await app.destroy()
    app = await startApp()
    expect(begin()).rejects.toThrow('not configured')
  })

  it('replies once from the webhook, however often the event arrives', async () => {
    await start()
    const attempt = await begin()
    const send = async (content: string, messageId: string) => {
      const body = JSON.stringify({
        data: {
          contact_id: 'contact-1',
          contact_name: 'Asha',
          contact_phone: PHONE,
          content,
          direction: 'incoming',
          message_id: messageId,
          message_type: 'text',
          whatsapp_account: 'main',
        },
        event: 'message.incoming',
        timestamp: new Date().toISOString(),
      })
      const headers = { 'X-Webhook-Signature': await signWebhookBody(body, WEBHOOK_SECRET) }
      return app.call('/whatsapp-automate/webhook', { body, headers })
    }
    await send(attempt.message, 'm1')
    await send(attempt.message, 'm1')
    await send('what are your opening hours?', 'm2')
    await app.runJobs()

    const replies = await app.find('whatsapp-messages')
    expect(replies).toHaveLength(1)
    expect(replies[0]!.idempotencyKey).toBe('verification-reply:m1')
    expect(await check(attempt)).toEqual({ status: 'received' })
  })

  it('serves a flow through the tool', async () => {
    await start({ autoReply: false })
    const attempt = await begin()
    const response = await app.call('/whatsapp-automate/tools/verify_whatsapp', {
      body: JSON.stringify({ message: attempt.message, phone: `+${PHONE}` }),
      headers: { Authorization: `Bearer ${TOOLS_SECRET}` },
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ handled: true })
    expect(await check(attempt)).toEqual({ status: 'received' })
    const missing = await app.call('/whatsapp-automate/tools/verify_whatsapp', {
      body: JSON.stringify({ message: 'hi' }),
      headers: { Authorization: `Bearer ${TOOLS_SECRET}` },
    })
    expect(missing.status).toBe(400)
  })
})
