export { whatsappAutomate } from './plugin.js'
export type { WhatsAppTenantConnection, WhatsAppTenantsOptions } from './tenants.js'
export type { WhatsAppAutomateOptions, WhatsAppLinkHandler } from './options.js'

export { sendWhatsAppTemplate, sendWhatsAppText } from './outbox/enqueue.js'
export type {
  SendWhatsAppResult,
  SendWhatsAppTemplateArgs,
  SendWhatsAppTextArgs,
} from './outbox/enqueue.js'
export type { WhatsAppMessageStatus } from './collections/messages.js'
export { WhatsAppInputError } from './privacy.js'

export { defineWhatsAppTool, WhatsAppToolError } from './tools.js'
export type { ToolInputSchema, WhatsAppTool } from './tools.js'

export { checkWhatsAppConnection } from './connection.js'
export type { WhatsAppConnectionStatus } from './connection.js'

export { createWhatsMateClient, DEFAULT_SERVER_URL, WhatsMateError } from './client.js'
export type {
  RemoteMessageStatus,
  SendTemplateInput,
  SendTextInput,
  WhatsMateAccount,
  WhatsMateClient,
  WhatsMateClientOptions,
  WhatsMateContact,
  WhatsMateErrorOutcome,
  WhatsMateMessage,
  WhatsMateTemplate,
} from './client.js'

export { signWebhookBody } from './crypto.js'
export type {
  WhatsAppContactEventData,
  WhatsAppEvent,
  WhatsAppEventHandler,
  WhatsAppEventHandlers,
  WhatsAppEventMap,
  WhatsAppMessageEventData,
  WhatsAppTransferEventData,
} from './events.js'

export {
  checkWhatsAppVerification,
  receiveWhatsAppMessage,
  startWhatsAppVerification,
} from './verify/core.js'
export type {
  CheckWhatsAppVerificationArgs,
  CheckWhatsAppVerificationResult,
  ReceiveWhatsAppMessageArgs,
  ReceiveWhatsAppMessageResult,
  StartWhatsAppVerificationArgs,
  StartWhatsAppVerificationResult,
} from './verify/core.js'
export { linkWhatsAppNumber } from './verify/link.js'
export type { LinkWhatsAppNumberArgs, LinkWhatsAppNumberResult } from './verify/link.js'
export { whatsappVerificationTool } from './verify/tool.js'
export type { WhatsAppVerificationPurpose } from './collections/verifications.js'
