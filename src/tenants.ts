import type { Payload, PayloadRequest } from 'payload'
import type { Runtime } from './options.js'
import { createWhatsMateClient } from './client.js'
import { businessNumber, secret, serverUrl } from './options.js'

/** Field that holds the tenant on the plugin's collections. Not `tenant`, which multi-tenant plugins use. */
export const TENANT_FIELD = 'tenantKey'

/** What one tenant connects with. Missing values make that part answer as not configured. */
export type WhatsAppTenantConnection = {
  /** Name of the tenant's WhatsApp account on the server. */
  account?: string
  apiKey?: string
  /** Default `https://automation.technewwings.com`. */
  baseUrl?: string
  /** Bearer token for `/api/whatsapp-automate/tools/<tenant>/<name>`. At least 16 characters. */
  toolsSecret?: string
  /** The tenant's business number, with country code, for its `wa.me` links. */
  verificationNumber?: string
  /** Secret of the webhook pointing at `/api/whatsapp-automate/webhook/<tenant>`. At least 16 characters. */
  webhookSecret?: string
}

export type WhatsAppTenantsOptions = {
  /**
   * The connection of one tenant, such as a store's settings and secrets. Called for every
   * send, status check, webhook and tool call of that tenant, so cache it if it is slow.
   * Return nothing for a tenant that has no WhatsApp.
   */
  connection: (args: {
    payload: Payload
    tenant: string
  }) => Promise<undefined | WhatsAppTenantConnection> | undefined | WhatsAppTenantConnection
  /**
   * The tenant of a request, such as the store of the site it came to. Used when a send or a
   * verification does not name one. Without it, or when it returns nothing, the defaults apply.
   */
  fromRequest?: (req: PayloadRequest) => Promise<string | undefined> | string | undefined
}

/** Letters, digits, `_`, `.` and `-`, at most 64. It goes into URLs and unique keys. */
const TENANT_PATTERN = /^[\w.-]{1,64}$/

export const checkTenant = (tenant: unknown): string => {
  if (typeof tenant !== 'string' || !TENANT_PATTERN.test(tenant)) {
    throw new Error(
      'payloadcms-whatsapp-automate: a tenant must be 1 to 64 letters, digits, "_", "." or "-"',
    )
  }
  return tenant
}

/**
 * The tenant in an endpoint's `:tenant` path segment: nothing on the default path, and `null`
 * for a value that cannot be a tenant.
 */
export const routeTenant = (req: PayloadRequest): null | string | undefined => {
  const tenant = (req.routeParams as Record<string, unknown> | undefined)?.tenant
  if (tenant === undefined) return undefined
  return typeof tenant === 'string' && TENANT_PATTERN.test(tenant) ? tenant : null
}

/** The tenant named by the caller, else the one the request belongs to. */
export const resolveTenant = async (
  runtime: Runtime,
  tenant: null | string | undefined,
  req?: PayloadRequest,
): Promise<string | undefined> => {
  const named = tenant ?? (req && (await runtime.tenants?.fromRequest?.(req)))
  return named ? checkTenant(named) : undefined
}

/**
 * Keeps unique keys apart between tenants. A tenant has no `|`, so keys cannot collide with
 * another tenant's.
 */
export const tenantScoped = (tenant: null | string | undefined, key: string): string =>
  tenant ? `${tenant}|${key}` : key

/** The runtime of one tenant: its client, account and secrets, with everything else shared. */
export const forTenant = async (
  payload: Payload,
  runtime: Runtime,
  tenant: null | string | undefined,
): Promise<Runtime> => {
  if (!tenant) return runtime
  if (!runtime.tenants) {
    throw new Error(
      `payloadcms-whatsapp-automate: tenant "${tenant}" used without the tenants option`,
    )
  }
  checkTenant(tenant)
  const connection = (await runtime.tenants.connection({ payload, tenant })) ?? {}
  // A tenant's values come from its settings at run time: a bad one turns that part off and is
  // logged, instead of failing every request of the tenant.
  const checked = <T>(name: string, read: () => T): T | undefined => {
    try {
      return read()
    } catch (error) {
      payload.logger.warn({
        msg: `WhatsApp ${name} of a tenant is invalid: ${(error as Error).message}`,
        tenant,
      })
      return undefined
    }
  }
  const { allowInsecureHttp, fetch, timeoutMs } = runtime.clientDefaults
  const baseUrl = checked('baseUrl', () => serverUrl(connection.baseUrl, allowInsecureHttp))
  // A bad URL must not send the key to the default server instead: the client stays unset.
  const badUrl = Boolean(connection.baseUrl?.trim()) && !baseUrl
  return {
    ...runtime,
    account: connection.account?.trim() || undefined,
    client: createWhatsMateClient({
      apiKey: badUrl ? undefined : connection.apiKey?.trim() || undefined,
      baseUrl,
      fetch,
      timeoutMs,
    }),
    tenant,
    toolsSecret: checked('toolsSecret', () => secret(connection.toolsSecret, 'toolsSecret')),
    verification: runtime.verification && {
      ...runtime.verification,
      number: checked('verificationNumber', () =>
        businessNumber(connection.verificationNumber, 'verificationNumber'),
      ),
    },
    webhookSecret: checked('webhookSecret', () =>
      secret(connection.webhookSecret, 'webhookSecret'),
    ),
  }
}
