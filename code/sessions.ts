import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { claudeSharedDir, defaultClaudeDir } from './claude.ts'
import { defaultCodexDir } from './codex.ts'
import { exists, type ProviderName, real, realHome } from './home.ts'

export type Session = {
  provider: ProviderName
  id: string
  time: Date
  cwd?: string
  title: string
}

export type SessionQuery = {
  limit: number
  cwd?: string
  // every word must appear in the title or folder, ignoring case
  words?: string[]
}

const HEAD_BYTES = 256 * 1024
// how many of the newest files a word search reads before it gives up
const SEARCH_DEPTH = 2000

export function matches(session: Pick<Session, 'title' | 'cwd'>, words: string[] | undefined): boolean {
  if (!words?.length) return true
  const text = `${session.title} ${session.cwd ?? ''}`.toLowerCase()
  return words.every(word => text.includes(word.toLowerCase()))
}

function head(file: string): string[] {
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(HEAD_BYTES)
    const size = readSync(fd, buffer, 0, HEAD_BYTES, 0)
    return buffer.toString('utf8', 0, size).split('\n')
  } finally {
    closeSync(fd)
  }
}

function parse(line: string): any {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function mtime(file: string): number {
  try {
    return statSync(file).mtimeMs
  } catch {
    return 0
  }
}

// The first thing a person typed, skipping injected context blocks.
function promptText(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim().startsWith('<') ? undefined : content
  if (!Array.isArray(content)) return undefined
  for (const part of content) {
    const text = part?.text
    if (typeof text === 'string' && !text.trim().startsWith('<')) return text
  }
  return undefined
}

export function clean(text: string | undefined, width = 72): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > width ? flat.slice(0, width - 1) + '…' : flat
}

// Claude Code names a project directory after its working directory with
// every character outside [A-Za-z0-9] turned into a dash.
export function claudeProjectName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

export function claudeSessions(query: SessionQuery): Session[] {
  const projects = real(path.join(claudeSharedDir(), 'projects')) ?? path.join(defaultClaudeDir(), 'projects')
  const files: { file: string; time: number }[] = []
  for (const project of list(projects)) {
    if (query.cwd && project !== claudeProjectName(query.cwd)) continue
    for (const name of list(path.join(projects, project))) {
      if (!name.endsWith('.jsonl')) continue
      const file = path.join(projects, project, name)
      files.push({ file, time: mtime(file) })
    }
  }
  files.sort((a, b) => b.time - a.time)
  const depth = query.words?.length ? SEARCH_DEPTH : query.limit
  const found: Session[] = []
  for (const { file, time } of files.slice(0, depth)) {
    if (found.length >= query.limit) break
    const session = readClaudeSession(file, time)
    if (matches(session, query.words)) found.push(session)
  }
  return found
}

function readClaudeSession(file: string, time: number): Session {
  let cwd: string | undefined
  let title: string | undefined
  let summary: string | undefined
  let prompt: string | undefined
  for (const line of head(file)) {
    const entry = parse(line)
    if (!entry) continue
    if (!cwd && typeof entry.cwd === 'string') cwd = entry.cwd
    if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') title = entry.customTitle
    if (entry.type === 'summary' && !summary && typeof entry.summary === 'string') summary = entry.summary
    if (!prompt && entry.type === 'user' && !entry.isMeta) prompt = promptText(entry.message?.content)
  }
  return {
    provider: 'claude',
    id: path.basename(file, '.jsonl'),
    time: new Date(time),
    cwd,
    title: clean(title ?? summary ?? prompt),
  }
}

export function agySessions(query: SessionQuery): Session[] {
  const file = path.join(realHome(), '.gemini', 'antigravity-cli', 'conversation_summaries.db')
  if (!exists(file)) return []
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(file, { readOnly: true })
    let where = ''
    const params: string[] = []
    if (query.cwd) {
      where += ' and workspace_uris like ?'
      params.push(`%"file://${query.cwd}"%`)
    }
    for (const word of query.words ?? []) {
      where += ' and (title like ? or preview like ? or workspace_uris like ?)'
      params.push(`%${word}%`, `%${word}%`, `%${word}%`)
    }
    const rows = db
      .prepare(
        `select conversation_id, title, preview, last_modified_time, workspace_uris
         from conversation_summaries
         where nesting_depth = 0 and parent_conversation_id = '' ${where}
         order by last_modified_time desc limit ${Math.floor(query.limit)}`,
      )
      .all(...params) as any[]
    return rows.map(row => {
      let cwd: string | undefined
      const uris = parse(row.workspace_uris)
      if (Array.isArray(uris) && typeof uris[0] === 'string' && uris[0].startsWith('file://')) {
        cwd = decodeURIComponent(uris[0].slice('file://'.length))
      }
      return {
        provider: 'agy',
        id: String(row.conversation_id),
        time: new Date(String(row.last_modified_time).replace(' ', 'T')),
        cwd,
        title: clean(row.title || row.preview),
      }
    })
  } catch {
    return []
  } finally {
    db?.close()
  }
}

function walk(dir: string, out: { file: string; time: number }[]): void {
  for (const name of list(dir)) {
    const file = path.join(dir, name)
    if (name.endsWith('.jsonl')) out.push({ file, time: mtime(file) })
    else if (/^\d+$/.test(name)) walk(file, out)
  }
}

export function codexSessions(query: SessionQuery): Session[] {
  const files: { file: string; time: number }[] = []
  walk(path.join(defaultCodexDir(), 'sessions'), files)
  files.sort((a, b) => b.time - a.time)
  const sessions: Session[] = []
  for (const { file, time } of files) {
    if (sessions.length >= query.limit) break
    let id = file.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/)?.[1]
    let cwd: string | undefined
    let prompt: string | undefined
    for (const line of head(file)) {
      const entry = parse(line)
      if (!entry) continue
      const payload = entry.payload ?? entry
      if (entry.type === 'session_meta') {
        if (typeof payload.id === 'string') id = payload.id
        if (typeof payload.cwd === 'string') cwd = payload.cwd
      }
      if (!prompt && entry.type === 'event_msg' && payload.type === 'user_message') prompt = promptText(payload.message)
      if (!prompt && payload.type === 'message' && payload.role === 'user') prompt = promptText(payload.content)
    }
    if (query.cwd && cwd !== query.cwd) continue
    if (!id) continue
    const session: Session = { provider: 'codex', id, time: new Date(time), cwd, title: clean(prompt) }
    if (matches(session, query.words)) sessions.push(session)
  }
  return sessions
}

export function sessions(query: SessionQuery, providers: ProviderName[]): Session[] {
  const all: Session[] = []
  if (providers.includes('claude')) all.push(...claudeSessions(query))
  if (providers.includes('agy')) all.push(...agySessions(query))
  if (providers.includes('codex')) all.push(...codexSessions(query))
  return all.sort((a, b) => b.time.getTime() - a.time.getTime()).slice(0, query.limit)
}
