#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { adopt } from './adopt.ts'
import { agyVersion, compareVersions } from './agy.ts'
import { codexUsesKeyring } from './codex.ts'
import { foldClaude, type FoldStep } from './fold.ts'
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
import { type Running, running } from './status.ts'

const USAGE = `team: run coding agents under many accounts at once, with one shared history

  team load <provider> <account> [args]   start an agent as that account (args go to the agent)
  team make <provider> <account>          create an account (load it next to sign in)
  team list [provider]                    every account, its login and what runs on it
  team show <provider> <account>          one account: login, folders, sharing, agents
  team look                               every agent running now: account, pid, folder
  team find [provider] [words] [--here] [-n 20]
                                          recent sessions across providers, with resume commands
  team fold [--commit]                    merge each account's old history into the shared one
  team test                               check isolation, shared links and logins
  team take                               bring existing logins under team (runs on first use)

providers: claude, agy, codex
accounts:  ${tilde(teamRoot())}/<provider>/<account>

  team load claude c                      Claude Code on account c
  team load agy 2 --conversation <id>     resume an agy conversation on account 2
  team find parser --here                 sessions about the parser started in this folder`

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

function print(rows: string[][]): void {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map(row => (row[column] ?? '').length)))
  for (const row of rows) {
    out.write(row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd() + '\n')
  }
}

function bytes(count: number): string {
  if (count < 1024) return `${count} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = count / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`
}

function ensureTaken(): void {
  if (exists(teamRoot())) return
  const done = adopt()
  say(`team: set up ${tilde(teamRoot())}`)
  for (const line of done) say(`  ${line}`)
}

function needProvider(word: string | undefined, verb: string): ProviderName {
  if (isProvider(word)) return word
  throw new TeamError(`${verb} needs a provider (${PROVIDERS.join(', ')})${word ? `, not "${word}"` : ''}`)
}

function needAccount(provider: ProviderName, account: string | undefined, verb: string): string {
  if (!account || account.startsWith('-')) {
    showAccounts([provider])
    throw new TeamError(`name the account: team ${verb} ${provider} <account>`)
  }
  checkAccountName(account)
  if (verb !== 'make' && !hasAccount(provider, account)) {
    const known = listAccounts(provider)
    throw new TeamError(
      `there is no ${provider} account "${account}"${known.length ? ` (have: ${known.join(', ')})` : ''}. Create it with: team make ${provider} ${account}`,
    )
  }
  return account
}

function load(words: string[], planning: boolean): number {
  const provider = needProvider(words[0], 'load')
  const account = needAccount(provider, words[1], 'load')
  const binary = findBinary(PROVIDER[provider].binary)
  if (!binary) throw new TeamError(`${PROVIDER[provider].binary} is not on PATH: ${INSTALL[provider]}`)
  const { launch, report } = PROVIDER[provider].prepare(account, words.slice(2), { apply: true })
  for (const conflict of report.conflicts) say(`team: warning: ${tilde(conflict)}`)
  if (planning) {
    // the one thing a plan run writes to stdout
    process.stdout.write(shellPlan(launch, binary))
    return 0
  }
  const env = { ...process.env, ...launch.set }
  for (const key of launch.unset) delete env[key]
  return spawnSync(binary, launch.args, { stdio: 'inherit', env }).status ?? 1
}

function make(words: string[]): number {
  const provider = needProvider(words[0], 'make')
  const account = needAccount(provider, words[1], 'make')
  if (hasAccount(provider, account)) throw new TeamError(`${provider} account "${account}" already exists`)
  PROVIDER[provider].create(account)
  PROVIDER[provider].prepare(account, [], { apply: true })
  say(`team: created ${tilde(accountPath(provider, account))}`)
  say(`team: sign in with: team load ${provider} ${account}`)
  return 0
}

function safeRunning(): Running[] {
  try {
    return running()
  } catch {
    return []
  }
}

function infoOf(provider: ProviderName, account: string): AccountInfo | Error {
  try {
    return PROVIDER[provider].info(account)
  } catch (error) {
    return error as Error
  }
}

function loginText(info: AccountInfo): string {
  return info.signedIn ? (info.email ?? 'signed in') : 'not signed in'
}

function showAccounts(providers: readonly ProviderName[]): void {
  const live = safeRunning()
  const rows: string[][] = [['provider', 'account', 'login', 'storage', 'running', 'folder']]
  for (const provider of providers) {
    for (const account of listAccounts(provider)) {
      const info = infoOf(provider, account)
      if (info instanceof Error) {
        rows.push([provider, account, `broken: ${info.message}`, '', '', ''])
        continue
      }
      const count = live.filter(agent => agent.provider === provider && agent.account === account).length
      rows.push([
        provider,
        account + (info.isDefault && account !== 'default' ? ' (default)' : ''),
        loginText(info),
        info.storage,
        count ? String(count) : '',
        tilde(info.config),
      ])
    }
  }
  if (rows.length === 1) {
    say('team: no accounts yet. Create one with: team make <provider> <account>')
    return
  }
  print(rows)
}

function show(words: string[]): number {
  const provider = needProvider(words[0], 'show')
  const account = needAccount(provider, words[1], 'show')
  const info = PROVIDER[provider].info(account)
  const { report } = PROVIDER[provider].prepare(account, [], { apply: false })
  const live = safeRunning().filter(agent => agent.provider === provider && agent.account === account)
  const rows: string[][] = [
    [`${provider} ${account}`, info.isDefault ? 'default login of this machine' : ''],
    ['login', `${loginText(info)} (${info.storage})`],
    ['folder', tilde(info.config)],
  ]
  if (info.dir !== info.config) rows.push(['team entry', tilde(info.dir)])
  for (const file of report.local) rows.push(['kept local', `${tilde(file)} (team fold --commit merges it)`])
  for (const file of report.missing) rows.push(['link next start', tilde(file)])
  for (const file of report.folded) rows.push(['merge next start', tilde(file)])
  for (const conflict of report.conflicts) rows.push(['not shared', tilde(conflict)])
  for (const agent of live) rows.push(['running', `pid ${agent.pid}, ${agent.elapsed}, ${agent.cwd ? tilde(agent.cwd) : ''}`])
  rows.push(['start', `team load ${provider} ${account}`])
  print(rows)
  return 0
}

function look(): number {
  const live = running()
  if (live.length === 0) {
    say('team: no agents running')
    return 0
  }
  const rows = [['provider', 'account', 'pid', 'running for', 'folder']]
  const sorted = live.sort((a, b) => a.provider.localeCompare(b.provider) || (a.account ?? '').localeCompare(b.account ?? ''))
  for (const agent of sorted) {
    rows.push([agent.provider, agent.account ?? '?', String(agent.pid), agent.elapsed, agent.cwd ? tilde(agent.cwd) : ''])
  }
  print(rows)
  return 0
}

function when(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function resumeCommand(session: Session, account: string): string {
  if (session.provider === 'claude') return `team load claude ${account} --resume ${session.id}`
  if (session.provider === 'agy') return `team load agy ${account} --conversation ${session.id}`
  return `team load codex ${account} resume ${session.id}`
}

function find(args: string[]): number {
  let limit = 20
  let here = false
  const providers: ProviderName[] = []
  const words: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-n' || arg === '--limit') limit = Math.max(1, Number(args[++i]) || 20)
    else if (arg === '--here') here = true
    else if (isProvider(arg)) providers.push(arg)
    else words.push(arg)
  }
  const query = { limit, cwd: here ? process.cwd() : undefined, words }
  const found = sessions(query, providers.length ? providers : [...PROVIDERS])
  if (found.length === 0) {
    say('team: no sessions found')
    return 0
  }
  const rows = [['updated', 'provider', 'id', 'folder', 'title']]
  for (const session of found) {
    rows.push([when(session.time), session.provider, session.id, session.cwd ? tilde(session.cwd) : '', session.title])
  }
  print(rows)
  say('\nresume on any account:')
  for (const provider of PROVIDERS) {
    const sample = found.find(session => session.provider === provider)
    if (sample) say(`  ${resumeCommand({ ...sample, id: '<id>' }, '<account>')}`)
  }
  return 0
}

function fold(args: string[]): number {
  const commit = args.includes('--commit')
  for (const arg of args) if (arg !== '--commit') throw new TeamError(`fold does not take "${arg}"`)
  const steps = foldClaude(commit)
  const live = safeRunning().filter(agent => agent.provider === 'claude')
  const rows: string[][] = [['account', 'from', 'new', 'already there', 'merged logs', 'differ', 'then']]
  let total = 0
  const differ: FoldStep[] = []
  for (const step of steps) {
    const isHistory = /\/history\.jsonl/.test(step.source)
    total += step.added
    if (step.conflicts.length) differ.push(step)
    rows.push([
      step.account,
      tilde(step.source),
      isHistory ? `${step.added} lines` : `${step.added} files${step.bytes ? ` (${bytes(step.bytes)})` : ''}`,
      isHistory ? '' : String(step.same),
      isHistory ? '' : String(step.merged),
      String(step.conflicts.length || ''),
      step.relink ? 'link to shared' : '',
    ])
  }
  if (steps.length === 0) say('team: every Claude account already uses the shared history')
  else print(rows)
  say('agy and codex: every team account already shares the real ~/.gemini and ~/.codex, nothing to fold')
  for (const step of differ) {
    say(`\n${step.conflicts.length} file${step.conflicts.length > 1 ? 's' : ''} in ${tilde(step.source)} differ from the shared copy and stay where they are, for example:`)
    for (const file of step.conflicts.slice(0, 3)) say(`  ${tilde(file)}`)
  }
  if (!commit) {
    if (steps.length) {
      say('\nNothing changed. Files copy as APFS clones (no extra space), logs merge line by line,')
      say('and each live store is renamed aside with a .pre-team suffix before it is linked.')
      say('Do it with: team fold --commit')
    }
    return 0
  }
  const accounts = new Set(steps.filter(step => step.relink).map(step => step.account))
  const busy = live.filter(agent => agent.account && accounts.has(agent.account))
  say(`\nteam: folded ${total} files and lines into ${tilde(teamRoot())}/claude/shared`)
  if (busy.length) {
    say(`team: ${busy.length} running session${busy.length > 1 ? 's' : ''} on these accounts may have written during the move.`)
    say('team: those writes are in the .pre-team copies, and running team fold --commit again later merges them.')
  }
  return 0
}

function test(): number {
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
        const { report } = PROVIDER[provider].prepare(account, [], { apply: false })
        const info = PROVIDER[provider].info(account)
        for (const conflict of report.conflicts) warn(`${label}: ${tilde(conflict)}`)
        if (report.missing.length) ok(`${label}: ${report.missing.length} shared links will be made on next start`)
        for (const file of report.folded) ok(`${label}: ${tilde(file)} merges back into the shared store on next start`)
        if (report.local.length) {
          warn(`${label}: ${report.local.map(file => file.split('/').pop()).join(', ')} still local (team fold --commit)`)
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
  // `plan load ...` is how call/team asks for the shell lines of a launch
  const planning = argv[0] === 'plan'
  const [verb, ...words] = planning ? argv.slice(1) : argv
  out = planning ? process.stderr : process.stdout

  if (!verb || verb === 'help' || verb === '--help' || verb === '-h') {
    out.write(USAGE + '\n')
    return 0
  }
  if (planning && verb !== 'load') throw new TeamError(`plan takes load, not "${verb}"`)
  ensureTaken()

  switch (verb) {
    case 'load':
      return load(words, planning)
    case 'make':
      return make(words)
    case 'list':
      showAccounts(words[0] ? [needProvider(words[0], 'list')] : PROVIDERS)
      return 0
    case 'show':
      return show(words)
    case 'look':
      return look()
    case 'find':
      return find(words)
    case 'fold':
      return fold(words)
    case 'test':
      return test()
    case 'take': {
      const done = adopt()
      if (done.length === 0) say('team: nothing new to take')
      for (const line of done) say(line)
      return 0
    }
    default:
      if (isProvider(verb)) throw new TeamError(`start an agent with: team load ${[verb, ...words].join(' ')}`)
      say(`team: unknown verb "${verb}"\n`)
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
