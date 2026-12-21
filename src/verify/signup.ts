/**
 * Whether a first sign-in with WhatsApp creates the account, and what it is created with.
 * On by default. `false`, or the environment variable `WHATSAPP_SIGN_UP=false` when the option
 * is left out, turns it off: a number nobody has then gets `no_account`.
 */
export type WhatsAppSignUpOption =
  | boolean
  | {
      /**
       * The email of a new account, which auth systems require. Default
       * `<digits>.<random>@whatsapp.invalid`: it can never receive mail, and nobody can take it
       * first to block the sign-up.
       */
      email?: (digits: string) => string
      /** The name of a new account, where the auth system has one. Default empty. */
      name?: (digits: string) => string
    }

export type SignUpSettings = {
  email: (digits: string) => string
  enabled: boolean
  /** Turned on by the option itself, not by the default or the environment. */
  explicit: boolean
  name: (digits: string) => string
}

const randomPart = (): string =>
  [...crypto.getRandomValues(new Uint8Array(6))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')

const fromEnvironment = (): boolean => {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.WHATSAPP_SIGN_UP
  return value?.trim().toLowerCase() !== 'false'
}

export const signUpSettings = (option: undefined | WhatsAppSignUpOption): SignUpSettings => {
  const enabled = option === undefined ? fromEnvironment() : option !== false
  const custom = typeof option === 'object' ? option : {}
  return {
    email: custom.email ?? ((digits) => `${digits}.${randomPart()}@whatsapp.invalid`),
    enabled,
    explicit: option !== undefined && option !== false,
    name: custom.name ?? (() => ''),
  }
}
