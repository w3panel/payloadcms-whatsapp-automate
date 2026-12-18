import { defineConfig } from 'rolldown'

const shared = {
  resolve: { extensionAlias: { '.js': ['.ts', '.js'] } },
  output: { dir: 'dist', format: 'esm', entryFileNames: '[name].mjs' },
}

export default defineConfig([
  { ...shared, input: { index: 'src/index.ts' }, external: ['payload'] },
  // Built apart from the main entry, which must import nothing but Payload. Each file carries
  // its own copy of the few functions it shares with it; they keep no state of their own.
  {
    ...shared,
    input: { 'better-auth': 'src/better-auth/index.ts' },
    external: ['payload', /^better-auth(\/|$)/, /^@better-auth\//],
  },
  {
    ...shared,
    input: { 'payload-auth': 'src/payload-auth/index.ts' },
    external: [/^payload(\/|$)/],
  },
  {
    ...shared,
    input: { 'better-auth-client': 'src/better-auth/client.ts' },
    external: [/^better-auth(\/|$)/],
  },
])
