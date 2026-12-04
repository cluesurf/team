import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

// Merges the lines of one .jsonl log into another without losing any:
// every line of both is kept once, ordered by each line's `timestamp`
// when every line has one, and otherwise in their original order. The
// target is replaced in one rename, so a reader never sees half a file.
// Returns how many lines were new to the target.
export function mergeJsonl(target: string, source: string): number {
  const ours = lines(target)
  const seen = new Set(ours)
  const added: string[] = []
  for (const line of lines(source)) {
    if (seen.has(line)) continue
    seen.add(line)
    added.push(line)
  }
  if (added.length === 0) return 0
  let merged = [...ours, ...added]
  const stamps = merged.map(stamp)
  if (stamps.every(value => value !== undefined)) {
    merged = merged
      .map((line, index) => ({ line, index, at: stamps[index]! }))
      .sort((a, b) => a.at - b.at || a.index - b.index)
      .map(entry => entry.line)
  }
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.team-${process.pid}`)
  writeFileSync(temporary, merged.join('\n') + '\n', { mode: 0o600 })
  renameSync(temporary, target)
  return added.length
}

function lines(file: string): string[] {
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(line => line.trim() !== '')
  } catch {
    return []
  }
}

function stamp(line: string): number | undefined {
  try {
    const value = JSON.parse(line)?.timestamp
    if (typeof value === 'number') return value
    if (typeof value === 'string') {
      const time = Date.parse(value)
      return Number.isNaN(time) ? undefined : time
    }
  } catch {}
  return undefined
}

// A name beside a file for the copy team set aside, never overwriting
// an earlier one.
export function asideName(file: string, label: string): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stampText = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  let name = `${file}.${label}-${stampText}`
  for (let count = 2; existsSync(name); count++) name = `${file}.${label}-${stampText}-${count}`
  return name
}
