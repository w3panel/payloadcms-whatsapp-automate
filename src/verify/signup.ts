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
       * `<digits>@whatsapp.invalid`, an address that can never receive mail.
       */
      email?: (digits: string) => string
      /** The name of a new account, where the auth system has one. Default empty. */
      name?: (digits: string) => string
    }

export type SignUpSettings = {
  email: (digits: string) => string
  enabled: boolean
  name: (digits: string) => string
}

const fromEnvironment = (): boolean => {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.WHATSAPP_SIGN_UP
  return value?.trim().toLowerCase() !== 'false'
}

export const signUpSettings = (option: undefined | WhatsAppSignUpOption): SignUpSettings => {
  const enabled = option === undefined ? fromEnvironment() : option !== false
  const custom = typeof option === 'object' ? option : {}
  return {
    email: custom.email ?? ((digits) => `${digits}@whatsapp.invalid`),
    enabled,
    name: custom.name ?? (() => ''),
  }
}
