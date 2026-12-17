import type { PayloadRequest, TaskConfig } from 'payload'
import type { Runtime } from './options.js'
import { processEvent } from './inbox/process.js'
import { deliverMessage } from './outbox/deliver.js'
import { checkMessage } from './outbox/reconcile.js'
import { PROCESS_EVENT_TASK, RECONCILE_TASK, SEND_TASK } from './runtime.js'
import { sweep } from './sweep.js'

type Task<TInput extends object> = TaskConfig<{ input: TInput; output: { result: string } }>

// Job records hold IDs only, so they contain no personal data.
export const createTasks = (runtime: Runtime, sweepCron?: string): TaskConfig[] => {
  const outputSchema: TaskConfig['outputSchema'] = [{ name: 'result', type: 'text' }]

  const send: Task<{ messageId: string }> = {
    slug: SEND_TASK,
    label: 'Send WhatsApp message',
    inputSchema: [{ name: 'messageId', type: 'text', required: true }],
    outputSchema,
    // For database errors only. Failed requests are rescheduled by the outbox itself.
    retries: { attempts: 3, backoff: { delay: 5000, type: 'exponential' } },
    handler: async ({ input, req }) => ({
      output: { result: await deliverMessage(req.payload, runtime, input.messageId) },
    }),
  }

  const process: Task<{ eventId: string }> = {
    slug: PROCESS_EVENT_TASK,
    label: 'Handle WhatsApp event',
    inputSchema: [{ name: 'eventId', type: 'text', required: true }],
    outputSchema,
    retries: { attempts: 4, backoff: { delay: 10_000, type: 'exponential' } },
    handler: async ({ input, req }) => ({
      output: {
        result: await processEvent(req.payload, runtime, input.eventId, req as PayloadRequest),
      },
    }),
  }

  const reconcile: Task<{ attempt?: number; check?: number; messageId?: string }> = {
    slug: RECONCILE_TASK,
    label: 'Check WhatsApp message status',
    // Without a message, it runs maintenance.
    inputSchema: [
      { name: 'messageId', type: 'text' },
      { name: 'attempt', type: 'number' },
      { name: 'check', type: 'number' },
    ],
    outputSchema,
    retries: { attempts: 3, backoff: { delay: 5000, type: 'exponential' } },
    ...(sweepCron ? { schedule: [{ cron: sweepCron, queue: runtime.queue }] } : {}),
    handler: async ({ input, req }) => {
      const { attempt = 0, check = 0, messageId } = input ?? {}
      if (messageId) {
        const result = await checkMessage(req.payload, runtime, { attempt, check, messageId })
        return { output: { result } }
      }
      await sweep(req.payload, runtime)
      return { output: { result: 'swept' } }
    },
  }

  return [send, process, reconcile] as unknown as TaskConfig[]
}
