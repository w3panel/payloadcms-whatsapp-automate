# Contributing

```bash
bun install
bun run check   # lint, format, types and tests
bun run build && bun run check:package
```

`bun run test` runs everything on SQLite. To run the integration tests on another database:

```bash
PAYLOAD_TEST_DB=d1 bun run test tests/integration
```

Postgres and MongoDB also need `PAYLOAD_TEST_DB_URL` and their `@payloadcms/db-*` package.

WhatsMate and Whatomate are AGPL-3.0. Use their HTTP API, and never copy their code into this repository.

## Releasing

1. Set `version` in `package.json` and date the changelog section.
2. Merge to `main`, then push a matching tag: `git tag v0.1.0-beta.1 && git push origin v0.1.0-beta.1`.
3. The publish workflow tests, builds and publishes. Prerelease versions go to the `next` dist-tag.
