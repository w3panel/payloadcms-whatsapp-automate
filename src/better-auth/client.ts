import type { BetterAuthClientPlugin } from 'better-auth/client'
import type { whatsappAuth } from './index.js'
import type { AttemptBody, WhatsAppStatusReply } from './schema.js'

type FetchOptions = Parameters<Parameters<NonNullable<BetterAuthClientPlugin['getActions']>>[0]>[1]

/**
 * Adds `authClient.whatsapp.start`, `.status` and `.link`. The session is refreshed when a
 * status check signs the person in and after `link`, and not on the polls before that.
 */
export const whatsappAuthClient = () =>
  ({
    id: 'whatsapp',
    $InferServerPlugin: {} as ReturnType<typeof whatsappAuth>,
    atomListeners: [{ matcher: (path) => path === '/whatsapp/link', signal: '$sessionSignal' }],
    getActions: ($fetch, $store) => ({
      whatsapp: {
        /** Poll this until it stops answering `pending` or `received`. */
        status: async (body: AttemptBody, fetchOptions?: FetchOptions) => {
          const result = await $fetch<WhatsAppStatusReply>('/whatsapp/status', {
            ...fetchOptions,
            body,
            method: 'POST',
          })
          if (result.data?.status === 'signed_in') $store.notify('$sessionSignal')
          return result
        },
      },
    }),
  }) satisfies BetterAuthClientPlugin
