#!/usr/bin/env node
// Fails when package.json points at files the build did not produce, or when the
// bundle imports anything except Payload (it must run on Cloudflare Workers).
import { existsSync, readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const targets = []
const walk = (value, key) => {
  if (typeof value === 'string') targets.push([key, value])
  else if (value && typeof value === 'object') {
    for (const [name, child] of Object.entries(value)) walk(child, `${key} ${name}`)
  }
}
walk(pkg.exports, 'exports')
for (const field of ['main', 'module', 'types']) if (pkg[field]) targets.push([field, pkg[field]])

const problems = targets
  .filter(([, path]) => !existsSync(path))
  .map(([key, path]) => `${key} → ${path} does not exist`)

if (existsSync(pkg.main)) {
  const bundle = readFileSync(pkg.main, 'utf8')
  const imports = [...bundle.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1])
  for (const name of new Set(imports)) {
    if (name !== 'payload') problems.push(`${pkg.main} imports ${name}`)
  }
}

for (const problem of problems) console.error(`✗ ${problem}`)
if (problems.length) process.exit(1)
console.log(`✓ ${targets.length} package entry points exist, and the bundle imports only Payload`)
