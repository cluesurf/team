import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { accountPath, exists, real, realHome, TeamError } from './home.ts'
import { emptyReport, PRIVATE, type Shadow, shadowTree } from './link.ts'
import { jwtEmail, listAccounts, type Provider, readJson, samePath } from './provider.ts'

// Codex keeps everything in CODEX_HOME. Each account is a CODEX_HOME whose
// entries link to the real ~/.codex (sessions, history, config, rules,
// skills, AGENTS.md), except for the login.
export const CODEX_SHADOW: Shadow = {
  'auth.json': PRIVATE,
  '.credentials.json': PRIVATE,
  log: PRIVATE,
}

export function defaultCodexDir(): string {
  return path.join(realHome(), '.codex')
}

function dirOf(account: string): string {
  const dir = real(accountPath('codex', account))
  if (!dir) throw new TeamError(`codex account "${account}" points nowhere: ${accountPath('codex', account)}`)
  return dir
}

// Codex can be told to keep logins in the system keyring instead of
// auth.json. That store is not split by CODEX_HOME, so team warns.
export function codexUsesKeyring(): boolean {
  try {
    const config = readFileSync(path.join(defaultCodexDir(), 'config.toml'), 'utf8')
    return /^\s*cli_auth_credentials_store\s*=\s*"(keyring|auto)"/m.test(config)
  } catch {
    return false
  }
}

export const codex: Provider = {
  name: 'codex',
  binary: 'codex',

  create(account) {
    mkdirSync(accountPath('codex', account), { recursive: true, mode: 0o700 })
  },

  prepare(account, args, options) {
    const dir = dirOf(account)
    const set = { TEAM_ACCOUNT: `codex/${account}` }
    if (samePath(dir, defaultCodexDir())) {
      return { report: emptyReport(), launch: { binary: 'codex', args, set, unset: ['CODEX_HOME'] } }
    }
    // Make the shared stores first, so a new account links them instead
    // of growing private copies nobody else sees.
    if (options.apply) mkdirSync(path.join(defaultCodexDir(), 'sessions'), { recursive: true, mode: 0o700 })
    const report = shadowTree(defaultCodexDir(), dir, CODEX_SHADOW, { apply: options.apply })
    return { report, launch: { binary: 'codex', args, set: { ...set, CODEX_HOME: dir }, unset: [] } }
  },

  info(account) {
    const dir = dirOf(account)
    const auth = readJson(path.join(dir, 'auth.json'))
    const email = jwtEmail(auth?.tokens?.id_token)
    return {
      provider: 'codex',
      name: account,
      dir: accountPath('codex', account),
      config: dir,
      isDefault: samePath(dir, defaultCodexDir()),
      signedIn: exists(path.join(dir, 'auth.json')),
      email: email ?? (typeof auth?.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY ? 'api key' : undefined),
      storage: 'file',
    }
  },

  accountOf(env) {
    const home = env.CODEX_HOME ?? defaultCodexDir()
    for (const account of listAccounts('codex')) {
      if (samePath(real(accountPath('codex', account)), home)) return account
    }
    return undefined
  },
}
