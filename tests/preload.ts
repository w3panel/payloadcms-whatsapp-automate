import { plugin } from 'bun'

// Payload 4's database adapters import `payload/internal`, which loads Payload's CLI. Its
// Cloudflare Workers shim imports `registerHooks` from `node:module`, which Bun 1.5 does not
// have. The tests never run the CLI, so the shim is replaced with one that does nothing.
plugin({
  name: 'payload-cli-workers-shim',
  setup(build) {
    build.onLoad({ filter: /payload\/dist\/cli\/runtime\/cloudflareWorkers\/index\.js$/ }, () => ({
      contents: 'export const registerCloudflareWorkersShim = () => {}\n',
      loader: 'js',
    }))
  },
})
