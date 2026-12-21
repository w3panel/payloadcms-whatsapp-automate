import { defineWhatsAppTool, type ToolInputSchema, type WhatsAppTool } from '../tools.js'
import { receiveWhatsAppMessage } from './core.js'

type Input = { contactId?: string; message: string; phone: string }

const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.length <= max ? value : undefined

// Written by hand so the plugin needs no schema library.
const input: ToolInputSchema<Input> = {
  '~standard': {
    validate: (value) => {
      const { contactId, message, phone } = (value ?? {}) as Record<string, unknown>
      const parsed = { message: text(message, 4096), phone: text(phone, 64) }
      if (parsed.message === undefined)
        return { issues: [{ message: 'Required', path: ['message'] }] }
      if (!parsed.phone) return { issues: [{ message: 'Required', path: ['phone'] }] }
      return {
        value: { contactId: text(contactId, 64), message: parsed.message, phone: parsed.phone },
      }
    },
  },
}

/**
 * A tool for a chatbot flow that should answer verification messages itself, instead of the
 * plugin replying after the webhook. Send it every incoming message with the sender's number as
 * the server knows it: `{ "phone": "{{phone_number}}", "message": "{{user_message}}" }`.
 * Send `reply` back when `handled` is true, and let the chatbot answer otherwise.
 */
export const whatsappVerificationTool = (name = 'verify_whatsapp'): WhatsAppTool =>
  defineWhatsAppTool({
    name,
    description:
      'Checks an incoming message for a verification code or a YES/NO answer to one. ' +
      'Returns `handled` and, when true, the `reply` to send.',
    handler: ({ input: { contactId, message, phone }, payload, tenant }) =>
      receiveWhatsAppMessage({ contactId, payload, phone, tenant, text: message }),
    input,
  })
