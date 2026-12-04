import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, test } from 'node:test'
import { adopt } from '../code/adopt.ts'
import { agy, agyTokenEmail, agyTokenEnv, compareVersions } from '../code/agy.ts'
import { claude, claudeKeychainService } from '../code/claude.ts'
import { quote, resumeCommand, shellPlan } from '../code/cli.ts'
import { codex } from '../code/codex.ts'
import { foldClaude } from '../code/fold.ts'
import { mergeJsonl } from '../code/merge.ts'
import { checkAccountName, TeamError } from '../code/home.ts'
import { PRIVATE, shadowTree } from '../code/link.ts'
import { compareNames, listAccounts } from '../code/provider.ts'
import { agySessions, claudeProjectName, claudeSessions, codexSessions } from '../code/sessions.ts'
import { parseEnv } from '../code/status.ts'

let home = ''
let root = ''

function touch(file: string, text = ''): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink()
  } catch {
    return false
  }
}

function exists(file: string): boolean {
  try {
    lstatSync(file)
    return true
  } catch {
    return false
  }
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'team-home-')))
  root = path.join(home, '.base', '@cluesurf', 'team')
  process.env.TEAM_HOME = home
  process.env.TEAM_ROOT = root
  process.env.TEAM_AGY_VERSION = '1.5.23'
})

describe('shadowTree', () => {
  test('links every entry except private ones, and is idempotent', () => {
    const real = path.join(home, 'real')
    touch(path.join(real, 'shared.txt'))
    touch(path.join(real, 'token'))
    touch(path.join(real, 'deep', 'keep.txt'))
    touch(path.join(real, 'deep', 'secret'))
    const shadow = path.join(home, 'shadow')
    const spec = { token: PRIVATE, deep: { secret: PRIVATE } } as const
    const first = shadowTree(real, shadow, spec, { apply: true })
    assert.equal(readlinkSync(path.join(shadow, 'shared.txt')), path.join(real, 'shared.txt'))
    assert.equal(exists(path.join(shadow, 'token')), false)
    assert.equal(isLink(path.join(shadow, 'deep')), false)
    assert.equal(isLink(path.join(shadow, 'deep', 'keep.txt')), true)
    assert.equal(exists(path.join(shadow, 'deep', 'secret')), false)
    assert.equal(first.made.length, 2)
    const second = shadowTree(real, shadow, spec, { apply: true })
    assert.deepEqual(second, { made: [], missing: [], folded: [], local: [], conflicts: [] })
  })

  test('a dry run changes nothing and reports what is missing', () => {
    const real = path.join(home, 'real')
    touch(path.join(real, 'a'))
    const shadow = path.join(home, 'shadow')
    const report = shadowTree(real, shadow, {}, { apply: false })
    assert.equal(exists(shadow), false)
    assert.equal(report.missing.length, 2)
  })

  test('never replaces an older private copy, and reports it', () => {
    const real = path.join(home, 'real')
    const shadow = path.join(home, 'shadow')
    touch(path.join(shadow, 'a'), 'mine')
    touch(path.join(real, 'a'), 'shared')
    utimesSync(path.join(shadow, 'a'), new Date(1000), new Date(1000))
    const report = shadowTree(real, shadow, {}, { apply: true })
    assert.equal(isLink(path.join(shadow, 'a')), false)
    assert.equal(readFileSync(path.join(shadow, 'a'), 'utf8'), 'mine')
    assert.match(report.conflicts[0]!, /real file/)
  })

  test('a newer copy saved by rename moves back into the shared place', () => {
    const real = path.join(home, 'real')
    const shadow = path.join(home, 'shadow')
    touch(path.join(real, 'settings.json'), 'old')
    utimesSync(path.join(real, 'settings.json'), new Date(1000), new Date(1000))
    touch(path.join(shadow, 'settings.json'), 'new')
    const dry = shadowTree(real, shadow, {}, { apply: false })
    assert.equal(dry.folded.length, 1)
    assert.equal(readFileSync(path.join(real, 'settings.json'), 'utf8'), 'old')
    const report = shadowTree(real, shadow, {}, { apply: true })
    assert.equal(report.folded.length, 1)
    assert.equal(readFileSync(path.join(real, 'settings.json'), 'utf8'), 'new')
    assert.equal(readlinkSync(path.join(shadow, 'settings.json')), path.join(real, 'settings.json'))
  })

  test('refuses to run when a private name is a symlink', () => {
    const real = path.join(home, 'real')
    touch(path.join(real, 'token'))
    const shadow = path.join(home, 'shadow')
    mkdirSync(shadow)
    symlinkSync(path.join(real, 'token'), path.join(shadow, 'token'))
    assert.throws(() => shadowTree(real, shadow, { token: PRIVATE }, { apply: true }), TeamError)
  })

  test('an agent may link a private name inside its own tree', () => {
    const real = path.join(home, 'real')
    touch(path.join(real, 'cli.log'))
    const shadow = path.join(home, 'shadow')
    touch(path.join(shadow, 'log', 'cli-1.log'))
    symlinkSync('log/cli-1.log', path.join(shadow, 'cli.log'))
    shadowTree(real, shadow, { 'cli.log': PRIVATE, log: PRIVATE }, { apply: true })
    symlinkSync(path.join(home, 'elsewhere'), path.join(shadow, 'token'))
    assert.throws(() => shadowTree(real, shadow, { token: PRIVATE }, { apply: true }), TeamError)
  })

  test('wildcards keep matching names private', () => {
    const real = path.join(home, 'real')
    touch(path.join(real, 'antigravity-oauth-token'))
    touch(path.join(real, 'antigravity-oauth-token.lock'))
    touch(path.join(real, 'other'))
    const shadow = path.join(home, 'shadow')
    shadowTree(real, shadow, { '*oauth-token*': PRIVATE }, { apply: true })
    assert.equal(exists(path.join(shadow, 'antigravity-oauth-token')), false)
    assert.equal(exists(path.join(shadow, 'antigravity-oauth-token.lock')), false)
    assert.equal(isLink(path.join(shadow, 'other')), true)
  })
})

describe('agy', () => {
  function fakeGemini(): void {
    const cli = path.join(home, '.gemini', 'antigravity-cli')
    touch(path.join(cli, 'conversations', 'abc.db'))
    touch(path.join(cli, 'history.jsonl'))
    touch(path.join(cli, 'antigravity-oauth-token'), '{"id_token_email":"one@example.com"}')
    touch(path.join(cli, 'cache', 'onboarding.json'))
    touch(path.join(cli, 'cache', 'conversation_metadata.json'))
    touch(path.join(home, '.gemini', 'config', 'AGENTS.md'))
    touch(path.join(home, 'Library', 'Application Support', 'antigravity', 'credential-user-scope'))
    touch(path.join(home, 'Library', 'Application Support', 'Other', 'x'))
    touch(path.join(home, 'Library', 'Keychains', 'login.keychain-db'))
    touch(path.join(home, '.gitconfig'))
    touch(path.join(home, '.optmem', 'memo'))
  }

  test('an account shares history but keeps its own login', () => {
    fakeGemini()
    adopt()
    agy.create('2')
    const { launch } = agy.prepare('2', ['--continue'], { apply: true })
    const shadow = path.join(root, 'agy', '2', 'home')
    const cli = path.join(shadow, '.gemini', 'antigravity-cli')
    assert.equal(launch.set.HOME, shadow)
    assert.equal(launch.set.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1')
    assert.equal(launch.set.SSH_CONNECTION, undefined)
    assert.deepEqual(launch.args, ['--continue'])
    assert.equal(readlinkSync(path.join(cli, 'conversations')), path.join(home, '.gemini', 'antigravity-cli', 'conversations'))
    assert.equal(isLink(path.join(cli, 'history.jsonl')), true)
    assert.equal(exists(path.join(cli, 'antigravity-oauth-token')), false)
    assert.equal(exists(path.join(cli, 'cache')), false)
    assert.equal(isLink(path.join(shadow, '.gemini', 'config')), true)
    assert.equal(exists(path.join(shadow, 'Library', 'Application Support', 'antigravity')), false)
    assert.equal(isLink(path.join(shadow, 'Library', 'Application Support', 'Other')), true)
    assert.equal(isLink(path.join(shadow, 'Library', 'Keychains')), true)
    assert.equal(isLink(path.join(shadow, '.gitconfig')), true)
    assert.equal(isLink(path.join(shadow, '.optmem')), true)
    assert.equal(agy.accountOf({ HOME: shadow }), '2')
    assert.equal(agy.info('2').signedIn, false)
  })

  test('the adopted account is the real home, launched plainly', () => {
    fakeGemini()
    adopt()
    const { launch } = agy.prepare('1', [], { apply: true })
    assert.equal(launch.set.HOME, home)
    assert.equal(launch.set.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined)
    assert.deepEqual(launch.unset, ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE'])
    assert.equal(agy.accountOf({ HOME: home }), '1')
    assert.equal(agy.info('1').email, 'one@example.com')
  })

  test('old versions get the SSH switch, new ones the dedicated one', () => {
    assert.equal(agyTokenEnv('1.5.15').SSH_CONNECTION !== undefined, true)
    assert.equal(agyTokenEnv(undefined).SSH_CONNECTION !== undefined, true)
    assert.equal(agyTokenEnv('1.5.16').SSH_CONNECTION, undefined)
    assert.equal(agyTokenEnv('1.5.16').AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1')
    assert.equal(compareVersions('1.5.9', '1.5.16') < 0, true)
  })

  test('reads the email out of an id token without printing it', () => {
    const claims = Buffer.from(JSON.stringify({ email: 'two@example.com' })).toString('base64url')
    const file = path.join(home, 'token')
    touch(file, JSON.stringify({ token: { id_token: `x.${claims}.y` } }))
    assert.equal(agyTokenEmail(file), 'two@example.com')
  })
})

describe('claude', () => {
  test('names the Keychain item after the exact config path', () => {
    assert.equal(claudeKeychainService('/home/me/.claude-a'), 'Claude Code-credentials-ba26c6d3')
    assert.equal(claudeKeychainService(undefined), 'Claude Code-credentials')
  })

  test('adopts existing accounts in place and keeps their path', () => {
    touch(path.join(home, '.claude-shared', 'CLAUDE.md'))
    mkdirSync(path.join(home, '.claude-shared', 'projects'))
    mkdirSync(path.join(home, '.claude-a'))
    symlinkSync(path.join(home, '.claude-shared', 'projects'), path.join(home, '.claude-a', 'projects'))
    mkdirSync(path.join(home, '.claude'))
    touch(path.join(home, '.claude-accounts.zsh'))
    adopt()
    assert.deepEqual(listAccounts('claude'), ['a', 'default'])
    const a = claude.prepare('a', [], { apply: true })
    assert.equal(a.launch.set.CLAUDE_CONFIG_DIR, path.join(home, '.claude-a'))
    assert.equal(readlinkSync(path.join(home, '.claude-a', 'CLAUDE.md')), path.join(home, '.claude-shared', 'CLAUDE.md'))
    assert.deepEqual(a.report.conflicts, [])
    const fallback = claude.prepare('default', [], { apply: true })
    assert.equal(fallback.launch.set.CLAUDE_CONFIG_DIR, undefined)
    assert.deepEqual(fallback.launch.unset, ['CLAUDE_CONFIG_DIR'])
    assert.equal(claude.accountOf({ CLAUDE_CONFIG_DIR: path.join(home, '.claude-a') }), 'a')
    assert.equal(claude.accountOf({}), 'default')
  })

  test('a new account links the shared sessions and gets the seed', () => {
    touch(path.join(home, '.claude-shared', 'CLAUDE.md'))
    adopt()
    touch(path.join(root, 'claude', 'seed', 'settings.json'), '{"theme":"dark"}')
    claude.create('h')
    const { launch } = claude.prepare('h', ['--resume', 'x'], { apply: true })
    const dir = path.join(root, 'claude', 'h')
    assert.equal(launch.set.CLAUDE_CONFIG_DIR, dir)
    assert.equal(readlinkSync(path.join(dir, 'projects')), path.join(home, '.claude-shared', 'projects'))
    assert.equal(exists(path.join(dir, 'settings.json')), true)
    assert.equal(isLink(path.join(dir, 'settings.json')), false)
  })
})

describe('codex', () => {
  test('an account links everything but its login', () => {
    touch(path.join(home, '.codex', 'auth.json'), '{}')
    touch(path.join(home, '.codex', 'config.toml'))
    touch(path.join(home, '.codex', 'history.jsonl'))
    touch(path.join(home, '.claude-shared', 'CLAUDE.md'))
    adopt()
    assert.equal(readlinkSync(path.join(home, '.codex', 'AGENTS.md')), path.join(home, '.claude-shared', 'CLAUDE.md'))
    codex.create('2')
    const { launch } = codex.prepare('2', [], { apply: true })
    const dir = path.join(root, 'codex', '2')
    assert.equal(launch.set.CODEX_HOME, dir)
    assert.equal(isLink(path.join(dir, 'sessions')), true)
    assert.equal(isLink(path.join(dir, 'config.toml')), true)
    assert.equal(exists(path.join(dir, 'auth.json')), false)
    assert.deepEqual(codex.prepare('1', [], { apply: true }).launch.unset, ['CODEX_HOME'])
    assert.equal(codex.accountOf({ CODEX_HOME: dir }), '2')
    assert.equal(codex.accountOf({}), '1')
  })
})

describe('fold', () => {
  const line = (text: string, at: number) => JSON.stringify({ display: text, timestamp: at })

  test('merging logs keeps every line once, in time order', () => {
    const target = path.join(home, 'shared.jsonl')
    const source = path.join(home, 'mine.jsonl')
    touch(target, [line('b', 2), line('d', 4)].join('\n') + '\n')
    touch(source, [line('a', 1), line('b', 2), line('c', 3)].join('\n') + '\n')
    assert.equal(mergeJsonl(target, source), 2)
    assert.equal(readFileSync(target, 'utf8'), [line('a', 1), line('b', 2), line('c', 3), line('d', 4)].join('\n') + '\n')
    assert.equal(mergeJsonl(target, source), 0)
  })

  test("brings every account's own history into the shared store, losing nothing", () => {
    const shared = path.join(home, '.claude-shared')
    touch(path.join(shared, 'projects', 'p', 'old.jsonl'), line('same', 1))
    touch(path.join(shared, 'history.jsonl'), line('shared prompt', 5) + '\n')
    const a = path.join(home, '.claude-a')
    mkdirSync(a)
    touch(path.join(a, 'projects.pre-shared', 'p', 'old.jsonl'), line('same', 1))
    touch(path.join(a, 'projects.pre-shared', 'p', 'lost.jsonl'), line('lost session', 2))
    touch(path.join(a, 'projects.pre-shared', 'p', 'memory', 'removed-note.md'), 'stale')
    touch(path.join(a, 'file-history', 'session-1', 'abc@v1'), 'checkpoint')
    touch(path.join(a, 'plans', 'happy-fox.md'), 'mine')
    touch(path.join(shared, 'plans', 'happy-fox.md'), 'someone else, longer')
    touch(path.join(a, 'history.jsonl'), line('my prompt', 3) + '\n')
    symlinkSync(path.join(shared, 'projects'), path.join(a, 'projects'))
    adopt()

    const dry = foldClaude(false)
    assert.equal(exists(path.join(shared, 'projects', 'p', 'lost.jsonl')), false)
    assert.equal(isLink(path.join(a, 'file-history')), false)
    const pre = dry.find(step => step.source.endsWith('projects.pre-shared'))!
    assert.equal(pre.added, 1)
    assert.equal(pre.same, 1)
    assert.equal(pre.relink, false)

    const steps = foldClaude(true)
    assert.equal(readFileSync(path.join(shared, 'projects', 'p', 'lost.jsonl'), 'utf8'), line('lost session', 2))
    assert.equal(exists(path.join(shared, 'projects', 'p', 'memory', 'removed-note.md')), false)
    assert.equal(readFileSync(path.join(shared, 'file-history', 'session-1', 'abc@v1'), 'utf8'), 'checkpoint')
    assert.equal(readlinkSync(path.join(a, 'file-history')), path.join(shared, 'file-history'))
    assert.equal(isLink(path.join(a, 'history.jsonl')), true)
    assert.match(readFileSync(path.join(shared, 'history.jsonl'), 'utf8'), /my prompt[\s\S]*shared prompt/)
    assert.equal(readFileSync(path.join(shared, 'plans', 'happy-fox.md'), 'utf8'), 'someone else, longer')
    assert.equal(steps.find(step => step.source.endsWith('/plans'))!.conflicts.length, 1)
    // the originals are set aside, never removed
    assert.equal(exists(path.join(a, 'projects.pre-shared', 'p', 'lost.jsonl')), true)
    const names = readdirSync(a)
    assert.equal(names.some(name => name.startsWith('file-history.pre-team-')), true)
    assert.equal(names.some(name => name.startsWith('plans.pre-team-')), true)
    assert.equal(names.some(name => name.startsWith('history.jsonl.pre-team-')), true)

    const again = foldClaude(true)
    assert.equal(again.reduce((sum, step) => sum + step.added, 0), 0)
  })

  test('a rewritten shared log merges back on the next start', () => {
    touch(path.join(home, '.claude-shared', 'history.jsonl'), line('one', 1) + '\n')
    mkdirSync(path.join(home, '.claude-a'))
    adopt()
    claude.prepare('a', [], { apply: true })
    const history = path.join(home, '.claude-a', 'history.jsonl')
    assert.equal(isLink(history), true)
    // Claude Code rewrites the file by rename: the link becomes a file
    const replaced = path.join(home, '.claude-a', 'history.new')
    touch(replaced, [line('one', 1), line('two', 2)].join('\n') + '\n')
    renameSync(replaced, history)
    const { report } = claude.prepare('a', [], { apply: true })
    assert.equal(report.folded.length, 1)
    assert.equal(isLink(history), true)
    assert.equal(readFileSync(path.join(home, '.claude-shared', 'history.jsonl'), 'utf8'), [line('one', 1), line('two', 2)].join('\n') + '\n')
  })

  test("a person's own CLAUDE.md is never moved over the shared one", () => {
    touch(path.join(home, '.claude-shared', 'CLAUDE.md'), 'shared rules')
    utimesSync(path.join(home, '.claude-shared', 'CLAUDE.md'), new Date(1000), new Date(1000))
    touch(path.join(home, '.claude-a', 'CLAUDE.md'), 'my own rules')
    adopt()
    const { report } = claude.prepare('a', [], { apply: true })
    assert.equal(readFileSync(path.join(home, '.claude-shared', 'CLAUDE.md'), 'utf8'), 'shared rules')
    assert.equal(readFileSync(path.join(home, '.claude-a', 'CLAUDE.md'), 'utf8'), 'my own rules')
    assert.match(report.conflicts[0]!, /not shared/)
  })
})

describe('sessions', () => {
  test('reads Claude, agy and Codex histories', () => {
    const cwd = '/work/repo'
    const project = path.join(home, '.claude-shared', 'projects', claudeProjectName(cwd))
    touch(
      path.join(project, '11111111-1111-4111-8111-111111111111.jsonl'),
      [
        JSON.stringify({ type: 'user', isMeta: true, cwd, message: { content: '<caveat>' } }),
        JSON.stringify({ type: 'user', cwd, message: { content: 'fix the parser' } }),
      ].join('\n'),
    )
    adopt()
    const fromClaude = claudeSessions({ limit: 5, cwd })
    assert.equal(fromClaude[0]?.title, 'fix the parser')
    assert.equal(fromClaude[0]?.cwd, cwd)

    const dbFile = path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db')
    mkdirSync(path.dirname(dbFile), { recursive: true })
    const db = new DatabaseSync(dbFile)
    db.exec(`create table conversation_summaries (conversation_id text, title text, preview text,
      last_modified_time datetime, workspace_uris text, nesting_depth integer, parent_conversation_id text)`)
    db.prepare('insert into conversation_summaries values (?, ?, ?, ?, ?, 0, ?)').run(
      'c1', 'Plan the build', '', '2026-12-01 10:00:00+00:00', JSON.stringify([`file://${cwd}`]), '',
    )
    db.close()
    const fromAgy = agySessions({ limit: 5, cwd })
    assert.equal(fromAgy[0]?.title, 'Plan the build')
    assert.equal(fromAgy[0]?.cwd, cwd)

    const rollout = path.join(home, '.codex', 'sessions', '2026', '12', '01', 'rollout-2026-12-01T10-00-00-22222222-2222-4222-8222-222222222222.jsonl')
    touch(
      rollout,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: '22222222-2222-4222-8222-222222222222', cwd } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>' }] } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'add a test' } }),
      ].join('\n'),
    )
    const fromCodex = codexSessions({ limit: 5, cwd })
    assert.equal(fromCodex[0]?.title, 'add a test')
    assert.equal(resumeCommand(fromCodex[0]!, '2'), 'team load codex 2 resume 22222222-2222-4222-8222-222222222222')
    assert.equal(claudeSessions({ limit: 5, words: ['PARSER'] }).length, 1)
    assert.equal(claudeSessions({ limit: 5, words: ['parser', 'nowhere'] }).length, 0)
    assert.equal(agySessions({ limit: 5, words: ['build'] }).length, 1)
    assert.equal(codexSessions({ limit: 5, words: ['test'] }).length, 1)
  })
})

describe('cli', () => {
  test('call/team runs only a launch plan, never a listing', () => {
    const bin = path.join(home, 'bin')
    const marker = path.join(home, 'ran.txt')
    touch(path.join(bin, 'claude'), `#!/bin/sh\nprintf '%s|%s\\n' "$CLAUDE_CONFIG_DIR" "$*" >> '${marker}'\n`)
    execFileSync('chmod', ['+x', path.join(bin, 'claude')])
    mkdirSync(path.join(home, '.claude-a'))
    mkdirSync(path.join(home, '.claude'))
    const team = path.join(import.meta.dirname, '..', 'call', 'team')
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: '/elsewhere' }
    for (const words of [['load', 'claude'], ['load', 'claude', 'nobody'], ['claude', 'a'], ['list']]) {
      const result = spawnSync('sh', [team, ...words], { env, encoding: 'utf8' })
      if (words[0] === 'load') assert.equal(result.stdout, '')
      assert.equal(exists(marker), false)
    }
    execFileSync('sh', [team, 'load', 'claude', 'a', '--resume', 'x y'], { env, stdio: 'ignore' })
    execFileSync('sh', [team, 'load', 'claude', 'default', '-p', 'hi'], { env, stdio: 'ignore' })
    const runs = execFileSync('cat', [marker], { encoding: 'utf8' })
    assert.equal(runs, `${path.join(home, '.claude-a')}|--resume x y\n|-p hi\n`)
  })

  test('shell quoting survives any text', () => {
    const weird = `it's "odd" $HOME \`x\` \\ ; | & *`
    assert.equal(execFileSync('sh', ['-c', `printf %s ${quote(weird)}`], { encoding: 'utf8' }), weird)
  })

  test('the plan sets, unsets and execs', () => {
    const plan = shellPlan({ binary: 'claude', args: ['--resume', 'a b'], set: { A: "x'y" }, unset: ['B'] }, '/bin/echo')
    const out = execFileSync('sh', ['-c', `B=1; ${plan.replace('exec ', '')}`], { encoding: 'utf8' })
    assert.equal(out, '--resume a b\n')
    assert.match(plan, /^# team plan\nunset B\nexport A='x'\\''y'\nexec '\/bin\/echo'/)
  })

  test('account names cannot leave the team directory', () => {
    assert.throws(() => checkAccountName('../x'), TeamError)
    assert.throws(() => checkAccountName('shared'), TeamError)
    checkAccountName('2')
    checkAccountName('work-b')
  })

  test('numbers sort before names', () => {
    assert.deepEqual(['b', '10', '2', 'a'].sort(compareNames), ['2', '10', 'a', 'b'])
  })

  test('reads the account variables from a ps line', () => {
    const env = parseEnv('/bin/claude --resume x TERM=xterm CLAUDE_CONFIG_DIR=/h/.claude-c HOME=/h')
    assert.deepEqual(env, { CLAUDE_CONFIG_DIR: '/h/.claude-c', HOME: '/h' })
  })
})
