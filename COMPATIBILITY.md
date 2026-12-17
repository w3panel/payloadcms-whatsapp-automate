# Compatibility

| Plugin | Payload | npm dist-tag | Status |
| --- | --- | --- | --- |
| 0.1.x betas | `^3.92.0` | `next` | Beta |

Payload 4 is not supported yet. Its beta changed the `definePlugin` signature.

## What each part is tested with

| Area | Tested | Not tested |
| --- | --- | --- |
| Payload | 3.92.0, 3.92.1, 3.96.0, 3.97.0 | 4.x |
| Database | SQLite, Cloudflare D1 (local), Postgres 16, MongoDB 7 (single server, with `ensureIndexes: true`) | MongoDB replica sets, where Payload uses transactions |
| Runtime | Bun, and the Cloudflare Workers runtime without `nodejs_compat` | A deployed Worker |
| Server | WhatsMate at commit `afb9351`, with a fake Meta API | Upstream Whatomate, QR-connected accounts, real delivery |

The plugin uses only `fetch` and Web Crypto. Payload itself needs `nodejs_compat` on Workers.

## Payload internals it relies on

- `definePlugin` is marked experimental in Payload 3.
- `payload.db.updateOne` with a `where` must check and update in one statement. This is what stops
  two workers from sending the same message. The tests run eight workers at once to catch a change.

## Node.js

24.22.1 or later, as for the other `@wtree` plugins.
