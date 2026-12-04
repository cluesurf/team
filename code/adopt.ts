import { lstatSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { claudeSharedDir } from './claude.ts'
import { accountPath, exists, PROVIDERS, providerRoot, real, realHome, teamRoot, tilde } from './home.ts'

// Brings the logins that already exist under team, without moving or
// changing any of them: each becomes a symlink in the team tree, and
// launching it uses the original path, so every login is still found.
//
//   ~/.claude          -> claude/default
//   ~/.claude-<name>   -> claude/<name>
//   ~/.claude-shared   -> claude/shared
//   ~/.gemini          -> agy/1   (its home is the real home)
//   ~/.codex           -> codex/1
export function adopt(): string[] {
  const done: string[] = []
  const home = realHome()
  mkdirSync(teamRoot(), { recursive: true, mode: 0o700 })
  for (const provider of PROVIDERS) mkdirSync(providerRoot(provider), { recursive: true, mode: 0o700 })

  const link = (from: string, to: string) => {
    if (exists(to)) return
    symlinkSync(from, to)
    done.push(`${tilde(to)} -> ${tilde(from)}`)
  }
  const isDir = (file: string) => {
    try {
      return lstatSync(file).isDirectory()
    } catch {
      return false
    }
  }

  if (isDir(path.join(home, '.claude-shared'))) link(path.join(home, '.claude-shared'), claudeSharedDir())
  if (isDir(path.join(home, '.claude'))) link(path.join(home, '.claude'), accountPath('claude', 'default'))
  for (const name of readdirSync(home)) {
    const match = name.match(/^\.claude-([a-z0-9][a-z0-9-]{0,31})$/i)
    if (!match || match[1] === 'shared' || match[1] === 'seed') continue
    if (!isDir(path.join(home, name))) continue
    link(path.join(home, name), accountPath('claude', match[1]!))
  }

  if (isDir(path.join(home, '.gemini')) && !exists(accountPath('agy', '1'))) {
    mkdirSync(accountPath('agy', '1'), { mode: 0o700 })
    link(home, path.join(accountPath('agy', '1'), 'home'))
  }

  const codexDir = path.join(home, '.codex')
  if (isDir(codexDir)) {
    link(codexDir, accountPath('codex', '1'))
    // One set of global instructions for every agent: Codex reads
    // AGENTS.md from its home, Claude reads the shared CLAUDE.md.
    const instructions = real(path.join(claudeSharedDir(), 'CLAUDE.md'))
    if (instructions) link(instructions, path.join(codexDir, 'AGENTS.md'))
  }
  return done
}
