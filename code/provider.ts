import { copyFileSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { accountPath, exists, type ProviderName, providerRoot } from './home.ts'
import type { LinkReport } from './link.ts'

export type Launch = {
  binary: string
  args: string[]
  set: Record<string, string>
  unset: string[]
}

export type Prepared = {
  launch: Launch
  report: LinkReport
}

export type AccountInfo = {
  provider: ProviderName
  name: string
  dir: string
  config: string
  isDefault: boolean
  signedIn: boolean
  email?: string
  storage: string
}

export type Provider = {
  name: ProviderName
  binary: string
  // makes the directories of a new account
  create(account: string): void
  // links the shared state and returns how to launch the account
  prepare(account: string, args: string[], options: { apply: boolean }): Prepared
  info(account: string): AccountInfo
  // which account a running process belongs to, from its environment
  accountOf(env: Record<string, string>): string | undefined
}

export function listAccounts(provider: ProviderName): string[] {
  const root = providerRoot(provider)
  let names: string[] = []
  try {
    names = readdirSync(root)
  } catch {
    return []
  }
  return names
    .filter(name => /^[a-z0-9][a-z0-9-]{0,31}$/i.test(name) && name !== 'shared' && name !== 'seed')
    .sort(compareNames)
}

export function compareNames(a: string, b: string): number {
  const na = Number(a)
  const nb = Number(b)
  if (Number.isInteger(na) && Number.isInteger(nb)) return na - nb
  if (Number.isInteger(na)) return -1
  if (Number.isInteger(nb)) return 1
  return a.localeCompare(b)
}

export function hasAccount(provider: ProviderName, account: string): boolean {
  return exists(accountPath(provider, account))
}

// Files in <team>/<provider>/seed/ are copied into each new account,
// such as a settings file every account should start from.
export function copySeed(provider: ProviderName, target: string): void {
  const seed = path.join(providerRoot(provider), 'seed')
  let names: string[] = []
  try {
    names = readdirSync(seed)
  } catch {
    return
  }
  for (const name of names) {
    const from = path.join(seed, name)
    const to = path.join(target, name)
    if (!lstatSync(from).isFile() || exists(to)) continue
    copyFileSync(from, to)
  }
}

export function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

// The email inside a Google or OpenAI id token, read locally: the
// token itself is never printed or sent anywhere.
export function jwtEmail(token: unknown): string | undefined {
  if (typeof token !== 'string') return undefined
  const part = token.split('.')[1]
  if (!part) return undefined
  try {
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    return typeof claims.email === 'string' ? claims.email : undefined
  } catch {
    return undefined
  }
}

export function samePath(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && path.resolve(a) === path.resolve(b)
}
