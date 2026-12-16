# Changelog

## Unreleased

### Added

- `roamr list` shows profile folders it does not manage (`~/.claude`, `~/.claude-<name>`, `~/.codex`, `~/.codex-<name>`) with the command that adopts each, or "not adoptable yet" for `~/.codex`, symlinked folders and second names for a folder another profile uses. Claude profiles on the excluded list appear with the command that includes them. `list --json` has them under a new `discovered` key; `accounts` is unchanged. Folders it skips (a link loop, an unreadable folder, an unusable name) are named in the text output and under `skipped` in the JSON.
- `roamr list --scan` (and `roamr accounts list --scan`) reports Claude Code and Codex profiles whose `CLAUDE_CONFIG_DIR` or `CODEX_HOME` points somewhere else, found in executable files on PATH named `claude*` or `codex*` and in `alias` lines of your shell's startup files. It shows the command, folder and `file:line`, never the line itself, and runs nothing. roamr reports these profiles but cannot manage them yet. `--json` adds `custom` and `customSkipped`; plain `roamr list` is unchanged.

### Fixed

- `roamr init` no longer stops with an error when a `~/.claude-<name>` link points back at itself or loops; the folder is reported as skipped.
- `roamr doctor` no longer repeats its PATH warning after you add the suggested `~/.local/bin/roamr` link when a Node version manager's folder comes first on PATH. It now looks at every `roamr` on PATH, and the fix text says the link only helps shells where that Node version is not active.
- `npm test` no longer fails on a machine where roamr is installed globally beside the Node that runs the tests.

## 0.2.3

### Added

- `roamr init <name> --md` keeps the default profile's `CLAUDE.md` (or `AGENTS.md`) and `rules/` in a Claude Code profile for projects under your home folder, by leaving out roamr's `claudeMdExcludes` entries. `--no-md` puts them back.
- `roamr init <name> --no-sync` turns off the claude.ai account's skills, plugins and connectors in a Claude Code profile by writing `syncClaudeAiSkills: false`, `syncClaudeAiPlugins: false` and `disableClaudeAiConnectors: true` to its `settings.json`. `--sync` removes them.
- At a terminal, `roamr init` asks what a new Claude Code profile takes from your main setup, with or without a name. Enter keeps today's behaviour. roamr remembers the answer, the preview shows it, and `roamr doctor` checks the profile against it.

### Notes

- `roamr undo` restores these choices exactly only before the profile's first launch; afterwards rerun `roamr init <name>` with the opposite flag.
- An older roamr release run on a `--md` profile adds the exclusions back.
- The README now says that the default profile's skills, commands and agents load only for folders under your home folder that are not in their own git repository.

## 0.2.2

### Fixed

- Codex profiles now report roamr's real version to Codex instead of a fixed number that went stale each release.
- `roamr init --share` no longer links `settings.json` into a new Claude Code profile, and the interactive "Create a new profile" question no longer offers it. A linked `settings.json` gave the new profile the default profile's keys from `env` or `apiKeyHelper`, and later `roamr init <name>` runs refused the profile. `--share settings.json` now stops with a message and writes nothing. Profiles that already link it are left as they are; `roamr doctor` still warns about them.

### Changed

- The README and the npm description now lead with what roamr is for: several Claude Code and Codex accounts on one machine, without logging out. The README also notes that a profile still sees the default profile's skills, commands and agents for projects under your home folder.

## 0.2.1

### Fixed

- A Claude Code profile no longer picks up the default profile's `~/.claude/CLAUDE.md`, `~/.claude/AGENTS.md`, `~/.claude/rules/` or their imports when you work in a folder under your home folder. `roamr init <name>` adds these paths to `claudeMdExcludes` in the profile's `settings.json`, keeping everything else in the file; the preview shows the change and `roamr undo` restores the file. Run `roamr init <name>` again for a profile made by an earlier release; `roamr doctor` warns until you do.

## 0.2.0

### Added

- Windows: `roamr init <name>` creates a Claude Code or Codex profile and a `.cmd` launcher in `%USERPROFILE%\.local\bin` that sets `CLAUDE_CONFIG_DIR` or `CODEX_HOME` and starts the agent. `roamr list`, `roamr undo` and `roamr doctor` work for these profiles. roamr prints how to add the launcher folder to PATH and never changes PATH itself.
- On Windows, `switch`, `carry`, `status`, `roamr` with no command, Claude enrollment options and `--from`/`--session` for Claude stop with a message naming what Windows supports.
- CI runs the test suite on `windows-latest`. Tested with stand-in clients; real Claude Code and Codex on Windows are not yet verified.

## 0.1.1

- The README is rewritten: quick start, command and `init` option tables, safety and troubleshooting.

### Fixed

- `roamr init --dry-run` no longer prints the desktop build, CLI and OS versions when the desktop is not part of the plan, and no longer repeats the sign-in scope as a second sign-in line.

## 0.1.0

First release.

- `roamr init <name>` creates a separate Claude Code or Codex profile with its own folder, launcher and login. `--claude`, `--codex` (or `--agent claude|codex`), `--with-desktop`, `--dry-run` and `--verbose` are supported.
- `roamr list`, `roamr status` and `roamr doctor` show profiles, accounts, sessions and setup problems.
- `roamr switch` changes the default Claude login and resumes a conversation. `roamr carry` copies one conversation into another profile.
- `roamr undo` reverses the latest setup and keeps profile data and conversations.
- `SECURITY.md` explains how to report a vulnerability privately through GitHub.
- Installs from npm as `roamr`. Requires Node.js 22 or later on macOS or Linux.

Known limits: Codex support covers setup only, desktop launchers are macOS only, Claude Code 2.1.x is the tested series (`roamr init` and `roamr doctor` warn on newer versions; `roamr switch` and `roamr carry` stop on anything but 2.1.x), and Codex must be 0.162.1 or later.
