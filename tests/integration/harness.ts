import * as payloadModule from 'payload'
import {
  buildConfig,
  type CollectionConfig,
  type Endpoint,
  getPayload,
  type Payload,
  type PayloadRequest,
  type Plugin,
  type SanitizedConfig,
  type Where,
} from 'payload'
import { whatsappAutomate, type WhatsAppAutomateOptions } from '../../src'
import { API_KEY, createFakeServer, type FakeServer } from '../fakeServer'

// Payload 4 renamed the helper that turns a web request into an authenticated PayloadRequest.
type FromWebRequest = (args: {
  config: Promise<SanitizedConfig>
  payloadInstanceCacheKey?: string
  request: Request
}) => Promise<PayloadRequest>
const payloadExports = payloadModule as unknown as Record<string, FromWebRequest | undefined>
const fromWebRequest = (payloadExports.createPayloadRequestFromWebRequest ??
  payloadExports.createPayloadRequest)!

export const WEBHOOK_SECRET = 'webhook-secret-0123456789'
export const TOOLS_SECRET = 'tools-secret-0123456789'
export const PHONE = '919876543210'

// Otherwise Payload skips creating tables when the schema matches the previous test's.
process.env.PAYLOAD_FORCE_DRIZZLE_PUSH = 'true'

// Adapters are imported by name so the typecheck does not need the optional ones.
const importAdapter = (name: string) =>
  import(name) as Promise<Record<string, (args: unknown) => never>>

let instance = 0
const cleanups: (() => Promise<unknown>)[] = []

/** SQLite by default. PAYLOAD_TEST_DB selects `d1`, or `postgres` and `mongodb` with a URL. */
const dbAdapter = async () => {
  const id = `wa_${Date.now()}_${process.pid}_${instance}`
  const url = process.env.PAYLOAD_TEST_DB_URL
  switch (process.env.PAYLOAD_TEST_DB) {
    case 'd1': {
      const { Miniflare } = await import('miniflare')
      const miniflare = new Miniflare({
        workers: [
          {
            config: {
              name: 'd1',
              compatibilityDate: '2025-08-15',
              env: { D1: { type: 'd1', id: 'D1' } },
              manifest: {
                mainModule: 'index.js',
                modules: {
                  'index.js': {
                    type: 'esm',
                    contents: 'export default { fetch: () => new Response() }',
                  },
                },
              },
            },
          },
        ],
      })
      cleanups.push(() => miniflare.dispose())
      const { sqliteD1Adapter } = await importAdapter('@payloadcms/db-d1-sqlite')
      return sqliteD1Adapter!({ binding: await miniflare.getD1Database('D1'), push: true })
    }
    case 'mongodb': {
      const { mongooseAdapter } = await importAdapter('@payloadcms/db-mongodb')
      const database = new URL(url!)
      database.pathname = `/${id}`
      // Duplicates are stopped by unique indexes, which Payload otherwise builds in the background.
      return mongooseAdapter!({ ensureIndexes: true, url: database.toString() })
    }
    case 'postgres': {
      const { postgresAdapter } = await importAdapter('@payloadcms/db-postgres')
      return postgresAdapter!({ pool: { connectionString: url }, push: true, schemaName: id })
    }
    default: {
      const { sqliteAdapter } = await importAdapter('@payloadcms/db-sqlite')
      return sqliteAdapter!({ client: { url: 'file::memory:' }, push: true })
    }
  }
}

// oxlint-disable-next-line typescript/no-explicit-any
export type Doc = Record<string, any>

export type TestApp = {
  call: (path: string, init?: RequestInit) => Promise<Response>
  destroy: () => Promise<void>
  find: (collection: string, where?: Where) => Promise<Doc[]>
  payload: Payload
  /** Runs jobs that are due, and the ones they queue, until none are left. */
  runJobs: () => Promise<void>
  server: FakeServer
  /** Makes jobs and retries that wait for a later time due now, then runs them. */
  skipWait: () => Promise<void>
}

export const startApp = async (
  options: Partial<WhatsAppAutomateOptions> = {},
  collections: CollectionConfig[] = [],
  plugins: Plugin[] = [],
): Promise<TestApp> => {
  instance++
  const server = createFakeServer()
  const config = await buildConfig({
    collections: [{ slug: 'users', auth: true, fields: [] }, ...collections],
    db: await dbAdapter(),
    logger: { options: { level: 'silent' } } as never,
    plugins: [
      whatsappAutomate({
        phone: { defaultCountryCode: '91' },
        webhook: { secret: WEBHOOK_SECRET },
        ...options,
        connection: {
          apiKey: API_KEY,
          baseUrl: 'https://wa.test',
          fetch: server.fetch,
          ...options.connection,
        },
      }),
      ...plugins,
    ],
    secret: 'integration-secret-0123456789abcdef',
    serverURL: 'https://app.test',
    telemetry: false,
  })
  const key = `integration-${instance}`
  const payload = await getPayload({ config, key })

  const find: TestApp['find'] = async (collection, where) =>
    (
      await payload.find({
        collection,
        depth: 0,
        limit: 200,
        overrideAccess: true,
        sort: 'createdAt',
        where,
      })
    ).docs as Doc[]

  const runJobs = async () => {
    for (let round = 0; round < 20; round++) {
      const { noJobsRemaining } = await payload.jobs.run({
        limit: 100,
        overrideAccess: true,
        queue: 'whatsapp',
      })
      if (noJobsRemaining) return
    }
  }

  const skipWait = async () => {
    const past = new Date(Date.now() - 1000).toISOString()
    const pending: Where = {
      and: [{ nextAttemptAt: { exists: true } }, { status: { equals: 'queued' } }],
    }
    for (const { id } of await find('whatsapp-messages', pending)) {
      await payload.db.updateOne({
        id,
        collection: 'whatsapp-messages',
        data: { nextAttemptAt: past },
      })
    }
    for (const job of await find('payload-jobs', { completedAt: { exists: false } })) {
      await payload.db.updateOne({
        id: job.id,
        collection: 'payload-jobs',
        data: { waitUntil: past },
      })
    }
    // One round: jobs these queue for later are left waiting.
    await payload.jobs.run({ limit: 100, overrideAccess: true, queue: 'whatsapp' })
    await runJobs()
  }

  const call: TestApp['call'] = async (path, init) => {
    const request = new Request(`https://app.test/api${path}`, { method: 'POST', ...init })
    // Matches `:param` segments the way Payload's router does.
    const parts = path.split('/')
    let routeParams: Record<string, string> = {}
    const endpoint = ((config.endpoints || []) as Endpoint[]).find(({ path: pattern }) => {
      const wanted = pattern.split('/')
      if (wanted.length !== parts.length) return false
      const params: Record<string, string> = {}
      const matches = wanted.every((part, index) => {
        if (part.startsWith(':')) params[part.slice(1)] = decodeURIComponent(parts[index]!)
        return part.startsWith(':') || part === parts[index]
      })
      if (matches) routeParams = params
      return matches
    })
    if (!endpoint) return new Response(null, { status: 404 })
    // The same instance, so the request is authenticated against this app's database.
    const req = await fromWebRequest({
      config: Promise.resolve(config),
      payloadInstanceCacheKey: key,
      request,
    })
    req.payload = payload
    req.routeParams = routeParams
    return endpoint.handler(req)
  }

  return {
    call,
    destroy: async () => {
      await payload.destroy()
      for (const cleanup of cleanups.splice(0)) await cleanup()
    },
    find,
    payload,
    runJobs,
    server,
    skipWait,
  }
}
