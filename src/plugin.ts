import type { Config, Plugin } from 'payload'
import { eventsCollection } from './collections/events.js'
import { messagesCollection } from './collections/messages.js'
import { verificationsCollection } from './collections/verifications.js'
import { webhookEndpoints } from './inbox/webhook.js'
import { createTasks } from './jobs.js'
import { normalizeOptions, type WhatsAppAutomateOptions } from './options.js'
import { PLUGIN_SLUG } from './runtime.js'
import { toolsEndpoints } from './tools.js'

const apply = (config: Config, options: WhatsAppAutomateOptions): Config => {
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
      ...(runtime.enabled ? [...webhookEndpoints(runtime), ...toolsEndpoints(runtime)] : []),
    ],
    jobs: {
      ...config.jobs,
      tasks: [...(config.jobs?.tasks ?? []), ...createTasks(runtime, options.jobs?.sweepCron)],
    },
  }
}

type PluginWithMeta = ((config: Config) => Config) & {
  options?: WhatsAppAutomateOptions
  slug?: string
}

/**
 * Connects Payload to a WhatsMate or Whatomate server.
 *
 * Written without `definePlugin`, whose signature differs between Payload 3 and 4, but with the
 * same `slug` and `options` it sets, so other plugins can still find and change it. Options are
 * read when the plugin runs.
 */
export const whatsappAutomate = (options: WhatsAppAutomateOptions): Plugin => {
  const plugin: PluginWithMeta = (config) => apply(config, plugin.options ?? options)
  plugin.options = options
  plugin.slug = PLUGIN_SLUG
  return plugin as Plugin
}
