# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The npm homepage link now goes to https://technewwings.com/open-source.

## [0.2.0-beta.1] - 2026-12-21

### Added

- Sign-up with WhatsApp: a first sign-in with a number nobody has proven creates the account, in `whatsappAuth` and `whatsappPayloadAuth`, and `status` answers `signed_in` with `newAccount: true`. On by default; `signUp: false`, or `WHATSAPP_SIGN_UP=false` when the option is left out, keeps `no_account`
- Sign-up is never on by default in Payload's admin user collection, and follows better-auth's `disableSignUp`. A failed sign-up answers `sign_up_failed` and leaves other accounts' numbers alone. The default email has a random part
- A tenant without WhatsApp answers a webhook or tool call as a wrong secret does (401), and a bad value in a tenant's settings is logged and turns only that part off
- `idempotencyKey` must not contain `|` when tenants are used
- `returnTo` on `startWhatsAppVerification` and both `start` endpoints: the replies in WhatsApp link back to that page. The endpoints accept only a page of the site (Payload) or a trusted origin (better-auth). New `returnTo` field on `whatsapp-verifications` (create a migration)
- `connection.baseUrl` defaults to `https://automation.technewwings.com` (`DEFAULT_SERVER_URL`), so only an API key is needed. `connection` itself is optional
- `tenants`: one WhatsApp account per tenant, such as each store of a multi-store app. Messages, events and verifications keep the tenant in a new `tenantKey` field (create a migration); sends, status checks, webhooks (`/webhook/<tenant>`), tools (`/tools/<tenant>/<name>`), verification and `checkWhatsAppConnection` use that tenant's connection and secrets. Handlers, tools and `onLink` receive `tenant`
- Payload 4 support (`>=4.0.0-beta.15`). One build serves Payload 3 and 4: the plugin no longer calls `definePlugin`, whose signature changed, and its collections turn off Payload 4's `authorship`

### Changed

- **Behaviour change:** a first WhatsApp sign-in with an unknown number creates the account; it answered `no_account` before. Set `signUp: false` to keep that
- Internal jobs are queued with `overrideAccess: true`, because Payload 4 checks `jobs.access.queue` by default. The README's examples pass it to `payload.jobs.run` too
- The README and `package.json` link to [TechNewWings open source](https://technewwings.com/open-source)

## [0.1.0-beta.4] - 2026-12-18

### Added

- `verification.onLink` and `linkWhatsAppNumber`: a number is added to the account when the sender replies YES, with no step back in the browser. `whatsappPayloadAuth` does this by itself
- The status endpoints answer `linked` or `number_in_use` for a link that is finished

### Changed

- `checkWhatsAppVerification` returns the purpose, user and phone of a `claimed` attempt
- The better-auth client refreshes the session when a status poll answers `linked`

## [0.1.0-beta.3] - 2026-12-18

### Fixed

- better-auth: `authClient.whatsapp.start`, `.status` and `.link` now have typed request bodies
- better-auth: the client refreshed the session after every status poll. It now does so only when a poll signs the person in, and after `link`

## [0.1.0-beta.2] - 2026-12-18

### Added

- WhatsApp number verification: `startWhatsAppVerification`, `checkWhatsAppVerification`, `receiveWhatsAppMessage` and the `verification` option. A person proves a number by sending a code to the business number
- `whatsappVerificationTool()` for chatbot flows that answer verification messages themselves
- `./payload-auth`: `whatsappPayloadAuth()`, the same sign-in and linking with Payload's own auth collection and cookie
- `./better-auth` and `./better-auth/client`: sign in with WhatsApp and link a number to an account. `better-auth` is an optional peer dependency

### Changed

- New collection `whatsapp-verifications`. Create a database migration after upgrading

## [0.1.0-beta.1] - 2026-12-17

First beta.

### Added

- `whatsappAutomate()` plugin for Payload 3.92 and later
- Typed client for the WhatsMate / Whatomate HTTP API, and `checkWhatsAppConnection`
- `sendWhatsAppTemplate` and `sendWhatsAppText`, through the `whatsapp-messages` outbox with a unique idempotency key
- Sends without a clear answer become `unknown` and are looked up on the server before any retry
- Delivery status, read back from the server by the `whatsapp:reconcile` job
- Signed webhook endpoint with the `whatsapp-events` inbox, deduplication and typed handlers
- `defineWhatsAppTool` for endpoints a chatbot flow can call, with a bearer token and input validation
- Masked phone numbers, and no message text in the logs, unless the app opts in
- Maintenance run: recovers work whose job was lost, and applies retention periods
