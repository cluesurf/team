import { execFileSync } from 'node:child_process'
import path from 'node:path'
import type { ProviderName } from './home.ts'
import { PROVIDER } from './registry.ts'

export type Running = {
  provider: ProviderName
  account?: string
  pid: number
  elapsed: string
  cwd?: string
}

const BINARIES: Record<string, ProviderName> = {
  claude: 'claude',
  antigravity: 'agy',
  agy: 'agy',
  codex: 'codex',
}

const ENV_KEYS = ['TEAM_ACCOUNT', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HOME']

function run(command: string, args: string[]): string {
  try {
    return execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch (error: any) {
    // lsof and ps exit 1 when one of the pids is gone; keep what they printed
    return typeof error?.stdout === 'string' ? error.stdout : ''
  }
}

export function parseEnv(command: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const match of command.matchAll(/(?:^|\s)([A-Z_][A-Z0-9_]*)=(\S*)/g)) {
    if (ENV_KEYS.includes(match[1]!)) env[match[1]!] = match[2]!
  }
  return env
}

// Every agent running as this user, read from the process table: no pid
// files to go stale. Helper processes an agent starts are left out.
export function running(): Running[] {
  const uid = String(process.getuid?.() ?? '')
  const rows = run('ps', ['-ww', '-o', 'pid=,ppid=,etime=,comm=', '-u', uid])
    .split('\n')
    .map(line => line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/))
    .filter(match => match !== null)
    .map(match => ({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      elapsed: match[3]!,
      provider: BINARIES[path.basename(match[4]!.trim())],
    }))
  const byPid = new Map(rows.map(row => [row.pid, row]))
  const agents = rows.filter(row => row.provider && byPid.get(row.ppid)?.provider !== row.provider)
  if (agents.length === 0) return []
  const pids = agents.map(agent => agent.pid).join(',')

  const envs = new Map<number, Record<string, string>>()
  for (const line of run('ps', ['-Eww', '-o', 'pid=,command=', '-p', pids]).split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/)
    if (match) envs.set(Number(match[1]), parseEnv(match[2]!))
  }

  const cwds = new Map<number, string>()
  let pid = 0
  for (const line of run('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', pids]).split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n')) cwds.set(pid, line.slice(1))
  }

  return agents.map(agent => {
    const env = envs.get(agent.pid) ?? {}
    const provider = agent.provider!
    const tagged = env.TEAM_ACCOUNT?.split('/')
    const account = tagged?.[0] === provider ? tagged[1] : PROVIDER[provider].accountOf(env)
    return { provider, account, pid: agent.pid, elapsed: agent.elapsed, cwd: cwds.get(agent.pid) }
  })
}
