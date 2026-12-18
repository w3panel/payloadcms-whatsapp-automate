import type { BetterAuthClientPlugin } from 'better-auth/client'
import type { whatsappAuth } from './index.js'

/**
 * Adds `authClient.whatsapp.start`, `.status` and `.link`. A sign-in completes inside `status`,
 * so the session is refreshed after it and after `link`.
 */
export const whatsappAuthClient = () =>
  ({
    id: 'whatsapp',
    $InferServerPlugin: {} as ReturnType<typeof whatsappAuth>,
    atomListeners: [
      {
        matcher: (path) => path === '/whatsapp/status' || path === '/whatsapp/link',
        signal: '$sessionSignal',
      },
    ],
  }) satisfies BetterAuthClientPlugin
