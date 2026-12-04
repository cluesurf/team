import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { accountPath, exists, isLink, providerRoot, real, realHome, TeamError } from './home.ts'
import { emptyReport, ensureLink } from './link.ts'
import { copySeed, listAccounts, type Provider, readJson, samePath } from './provider.ts'

// Claude Code keeps everything for one login in CLAUDE_CONFIG_DIR. Each
// account is one such directory, and the names below are symlinks into
// one shared directory, so every account sees and resumes the same
// sessions and reads the same global instructions.
export const CLAUDE_SHARED = ['projects', 'CLAUDE.md']

// What a resumed session also needs from its first account: the prompt
// history (up arrow and search), the file checkpoints /rewind restores,
// todos, plans and pasted content. A new account links these at once. An
// account that already has its own keeps them until `team fold` merges
// them into the shared store, except history.jsonl, which merges line by
// line on the next start.
export const CLAUDE_FOLDED = ['history.jsonl', 'file-history', 'todos', 'plans', 'paste-cache']

export function claudeSharedDir(): string {
  return path.join(providerRoot('claude'), 'shared')
}

export function defaultClaudeDir(): string {
  return path.join(realHome(), '.claude')
}

// On macOS Claude Code names its Keychain item after the exact string in
// CLAUDE_CONFIG_DIR: the first 8 hex digits of its SHA-256. team always
// passes the resolved path, so a login stays found however the account
// directory is reached.
export function claudeKeychainService(configDir: string | undefined): string {
  if (configDir === undefined) return 'Claude Code-credentials'
  const hash = createHash('sha256').update(configDir).digest('hex').slice(0, 8)
  return `Claude Code-credentials-${hash}`
}

function configDirOf(account: string): string {
  const dir = real(accountPath('claude', account))
  if (!dir) throw new TeamError(`claude account "${account}" points nowhere: ${accountPath('claude', account)}`)
  return dir
}

// Makes a shared store before the first account links it.
export function ensureStore(file: string, name: string): void {
  if (exists(file)) return
  if (name.endsWith('.jsonl')) writeFileSync(file, '', { mode: 0o600, flag: 'a' })
  else mkdirSync(file, { recursive: true, mode: 0o700 })
}

function keychainHas(service: string): boolean {
  if (process.platform !== 'darwin') return false
  try {
    execFileSync('security', ['find-generic-password', '-s', service], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

export const claude: Provider = {
  name: 'claude',
  binary: 'claude',

  create(account) {
    const dir = accountPath('claude', account)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    mkdirSync(path.join(claudeSharedDir(), 'projects'), { recursive: true, mode: 0o700 })
    copySeed('claude', dir)
  },

  prepare(account, args, options) {
    const dir = configDirOf(account)
    const report = emptyReport()
    const shared = real(claudeSharedDir())
    if (shared) {
      for (const name of CLAUDE_SHARED) {
        const from = path.join(shared, name)
        if (exists(from)) ensureLink(from, path.join(dir, name), options.apply, report)
      }
      for (const name of CLAUDE_FOLDED) {
        const from = path.join(shared, name)
        const to = path.join(dir, name)
        const local = exists(to) && !isLink(to)
        if (local && name !== 'history.jsonl') {
          report.local.push(to)
          continue
        }
        if (options.apply) ensureStore(from, name)
        ensureLink(from, to, options.apply, report)
      }
    }
    // The default account is Claude Code with no CLAUDE_CONFIG_DIR at all,
    // even when the shell that runs team exports one.
    const isDefault = samePath(dir, defaultClaudeDir())
    const set: Record<string, string> = { TEAM_ACCOUNT: `claude/${account}` }
    if (!isDefault) set.CLAUDE_CONFIG_DIR = dir
    return {
      report,
      launch: { binary: 'claude', args, set, unset: isDefault ? ['CLAUDE_CONFIG_DIR'] : [] },
    }
  },

  info(account) {
    const dir = configDirOf(account)
    const isDefault = samePath(dir, defaultClaudeDir())
    const service = claudeKeychainService(isDefault ? undefined : dir)
    const fileLogin = exists(path.join(dir, '.credentials.json'))
    const state = readJson(isDefault ? path.join(realHome(), '.claude.json') : path.join(dir, '.claude.json'))
    const email = state?.oauthAccount?.emailAddress
    return {
      provider: 'claude',
      name: account,
      dir: accountPath('claude', account),
      config: dir,
      isDefault,
      signedIn: fileLogin || keychainHas(service),
      email: typeof email === 'string' ? email : undefined,
      storage: fileLogin ? 'file' : `keychain "${service}"`,
    }
  },

  accountOf(env) {
    const dir = env.CLAUDE_CONFIG_DIR
    for (const account of listAccounts('claude')) {
      const config = real(accountPath('claude', account))
      if (dir ? samePath(config, dir) : samePath(config, defaultClaudeDir())) return account
    }
    return undefined
  },
}
