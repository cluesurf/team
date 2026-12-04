import { lstatSync, mkdirSync, readdirSync, readlinkSync, renameSync, statSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { TeamError } from './home.ts'
import { asideName, mergeJsonl } from './merge.ts'

// A shadow tree mirrors a real directory with symlinks, except for the
// names its spec marks: PRIVATE names are never linked (each account
// keeps its own), and a nested spec makes a real directory that is
// mirrored the same way one level down.
export const PRIVATE = 'private'
export type Shadow = { [name: string]: typeof PRIVATE | Shadow }

export type LinkReport = {
  made: string[]
  missing: string[]
  folded: string[]
  // stores an account still keeps to itself until `team fold` merges them
  local: string[]
  conflicts: string[]
}

export function emptyReport(): LinkReport {
  return { made: [], missing: [], folded: [], local: [], conflicts: [] }
}

const SKIP = new Set(['.DS_Store'])

function listNames(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function kind(file: string): 'none' | 'link' | 'dir' | 'file' {
  try {
    const stat = lstatSync(file)
    if (stat.isSymbolicLink()) return 'link'
    if (stat.isDirectory()) return 'dir'
    return 'file'
  } catch {
    return 'none'
  }
}

export function shadowTree(
  realDir: string,
  shadowDir: string,
  spec: Shadow,
  options: { apply: boolean; report?: LinkReport },
): LinkReport {
  const report = options.report ?? emptyReport()
  if (kind(shadowDir) === 'none') {
    if (options.apply) mkdirSync(shadowDir, { recursive: true, mode: 0o700 })
    else report.missing.push(shadowDir)
  }
  const names = new Set(listNames(realDir))
  for (const name of Object.keys(spec)) if (!name.includes('*')) names.add(name)
  for (const name of [...names].sort()) {
    if (SKIP.has(name)) continue
    const rule = ruleFor(spec, name)
    const from = path.join(realDir, name)
    const to = path.join(shadowDir, name)
    if (rule === PRIVATE) {
      // A private name that links back into the shared tree would share
      // one account's credentials with another: refuse to run like that.
      // Links the agent makes inside its own tree (agy points cli.log at
      // its log folder) are its business.
      if (kind(to) === 'link') {
        const target = path.resolve(shadowDir, readlinkSync(to))
        if (target === from || target.startsWith(realDir + path.sep) || !target.startsWith(shadowDir + path.sep)) {
          throw new TeamError(
            `${to} must belong to this account alone, but it links to ${target}. Move it aside and run again.`,
          )
        }
      }
      continue
    }
    if (rule) {
      const found = kind(to)
      if (found === 'link') {
        throw new TeamError(
          `${to} must be a real directory (it holds private files below it), but it is a symlink. Move it aside and run again.`,
        )
      }
      if (found === 'file') {
        throw new TeamError(`${to} must be a directory, but it is a file. Move it aside and run again.`)
      }
      shadowTree(from, to, rule, { ...options, report })
      continue
    }
    ensureLink(from, to, options.apply, report, true)
  }
  return report
}

// A spec key may hold `*` wildcards, so `*oauth-token*` keeps every
// token file and its lock and temp siblings private.
export function ruleFor(spec: Shadow, name: string): Shadow[string] | undefined {
  if (Object.hasOwn(spec, name)) return spec[name]
  for (const key of Object.keys(spec)) {
    if (!key.includes('*')) continue
    const pattern = new RegExp('^' + key.split('*').map(escape).join('.*') + '$')
    if (pattern.test(name)) return spec[key]
  }
  return undefined
}

function escape(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
}

export function ensureLink(from: string, to: string, apply: boolean, report: LinkReport, foldBack = false): void {
  const found = kind(to)
  if (found === 'none') {
    if (apply) {
      symlinkSync(from, to)
      report.made.push(to)
    } else {
      report.missing.push(to)
    }
    return
  }
  if (found === 'link') {
    const target = readlinkSync(to)
    const resolved = path.resolve(path.dirname(to), target)
    if (resolved !== from) report.conflicts.push(`${to} links to ${target}, not ${from}`)
    return
  }
  // Agents save many files by writing a temporary file and renaming it
  // over the old one, which replaces the symlink with a private copy.
  //
  // A .jsonl log is merged back line by line, so no line from either side
  // is lost, and the private copy is set aside beside it.
  //
  // Any other file goes back only inside trees team built itself
  // (foldBack), where every shared name started as a link: a copy newer
  // than the shared file is the latest save. An older copy, or a file a
  // person made, is left alone and reported.
  const shared = kind(from)
  const isLog = to.endsWith('.jsonl')
  if (found === 'file' && (shared === 'file' || (isLog && shared === 'none'))) {
    if (isLog || (foldBack && newer(to, from))) {
      if (!apply) {
        report.folded.push(to)
        return
      }
      try {
        if (isLog) {
          mergeJsonl(from, to)
          renameSync(to, asideName(to, 'folded'))
        } else {
          renameSync(to, from)
        }
        symlinkSync(from, to)
        report.folded.push(to)
        return
      } catch {}
    }
  }
  report.conflicts.push(`${to} is a real ${found === 'dir' ? 'directory' : 'file'}, so it is not shared`)
}

function newer(a: string, b: string): boolean {
  try {
    return statSync(a).mtimeMs > statSync(b).mtimeMs
  } catch {
    return false
  }
}
