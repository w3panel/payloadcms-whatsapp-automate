# @wtree/payloadcms-whatsapp-automate

Connects [Payload CMS](https://payloadcms.com) to WhatsApp through [TechNewWings Automation](https://automation.technewwings.com), or through your own WhatsMate or [Whatomate](https://github.com/shridarpatil/whatomate) server.

- **Send** template and text messages through a durable outbox that does not message people twice.
- **Receive** signed webhooks in an inbox, and handle them in background jobs.
- **Expose tools** that a chatbot flow on the server can call.

Works with Payload 3 and 4, on Node.js and on Cloudflare Workers with D1. This is a beta: see [COMPATIBILITY.md](./COMPATIBILITY.md) for what has been tested.

Part of [TechNewWings open source](https://technewwings.com/open-source): Payload CMS plugins and tools built and maintained by TechNewWings.

## Install

```bash
bun add @wtree/payloadcms-whatsapp-automate@next
```

```ts
// payload.config.ts
import { whatsappAutomate } from '@wtree/payloadcms-whatsapp-automate'

export default buildConfig({
  // ...
  plugins: [
    whatsappAutomate({
      connection: {
        apiKey: process.env.WHATSMATE_API_KEY,
        account: 'main', // the account's name on the server
        // baseUrl: process.env.WHATSMATE_URL, // only for your own server
      },
      webhook: { secret: process.env.WHATSMATE_WEBHOOK_SECRET },
      phone: { defaultCountryCode: '91' },
      access: { read: ({ req }) => req.user?.role === 'admin' },
    }),
  ],
})
```

Without `baseUrl`, the plugin uses `https://automation.technewwings.com`. Create the API key there, or on your own server.

The plugin adds three collections, so create and run a database migration.

On MongoDB there is no migration to run, but Payload builds the unique indexes in the background at startup, and duplicates are not stopped until they exist. Set `ensureIndexes: true` on `mongooseAdapter` for the first start with the plugin, and do not turn off `autoIndex` unless you create the indexes yourself.

On the server, create the API key as a dedicated user with a small role, because a key has all the permissions of its user:

| Permission | Needed for |
| --- | --- |
| `chat:write` | Sending |
| `contacts:read` | Sending to anyone, and checking messages |
| `contacts:write` | Texting a number that has no contact yet |
| `templates:read` | Checking unanswered template sends |
| `accounts:read` | `checkWhatsAppConnection` |

### Run the jobs

Sending and event handling happen in Payload's job queue named `whatsapp`. **Nothing is sent until something runs that queue.**

```ts
// On a long-running server, in payload.config.ts:
jobs: { autoRun: [{ cron: '* * * * *', queue: 'whatsapp' }] }

// On Cloudflare Workers, from a cron trigger:
await payload.jobs.run({ queue: 'whatsapp', overrideAccess: true })
```

To send right away, also call `payload.jobs.run({ queue: 'whatsapp', overrideAccess: true })` after the response, for example with `ctx.waitUntil` or Next.js `after`.

Run maintenance about once an hour too. It recovers work whose job was lost in a crash, and applies `retention`. Set `jobs.sweepCron: '0 * * * *'` to use Payload's job schedules, or queue it yourself:

```ts
await payload.jobs.queue({ task: 'whatsapp:reconcile', input: {}, queue: 'whatsapp', overrideAccess: true })
```

## Send a message

```ts
import { sendWhatsAppTemplate } from '@wtree/payloadcms-whatsapp-automate'

await sendWhatsAppTemplate({
  payload: req.payload,
  req, // saves the message in the same transaction
  to: order.phone,
  template: 'order_shipped',
  params: { '1': order.name, '2': order.trackingCode },
  idempotencyKey: `order_shipped:${order.id}`,
})
```

- It returns `{ id, status, created }` once the message is queued, not once it is sent.
- The same `idempotencyKey` never sends twice, even after a failure. Use a new key to send again, and keep personal data out of it.
- It throws `WhatsAppInputError` for an invalid phone number or an empty value. Catch that if a bad number must not stop the surrounding operation.
- The server needs an approved template on a Cloud API account. Media headers are not supported yet.

`sendWhatsAppText({ payload, req, to, text, idempotencyKey })` sends free text. WhatsApp delivers it only within 24 hours of the person's last message.

### What each status means

| Status | Meaning |
| --- | --- |
| `queued` | Waiting to be sent, or to be tried again |
| `accepted` | The server has it. Not sent to WhatsApp yet |
| `sent`, `delivered`, `read` | Reported by WhatsApp |
| `failed` | Refused, or not delivered. See `errorCode` and `errorMessage` |
| `unknown` | The request had no clear answer, so the person may have received it |

The server has no idempotency key and sends no webhook for failed or delivered messages. The plugin works around both:

- **A timeout or gateway error becomes `unknown`.** After two minutes, the plugin looks for the message on the server. If it is there, its status is copied. If it certainly is not, the message is sent again. In any doubt it stays `unknown`, and a person should check the chat.
- **Status is read back** about 2 minutes, 10 minutes, 1 hour, 6 hours and 24 hours after the previous look, until the message is delivered, read or failed. A failure can therefore show up late.

Only requests that certainly did not go through are retried: up to 5 attempts, starting 30 seconds apart.

## Receive events

Add a webhook on the server that points to `https://your-app.com/api/whatsapp-automate/webhook`, with the same secret.

```ts
whatsappAutomate({
  // ...
  on: {
    'message.incoming': async ({ event, payload, req }) => {
      const { contact_phone, content } = event.data
    },
  },
})
```

Events: `message.incoming`, `message.outgoing`, `message.sent`, `contact.created`, `transfer.created`, `transfer.assigned` and `transfer.resumed`. Others are stored, and can be handled by name.

- A failing handler is retried 4 times, so write handlers that can safely run again.
- A tapped button arrives as its title, not its ID.
- The server gives up on a delivery after about 6 seconds of failures. Events sent while your app is down are lost.

## Let a flow call your app

```ts
import { defineWhatsAppTool, WhatsAppToolError } from '@wtree/payloadcms-whatsapp-automate'
import { z } from 'zod'

const orderStatus = defineWhatsAppTool({
  name: 'order-status',
  input: z.object({ orderNumber: z.string().max(40) }),
  handler: async ({ input, payload }) => {
    const { docs } = await payload.find({
      collection: 'orders',
      where: { number: { equals: input.orderNumber } },
      limit: 1,
    })
    if (!docs[0]) throw new WhatsAppToolError('Order not found', 404)
    return { status: docs[0].status }
  },
})

whatsappAutomate({
  // ...
  tools: { secret: process.env.WHATSMATE_TOOLS_SECRET, items: [orderStatus] },
})
```

In the flow's API step, call `POST /api/whatsapp-automate/tools/order-status` with the header `Authorization: Bearer <secret>` and a JSON body. `input` accepts any [Standard Schema](https://standardschema.dev), such as Zod or Valibot.

A tool runs for the flow, not for a signed-in person, and `payload.find` in it bypasses access control. Return only what the person in the chat may see. The flow puts values into the JSON body as they are, so free text with a quote in it makes the request invalid.

## Verify a number and sign in with WhatsApp

A person proves a WhatsApp number by sending a code **to** your business number. Nothing is sent to them first, so it costs nothing and works on a number connected by QR, which cannot send templates.

```ts
whatsappAutomate({
  // ...
  verification: { appName: 'HappenCare', codePrefix: 'HC', number: process.env.WHATSAPP_NUMBER },
})
```

This adds the `whatsapp-verifications` collection, so create a migration after upgrading. It is added whether or not `verification` is set.

1. Your page calls `startWhatsAppVerification` and shows `link` (it opens WhatsApp with the message filled in) and `code`.
2. The person sends the message. The plugin reads it from the `message.incoming` webhook and asks them to reply YES, naming what the code does and on which device.
3. Your page polls `checkWhatsAppVerification` until it answers `verified` with the phone number.

```ts
const started = await startWhatsAppVerification({ payload, purpose: 'sign-in', device: 'Chrome on Windows' })
// Later, from the same browser:
const result = await checkWhatsAppVerification({ payload, id: started.id, pollToken: started.pollToken, claim: true })
if (result.status === 'verified') {
  // result.phone is proven. `claim` makes this answer come once.
}
```

Pass `returnTo`, the page to come back to, and the replies in WhatsApp link to it: a person on a phone taps once to return to the site, where the page finishes the sign-in. It must be an absolute `http` or `https` URL your app chose, without spaces or line breaks.

Keep `pollToken` with the browser that started and out of URLs. It is what stops anyone else from collecting the result.

The YES step is on by default. Without it, someone talked into sending a stranger's code would sign that stranger in to their own account. Turn it off with `confirm: false` only when the number is not used to sign in.

A chatbot on the same number also sees these messages. To have a flow answer them instead, set `autoReply: false`, add `whatsappVerificationTool()` to `tools.items`, and call it first for every incoming message with `{ "phone": "{{phone_number}}", "message": "{{user_message}}" }`. Send its `reply` when `handled` is true.

A sender whose number WhatsApp hides (an ID ending in `@lid`) cannot be verified.

### With Payload's own auth

```ts
import { whatsappPayloadAuth } from '@wtree/payloadcms-whatsapp-automate/payload-auth'

buildConfig({
  plugins: [whatsappAutomate({ verification: { ... } }), whatsappPayloadAuth({ collection: 'users' })],
})
```

It adds `phoneNumber` and `phoneNumberVerified` to the auth collection when they are missing (create a migration), and three endpoints. Send JSON with `POST`:

| Endpoint | Does |
| --- | --- |
| `/api/whatsapp-automate/auth/start` | `{ purpose, returnTo? }`: `sign-in`, or `link` for a signed-in user. `returnTo` is a page of this site (`serverURL` or a `csrf` origin, never the request's Host) to link in the replies. Returns `id`, `pollToken`, `code`, `link` and `message` |
| `/api/whatsapp-automate/auth/status` | `{ id, pollToken }`. A sign-in ends in `signed_in`, with Payload's auth cookie set, and `newAccount: true` when it created the account, or `no_account` with sign-up off. A link ends in `linked` with the masked number, or `number_in_use` |
| `/api/whatsapp-automate/auth/link` | `{ id, pollToken }`. Only needed when `status` answers `verified`: adds the number to the signed-in account |

A sign-in runs the collection's `beforeLogin` and `afterLogin` hooks and uses its sessions and token lifetime. Only these endpoints can mark a number as proven: setting `phoneNumberVerified` through the API has no effect, and changing the number clears it.

A link needs nothing more from the browser: the number is added to the account when the sender replies YES, and they are told so in the chat.

Use this or the better-auth plugin, not both.

### With better-auth

```ts
// Server
import { whatsappAuth } from '@wtree/payloadcms-whatsapp-automate/better-auth'
betterAuth({ plugins: [phoneNumber({ ... }), whatsappAuth({ getPayload: () => getPayload({ config }) })] })

// Client
import { whatsappAuthClient } from '@wtree/payloadcms-whatsapp-automate/better-auth/client'
const authClient = createAuthClient({ plugins: [whatsappAuthClient()] })
```

It uses the `phoneNumber` and `phoneNumberVerified` user fields from better-auth's phone number plugin, and stores a number as `+` and digits. Change these with `phoneField`, `verifiedField` and `formatPhone`.

To finish a link when the sender replies YES, without a step back in the browser, say how a number is added to an account. When better-auth keeps its users in Payload:

```ts
import { linkWhatsAppNumber, whatsappAutomate } from '@wtree/payloadcms-whatsapp-automate'

whatsappAutomate({
  verification: {
    onLink: ({ payload, phone, userId }) => linkWhatsAppNumber({ payload, phone, userId }),
  },
})
```

Without `onLink`, or when it throws, the page shows the number and calls `authClient.whatsapp.link`.

| Call | Does |
| --- | --- |
| `authClient.whatsapp.start({ purpose, returnTo })` | `sign-in`, or `link` for a signed-in user. `returnTo` must be a trusted origin. Returns `id`, `pollToken`, `code`, `link` and `message` |
| `authClient.whatsapp.status({ id, pollToken })` | `pending`, `received`, `rejected`, `expired`, `claimed`. A sign-in ends in `signed_in`, with the session cookie set and `newAccount: true` when it created the account, or `no_account` with sign-up off. A link ends in `linked` or `number_in_use` when `verification.onLink` is set, and otherwise stops at `verified` with the masked number |
| `authClient.whatsapp.link({ id, pollToken })` | Only needed when `status` answers `verified`: adds the number to the signed-in account |

### Accounts made by the first sign-in

An account is found only by a number already proven on it. A first sign-in with a number nobody has proven creates the account, with both plugins:

- With better-auth, the user gets the proven number and an email `<digits>.<random>@whatsapp.invalid`, an address that never receives mail and nobody can take first. With Payload's auth, the same email and a random password nobody knows.
- Payload's auth creates no account in the admin user collection unless `signUp` is set: Payload's default access trusts every account there. better-auth keeps sign-up closed where `emailAndPassword.disableSignUp` is set, unless `signUp` is set.
- When the account cannot be made (a hook refuses it, a required field is missing), `status` answers `sign_up_failed` and nothing changes.
- Change them with `signUp: { email: (digits) => ..., name: (digits) => ... }`.
- Turn it off with `signUp: false`, or, when the option is left out, with the environment variable `WHATSAPP_SIGN_UP=false`. A number nobody has then gets `no_account`, and creating the account is left to your app.

A number typed on another account but never proven there is removed from it when someone else proves it.

## One account per tenant

In a multi-store or multi-tenant app, give each tenant its own WhatsApp account, number and secrets:

```ts
whatsappAutomate({
  tenants: {
    // Read from the store's settings. Called for each send, webhook and tool call, so cache it.
    connection: async ({ payload, tenant }) => {
      const store = await getStoreWhatsApp(payload, tenant)
      return store && {
        apiKey: store.apiKey,
        account: store.account,
        verificationNumber: store.number,
        webhookSecret: store.webhookSecret,
        toolsSecret: store.toolsSecret,
      }
    },
    // The tenant of a request, used when a send or a verification names none.
    fromRequest: (req) => req.context.storeSlug as string | undefined,
  },
})
```

- Pass `tenant` to `sendWhatsAppTemplate`, `sendWhatsAppText`, `startWhatsAppVerification` and `checkWhatsAppConnection`, or let `fromRequest` find it.
- Point each tenant's webhook at `/api/whatsapp-automate/webhook/<tenant>`, and its flows at `/api/whatsapp-automate/tools/<tenant>/<name>`, each with that tenant's secret. Handlers, tools and `onLink` receive `tenant`.
- Messages, events and verifications keep the tenant in a `tenantKey` field. A tenant without a connection sends nothing and its endpoints answer 503. Work for one tenant never uses another tenant's account, or the default one.
- An idempotency key is unique within its tenant, and a code only works when it is sent to the number of the tenant that started it.
- A tenant is 1 to 64 letters, digits, `_`, `.` or `-`.

## Check the connection

```ts
const { ok, problems, supportsTemplates } = await checkWhatsAppConnection(payload)
```

It never throws. `createWhatsMateClient({ baseUrl, apiKey })` gives direct access to the API client.

## Privacy and security

- The server URL and secrets come only from code or the environment. They are never saved, shown in the admin or sent to the browser.
- Both collections are closed until you set `access.read`. Nobody can change them through the API.
- The phone number and values needed for sending are removed once the server has the message or it has failed. They stay on `unknown` messages, hidden from the API. Received events are removed once handled, and kept if the handler keeps failing.
- `logging.phoneNumbers` and `logging.messageText` keep full numbers and text in the log instead.
- A verification keeps only hashes of its code and poll token. It holds the phone number once the code arrives, is closed to every API including the admin, and is deleted a day after it expires by the maintenance run.

## Options

| Option | Default | |
| --- | --- | --- |
| `enabled` | `true` | `false` sends nothing and adds no endpoints. The database schema stays the same |
| `connection.apiKey` | | API key of a user on the server |
| `connection.baseUrl` | `https://automation.technewwings.com` | Your own server. Must be `https`, except on localhost |
| `connection.account` | server's default | Account name on the server |
| `connection.timeoutMs` | `15000` | At most 60000 |
| `connection.allowInsecureHttp` | `false` | For a server on a private network |
| `webhook.secret`, `tools.secret` | | At least 16 characters. Without one, the endpoint answers 503 |
| `phone.defaultCountryCode` | | Added to numbers without a country code |
| `access.read` | nobody | Payload access function for both collections |
| `on` | | Event handlers |
| `jobs.queue` | `whatsapp` | |
| `jobs.maxAttempts` | `5` | |
| `jobs.sweepCron` | | Schedules maintenance. Adds Payload's job stats global |
| `tenants.connection`, `.fromRequest` | | One account per tenant. See above |
| `retention.messagesDays`, `.eventsDays` | keep forever | At least 2. Deleting a message also frees its idempotency key |
| `logging.phoneNumbers`, `.messageText` | `false` | |
| `verification.number` | | Business number with country code, for the `wa.me` link |
| `verification.appName` | `this site` | Named in the messages |
| `verification.codePrefix` | `WA` | 1 to 6 letters before the code |
| `verification.confirm` | `true` | Ask the sender to reply YES |
| `verification.autoReply` | `true` | Answer from the webhook. Turn off when a flow uses the tool |
| `verification.ttlMinutes` | `10` | 1 to 60 |

## License

[Apache-2.0](./LICENSE). The plugin uses the server's HTTP API and contains no WhatsMate or Whatomate code.
