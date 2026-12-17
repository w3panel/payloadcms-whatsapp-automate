// Web Crypto only, so this runs on Cloudflare Workers without Node compatibility.
const encoder = new TextEncoder()

const toHex = (buffer: ArrayBuffer): string =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('')

export const sha256Hex = async (data: ArrayBuffer): Promise<string> =>
  toHex(await crypto.subtle.digest('SHA-256', data))

/** Compares hashes, so the time taken reveals nothing about the secret or its length. */
export const secretsMatch = async (provided: string, expected: string): Promise<boolean> => {
  const [a, b] = await Promise.all(
    [provided, expected].map(
      async (value) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))),
    ),
  )
  let difference = 0
  for (let index = 0; index < 32; index++) difference |= a![index]! ^ b![index]!
  return difference === 0
}

const hmacKey = (secret: string, usage: 'sign' | 'verify') =>
  crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    usage,
  ])

/** The `X-Webhook-Signature` value for a body: `sha256=` and the hex HMAC-SHA256. */
export const signWebhookBody = async (body: string, secret: string): Promise<string> =>
  `sha256=${toHex(await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), encoder.encode(body)))}`

/** Checks `X-Webhook-Signature` against the exact bytes received. */
export const verifyWebhookSignature = async (
  body: ArrayBuffer,
  signature: null | string,
  secret: string,
): Promise<boolean> => {
  const hex = /^sha256=([\da-f]{64})$/i.exec(signature ?? '')?.[1]
  if (!hex) return false
  const bytes = Uint8Array.from(hex.match(/../g)!, (pair) => Number.parseInt(pair, 16))
  return crypto.subtle.verify('HMAC', await hmacKey(secret, 'verify'), bytes, body)
}
