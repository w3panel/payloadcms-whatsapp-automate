import type { Endpoint, Payload, PayloadRequest } from 'payload'
import type { Runtime } from './options.js'
import { secretsMatch } from './crypto.js'
import { json, readBody } from './http.js'
import { redact } from './privacy.js'
import { forTenant, routeTenant } from './tenants.js'

const MAX_INPUT_BYTES = 64 * 1024

/** The part of the Standard Schema interface used here. Zod, Valibot and ArkType implement it. */
export type ToolInputSchema<TOutput = unknown> = {
  readonly '~standard': {
    readonly types?: { readonly input: unknown; readonly output: TOutput }
    readonly validate: (
      value: unknown,
    ) => Promise<ValidationResult<TOutput>> | ValidationResult<TOutput>
  }
}

type ValidationResult<TOutput> =
  | { readonly issues: ReadonlyArray<ValidationIssue> }
  | { readonly issues?: undefined; readonly value: TOutput }

type ValidationIssue = {
  readonly message: string
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
}

type ToolHandler<TInput> = (args: {
  input: TInput
  payload: Payload
  req: PayloadRequest
  /** The tenant in the URL, with the `tenants` option. Return only that tenant's data. */
  tenant?: string
}) => object | Promise<object>

export type WhatsAppTool = {
  description?: string
  /** Runs with validated input only. */
  handler: ToolHandler<unknown>
  input?: ToolInputSchema
  name: string
}

/** An error whose message and status the caller may see. Other errors become a plain 500. */
export class WhatsAppToolError extends Error {
  override name = 'WhatsAppToolError'
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message)
  }
}

/**
 * Declares a tool a chatbot flow can call. `input` is a Standard Schema, such as a Zod object.
 * Without one, the handler receives an empty object and anything sent is ignored.
 *
 * `req.user` is not set: the caller is the flow, not a person. Never trust a phone number in
 * the input as proof of who is asking.
 */
export const defineWhatsAppTool = <TOutput = Record<string, never>>(tool: {
  description?: string
  handler: ToolHandler<TOutput>
  input?: ToolInputSchema<TOutput>
  name: string
}): WhatsAppTool => {
  if (!/^[a-z\d][\w-]{0,63}$/i.test(tool.name)) {
    throw new Error(`Invalid WhatsApp tool name "${tool.name}": use letters, digits, "-" and "_"`)
  }
  return tool as WhatsAppTool
}

const issuePath = (issue: ValidationIssue): string =>
  (issue.path ?? [])
    .map((part) => String(typeof part === 'object' && part !== null ? part.key : part))
    .join('.')

/**
 * Runs a declared tool. Always `POST`, so input stays out of URLs and their logs. With the
 * `tenants` option, `/tools/<tenant>/<name>` runs it for that tenant, with its own secret.
 */
export const toolsEndpoints = (shared: Runtime): Endpoint[] =>
  [
    '/whatsapp-automate/tools/:name',
    ...(shared.tenants ? ['/whatsapp-automate/tools/:tenant/:name'] : []),
  ].map((path) => ({ method: 'post', path, handler: async (req) => runTool(shared, req) }))

const runTool = async (shared: Runtime, req: PayloadRequest): Promise<Response> => {
  {
    const tenant = routeTenant(req)
    if (tenant === null) return json({ error: 'Not found' }, 404)
    const runtime = await forTenant(req.payload, shared, tenant)
    // For a tenant, the same answer as a wrong secret, so outsiders cannot list tenants.
    if (!runtime.toolsSecret) {
      return tenant
        ? json({ error: 'Unauthorized' }, 401)
        : json({ error: 'Tools are not configured' }, 503)
    }
    const token = /^Bearer (.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1] ?? ''
    if (!(await secretsMatch(token, runtime.toolsSecret))) {
      return json({ error: 'Unauthorized' }, 401)
    }
    const tool = runtime.tools.get(String(req.routeParams?.name ?? ''))
    if (!tool) return json({ error: 'Unknown tool' }, 404)

    const body = await readBody(req, MAX_INPUT_BYTES)
    if (!body) return json({ error: 'Input is too large' }, 413)
    let input: unknown = {}
    try {
      const text = new TextDecoder().decode(body)
      if (text.trim()) input = JSON.parse(text)
    } catch {
      return json({ error: 'Input is not valid JSON' }, 400)
    }

    try {
      if (tool.input) {
        const result = await tool.input['~standard'].validate(input)
        if (result.issues) {
          const issues = result.issues.map((issue) => ({
            message: issue.message,
            path: issuePath(issue),
          }))
          return json({ error: 'Invalid input', issues }, 400)
        }
        input = result.value
      } else {
        input = {}
      }
      return json(await tool.handler({ input, payload: req.payload, req, tenant }))
    } catch (error) {
      if (error instanceof WhatsAppToolError) return json({ error: error.message }, error.status)
      const message = redact(error instanceof Error ? error.message : String(error))
      req.payload.logger.error({ msg: `WhatsApp tool "${tool.name}" failed: ${message}`, tenant })
      return json({ error: 'Tool failed' }, 500)
    }
  }
}
