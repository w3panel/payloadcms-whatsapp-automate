import type { Payload } from 'payload'
import { WhatsMateError } from './client.js'
import { getRuntime } from './runtime.js'

export type WhatsAppConnectionStatus = {
  account?: { name: string; status: string; type: string }
  /** No problems found. */
  ok: boolean
  /** What to fix, in plain language. */
  problems: string[]
  /** Templates need a Meta Cloud API account. QR-connected accounts refuse them. */
  supportsTemplates: boolean
}

/** Checks the server, the API key and the configured WhatsApp account. Never throws. */
export const checkWhatsAppConnection = async (
  payload: Payload,
): Promise<WhatsAppConnectionStatus> => {
  const { account: name, client } = getRuntime(payload)
  const failed = (problem: string): WhatsAppConnectionStatus => ({
    ok: false,
    problems: [problem],
    supportsTemplates: false,
  })

  try {
    await client.health()
    const accounts = await client.listAccounts()
    const account = name
      ? accounts.find((candidate) => candidate.name === name)
      : (accounts.find((candidate) => candidate.is_default_outgoing) ?? accounts[0])
    if (!account) {
      return failed(
        name ? `The server has no account named "${name}"` : 'The server has no account',
      )
    }

    const problems: string[] = []
    if (account.status !== 'active') problems.push(`The account status is "${account.status}"`)
    const test = await client.testAccount(account.id)
    if (!test.success) problems.push(test.error || 'The account failed the connection test')
    if (test.warning) problems.push(test.warning)
    return {
      account: { name: account.name, status: account.status, type: account.connection_type },
      ok: problems.length === 0,
      problems,
      supportsTemplates: account.connection_type !== 'qr',
    }
  } catch (error) {
    if (error instanceof WhatsMateError) return failed(error.message)
    return failed('The connection check failed')
  }
}
