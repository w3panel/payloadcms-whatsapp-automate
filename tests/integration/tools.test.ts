import { afterEach, describe, expect, it } from 'bun:test'
import { z } from 'zod'
import { defineWhatsAppTool, WhatsAppToolError } from '../../src'
import { PHONE, startApp, type TestApp, TOOLS_SECRET } from './harness'

let app: TestApp
afterEach(() => app.destroy())

const echo = defineWhatsAppTool({
  name: 'echo',
  handler: ({ input }) => ({ day: input.day.toUpperCase(), page: input.page }),
  input: z.object({ day: z.string().min(2), page: z.coerce.number().default(1) }),
})
const noInput = defineWhatsAppTool({ name: 'no-input', handler: ({ input }) => ({ input }) })
const taken = defineWhatsAppTool({
  name: 'taken',
  handler: () => {
    throw new WhatsAppToolError('That time is taken', 409)
  },
})
const broken = defineWhatsAppTool({
  name: 'broken',
  handler: () => {
    throw new Error(`Secret detail about ${PHONE}`)
  },
})

const call = async (name: string, input?: unknown, token: null | string = TOOLS_SECRET) => {
  const response = await app.call(`/whatsapp-automate/tools/${name}`, {
    body: typeof input === 'string' ? input : JSON.stringify(input),
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  return [response.status, await response.json()]
}

const start = async (secret: string | undefined = TOOLS_SECRET) =>
  (app = await startApp({ tools: { items: [echo, noInput, taken, broken], secret } }))

describe('tools endpoint', () => {
  it('validates and converts input before running the tool', async () => {
    await start()
    expect(await call('echo', { day: 'mon', page: '2' })).toEqual([200, { day: 'MON', page: 2 }])
    const [status, body] = await call('echo', { day: 'm' })
    expect(status).toBe(400)
    expect(body).toMatchObject({ error: 'Invalid input', issues: [{ path: 'day' }] })
    expect(await call('echo', '{broken')).toEqual([400, { error: 'Input is not valid JSON' }])
    expect((await call('echo', { day: 'x'.repeat(70_000) }))[0]).toBe(413)
  })

  it('passes nothing to a tool without an input schema', async () => {
    await start()
    expect(await call('no-input', { admin: true })).toEqual([200, { input: {} }])
    expect(await call('no-input')).toEqual([200, { input: {} }])
  })

  it('checks the token before anything else', async () => {
    await start()
    expect(await call('echo', { day: 'mon' }, null)).toEqual([401, { error: 'Unauthorized' }])
    expect((await call('missing', {}, 'wrong'))[0]).toBe(401)
    expect((await call('missing', {}))[0]).toBe(404)
    await app.destroy()
    await start('')
    expect((await call('echo', { day: 'mon' }, ''))[0]).toBe(503)
  })

  it('shows callers only the errors meant for them', async () => {
    await start()
    expect(await call('taken')).toEqual([409, { error: 'That time is taken' }])
    expect(await call('broken')).toEqual([500, { error: 'Tool failed' }])
  })
})

describe('defineWhatsAppTool', () => {
  it('rejects names that do not fit in a URL', () => {
    expect(() => defineWhatsAppTool({ name: 'a/b', handler: () => ({}) })).toThrow('Invalid')
  })
})
