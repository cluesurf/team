#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { closeSync, openSync, readSync } from 'node:fs'
import { adopt } from './adopt.ts'
import { agyVersion, compareVersions } from './agy.ts'
import { codexUsesKeyring } from './codex.ts'
import {
  accountPath,
  checkAccountName,
  exists,
  findBinary,
  isProvider,
  PROVIDERS,
  type ProviderName,
  realHome,
  TeamError,
  teamRoot,
  tilde,
} from './home.ts'
import type { LinkReport } from './link.ts'
import { type AccountInfo, hasAccount, type Launch, listAccounts } from './provider.ts'
import { PROVIDER } from './registry.ts'
import { type Session, sessions } from './sessions.ts'
import { running } from './status.ts'

const USAGE = `team: run coding agents under many accounts at once, with one shared history

  team <provider> <account> [args]   start an agent as that account (args go to the agent)
  team <provider>                    list that provider's accounts
  team accounts                      every account, its login and what is running on it
  team status                        every agent running now: account, pid, directory
  team sessions [provider] [-n 20] [--here]
                                     recent sessions across providers, with resume commands
  team doctor                        check isolation, shared links and logins
  team adopt                         bring existing logins under team (also runs on first use)

providers: claude, agy, codex
accounts:  ${tilde(teamRoot())}/<provider>/<account>

  team claude c                      Claude Code on account c
  team agy 2 --conversation <id>     resume an agy conversation on account 2
  team codex 1 resume <id>           resume a Codex session on account 1`

const INSTALL: Record<ProviderName, string> = {
  claude: 'install Claude Code first',
  agy: 'install it with: brew install --cask antigravity-cli',
  codex: 'install it with: npm install -g @openai/codex',
}

export function quote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

// call/team evaluates only output that starts with this line, so nothing
// but a launch plan can ever run as shell code.
export const PLAN_MARK = '# team plan'

// While planning, stdout belongs to the plan alone: every table and
// message goes to stderr.
let out: NodeJS.WriteStream = process.stdout

// The shell lines that call/team evaluates. It ends in exec, so the agent
// takes over the shell's process: no wrapper stays alive per session.
export function shellPlan(launch: Launch, binary: string): string {
  const lines: string[] = [PLAN_MARK]
  for (const key of launch.unset) lines.push(`unset ${key}`)
  for (const [key, value] of Object.entries(launch.set)) lines.push(`export ${key}=${quote(value)}`)
  lines.push(`exec ${[binary, ...launch.args].map(quote).join(' ')}`)
  return lines.join('\n') + '\n'
}

function say(text: string): void {
  process.stderr.write(text + '\n')
}

function ask(question: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync('/dev/tty', 'r')
  } catch {
    return false
  }
  try {
    process.stderr.write(question)
    const buffer = Buffer.alloc(256)
    const size = readSync(fd, buffer, 0, buffer.length, null)
    return /^\s*y/i.test(buffer.toString('utf8', 0, size))
  } finally {
    closeSync(fd)
  }
}

function ensureAdopted(): void {
  if (exists(teamRoot())) return
  const done = adopt()
  say(`team: set up ${tilde(teamRoot())}`)
  for (const line of done) say(`  ${line}`)
}

function warnReport(report: LinkReport): void {
  for (const conflict of report.conflicts) say(`team: warning: ${tilde(conflict)}`)
}

type Prepared = { launch: Launch; binary: string }

function prepareLaunch(provider: ProviderName, account: string, args: string[]): Prepared {
  checkAccountName(account)
  const binary = findBinary(PROVIDER[provider].binary)
  if (!binary) throw new TeamError(`${PROVIDER[provider].binary} is not on PATH: ${INSTALL[provider]}`)
  if (!hasAccount(provider, account)) {
    const known = listAccounts(provider)
    const where = tilde(accountPath(provider, account))
    say(`team: there is no ${provider} account "${account}" yet${known.length ? ` (have: ${known.join(', ')})` : ''}.`)
    if (!ask(`team: create it at ${where} and sign in? [y/N] `)) throw new TeamError('nothing started')
    PROVIDER[provider].create(account)
    say(`team: created ${where}. ${provider} will ask you to sign in.`)
  }
  const prepared = PROVIDER[provider].prepare(account, args, { apply: true })
  warnReport(prepared.report)
  return { launch: prepared.launch, binary }
}

function showAccounts(providers: readonly ProviderName[]): void {
  const live = safeRunning()
  const rows: string[][] = [['provider', 'account', 'login', 'storage', 'running', 'directory']]
  for (const provider of providers) {
    for (const account of listAccounts(provider)) {
      let info: AccountInfo
      try {
        info = PROVIDER[provider].info(account)
      } catch (error) {
        rows.push([provider, account, `broken: ${(error as Error).message}`, '', '', ''])
        continue
      }
      const count = live.filter(agent => agent.provider === provider && agent.account === account).length
      rows.push([
        provider,
        account + (info.isDefault && account !== 'default' ? ' (default)' : ''),
        info.signedIn ? (info.email ?? 'signed in') : 'not signed in',
        info.storage,
        count ? String(count) : '',
        tilde(info.config),
      ])
    }
  }
  if (rows.length === 1) {
    say(`team: no accounts yet. Start one with: team <provider> <account>`)
    return
  }
  print(rows)
}

function safeRunning() {
  try {
    return running()
  } catch {
    return []
  }
}

function print(rows: string[][]): void {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map(row => (row[column] ?? '').length)))
  for (const row of rows) {
    out.write(row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd() + '\n')
  }
}

function showStatus(): void {
  const live = running()
  if (live.length === 0) {
    say('team: no agents running')
    return
  }
  const rows = [['provider', 'account', 'pid', 'running for', 'directory']]
  for (const agent of live.sort((a, b) => a.provider.localeCompare(b.provider) || (a.account ?? '').localeCompare(b.account ?? ''))) {
    rows.push([agent.provider, agent.account ?? '?', String(agent.pid), agent.elapsed, agent.cwd ? tilde(agent.cwd) : ''])
  }
  print(rows)
}

function when(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function resumeCommand(session: Session, account: string): string {
  if (session.provider === 'claude') return `team claude ${account} --resume ${session.id}`
  if (session.provider === 'agy') return `team agy ${account} --conversation ${session.id}`
  return `team codex ${account} resume ${session.id}`
}

function showSessions(args: string[]): void {
  let limit = 20
  let here = false
  const providers: ProviderName[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-n' || arg === '--limit') limit = Math.max(1, Number(args[++i]) || 20)
    else if (arg === '--here') here = true
    else if (isProvider(arg)) providers.push(arg)
    else throw new TeamError(`sessions does not take "${arg}"`)
  }
  const found = sessions({ limit, cwd: here ? process.cwd() : undefined }, providers.length ? providers : [...PROVIDERS])
  if (found.length === 0) {
    say('team: no sessions found')
    return
  }
  const rows = [['updated', 'provider', 'id', 'directory', 'title']]
  for (const session of found) {
    rows.push([when(session.time), session.provider, session.id, session.cwd ? tilde(session.cwd) : '', session.title])
  }
  print(rows)
  say('\nresume on any account:')
  for (const provider of PROVIDERS) {
    const sample = found.find(session => session.provider === provider)
    if (sample) say(`  ${resumeCommand({ ...sample, id: '<id>' }, '<account>')}`)
  }
}

function doctor(): number {
  let failures = 0
  const ok = (text: string) => say(`ok    ${text}`)
  const warn = (text: string) => say(`warn  ${text}`)
  const fail = (text: string) => {
    failures++
    say(`fail  ${text}`)
  }

  ok(`team accounts at ${tilde(teamRoot())}, real home ${realHome()}`)
  for (const provider of PROVIDERS) {
    const binary = findBinary(PROVIDER[provider].binary)
    const accounts = listAccounts(provider)
    if (!binary) {
      if (accounts.length) warn(`${provider}: not on PATH (${INSTALL[provider]})`)
      continue
    }
    if (provider === 'agy') {
      const version = agyVersion()
      if (!version) warn('agy: could not read its version, so team sets both token switches')
      else if (compareVersions(version, '1.5.16') < 0) {
        warn(
          `agy ${version}: accounts keep their tokens apart through the SSH switch. ` +
            'brew upgrade --cask antigravity-cli gives the dedicated AGY_CLI_FORCE_FILE_TOKEN_STORAGE switch',
        )
      } else ok(`agy ${version}: accounts keep file tokens through AGY_CLI_FORCE_FILE_TOKEN_STORAGE`)
    }
    if (provider === 'codex' && codexUsesKeyring()) {
      fail('codex: config.toml keeps logins in the keyring, which every account shares. Set cli_auth_credentials_store = "file"')
    }
    const emails = new Map<string, string[]>()
    for (const account of accounts) {
      const label = `${provider} ${account}`
      try {
        const prepared = PROVIDER[provider].prepare(account, [], { apply: false })
        const info = PROVIDER[provider].info(account)
        for (const conflict of prepared.report.conflicts) warn(`${label}: ${tilde(conflict)}`)
        if (prepared.report.missing.length) {
          ok(`${label}: ${prepared.report.missing.length} shared links will be made on next start`)
        }
        for (const file of prepared.report.folded) {
          ok(`${label}: ${tilde(file)} was saved as a private copy; next start moves it back to the shared place`)
        }
        if (info.signedIn) ok(`${label}: signed in${info.email ? ` as ${info.email}` : ''} (${info.storage})`)
        else warn(`${label}: not signed in yet`)
        if (info.email) emails.set(info.email, [...(emails.get(info.email) ?? []), account])
      } catch (error) {
        fail(`${label}: ${(error as Error).message}`)
      }
    }
    for (const [email, names] of emails) {
      if (names.length > 1) warn(`${provider}: accounts ${names.join(', ')} are all signed in as ${email}`)
    }
  }
  say(failures ? `\n${failures} problem${failures > 1 ? 's' : ''} to fix` : '\nall good')
  return failures ? 1 : 0
}

export function main(argv: string[]): number {
  const [command, ...rest] = argv
  // `plan` is how call/team asks for the shell lines of a launch.
  const planning = command === 'plan'
  const words = planning ? rest : argv
  const [first, second, ...args] = words
  out = planning ? process.stderr : process.stdout

  if (!first || first === 'help' || first === '--help' || first === '-h') {
    out.write(USAGE + '\n')
    return 0
  }
  ensureAdopted()

  if (planning && !isProvider(first)) throw new TeamError(`plan takes a provider, not "${first}"`)

  if (isProvider(first)) {
    if (!second || second.startsWith('-')) {
      showAccounts([first])
      if (second) say(`team: name the account before the ${first} arguments: team ${first} <account> ${[second, ...args].join(' ')}`)
      return second ? 2 : 0
    }
    const { launch, binary } = prepareLaunch(first, second, args)
    if (planning) {
      process.stdout.write(shellPlan(launch, binary))
      return 0
    }
    const env = { ...process.env, ...launch.set }
    for (const key of launch.unset) delete env[key]
    const result = spawnSync(binary, launch.args, { stdio: 'inherit', env })
    return result.status ?? 1
  }

  switch (first) {
    case 'accounts':
      showAccounts(PROVIDERS)
      return 0
    case 'status':
      showStatus()
      return 0
    case 'sessions':
      showSessions([second, ...args].filter((arg): arg is string => arg !== undefined))
      return 0
    case 'doctor':
      return doctor()
    case 'adopt': {
      const done = adopt()
      if (done.length === 0) say('team: nothing new to adopt')
      for (const line of done) say(line)
      return 0
    }
    default:
      say(`team: unknown command "${first}"\n`)
      out.write(USAGE + '\n')
      return 2
  }
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    if (error instanceof TeamError) {
      say(`team: ${error.message}`)
      process.exitCode = 1
    } else {
      throw error
    }
  }
}
