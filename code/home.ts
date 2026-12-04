import { existsSync, lstatSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const PROVIDERS = ['claude', 'agy', 'codex'] as const
export type ProviderName = (typeof PROVIDERS)[number]

export function isProvider(name: string | undefined): name is ProviderName {
  return PROVIDERS.includes(name as ProviderName)
}

// The real home of the user, never $HOME: inside an agy account $HOME is
// that account's shadow home, and team must still find the real one.
export function realHome(): string {
  return process.env.TEAM_HOME ?? os.userInfo().homedir
}

export function teamRoot(): string {
  return process.env.TEAM_ROOT ?? path.join(realHome(), '.base', '@cluesurf', 'team')
}

export function providerRoot(provider: ProviderName): string {
  return path.join(teamRoot(), provider)
}

export function accountPath(provider: ProviderName, account: string): string {
  return path.join(providerRoot(provider), account)
}

const ACCOUNT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/i
const RESERVED = new Set(['shared', 'seed'])

export function checkAccountName(account: string): void {
  if (!ACCOUNT_NAME.test(account) || RESERVED.has(account)) {
    throw new TeamError(
      `"${account}" is not an account name: use 1 to 32 letters, digits or dashes (not "shared" or "seed")`,
    )
  }
}

export class TeamError extends Error {}

export function exists(file: string): boolean {
  try {
    lstatSync(file)
    return true
  } catch {
    return false
  }
}

export function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink()
  } catch {
    return false
  }
}

export function real(file: string): string | undefined {
  try {
    return realpathSync(file)
  } catch {
    return undefined
  }
}

export function tilde(file: string): string {
  const home = realHome()
  if (file === home) return '~'
  if (file.startsWith(home + '/')) return '~' + file.slice(home.length)
  return file
}

export function findBinary(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (!dir) continue
    const candidate = path.join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}
