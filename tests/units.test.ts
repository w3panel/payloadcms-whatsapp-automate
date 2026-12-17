import { describe, expect, it } from 'bun:test'
import { signWebhookBody, WhatsAppInputError } from '../src'
import { secretsMatch, verifyWebhookSignature } from '../src/crypto'
import { normalizeOptions } from '../src/options'
import { maskPhone, normalizePhone, redact } from '../src/privacy'

describe('normalizePhone', () => {
  it.each([
    ['+91 98765 43210', undefined, '919876543210'],
    ['0091-98765-43210', undefined, '919876543210'],
    ['919876543210', undefined, '919876543210'],
    ['9876543210', '91', '919876543210'],
    ['09876543210', '91', '919876543210'],
    ['919876543210', '91', '919876543210'],
    // A national number that happens to start with the country code.
    ['9198765432', '91', '919198765432'],
    ['+1 (202) 555-0123', '91', '12025550123'],
    ['(202) 555-0123', '1', '12025550123'],
    ['07911 123456', '44', '447911123456'],
    ['+44 (0)7911 123456', undefined, '447911123456'],
  ])('%s with country code %s', (input, countryCode, expected) => {
    expect(normalizePhone(input, countryCode)).toBe(expected)
  })

  it.each(['', '12345', 'call me', '+91987654321000000', '98765x43210', '0000000000'])(
    'rejects %p without repeating it',
    (input) => {
      expect(() => normalizePhone(input)).toThrow(new WhatsAppInputError('Invalid phone number'))
    },
  )
})

describe('masking', () => {
  it('keeps the last four digits', () => {
    expect(maskPhone('919876543210')).toBe('********3210')
    expect(maskPhone('123')).toBe('****')
  })

  it('redacts long numbers in text but keeps short ones', () => {
    expect(redact('Error 131026 for +91 98765-43210')).toBe('Error 131026 for ********3210')
    expect(redact('(131026) 919876543210')).toBe('(131026) ********3210')
    expect(redact('x'.repeat(900))).toHaveLength(500)
  })
})

describe('signatures', () => {
  const body = '{"event":"test"}'
  const bytes = new TextEncoder().encode(body).buffer as ArrayBuffer

  it('matches a known HMAC', async () => {
    const expected = new Bun.CryptoHasher('sha256', 'a-webhook-secret').update(body).digest('hex')
    expect(await signWebhookBody(body, 'a-webhook-secret')).toBe(`sha256=${expected}`)
  })

  it('accepts only the right signature', async () => {
    const signature = await signWebhookBody(body, 'a-webhook-secret')
    const verify = (value: null | string, secret = 'a-webhook-secret') =>
      verifyWebhookSignature(bytes, value, secret)
    expect(await verify(signature)).toBe(true)
    expect(await verify(signature, 'another-secret')).toBe(false)
    expect(await verify(signature.replace('sha256=', ''))).toBe(false)
    expect(await verify(`${signature}00`)).toBe(false)
    expect(await verify(null)).toBe(false)
  })

  it('compares secrets', async () => {
    expect(await secretsMatch('abc', 'abc')).toBe(true)
    expect(await secretsMatch('', 'abc')).toBe(false)
    expect(await secretsMatch('abcd', 'abc')).toBe(false)
  })
})

describe('options', () => {
  const url = (baseUrl: string, allowInsecureHttp?: boolean) =>
    normalizeOptions({ connection: { allowInsecureHttp, baseUrl } })

  it('allows missing environment values', () => {
    expect(normalizeOptions({ connection: {} })).toMatchObject({
      enabled: true,
      logging: { messageText: false, phoneNumbers: false },
      queue: 'whatsapp',
    })
  })

  it('requires https, except locally or when allowed', () => {
    expect(() => url('http://wa.example.com')).toThrow('https')
    expect(() => url('nonsense')).toThrow('not a valid URL')
    expect(() => url('http://localhost:8080')).not.toThrow()
    expect(() => url('http://whatsmate:8080', true)).not.toThrow()
  })

  it('rejects unsafe or unusable values', () => {
    const build = (extra: object) => () => normalizeOptions({ connection: {}, ...extra })
    expect(build({ webhook: { secret: 'short' } })).toThrow('16 characters')
    expect(build({ tools: { items: [], secret: 'short' } })).toThrow('16 characters')
    expect(build({ phone: { defaultCountryCode: 'IN' } })).toThrow('country code')
    expect(build({ jobs: { maxAttempts: 0 } })).toThrow('maxAttempts')
    expect(build({ connection: { timeoutMs: 120_000 } })).toThrow('timeoutMs')
    expect(build({ retention: { eventsDays: 1 } })).toThrow('eventsDays')
  })
})
