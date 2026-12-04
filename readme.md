# team

Run Claude Code, Antigravity (`agy`) and Codex under many accounts at
once, from any directory, with one shared history.

```
team claude a                     Claude Code on account a
team agy 2                        Antigravity on account 2
team codex 1                      Codex on account 1
team agy 2 --conversation <id>    resume any conversation on any account

team accounts                     every account, its login and what runs on it
team status                       every agent running now
team sessions [--here] [-n 20]    recent sessions from all three, newest first
team doctor                       check isolation, shared links and logins
```

Everything after the account name goes to the agent unchanged. The
agent replaces the shell process, so nothing extra stays running.

Each account is a directory:

```
~/.base/@cluesurf/team/
  claude/<account>/     CLAUDE_CONFIG_DIR
  claude/shared/        sessions and CLAUDE.md every account links to
  claude/seed/          files copied into each new account
  agy/<account>/home/   the account's shadow home
  codex/<account>/      CODEX_HOME
```

Set `TEAM_ROOT` to keep them somewhere else. Keep this directory out of
synced backups: it holds OAuth tokens.

## Start

Needs Node 24.2 or later and nothing else. Link `call/team` into a
folder on your PATH:

```
ln -s /path/to/team/call/team ~/.local/bin/team
```

The first run brings in
the logins you already have, as symlinks, without moving or changing
them:

| existing | becomes |
| --- | --- |
| `~/.claude` | `claude/default` |
| `~/.claude-<name>` | `claude/<name>` |
| `~/.claude-shared` | `claude/shared` |
| `~/.gemini` | `agy/1` |
| `~/.codex` | `codex/1` |

Naming an account that does not exist asks to create it, and the agent
then asks you to sign in.

## How each provider is kept apart

**Claude Code** keeps everything in `CLAUDE_CONFIG_DIR`. On macOS it
names the Keychain item after that exact path (`Claude Code-credentials-`
plus the first 8 hex digits of its SHA-256), so each directory has its
own login. team always passes the resolved path, so adopted accounts
keep their logins. `projects/` and `CLAUDE.md` are symlinks into
`claude/shared/`, so `/resume` on any account sees every session.

**Antigravity** has no setting for its data directory: it always uses
`$HOME/.gemini`. So each account runs with `HOME` set to a shadow home,
a directory of symlinks to your real home except for:

- `.gemini/antigravity-cli/*oauth-token*`, `plugin-secrets.json`,
  `cache`, `log`, `cli.log`, `crashes` and `daemon`, which stay with
  the account
- `Library/Application Support/antigravity`, which holds the sign-in
  scope

Everything else is shared with the real `~/.gemini`: conversations,
artifacts, summaries, prompt history, settings, rules and MCP servers.
Your tools, git config, SSH keys and shell files work as usual because
they are links to the real ones. `TEAM_REAL_HOME` holds the real home.

By default agy saves its token in one Keychain item shared by every
login, so a second sign-in would replace the first. team makes each
account use its own token file instead:

| agy version | switch team sets |
| --- | --- |
| 1.5.16 and later | `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` |
| 1.5.15 and earlier | `SSH_CONNECTION`, since those versions skip the Keychain over SSH |

The account that uses your real home (`agy/1` after adopting) runs agy
exactly as before.

**Codex** keeps everything in `CODEX_HOME`. Each account links every
entry of the real `~/.codex` except `auth.json` and `log`. If
`config.toml` sets `cli_auth_credentials_store` to `keyring` or `auto`,
`team doctor` fails, because the keyring is not split by `CODEX_HOME`.

Adopting also links `~/.codex/AGENTS.md` to the shared `CLAUDE.md` when
that file exists, so every agent reads the same global instructions.

## Files saved by rename

Agents often save a file by writing a temporary copy and renaming it
over the old one. That replaces a shared symlink with a private copy.
On each start team checks for these copies. A copy newer than the
shared file moves back into the shared place and is linked again. An
older one stays where it is, and `team doctor` reports it.

## Status without pid files

`team status` reads the process table (`ps -E`) and finds the account
from each agent's environment (`TEAM_ACCOUNT`, `CLAUDE_CONFIG_DIR`,
`CODEX_HOME`, `HOME`), so it also sees agents started without team.

## What to test before relying on it

Tested: a new agy account starts signed out while the real home's
Keychain login is present, and it sees the shared conversations. These
need two signed-in accounts and the providers' servers:

1. Run two agy accounts side by side for a few hours, past a token
   refresh, and check with `team accounts` that each keeps its own email.
2. Close both terminals, start both again, and check that neither asks
   you to sign in.
3. Resume a conversation that account 1 started on account 2 with
   `team agy 2 --conversation <id>`.

## Development

```
node --no-warnings --test test/*.test.ts
```

No dependencies. Node 24.2 or later runs the TypeScript directly.
