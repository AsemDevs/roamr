# roamr

CLI that sets up and launches separate Claude Code and Codex profiles. See [README.md](README.md) for behaviour and commands.

## Layout

- Node.js 22 or later, TypeScript, ES modules. Supported platforms: macOS and Linux; on Windows only `roamr init <name>`, `list`, `undo` and `doctor` (other commands refuse up front). CI runs on Ubuntu, macOS and Windows.
- `src/`: CLI source; entry point `src/cli.ts`, commands in `src/commands/`.
- `test/`: `node:test` suites run against disposable profiles and fake native clients; fixtures in `test/fixtures/`.
- `dist/` and `build-test/` are build output, ignored by Git. Do not edit them: every build deletes and regenerates them.

## Checks

- Install with `npm ci`; run `npm test` before every commit. It builds, compiles the tests and runs the whole suite serially, so it catches type errors and broken behaviour before CI's three-OS run does.
- CI (`.github/workflows/test.yml`) runs on Ubuntu and macOS with Node 22 and 24, and on Windows with Node 22; on Windows only the files that support it run, the rest are skipped with a stated reason.
- Add or update tests for every behaviour change: the suite is the only check that a change leaves real profiles untouched, since it runs against disposable ones.

## Conventions

- Keep existing command spellings and fallbacks working unless a change explicitly retires them: users' scripts and habits still use the old forms.
- Commits follow Conventional Commits: `type(scope): imperative summary`. PRs are squash-merged, so the PR title becomes the commit on `main`.
