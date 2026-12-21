import { afterEach, describe, expect, it } from 'bun:test'
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { createAuthClient } from 'better-auth/client'
import { phoneNumber } from 'better-auth/plugins'
import { receiveWhatsAppMessage } from '../../src'
import { whatsappAuth, type WhatsAppAuthOptions } from '../../src/better-auth'
import { whatsappAuthClient } from '../../src/better-auth/client'
import { PHONE, startApp, type TestApp } from './harness'

const ORIGIN = 'https://app.test'
const OTHER_PHONE = '919811111111'

let app: TestApp
afterEach(() => app.destroy())

const setup = async (
  linkOnYes = false,
  authOptions: Partial<WhatsAppAuthOptions> = {},
  { disableSignUp = false } = {},
) => {
  // The users live in better-auth's own database here, so the app says how a number is added.
  let link: (userId: string, phone: string) => Promise<void> = async () => {}
  app = await startApp({
    verification: {
      appName: 'HappenCare',
      confirm: false,
      onLink: linkOnYes
        ? async ({ phone, userId }) => {
            await link(userId, phone)
            return 'linked' as const
          }
        : undefined,
    },
  })
  const auth = betterAuth({
    baseURL: ORIGIN,
    database: memoryAdapter({ account: [], session: [], user: [], verification: [] }),
    emailAndPassword: { disableSignUp, enabled: true },
    plugins: [
      phoneNumber({ sendOTP: () => {} }),
      whatsappAuth({ getPayload: () => app.payload, ...authOptions }),
    ],
    secret: 'better-auth-secret-0123456789abcdef',
  })
  const context = await auth.$context
  link = async (userId, phone) => {
    await context.internalAdapter.updateUser(userId, {
      phoneNumber: `+${phone}`,
      phoneNumberVerified: true,
    })
  }

  /** One browser: keeps the cookies it is given. */
  const browser = () => {
    let cookie = ''
    return async (path: string, body: object = {}) => {
      const response = await auth.handler(
        new Request(`${ORIGIN}/api/auth${path}`, {
          body: JSON.stringify(body),
          headers: {
            'Content-Type': 'application/json',
            Origin: ORIGIN,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36',
            ...(cookie ? { Cookie: cookie } : {}),
          },
          method: 'POST',
        }),
      )
      const set = response.headers.getSetCookie().map((value) => value.split(';')[0])
      if (set.length) cookie = set.join('; ')
      // oxlint-disable-next-line typescript/no-explicit-any
      return { body: (await response.json().catch(() => null)) as any, status: response.status }
    }
  }

  const signUp = async (email: string, phone?: { number: string; verified: boolean }) => {
    const call = browser()
    const { body } = await call('/sign-up/email', {
      email,
      name: 'Asha',
      password: 'correct-horse',
    })
    if (phone) {
      await context.internalAdapter.updateUser(body.user.id, {
        phoneNumber: phone.number,
        phoneNumberVerified: phone.verified,
      })
    }
    return { call, id: body.user.id as string }
  }
  const user = async (id: string) =>
    (await context.internalAdapter.findUserById(id)) as unknown as Record<string, unknown>
  const send = (code: string, phone = PHONE) =>
    receiveWhatsAppMessage({ payload: app.payload, phone, text: code })

  return { auth, browser, send, signUp, user }
}

describe('better-auth plugin', () => {
  it('signs in the browser that started, once', async () => {
    const { browser, send, signUp } = await setup()
    await signUp('asha@example.com', { number: `+${PHONE}`, verified: true })

    const call = browser()
    const { body: started } = await call('/whatsapp/start', { purpose: 'sign-in' })
    expect(started.link).toBeUndefined()
    const mine = { id: started.id, pollToken: started.pollToken }
    expect((await call('/whatsapp/status', mine)).body).toEqual({ status: 'pending' })

    await send(started.code)
    expect((await call('/whatsapp/status', mine)).body).toEqual({ status: 'signed_in' })
    // Only a signed-in browser may start a link, so this shows the session cookie was set.
    expect((await call('/whatsapp/start', { purpose: 'link' })).status).toBe(200)

    // The same result signs nobody else in.
    const thief = browser()
    expect((await thief('/whatsapp/status', mine)).body).toEqual({ status: 'claimed' })
    expect((await thief('/whatsapp/start', { purpose: 'link' })).status).toBe(401)
  })

  it('asks the sender to confirm with the device named', async () => {
    const { browser } = await setup()
    const { body: started } = await browser()('/whatsapp/start', { purpose: 'sign-in' })
    const [doc] = await app.find('whatsapp-verifications')
    expect(doc!.device).toBe('Chrome on Windows')
    expect(started.message).toContain('sign in to HappenCare')
  })

  it('does not sign in by a number that is unknown or unproven, with sign-up off', async () => {
    const { browser, send, signUp } = await setup(false, { signUp: false })
    await signUp('typed@example.com', { number: `+${PHONE}`, verified: false })
    const call = browser()
    const { body: started } = await call('/whatsapp/start', { purpose: 'sign-in' })
    await send(started.code)
    const mine = { id: started.id, pollToken: started.pollToken }
    expect((await call('/whatsapp/status', mine)).body).toEqual({ status: 'no_account' })
    expect((await call('/whatsapp/start', { purpose: 'link' })).status).toBe(401)
  })

  it('accepts a trusted page to go back to, and no other', async () => {
    const { browser } = await setup()
    const call = browser()
    expect(
      (await call('/whatsapp/start', { purpose: 'sign-in', returnTo: 'https://evil.test/' }))
        .status,
    ).toBe(400)
    const { status } = await call('/whatsapp/start', {
      purpose: 'sign-in',
      returnTo: `${ORIGIN}/sign-in`,
    })
    expect(status).toBe(200)
    expect((await app.find('whatsapp-verifications'))[0]?.returnTo).toBe(`${ORIGIN}/sign-in`)
  })

  it('creates the account on a first sign-in, taking the number from an unproven holder', async () => {
    const { auth, browser, send, signUp, user } = await setup()
    const holder = await signUp('typed@example.com', { number: `+${PHONE}`, verified: false })
    const call = browser()
    const { body: started } = await call('/whatsapp/start', { purpose: 'sign-in' })
    await send(started.code)
    const mine = { id: started.id, pollToken: started.pollToken }
    expect((await call('/whatsapp/status', mine)).body).toEqual({
      newAccount: true,
      status: 'signed_in',
    })
    expect((await call('/whatsapp/start', { purpose: 'link' })).status).toBe(200)
    expect((await user(holder.id)).phoneNumber).toBeNull()
    const context = await auth.$context
    const [created] = await context.adapter.findMany<Record<string, unknown>>({
      model: 'user',
      where: [{ field: 'phoneNumberVerified', value: true }],
    })
    expect(created).toMatchObject({ phoneNumber: `+${PHONE}`, phoneNumberVerified: true })
    // Not guessable, so nobody can take the address first to block the sign-up.
    expect(created!.email).toMatch(new RegExp(`^${PHONE}\\.[0-9a-f]{12}@whatsapp\\.invalid$`))

    // The next sign-in finds that account.
    const again = browser()
    const { body: second } = await again('/whatsapp/start', { purpose: 'sign-in' })
    await send(second.code)
    expect(
      (await again('/whatsapp/status', { id: second.id, pollToken: second.pollToken })).body,
    ).toEqual({ status: 'signed_in' })
  })

  it('answers sign_up_failed when the account cannot be made, and changes nothing', async () => {
    // The memory adapter has no unique emails, so the failure comes from the app instead.
    const { browser, send, signUp, user } = await setup(false, {
      signUp: {
        email: () => {
          throw new Error('No address for this account')
        },
      },
    })
    const holder = await signUp('typed@example.com', { number: `+${PHONE}`, verified: false })
    const call = browser()
    const { body: started } = await call('/whatsapp/start', { purpose: 'sign-in' })
    await send(started.code)
    const mine = { id: started.id, pollToken: started.pollToken }
    expect((await call('/whatsapp/status', mine)).body).toEqual({ status: 'sign_up_failed' })
    expect((await user(holder.id)).phoneNumber).toBe(`+${PHONE}`)
  })

  it('keeps sign-up closed where better-auth closed it, unless told otherwise', async () => {
    const { browser, send } = await setup(false, {}, { disableSignUp: true })
    const call = browser()
    const { body: started } = await call('/whatsapp/start', { purpose: 'sign-in' })
    await send(started.code)
    const mine = { id: started.id, pollToken: started.pollToken }
    expect((await call('/whatsapp/status', mine)).body).toEqual({ status: 'no_account' })
  })

  it('turns sign-up off with WHATSAPP_SIGN_UP=false', async () => {
    process.env.WHATSAPP_SIGN_UP = 'false'
    try {
      const { browser, send } = await setup()
      const call = browser()
      const { body: started } = await call('/whatsapp/start', { purpose: 'sign-in' })
      await send(started.code)
      const mine = { id: started.id, pollToken: started.pollToken }
      expect((await call('/whatsapp/status', mine)).body).toEqual({ status: 'no_account' })
    } finally {
      delete process.env.WHATSAPP_SIGN_UP
    }
  })

  it('links a number after the page confirms it, taking it from an unproven holder', async () => {
    const { send, signUp, user } = await setup()
    const squatter = await signUp('squatter@example.com', { number: `+${PHONE}`, verified: false })
    const { call, id } = await signUp('asha@example.com')

    const { body: started } = await call('/whatsapp/start', { purpose: 'link' })
    const mine = { id: started.id, pollToken: started.pollToken }
    expect((await call('/whatsapp/link', mine)).body).toEqual({ status: 'pending' })
    await send(started.code)
    expect((await call('/whatsapp/status', mine)).body).toEqual({
      phone: '********3210',
      status: 'verified',
    })
    expect((await user(id)).phoneNumberVerified).toBeFalsy()

    expect((await call('/whatsapp/link', mine)).body).toEqual({
      phone: '********3210',
      status: 'linked',
    })
    expect(await user(id)).toMatchObject({ phoneNumber: `+${PHONE}`, phoneNumberVerified: true })
    expect((await user(squatter.id)).phoneNumber).toBeNull()
    expect((await call('/whatsapp/link', mine)).body).toEqual({ status: 'claimed' })
  })

  it('refuses a number proven on another account, and another account using the attempt', async () => {
    const { send, signUp, user } = await setup()
    await signUp('owner@example.com', { number: `+${PHONE}`, verified: true })
    const asha = await signUp('asha@example.com')
    const other = await signUp('other@example.com')

    const first = (await asha.call('/whatsapp/start', { purpose: 'link' })).body
    await send(first.code)
    const mine = { id: first.id, pollToken: first.pollToken }
    expect((await other.call('/whatsapp/link', mine)).status).toBe(403)
    expect((await asha.call('/whatsapp/link', mine)).body).toEqual({ status: 'number_in_use' })
    expect((await user(asha.id)).phoneNumber).toBeFalsy()

    const second = (await asha.call('/whatsapp/start', { purpose: 'link' })).body
    await send(second.code, OTHER_PHONE)
    const again = { id: second.id, pollToken: second.pollToken }
    expect((await asha.call('/whatsapp/link', again)).body.status).toBe('linked')
  })

  it('reports a link that the sender finished in WhatsApp', async () => {
    const { send, signUp, user } = await setup(true)
    const { call, id } = await signUp('asha@example.com')

    const { body: started } = await call('/whatsapp/start', { purpose: 'link' })
    expect((await send(started.code)).reply).toBe(
      'Done. This WhatsApp number is now connected to HappenCare.',
    )
    expect(await user(id)).toMatchObject({ phoneNumber: `+${PHONE}`, phoneNumberVerified: true })
    expect(
      (await call('/whatsapp/status', { id: started.id, pollToken: started.pollToken })).body,
    ).toEqual({ phone: '********3210', status: 'linked' })
  })

  it('rejects bad input', async () => {
    const { browser } = await setup()
    const call = browser()
    expect((await call('/whatsapp/start', { purpose: 'admin' })).status).toBe(400)
    expect((await call('/whatsapp/status', { id: 1 })).status).toBe(400)
    expect((await call('/whatsapp/status', { id: 'x', pollToken: 'y' })).body).toEqual({
      status: 'unknown',
    })
  })

  it('has a typed client that refreshes the session only when it signs in', async () => {
    const { auth, send, signUp } = await setup()
    await signUp('asha@example.com', { number: `+${PHONE}`, verified: true })

    let cookie = ''
    const client = createAuthClient({
      baseURL: ORIGIN,
      fetchOptions: {
        customFetchImpl: async (input, init) => {
          const headers = new Headers(init?.headers)
          headers.set('Origin', ORIGIN)
          if (cookie) headers.set('Cookie', cookie)
          const response = await auth.handler(new Request(input, { ...init, headers }))
          const set = response.headers.getSetCookie().map((value) => value.split(';')[0])
          if (set.length) cookie = set.join('; ')
          return response
        },
      },
      plugins: [whatsappAuthClient()],
    })
    let refreshes = 0
    client.$store.listen('$sessionSignal', () => {
      refreshes += 1
    })
    // The store calls a new listener once straight away.
    refreshes = 0

    // @ts-expect-error The body is typed: an unknown purpose does not compile.
    expect((await client.whatsapp.start({ purpose: 'admin' })).error?.status).toBe(400)
    const { data: started } = await client.whatsapp.start({ purpose: 'sign-in' })
    const mine = { id: started!.id, pollToken: started!.pollToken }

    expect((await client.whatsapp.status(mine)).data).toEqual({ status: 'pending' })
    expect((await client.whatsapp.status(mine)).data).toEqual({ status: 'pending' })
    expect(refreshes).toBe(0)

    await send(started!.code)
    const done = await client.whatsapp.status(mine)
    expect(done.data).toEqual({ status: 'signed_in' })
    expect(refreshes).toBe(1)
    expect((await client.getSession()).data?.user.email).toBe('asha@example.com')

    const { data: linking } = await client.whatsapp.start({ purpose: 'link' })
    await send(linking!.code, OTHER_PHONE)
    const link = { id: linking!.id, pollToken: linking!.pollToken }
    expect((await client.whatsapp.status(link)).data?.status).toBe('verified')
    expect(refreshes).toBe(1)
    expect((await client.whatsapp.link(link)).data?.status).toBe('linked')
    // better-auth signals its own listeners a moment after the call returns.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(refreshes).toBe(2)
  })
})
