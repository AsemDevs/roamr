# Roamr

**Use your work and personal Claude Code and Codex accounts on one machine, without logging out.** Each account gets its own profile and launch command (`claude-work`, `claude-personal`), with its own login, settings and history. If a conversation started under the wrong account, `roamr carry` copies it to the right Claude Code profile and resumes it there.

[![npm](https://img.shields.io/npm/v/roamr)](https://www.npmjs.com/package/roamr)
[![test](https://github.com/AsemDevs/roamr/actions/workflows/test.yml/badge.svg)](https://github.com/AsemDevs/roamr/actions/workflows/test.yml)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

```sh
npm install -g roamr
roamr init work      # creates ~/.claude-work and a claude-work launcher, then signs in
cd my-project
claude-work          # Claude Code, signed in as the work account
```

## Contents

- [Why roamr](#why-roamr)
- [Install](#install)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Commands](#commands)
- [Setting up profiles](#setting-up-profiles)
- [Switching accounts and moving conversations](#switching-accounts-and-moving-conversations)
- [Safety](#safety)
- [Troubleshooting](#troubleshooting)
- [Windows](#windows)
- [Requirements and limits](#requirements-and-limits)
- [Development](#development)

## Why roamr

- **One machine, several accounts, no logging out.** Keep your work and personal accounts apart. Logins, settings and history live in separate folders.
- **A launcher per profile.** `claude-work` opens the `work` profile in any project. No logging out and back in.
- **Claude Code and Codex.** Set up profiles for either agent, side by side.
- **Preview first, undo after.** Every setup shows its plan before writing, and `roamr undo` reverses the latest one.

## Install

```sh
npm install -g roamr
```

You need macOS, Linux or Windows ([what Windows supports](#windows)), Node.js 22 or later, and either the native Claude Code CLI (2.1.x or newer) or the Codex CLI (0.162.1 or later) on your PATH.

## Quick start

**1. Preview the profile.** Nothing is written.

```text
$ roamr init work --dry-run
Agent    Claude Code
Profile  work
Folder   ~/.claude-work
Command  claude-work  (~/.local/bin/claude-work)
Sign-in  Claude Code login for this profile
Desktop  not included (add --with-desktop)
…
Dry run: nothing written.
```

**2. Create it and sign in.** roamr shows the same plan, asks before writing, then starts the native sign-in for the new profile.

```sh
roamr init work
```

**3. Open a project with it.**

```sh
cd my-project
claude-work
```

**4. Check it.**

```sh
roamr list      # profiles and launchers
roamr doctor    # checks the setup and prints a fix for each problem
```

For Codex, add `--codex` (or `--agent codex`): `roamr init work --codex` creates `~/.codex-work` and a `codex-work` launcher.

## How it works

Claude Code reads its config folder from `CLAUDE_CONFIG_DIR`, and Codex from `CODEX_HOME`. roamr creates one folder per profile and a small launcher that sets the variable and starts the agent.

| You type | Agent | Config folder |
| --- | --- | --- |
| `claude` | Claude Code | `~/.claude` (your default) |
| `claude-work` | Claude Code | `~/.claude-work` |
| `codex-work` | Codex | `~/.codex-work` |

Profiles can open the same project, so they see the same files. Only settings, login and conversations are separate. A Claude Code profile also skips the default profile's `~/.claude/CLAUDE.md`, `AGENTS.md` and `rules/`, which Claude Code would otherwise load for any project under your home folder; `--md` keeps them. It still sees the default profile's skills, commands and agents in `~/.claude` for folders under your home folder that are not in their own git repository. Sign-in and credentials stay with Claude Code and Codex. roamr keeps its own records in `~/.config/roamr` (or `$XDG_CONFIG_HOME/roamr`).

## Commands

| Command | What it does | Agent |
| --- | --- | --- |
| `roamr` | Pick a Claude account and a conversation to continue | Claude |
| `roamr init [name]` | Create or update a profile and its launcher | Claude, Codex |
| `roamr list` | List profiles and launchers, and folders found on disk that roamr does not manage | Claude, Codex |
| `roamr status` | Show each account, its plan and this folder's conversations | Claude |
| `roamr doctor` | Check the setup and print a fix for each problem | Claude |
| `roamr undo` | Reverse the latest setup; profile data and conversations stay | Claude, Codex |
| `roamr <account> [session-id]` | Switch the default profile to that account and resume a conversation | Claude |
| `roamr switch [account] [session-id]` | Choose the account explicitly, or pick one when none is given | Claude |
| `roamr carry <profile> [session-id]` | Copy this folder's conversation into another profile and resume it there | Claude |

`list`, `status`, `doctor`, `undo` and `init` accept `--json`. Run `roamr <command> --help` for every option.

## Setting up profiles

| Option | Effect |
| --- | --- |
| `--claude`, `--codex`, `--agent claude\|codex` | Pick the agent. With both installed and a name given, Claude Code is the default. |
| `--dry-run` | Print the plan and every file it touches; write nothing. |
| `-y`, `--yes` | Apply without asking. Needed when the input is piped. |
| `--verbose` | Also list roamr's own files and the journal. |
| `--with-desktop` | Also create a launcher for the macOS desktop app. |
| `--md`, `--no-md` | Load the default profile's `CLAUDE.md` (or `AGENTS.md` when there is no `CLAUDE.md`) and `rules/` in this profile for projects under your home folder, or leave them out (default). For every project, use `--share CLAUDE.md`. |
| `--no-sync`, `--sync` | Turn off the claude.ai account's skills, plugins and connectors in this profile (writes three keys to its `settings.json`), or keep them (default). Turning sync off on a profile that already synced moves those items to `.trash`; roamr cannot bring them back. Plugins need Claude Code 2.1.273 or later. |
| `--from PROFILE --session UUID` | Copy one Claude conversation into the new profile. |
| `--from PROFILE --copy-setting model` | Copy the Codex model setting into the new profile. |
| `--share skills,plugins,…` | Link chosen items from `~/.claude` into the new profile: `skills`, `plugins`, `commands`, `hooks`, `CLAUDE.md`. Nothing is shared by default. `settings.json` is never shared, because it can hold the main account's keys. |
| `--profiles a,b` | Choose which Claude profiles roamr manages. |
| `--short-alias rr\|ro` | Also add a short alias for roamr. Off unless asked. |
| `--no-aliases`, `--no-completions` | Skip the `claude-<name>` aliases or the shell completions. |

```sh
roamr init                                 # choose everything at a terminal
roamr init work --codex                    # a Codex profile
roamr init work --from me --session <id>   # start from one existing conversation
roamr init --yes --profiles me,work        # enroll two profiles without asking
roamr init work --no-sync                  # no claude.ai skills, plugins or connectors
```

At a terminal, `roamr init` asks what a new Claude Code profile takes from your main setup: the main instructions (`--md`) and the claude.ai account's skills, plugins and connectors (`--sync`). Pressing Enter keeps the defaults. A flag answers its part of the question; `-y` with a name, `--dry-run` and piped runs do not ask. roamr remembers the choice, so a later `roamr init <name>` keeps it; pass the opposite flag to change it.

**Profiles you already have.** `roamr list` also shows folders named `~/.claude`, `~/.claude-<name>`, `~/.codex` and `~/.codex-<name>` that roamr does not manage, each with the command that brings it under roamr: `roamr init <name>` for Claude Code, `roamr init <name> --codex` for Codex, and `roamr init --profiles …` for `~/.claude`. Adopting keeps the folder where it is. A Claude profile you left out of the profile list shows as excluded, with the command that adds it back. `--json` lists these folders under `discovered`, separate from `accounts`. The check reads folder names only: it does not look inside them or sign in. A folder that is a symlink, or a second name for a folder another profile already uses, is listed without a command, because roamr does not adopt links. Folders it cannot use, such as a link loop or a name roamr rejects, are reported as skipped, and `--json` lists them under `skipped`.

**Profiles at other paths.** `roamr list --scan` also looks for Claude Code and Codex profiles you set up yourself with `CLAUDE_CONFIG_DIR` or `CODEX_HOME`: executable files on your PATH named `claude*` or `codex*`, and `alias` lines in your current shell's startup files. Each is shown with its command, folder and `file:line`, as a custom path, as the same folder as a profile roamr already lists, or as unresolved when the value is not a plain path to an existing folder (for example a variable or a command). roamr reports these profiles but cannot manage them yet. The scan reads text only and runs nothing. It prints only those parsed fields, never the line itself, because startup files often hold API keys. It does not read shell functions, conditionals, sourced files or per-directory tools, and it does nothing on Windows. `--json` lists the results under `custom` and files it could not read under `customSkipped`.

Not every profile can be adopted. `~/.codex` has no adoption path yet. A Codex profile whose `config.toml` sets `cli_auth_credentials_store` to anything but `file` is refused, because roamr launches Codex with the file store. Profiles that live elsewhere, set with `CLAUDE_CONFIG_DIR` or `CODEX_HOME` in a shell alias or script, are not found; roamr only looks in your home folder.

`roamr undo` takes back `--md` or `--no-sync` exactly only before the profile's first launch. After that, Claude Code has added its own keys to `settings.json`, so undo leaves that file as it is: rerun `roamr init <name> --no-md` or `--sync` instead. An older roamr run on a `--md` profile adds the exclusions back.

## Switching accounts and moving conversations

These are deliberate handoffs for Claude Code. Both send conversation content to another account, so confirm that account may receive it. Enroll your default profile first:

```sh
roamr init --profiles me,work
```

**Switch the default login.** `roamr work` changes which account `~/.claude` uses, through the native Claude Code login, then resumes a conversation in this project. Pass a session ID to pick one: `roamr me <session-id>`.

**Copy a conversation.** `roamr carry work` copies this folder's newest conversation, with its subagent transcripts and rewind checkpoints, into the `work` profile and resumes it there. It asks first when the conversation is old or may belong to an organization plan, and refuses while the conversation is still running. Arguments after `--` go to `claude`: `roamr carry work -y -- --model opus`.

## Safety

- **Preview before writing.** `init` shows its plan and asks; `--dry-run` writes nothing.
- **Undo.** `roamr undo` restores backed-up files and removes what the latest setup created. It keeps a new profile folder once it holds a login, and leaves alone any file changed since.
- **No credential handling.** roamr never reads or writes login files or the keychain, and makes no network requests. Sign-in is done by Claude Code or Codex.
- **Refuses risky environments.** Claude Code setup, `switch` and `carry` stop inside a Claude Code session, and when a variable that overrides the profile's login is set, such as `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_BASE_URL`. Codex setup stops on `OPENAI_API_KEY` and similar variables. The message names the variable.

## Troubleshooting

| Message or symptom | What to do |
| --- | --- |
| "run roamr in your own terminal" | You are inside a Claude Code session. Run roamr in a normal terminal. |
| "`ANTHROPIC_API_KEY` is set in this shell …" | `unset` the variable the message names, then try again. |
| "sign-in or identity verification is pending" | Setup finished but sign-in did not. Run the command roamr printed, in a terminal. |
| "`claude-work` already exists at …" | Another file has that launcher name. Move it, or choose another profile name. |
| `claude-work: command not found` | `~/.local/bin` is not on your PATH. Add it, or run the launcher by its full path. |
| `kept … (profile data)` in the `undo` output | Not an error: `undo` keeps profile folders. Sign out, then delete the folder yourself if you no longer need it. |

`roamr doctor` checks most of these and prints the fix.

## Windows

On Windows, `roamr init <name>` (Claude Code or Codex), `roamr list`, `roamr undo` and `roamr doctor` work. `roamr init work` creates `%USERPROFILE%\.claude-work` and a launcher at `%USERPROFILE%\.local\bin\claude-work.cmd`. Typing `claude-work` in PowerShell or cmd then does the same as:

```powershell
$env:CLAUDE_CONFIG_DIR = "$HOME\.claude-work"; claude
```

The launcher sets the variable for that run only, after the same environment checks as on macOS and Linux. Codex launchers set `CODEX_HOME` the same way.

roamr does not change PATH, the registry or your PowerShell profile. If `%USERPROFILE%\.local\bin` is not on your PATH, `roamr init` and `roamr doctor` say so and print a PowerShell command you can run yourself to add it:

```powershell
[Environment]::SetEnvironmentVariable("Path", [Environment]::GetEnvironmentVariable("Path", "User") + ";$HOME\.local\bin", "User")
```

Not on Windows: `roamr` with no command, `switch`, `roamr <account>`, `carry`, `status`, desktop launchers, shell aliases and completions, `--profiles`, `--share`, `--short-alias`, `--no-aliases`, `--no-completions`, and copying a Claude conversation with `--from`/`--session`. Each stops with a message that names what Windows supports. In Git Bash, run the launcher as `claude-work.cmd`.

Not yet verified on Windows: Windows support is tested in CI on `windows-latest` with stand-in Claude Code and Codex clients, not with the real ones. Not yet checked: a real Claude Code or Codex install, Codex accepting `CODEX_HOME=NUL` when roamr reads its version, and whether the native Claude Code installer puts `%USERPROFILE%\.local\bin` on your PATH.

## Requirements and limits

- macOS and Linux. On Windows, only the commands listed under [Windows](#windows).
- Node.js 22 or later.
- Claude Code 2.1.x is the tested series. `init` and `doctor` warn on a newer version and continue; `init` refuses an older one. `switch` and `carry` read Claude Code's session files, so they stop on anything other than 2.1.x.
- Codex 0.162.1 or later. Codex profiles cover setup, launch, `list` and `undo`; `switch`, `carry`, `status` and `doctor` are Claude Code only.
- `roamr list` finds existing profiles only at `~/.claude[-<name>]` and `~/.codex[-<name>]`. `roamr list --scan` reports profiles at other paths but cannot manage them yet.
- Desktop launchers are macOS only and need the desktop app installed.
- Session detection on Linux is covered by tests but not yet checked on a real Linux machine.

## Development

```sh
npm ci
npm test
```

See [CHANGELOG.md](CHANGELOG.md) for release notes and [SECURITY.md](SECURITY.md) to report a vulnerability.

## License

MIT. See [LICENSE](LICENSE).
