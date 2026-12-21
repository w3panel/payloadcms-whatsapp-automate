import { afterEach, describe, expect, it } from 'bun:test'
import { receiveWhatsAppMessage } from '../../src'
import { whatsappPayloadAuth } from '../../src/payload-auth'
import { PHONE, startApp, type TestApp } from './harness'

const OTHER_PHONE = '919811111111'
const PASSWORD = 'correct-horse-battery'

let app: TestApp
afterEach(() => app.destroy())

const setup = async (verification: object = {}) => {
  app = await startApp(
    { verification: { appName: 'HappenCare', confirm: false, ...verification } },
    [],
    [whatsappPayloadAuth()],
  )

  /** One browser: keeps the auth cookie it is given. */
  const browser = () => {
    let cookie = ''
    return async (path: string, body: object = {}, signedInCookie = '') => {
      if (signedInCookie) cookie = signedInCookie
      const response = await app.call(`/whatsapp-automate/auth/${path}`, {
        body: JSON.stringify(body),
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14) Version/17 Safari/605',
          ...(cookie ? { Cookie: cookie } : {}),
        },
      })
      const set = response.headers.get('Set-Cookie')
      if (set) cookie = set.split(';')[0]!
      // oxlint-disable-next-line typescript/no-explicit-any
      return { body: (await response.json()) as any, status: response.status }
    }
  }

  const createUser = async (email: string, phone?: { number: string; verified: boolean }) => {
    const user = await app.payload.create({
      collection: 'users',
      data: { email, password: PASSWORD },
      overrideAccess: true,
    })
    if (phone) {
      await app.payload.db.updateOne({
        id: user.id,
        collection: 'users',
        data: { phoneNumber: phone.number, phoneNumberVerified: phone.verified },
      })
    }
    return user.id
  }
  /** A browser signed in with a password, the ordinary way. */
  const signedIn = async (email: string) => {
    const id = await createUser(email)
    const { token } = await app.payload.login({
      collection: 'users',
      data: { email, password: PASSWORD },
    })
    const call = browser()
    return {
      call: (path: string, body: object = {}) => call(path, body, `payload-token=${token}`),
      id,
    }
  }
  const user = (id: number | string) =>
    app.payload.findByID({ id, collection: 'users', overrideAccess: true }) as Promise<
      Record<string, unknown>
    >
  const send = (code: string, phone = PHONE) =>
    receiveWhatsAppMessage({ payload: app.payload, phone, text: code })

  return { browser, createUser, send, signedIn, user }
}

describe('Payload auth plugin', () => {
  it('adds the phone fields to the auth collection', async () => {
    await setup()
    const names = app.payload.collections.users!.config.fields.map((field) =>
      'name' in field ? field.name : '',
    )
    expect(names).toContain('phoneNumber')
    expect(names).toContain('phoneNumberVerified')
  })

  it('signs in the browser that started, once, with a working Payload cookie', async () => {
    const { browser, createUser, send } = await setup()
    await createUser('asha@example.com', { number: `+${PHONE}`, verified: true })

    const call = browser()
    const { body: started } = await call('start', { purpose: 'sign-in' })
    const mine = { id: started.id, pollToken: started.pollToken }
    expect((await call('status', mine)).body).toEqual({ status: 'pending' })
    expect((await call('start', { purpose: 'link' })).status).toBe(401)

    await send(started.code)
    const done = await call('status', mine)
    expect(done.body).toMatchObject({ status: 'signed_in' })
    // Payload now sees this browser as the user: only a signed-in one may start a link.
    expect((await call('start', { purpose: 'link' })).status).toBe(200)
    const [doc] = await app.find('whatsapp-verifications')
    expect(doc!.device).toBe('Safari on Mac')

    const thief = browser()
    expect((await thief('status', mine)).body).toEqual({ status: 'claimed' })
    expect((await thief('start', { purpose: 'link' })).status).toBe(401)
  })

  it('does not sign in by a number that is unknown or unproven', async () => {
    const { browser, createUser, send } = await setup()
    await createUser('typed@example.com', { number: `+${PHONE}`, verified: false })
    const call = browser()
    const { body: started } = await call('start', { purpose: 'sign-in' })
    await send(started.code)
    const mine = { id: started.id, pollToken: started.pollToken }
    expect((await call('status', mine)).body).toEqual({ status: 'no_account' })
    expect((await call('start', { purpose: 'link' })).status).toBe(401)
  })

  it('links a number when the sender confirms, taking it from an unproven holder', async () => {
    const { createUser, send, signedIn, user } = await setup()
    const squatter = await createUser('squatter@example.com', {
      number: `+${PHONE}`,
      verified: false,
    })
    const { call, id } = await signedIn('asha@example.com')

    const { body: started } = await call('start', { purpose: 'link' })
    const mine = { id: started.id, pollToken: started.pollToken }
    // Nothing more is asked of the browser: the message itself finishes the link.
    expect((await send(started.code)).reply).toBe(
      'Done. This WhatsApp number is now connected to HappenCare.',
    )
    expect(await user(id)).toMatchObject({ phoneNumber: `+${PHONE}`, phoneNumberVerified: true })
    expect((await user(squatter)).phoneNumber).toBeNull()
    expect((await call('status', mine)).body).toEqual({ phone: '********3210', status: 'linked' })
    expect((await call('link', mine)).body).toEqual({ status: 'claimed' })
  })

  it('refuses a number proven on another account', async () => {
    const { createUser, send, signedIn, user } = await setup()
    await createUser('owner@example.com', { number: `+${PHONE}`, verified: true })
    const asha = await signedIn('asha@example.com')

    const first = (await asha.call('start', { purpose: 'link' })).body
    expect((await send(first.code)).reply).toContain('already connected to another')
    const mine = { id: first.id, pollToken: first.pollToken }
    expect((await asha.call('status', mine)).body).toEqual({ status: 'number_in_use' })
    expect((await user(asha.id)).phoneNumber).toBeFalsy()

    const second = (await asha.call('start', { purpose: 'link' })).body
    await send(second.code, OTHER_PHONE)
    const again = { id: second.id, pollToken: second.pollToken }
    expect((await asha.call('status', again)).body.status).toBe('linked')
  })

  it('leaves the link to the page when the app handles linking and fails', async () => {
    const { send, signedIn, user } = await setup({
      onLink: () => {
        throw new Error('database is away')
      },
    })
    const asha = await signedIn('asha@example.com')
    const other = await signedIn('other@example.com')

    const started = (await asha.call('start', { purpose: 'link' })).body
    const mine = { id: started.id, pollToken: started.pollToken }
    expect((await send(started.code)).reply).toBe('Confirmed. Go back to your browser to continue.')
    expect((await asha.call('status', mine)).body).toEqual({
      phone: '********3210',
      status: 'verified',
    })
    // Only the account that started it, so a leaked token cannot move the number elsewhere.
    expect((await other.call('link', mine)).status).toBe(403)
    expect((await asha.call('link', mine)).body).toEqual({
      phone: '********3210',
      status: 'linked',
    })
    expect(await user(asha.id)).toMatchObject({ phoneNumberVerified: true })
  })

  it('lets nobody mark a number as proven through the API', async () => {
    const { createUser, user } = await setup()
    const id = await createUser('asha@example.com', { number: `+${PHONE}`, verified: true })
    await app.payload.update({
      id,
      collection: 'users',
      data: { phoneNumber: `+${OTHER_PHONE}`, phoneNumberVerified: true },
      overrideAccess: true,
    })
    expect(await user(id)).toMatchObject({
      phoneNumber: `+${OTHER_PHONE}`,
      phoneNumberVerified: false,
    })
    await app.payload.update({
      id,
      collection: 'users',
      data: { phoneNumberVerified: true },
      overrideAccess: true,
    })
    expect((await user(id)).phoneNumberVerified).toBe(false)
  })

  it('rejects bad input and a collection without auth', async () => {
    const { browser } = await setup()
    const call = browser()
    expect((await call('start', { purpose: 'admin' })).status).toBe(400)
    expect((await call('status', { id: 'x', pollToken: 'y' })).body).toEqual({ status: 'unknown' })
    expect(() =>
      whatsappPayloadAuth({ collection: 'pages' })({
        collections: [{ slug: 'pages', fields: [] }],
      } as never),
    ).toThrow('not an auth collection')
  })
})
