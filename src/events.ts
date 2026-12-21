import type { Payload, PayloadRequest } from 'payload'

export type WhatsAppMessageEventData = {
  contact_id: string
  contact_name: string
  contact_phone: string
  /** Text of the message. For a tapped button this is its title, not its ID. */
  content: string
  direction?: 'incoming' | 'outgoing'
  media_filename?: string
  media_mime_type?: string
  media_url?: string
  message_id: string
  message_type: string
  reply_to_message_id?: string
  sent_by_user_id?: string
  whatsapp_account: string
}

export type WhatsAppContactEventData = {
  contact_id: string
  contact_name: string
  contact_phone: string
  whatsapp_account: string
}

export type WhatsAppTransferEventData = WhatsAppContactEventData & {
  agent_id?: null | string
  agent_name?: null | string
  reason?: string
  source: string
  transfer_id: string
}

/** Events the server sends today. Others are stored and can be handled too, with untyped data. */
export type WhatsAppEventMap = {
  'contact.created': WhatsAppContactEventData
  'message.incoming': WhatsAppMessageEventData
  'message.outgoing': WhatsAppMessageEventData
  'message.sent': WhatsAppMessageEventData
  'transfer.assigned': WhatsAppTransferEventData
  'transfer.created': WhatsAppTransferEventData
  'transfer.resumed': WhatsAppTransferEventData
}

export type WhatsAppEvent<TData = Record<string, unknown>, TType extends string = string> = {
  data: TData
  /** When the server sent the event. */
  timestamp: string
  type: TType
}

export type WhatsAppEventHandler<TEvent = WhatsAppEvent> = (args: {
  event: TEvent
  payload: Payload
  req: PayloadRequest
  /** The tenant whose webhook received the event, with the `tenants` option. */
  tenant?: string
}) => Promise<void> | void

export type WhatsAppEventHandlers = {
  [TType in keyof WhatsAppEventMap]?: WhatsAppEventHandler<
    WhatsAppEvent<WhatsAppEventMap[TType], TType>
  >
} & {
  // Custom event names cannot be told apart from the known ones in an index signature.
  // oxlint-disable-next-line typescript/no-explicit-any
  [type: string]: undefined | WhatsAppEventHandler<any>
}
