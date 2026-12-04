# team

Run Claude Code, Antigravity (`agy`) and Codex under many accounts at
once, from any directory, with one shared history.

```
team load claude a                       Claude Code on account a
team load agy 2                          Antigravity on account 2
team load agy 2 --conversation <id>      resume any conversation on any account
team make agy 3                          create an account

team list [provider]                     every account, its login and what runs on it
team show claude a                       one account: login, folders, sharing, agents
team look                                every agent running now
team find [provider] [words] [--here] [-n 20]
                                         recent sessions from all three, newest first
team fold [--commit]                     merge each account's old history into the shared one
team test                                check isolation, shared links and logins
team take                                bring existing logins under team
```

Everything after the account name goes to the agent unchanged, so
`team load claude a --model opus` or `team load agy 2 -c` work as
usual. The agent replaces the shell process, so nothing extra stays
running.

## Install

You need macOS and Node 24.2 or later. team has no dependencies and
needs no build.

1. Get the code:

   ```
   git clone <repository url> ~/code/team
   ```

2. Link the launcher into a folder on your PATH:

   ```
   ln -s ~/code/team/call/team ~/.local/bin/team
   ```

   If `~/.local/bin` is not on your PATH, add this line to `~/.zshrc`
   and open a new terminal:

   ```
   export PATH="$HOME/.local/bin:$PATH"
   ```

3. Check it:

   ```
   team list
   ```

   The first run brings in the logins you already have (see below) and
   lists them.

4. Bring each account's old history into the shared one (optional,
   see [Old history](#old-history)):

   ```
   team fold            shows what it would do
   team fold --commit   does it
   ```

5. Add another account and sign in:

   ```
   team make agy 2
   team load agy 2
   ```

## Accounts

Each account is a directory:

```
~/.base/@cluesurf/team/
  claude/<account>/     CLAUDE_CONFIG_DIR
  claude/shared/        sessions and history every account links to
  claude/seed/          files copied into each new account
  agy/<account>/home/   the account's shadow home
  codex/<account>/      CODEX_HOME
```

Set `TEAM_ROOT` to keep them somewhere else. Keep this directory out of
synced backups: it holds OAuth tokens.

The first run takes in the logins you already have, as symlinks,
without moving or changing them:

| existing | becomes |
| --- | --- |
| `~/.claude` | `claude/default` |
| `~/.claude-<name>` | `claude/<name>` |
| `~/.claude-shared` | `claude/shared` |
| `~/.gemini` | `agy/1` |
| `~/.codex` | `codex/1` |

## How each provider is kept apart

**Claude Code** keeps everything in `CLAUDE_CONFIG_DIR`. On macOS it
names the Keychain item after that exact path (`Claude Code-credentials-`
plus the first 8 hex digits of its SHA-256), so each directory has its
own login. team always passes the resolved path, so adopted accounts
keep their logins. These are links into `claude/shared/`, so any
account can resume any session:

- `projects/`, the sessions
- `CLAUDE.md`, the global instructions
- `history.jsonl`, the prompt history
- `file-history/`, the checkpoints `/rewind` restores
- `todos/`, `plans/` and `paste-cache/`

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
`team test` fails, because the keyring is not split by `CODEX_HOME`.

Adopting also links `~/.codex/AGENTS.md` to the shared `CLAUDE.md` when
that file exists, so every agent reads the same global instructions.

## Old history

Claude accounts made before team keep their own prompt history,
checkpoints, todos, plans and pastes, and sometimes old copies of their
sessions (such as `projects.pre-shared`). `team fold` lists what each
account would add to the shared store, and `team fold --commit` adds
it:

- Files the shared store lacks are copied in as APFS clones, which take
  no extra space.
- A `.jsonl` log both sides have is merged line by line, ordered by
  time, so no line is lost.
- Any other file that differs stays where it is and is listed.
- Old copies of `memory/` folders are skipped, since those notes may
  have been corrected or removed since.
- Each live store is renamed aside with a `.pre-team` suffix, then
  replaced by a link to the shared one.

Nothing is deleted, and running it again only adds what is new. agy
and Codex accounts made by team share one history from the start, so
they have nothing to fold.

## Files saved by rename

Agents often save a file by writing a temporary copy and renaming it
over the old one. That replaces a shared symlink with a private copy.
On each start team checks for these copies:

- A `.jsonl` log is merged back line by line, and the copy is set aside.
- Inside the trees team built, any other copy newer than the shared
  file moves back into the shared place.
- An older copy, or a file a person made (such as their own
  `CLAUDE.md`), is left alone, and `team test` reports it.

## Status without pid files

`team look` reads the process table (`ps -E`) and finds the account
from each agent's environment (`TEAM_ACCOUNT`, `CLAUDE_CONFIG_DIR`,
`CODEX_HOME`, `HOME`), so it also sees agents started without team.

## What to test before relying on it

Tested: a new agy account starts signed out while the real home's
Keychain login is present, and it sees the shared conversations. These
need two signed-in accounts and the providers' servers:

1. Run two agy accounts side by side for a few hours, past a token
   refresh, and check with `team list` that each keeps its own email.
2. Close both terminals, start both again, and check that neither asks
   you to sign in.
3. Resume a conversation that account 1 started on account 2 with
   `team load agy 2 --conversation <id>`.

## Development

```
node --no-warnings --test test/*.test.ts
```

No dependencies. Node 24.2 or later runs the TypeScript directly.
