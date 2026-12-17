import { defineConfig } from 'rolldown'

export default defineConfig({
  input: { index: 'src/index.ts' },
  resolve: { extensionAlias: { '.js': ['.ts', '.js'] } },
  output: {
    dir: 'dist',
    format: 'esm',
    entryFileNames: '[name].mjs',
  },
  external: ['payload'],
})
