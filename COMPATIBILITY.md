# Compatibility

| Plugin | Payload | npm dist-tag | Status |
| --- | --- | --- | --- |
| 0.2.x betas | `^3.92.0` and `>=4.0.0-beta.15 <5` | `next` | Beta |
| 0.1.x betas | `^3.92.0` | `latest` | Beta |

One build serves Payload 3 and 4. On Payload 4:

- The Local API and `payload.jobs` check access unless `overrideAccess: true` is passed. The plugin
  passes it for its own work. Pass it too when your code runs the `whatsapp` queue, for example
  `payload.jobs.run({ queue: 'whatsapp', overrideAccess: true })`, unless `jobs.access.run` lets
  that request in.
- The plugin's collections turn off `authorship`, because jobs and webhooks write them, not people.

## What each part is tested with

| Area | Tested | Not tested |
| --- | --- | --- |
| Payload | 3.92.0, 3.92.1, 3.96.0, 3.97.0, 4.0.0-beta.15 | Payload 4 betas before beta.15 |
| Database | SQLite, Cloudflare D1 (local), Postgres 16, MongoDB 7 (single server, with `ensureIndexes: true`) | MongoDB replica sets, where Payload uses transactions |
| Runtime | Bun, and the Cloudflare Workers runtime without `nodejs_compat` | A deployed Worker |
| Server | WhatsMate at commit `afb9351`, with a fake Meta API | Upstream Whatomate, QR-connected accounts, real delivery |

The plugin uses only `fetch` and Web Crypto. Payload itself needs `nodejs_compat` on Workers.

## Payload internals it relies on

- The plugin sets `slug` and `options` on its function the way `definePlugin` does, without
  calling `definePlugin`, whose signature changed in Payload 4.
- `payload.db.updateOne` with a `where` must check and update in one statement. This is what stops
  two workers from sending the same message. The tests run eight workers at once to catch a change.

## Node.js

24.22.1 or later, as for the other `@wtree` plugins.
