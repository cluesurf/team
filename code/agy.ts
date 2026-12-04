import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { accountPath, exists, findBinary, real, realHome, TeamError } from './home.ts'
import { emptyReport, PRIVATE, type Shadow, shadowTree } from './link.ts'
import { jwtEmail, listAccounts, type Provider, readJson, samePath } from './provider.ts'

// agy has no flag or variable for its data directory: it always uses
// $HOME/.gemini, and its sign-in scope lives in
// $HOME/Library/Application Support/antigravity. So each account gets a
// shadow home: a directory whose entries are symlinks to the real home,
// except for the paths below. Conversations, artifacts, prompt history,
// settings, rules and MCP servers stay shared with the real ~/.gemini;
// only what identifies the signed-in user stays with the account.
export const AGY_SHADOW: Shadow = {
  '.gemini': {
    'antigravity-cli': {
      '*oauth-token*': PRIVATE,
      '.tokens': PRIVATE,
      'plugin-secrets.json': PRIVATE,
      'cli.log': PRIVATE,
      log: PRIVATE,
      crashes: PRIVATE,
      daemon: PRIVATE,
      // per-account onboarding and listing caches, rebuilt from the
      // shared conversations; agy replaces these files by rename
      cache: PRIVATE,
    },
  },
  Library: {
    'Application Support': { antigravity: PRIVATE },
  },
}

export const AGY_TOKEN_FILE = path.join('.gemini', 'antigravity-cli', 'antigravity-oauth-token')

// Without help agy saves its token in one shared macOS Keychain item
// (service "gemini", account "antigravity"), so a second sign-in would
// replace the first. From 1.5.16 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 makes
// it use the token file in the account's own ~/.gemini instead. Up to
// 1.5.15 the only switch was an SSH session, which always skipped the
// Keychain, so for those versions team marks the session as one.
export function agyTokenEnv(version: string | undefined): Record<string, string> {
  const env: Record<string, string> = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }
  if (version === undefined || compareVersions(version, '1.5.16') < 0) {
    env.SSH_CONNECTION = '127.0.0.1 0 127.0.0.1 0'
    env.SSH_CLIENT = '127.0.0.1 0 0'
  }
  return env
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

let cachedVersion: string | undefined | null = null

export function agyVersion(): string | undefined {
  if (process.env.TEAM_AGY_VERSION) return process.env.TEAM_AGY_VERSION
  if (cachedVersion !== null) return cachedVersion
  cachedVersion = undefined
  const binary = findBinary('agy')
  if (binary) {
    try {
      const out = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] })
      cachedVersion = out.match(/\d+\.\d+\.\d+/)?.[0]
    } catch {}
  }
  return cachedVersion
}

function homeOf(account: string): string {
  return path.join(accountPath('agy', account), 'home')
}

function isDefaultAccount(account: string): boolean {
  return samePath(real(homeOf(account)), realHome())
}

function keychainHasAgy(): boolean {
  if (process.platform !== 'darwin') return false
  try {
    execFileSync('security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

export function agyTokenEmail(file: string): string | undefined {
  const token = readJson(file)
  if (!token) return undefined
  const inner = typeof token.token === 'object' && token.token ? token.token : token
  for (const value of [token.id_token_email, token.email, inner.id_token_email, inner.email]) {
    if (typeof value === 'string') return value
  }
  return jwtEmail(token.id_token) ?? jwtEmail(inner.id_token)
}

export const agy: Provider = {
  name: 'agy',
  binary: 'agy',

  create(account) {
    mkdirSync(homeOf(account), { recursive: true, mode: 0o700 })
  },

  prepare(account, args, options) {
    const dir = accountPath('agy', account)
    if (!exists(homeOf(account))) throw new TeamError(`agy account "${account}" has no home: ${homeOf(account)}`)
    const base = { TEAM_ACCOUNT: `agy/${account}`, TEAM_REAL_HOME: realHome() }
    if (isDefaultAccount(account)) {
      return {
        report: emptyReport(),
        launch: {
          binary: 'agy',
          args,
          set: { ...base, HOME: realHome() },
          unset: ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE'],
        },
      }
    }
    // Make the shared stores first, so a new account links them instead
    // of growing private copies nobody else sees.
    if (options.apply) {
      for (const name of [['config'], ['antigravity-cli', 'conversations'], ['antigravity-cli', 'brain']]) {
        mkdirSync(path.join(realHome(), '.gemini', ...name), { recursive: true, mode: 0o755 })
      }
    }
    const report = shadowTree(realHome(), homeOf(account), AGY_SHADOW, { apply: options.apply })
    return {
      report,
      launch: {
        binary: 'agy',
        args,
        set: { ...base, HOME: path.join(dir, 'home'), ...agyTokenEnv(agyVersion()) },
        unset: [],
      },
    }
  },

  info(account) {
    const home = homeOf(account)
    const isDefault = isDefaultAccount(account)
    const tokenFile = path.join(isDefault ? realHome() : home, AGY_TOKEN_FILE)
    const fileLogin = exists(tokenFile)
    return {
      provider: 'agy',
      name: account,
      dir: accountPath('agy', account),
      config: path.join(isDefault ? realHome() : home, '.gemini'),
      isDefault,
      signedIn: fileLogin || (isDefault && keychainHasAgy()),
      email: fileLogin ? agyTokenEmail(tokenFile) : undefined,
      storage: fileLogin ? 'file' : isDefault ? 'keychain "gemini"' : 'file',
    }
  },

  accountOf(env) {
    const home = env.HOME
    for (const account of listAccounts('agy')) {
      if (samePath(real(homeOf(account)), home)) return account
    }
    return undefined
  },
}
