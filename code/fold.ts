import { constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { CLAUDE_FOLDED, claudeSharedDir, ensureStore } from './claude.ts'
import { accountPath, exists, isLink, real } from './home.ts'
import { asideName, mergeJsonl } from './merge.ts'
import { listAccounts } from './provider.ts'

// `team fold` brings the history each Claude account kept to itself into
// the shared store, so any account can resume any session and see every
// prompt, checkpoint, todo, plan and paste:
//
//   projects/, file-history/, todos/, plans/, paste-cache/
//     files missing from the shared store are copied in (an APFS clone,
//     so no extra space), a .jsonl log both sides have is merged line by
//     line, and any other file that differs is reported, never replaced
//   history.jsonl
//     merged line by line, ordered by time
//   older copies (projects.pre-shared, file-history.pre-team-..., and so on)
//     merged the same way, except their memory/ folders, and left where
//     they are
//
// A live store (projects/, history.jsonl, ...) that was a real directory
// or file is then renamed aside with a .pre-team suffix and replaced by a
// link to the shared one. Nothing is deleted, and running it again only
// picks up what is new.

export type FoldStep = {
  account: string
  source: string
  target: string
  added: number
  bytes: number
  same: number
  merged: number
  conflicts: string[]
  // the live store that gets renamed aside and linked
  relink: boolean
}

type Counts = Pick<FoldStep, 'added' | 'bytes' | 'same' | 'merged' | 'conflicts'>

const DIRECTORY = /^(projects|file-history|todos|plans|paste-cache)(\..+)?$/
const HISTORY = /^history\.jsonl(\..+)?$/

function kind(file: string): 'none' | 'link' | 'dir' | 'file' {
  try {
    const stat = lstatSync(file)
    if (stat.isSymbolicLink()) return 'link'
    return stat.isDirectory() ? 'dir' : 'file'
  } catch {
    return 'none'
  }
}

function size(file: string): number {
  try {
    return lstatSync(file).size
  } catch {
    return -1
  }
}

function copyTree(source: string, target: string, apply: boolean, counts: Counts, skip: Set<string>): void {
  let names: string[] = []
  try {
    names = readdirSync(source)
  } catch {
    return
  }
  for (const name of names) {
    if (name === '.DS_Store') continue
    const from = path.join(source, name)
    const to = path.join(target, name)
    const found = kind(from)
    if (found === 'dir') {
      if (!skip.has(name)) copyTree(from, to, apply, counts, skip)
      continue
    }
    if (found !== 'file') continue
    const there = kind(to)
    if (there === 'none') {
      counts.added++
      counts.bytes += size(from)
      if (apply) {
        mkdirSync(target, { recursive: true, mode: 0o700 })
        copyFileSync(from, to, constants.COPYFILE_FICLONE)
      }
    } else if (there === 'file' && size(from) === size(to)) {
      counts.same++
    } else if (there === 'file' && name.endsWith('.jsonl')) {
      counts.merged++
      if (apply) mergeJsonl(to, from)
    } else {
      counts.conflicts.push(from)
    }
  }
}

function newLines(target: string, source: string): number {
  const read = (file: string) => {
    try {
      return readFileSync(file, 'utf8').split('\n').filter(line => line.trim() !== '')
    } catch {
      return []
    }
  }
  const seen = new Set(read(target))
  return new Set(read(source).filter(line => !seen.has(line))).size
}

export function foldClaude(apply: boolean): FoldStep[] {
  const steps: FoldStep[] = []
  if (apply && !exists(claudeSharedDir())) mkdirSync(claudeSharedDir(), { recursive: true, mode: 0o700 })
  const shared = real(claudeSharedDir()) ?? claudeSharedDir()
  for (const account of listAccounts('claude')) {
    const dir = real(accountPath('claude', account))
    if (!dir) continue
    let names: string[] = []
    try {
      names = readdirSync(dir).sort()
    } catch {
      continue
    }
    for (const name of names) {
      const source = path.join(dir, name)
      const directory = name.match(DIRECTORY)
      const history = name.match(HISTORY)
      if (!directory && !history) continue
      const store = directory ? directory[1]! : 'history.jsonl'
      const live = !(directory ?? history)![2]
      const target = path.join(shared, store)
      const found = kind(source)
      if (found === 'link') continue
      if (directory && found !== 'dir') continue
      if (history && found !== 'file') continue
      // a backup made by an earlier fold is merged, never renamed again
      const counts: Counts = { added: 0, bytes: 0, same: 0, merged: 0, conflicts: [] }
      if (apply) ensureStore(target, store)
      // An old copy's memory/ folders hold notes that may have been
      // corrected or removed since: bring sessions back, never stale memory.
      if (directory) copyTree(source, target, apply, counts, live ? new Set() : new Set(['memory']))
      else if (apply) counts.added = mergeJsonl(target, source)
      else counts.added = newLines(target, source)
      const relink = live && (store === 'projects' || CLAUDE_FOLDED.includes(store))
      if (apply && relink && !isLink(source)) {
        renameSync(source, asideName(source, 'pre-team'))
        symlinkSync(target, source)
      }
      steps.push({ account, source, target, ...counts, relink })
    }
  }
  return steps
}
