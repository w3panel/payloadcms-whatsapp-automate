import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Miniflare } from 'miniflare'
import { rolldown } from 'rolldown'
import { signWebhookBody } from '../src'
import { API_KEY } from './fakeServer'

// Runs the plugin in workerd, the Cloudflare Workers runtime, without Node compatibility. Only
// Payload itself is replaced, by the one function the plugin calls from it.
const ENTRY = `
import { createWhatsMateClient, whatsappAutomate } from '/src/index.ts'

const options = (env) => ({
  connection: { apiKey: env.API_KEY, baseUrl: env.URL, timeoutMs: 300 },
  tools: { items: [{ name: 'ping', handler: () => ({ pong: true }) }], secret: env.SECRET },
  webhook: { secret: env.SECRET },
})

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname.startsWith('/client/')) {
      const client = createWhatsMateClient(options(env).connection)
      try {
        const phone = url.pathname.slice(8)
        return Response.json(await client.sendTemplate({ phone, template: 'x' }))
      } catch ({ code, outcome }) {
        return Response.json({ code, outcome })
      }
    }
    const { endpoints } = await whatsappAutomate(options(env))({})
    const created = []
    request.payload = {
      create: async ({ data }) => (created.push(data), { id: 1, ...data }),
      find: async () => ({ docs: [] }),
      jobs: { queue: async () => {} },
    }
    request.routeParams = { name: 'ping' }
    const tool = url.pathname.includes('/tools/')
    const response = await endpoints[tool ? 1 : 0].handler(request)
    return Response.json({ body: await response.json(), created, status: response.status })
  },
}
`
const SECRET = 'a-secret-for-workerd'

let miniflare: Miniflare
let server: ReturnType<typeof Bun.serve>

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { phone_number } = (await request.json()) as { phone_number: string }
      if (phone_number === 'slow') await Bun.sleep(2000)
      if (phone_number === 'moved') return Response.redirect('https://elsewhere.test/', 302)
      return Response.json({ data: { id: 'm1', status: 'pending' }, status: 'success' })
    },
  })
  const root = new URL('..', import.meta.url).pathname
  const bundle = await rolldown({
    input: 'worker-entry',
    plugins: [
      {
        name: 'worker-entry',
        resolveId: (id) =>
          id === 'worker-entry' || id === 'payload'
            ? `\0${id}`
            : id === '/src/index.ts'
              ? `${root}src/index.ts`
              : undefined,
        load: (id) =>
          id === '\0worker-entry'
            ? ENTRY
            : id === '\0payload'
              ? 'export const definePlugin = (d) => (options) => (config) => d.plugin({ ...options, config })'
              : undefined,
      },
    ],
    resolve: { extensionAlias: { '.js': ['.ts', '.js'] } },
  })
  const { output } = await bundle.generate({ format: 'esm' })
  miniflare = new Miniflare({
    workers: [
      {
        config: {
          name: 'plugin',
          compatibilityDate: '2025-08-15',
          env: {
            API_KEY: { type: 'text', value: API_KEY },
            SECRET: { type: 'text', value: SECRET },
            URL: { type: 'text', value: `http://127.0.0.1:${server.port}` },
          },
          manifest: {
            mainModule: 'index.js',
            modules: { 'index.js': { type: 'esm', contents: output[0].code } },
          },
        },
      },
    ],
  })
  await miniflare.ready
})

afterAll(async () => {
  await miniflare?.dispose()
  await server?.stop(true)
})

// `miniflare.dispatchFetch` goes to the real network under Bun, which ignores its dispatcher.
const run = async (path: string, init?: RequestInit) =>
  // oxlint-disable-next-line typescript/no-explicit-any
  (await fetch(new URL(path, await miniflare.ready), init)).json() as Promise<any>

describe('Cloudflare Workers runtime', () => {
  it('sends, times out and refuses redirects', async () => {
    expect(await run('/client/ok')).toMatchObject({ id: 'm1' })
    expect(await run('/client/slow')).toEqual({ code: 'timeout', outcome: 'unknown' })
    expect(await run('/client/moved')).toEqual({ code: 'redirected', outcome: 'not_sent' })
  })

  it('verifies webhook signatures', async () => {
    const body = JSON.stringify({ data: {}, event: 'test', timestamp: new Date().toISOString() })
    const post = async (signature: string) =>
      run('/webhook', { body, headers: { 'X-Webhook-Signature': signature }, method: 'POST' })
    expect(await post(await signWebhookBody(body, SECRET))).toMatchObject({
      created: [{ event: 'test', status: 'received' }],
      status: 200,
    })
    expect(await post(await signWebhookBody(body, 'another-secret!!'))).toMatchObject({
      status: 401,
    })
  })

  it('runs tools behind the bearer token', async () => {
    const post = (token: string) =>
      run('/tools/ping', { headers: { Authorization: `Bearer ${token}` }, method: 'POST' })
    expect(await post(SECRET)).toMatchObject({ body: { pong: true }, status: 200 })
    expect(await post('wrong')).toMatchObject({ status: 401 })
  })
})
