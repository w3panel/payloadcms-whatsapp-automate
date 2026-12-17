export class WhatsAppInputError extends Error {
  override name = 'WhatsAppInputError'
}

/**
 * Turns a phone number into the digits-only international form the server expects.
 *
 * `+` and `00` mark a number as international. Without them, `defaultCountryCode` is added
 * unless the number already starts with it and is longer than a national number (10 digits).
 */
export const normalizePhone = (input: string, defaultCountryCode?: string): string => {
  const trimmed = String(input ?? '').trim()
  // The message never repeats the number: errors end up in logs.
  const invalid = () => new WhatsAppInputError('Invalid phone number')
  if (!/^\+?[\d\s().-]+$/.test(trimmed)) throw invalid()

  const international = /^(\+|00)/.test(trimmed)
  let digits = (international ? trimmed.replace('(0)', '') : trimmed).replace(/\D/g, '')
  if (international) {
    digits = digits.replace(/^00/, '')
  } else if (defaultCountryCode) {
    const national = digits.replace(/^0+/, '')
    const hasCountryCode =
      national === digits && digits.startsWith(defaultCountryCode) && digits.length > 10
    digits = hasCountryCode ? digits : defaultCountryCode + national
  }
  if (!/^[1-9]\d{7,14}$/.test(digits)) throw invalid()
  return digits
}

/** Keeps the last four digits: `919876543210` → `********3210`. */
export const maskPhone = (phone: string): string =>
  phone.length > 4 ? '*'.repeat(phone.length - 4) + phone.slice(-4) : '****'

/** Makes a server or handler error safe to store and log: masks long numbers and shortens it. */
export const redact = (text: string): string =>
  text
    .replace(/\+?\d(?:[\s.-]?\d){6,}/g, (match) => maskPhone(match.replace(/\D/g, '')))
    .slice(0, 500)
