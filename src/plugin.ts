import { definePlugin, type Plugin } from 'payload'
import { eventsCollection } from './collections/events.js'
import { messagesCollection } from './collections/messages.js'
import { verificationsCollection } from './collections/verifications.js'
import { webhookEndpoint } from './inbox/webhook.js'
import { createTasks } from './jobs.js'
import { normalizeOptions, type WhatsAppAutomateOptions } from './options.js'
import { PLUGIN_SLUG } from './runtime.js'
import { toolsEndpoint } from './tools.js'

/** Connects Payload to a WhatsMate or Whatomate server. */
export const whatsappAutomate: (options: WhatsAppAutomateOptions) => Plugin =
  definePlugin<WhatsAppAutomateOptions>({
    slug: PLUGIN_SLUG,
    plugin: ({ config, plugins: _plugins, ...options }) => {
      const runtime = normalizeOptions(options)
      return {
        ...config,
        // Collections and tasks stay when disabled, so the schema does not depend on `enabled`.
        collections: [
          ...(config.collections ?? []),
          messagesCollection(runtime, options.access?.read),
          eventsCollection(runtime, options.access?.read),
          verificationsCollection(),
        ],
        custom: { ...config.custom, [PLUGIN_SLUG]: { getRuntime: () => runtime } },
        endpoints: [
          ...(config.endpoints ?? []),
          ...(runtime.enabled ? [webhookEndpoint(runtime), toolsEndpoint(runtime)] : []),
        ],
        jobs: {
          ...config.jobs,
          tasks: [...(config.jobs?.tasks ?? []), ...createTasks(runtime, options.jobs?.sweepCron)],
        },
      }
    },
  })
