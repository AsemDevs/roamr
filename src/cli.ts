#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { accountsList } from "./commands/accounts.js";
import { paint } from "./output.js";
import { carry, chooseCarryProfile, closeProfile, notOptedIn } from "./carry.js";
import { doctor } from "./commands/doctor.js";
import { home } from "./commands/home.js";
import { onboard } from "./commands/onboard.js";
import { status } from "./commands/status.js";
import { switchAccount } from "./commands/switch.js";
import { undo } from "./commands/undo.js";
import type { Ctx } from "./context.js";
import { assertSupportedPlatform, colorEnabled, detectMode, errorMessage, RoamrError, underAgent, UsageError } from "./context.js";
import { loadList } from "./profiles.js";
import { clackPrompter } from "./prompt.js";
import { nearest } from "./suggest.js";
import { findSessions } from "./sessions.js";
import { version } from "./version.js";

function mainHelp(ctx: Ctx): string {
  function syntax(command: string): string {
    return command.split(/([<[][^>\]]+[>\]])/).filter(Boolean).map(part =>
      paint(ctx, part.startsWith("<") || part.startsWith("[") ? "dim" : "cyan", part),
    ).join("");
  }

  function section(title: string, entries: Array<[string, string]>): string {
    const width = Math.max(...entries.map(([command]) => command.length));
    const rows = entries.map(([command, description]) =>
      `  ${syntax(command)}${" ".repeat(width - command.length + 2)}${description}`,
    );
    return [paint(ctx, "bold", title + ":"), ...rows].join("\n");
  }

  return [
    `Usage: ${syntax("roamr [command] [options]")}`,
    "Manage local Claude Code and Codex profiles.",
    section("Everyday", [
      ["roamr", "Pick a Claude account and conversation"],
      ["list", "Show configured profiles and launchers"],
    ]),
    section("Sessions", [
      ["<account> [session-id]", "Switch accounts in the default Claude profile"],
      ["switch [account] [session-id]", "Choose a switch target explicitly"],
      ["carry <profile> [session-id]", "Copy one conversation into another profile"],
    ]),
    section("Setup & state", [
      ["init [name]", "Create or update a profile"],
      ["status", "Show Claude accounts and this project’s conversations"],
      ["doctor", "Check Claude setup and report problems"],
      ["undo", "Reverse the most recent setup"],
    ]),
    section("Options", [
      ["-h, --help", "Show help"],
      ["-V, --version", "Print the installed version"],
    ]),
    section("Examples", [
      ["roamr work", "Continue a default-profile conversation as work"],
      ["claude-work", "Open the isolated Claude profile named work"],
      ["roamr init work", "Create a profile named work"],
      ["roamr init work --dry-run", "Preview it without writing"],
    ]),
    paint(ctx, "dim", "Run roamr <command> --help for details."),
  ].join("\n\n");
}

const HELP: Record<string, string> = {
  list: `roamr list [--scan] [--json]

List the agent, profile, daily CLI command and desktop launcher from local
Roamr enrollment. A dash means no configured launcher was found. This command
does not check sign-in or start an agent.

Folders named ~/.claude[-NAME] or ~/.codex[-NAME] that Roamr does not manage are
listed below the table with the command that adopts each; --json lists them
under "discovered".

--scan also reports Claude Code and Codex profiles at custom paths: PATH files
named claude* or codex* and alias lines in your shell's startup files that set
CLAUDE_CONFIG_DIR or CODEX_HOME. It reads only those lines, runs nothing, and
prints only the command, folder and file:line, never the line itself; --json
lists them under "custom". roamr cannot manage these profiles yet.

Examples:
  roamr list
  roamr list --json
  roamr list --scan

If a Claude account is enrolled as list, use roamr accounts list to show profiles.`,
  switch: `roamr <account> [session-id]
roamr switch [account] [session-id]

Use native Claude login to change the account used in ~/.claude. On first use,
confirm the names and emails of enrolled profiles. Pick a conversation in this
project, supply its full ID, or start a new one when none exist. For a live
conversation use /login and /status in its existing terminal.

Other agents stay open and may keep their previous account. New default-profile
launches use the selected login. Use roamr --switch if 'switch' is a profile.

Examples:
  roamr switch
  roamr work
  roamr me 1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed`,
  carry: `roamr carry <profile> [session-id] [options] [-- claude args...]

Copy this folder's session into an opted-in profile. roamr finds the newest copy
across your profiles, shows a summary, copies the transcript, subagent transcripts and rewind
checkpoints into <profile>, then runs 'claude --resume <id>' there.

It asks first when no id was given and the newest session is over 2 hours old, when the
session is over a day old, in a temporary or home folder, or when a plan may belong to an
organization. It refuses while the session is still running, when a credential variable is
exported, or when the copies have diverged.

Options:
  -y, --yes       carry without asking
  --from PROFILE  when the copies diverged, carry this profile's copy; the other is backed up
  -h, --help      this help

Examples:
  roamr carry me 1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed
  roamr carry work -y -- --model opus`,
  init: `roamr init [name] [options]

Create or update a profile with its own login and conversations. It uses Claude Code,
or Codex with --codex. With both installed and a name given, it picks Claude Code and
the preview says so. Nothing is written until you confirm. Without a name, roamr init
asks at a terminal. For a new Claude Code profile it also asks, at a terminal, what the
profile takes from your main setup (skip it with --md/--no-md and --sync/--no-sync).

Piped runs need --yes to apply. If sign-in still needs a terminal, rerun it in one.
Undo the latest setup with roamr undo.

Options:
  --claude, --codex      pick the agent (default: Claude Code when both are installed)
  -y, --yes              apply without asking (otherwise only the plan is printed)
  --dry-run              print the plan and every file it touches; write nothing
  --verbose              also list Roamr's own files and the journal
  --with-desktop         include the macOS desktop app
  --md                   load ~/.claude CLAUDE.md (or AGENTS.md) and rules/ for
                         projects under your home folder (default: left out;
                         --no-md restores)
  --no-sync              turn off claude.ai skills, plugins and connectors in this
                         profile (default: synced; --sync turns them back on)
  --from PROFILE         copy once from this profile
  --session UUID         with --from: the Claude conversation to copy
  --copy-setting model   with --from: the Codex model to copy
  --json                 the plan and the result as one JSON document
  -h, --help             this help

Long forms:
  --new NAME             same as the name argument
  --agent claude|codex   same as --claude or --codex

Claude enrollment (manage the profiles list, aliases and completions):
  --profiles a,b         profiles to opt in (default: your existing list)
  --share a,b            what the new profile links from ~/.claude
                         (skills, plugins, commands, hooks, CLAUDE.md; default none;
                         settings.json is never shared)
  --no-aliases           do not add claude-<name> aliases
  --no-completions       do not install completions
  --short-alias rr|ro    also add a short alias for roamr (off unless asked)

Examples:
  roamr init work
  roamr init work --codex
  roamr init work --no-sync
  roamr init work --from me --session 1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed
  roamr init                           choose at a terminal
  roamr init work --dry-run            preview, write nothing
  roamr init --yes --profiles me,home  opt in two profiles without asking`,
  status: `roamr status [--json]

Opted-in profiles with the account email and plan from 'claude auth status', and this folder's
sessions in each profile, newest copy marked. Read-only. Exit 1 when a profile is not signed in.

Examples:
  roamr status
  roamr status --json`,
  doctor: `roamr doctor [--json]

Read-only checks: Claude Code and its version, project-folder naming, each profile's login,
exported credential variables, shared projects/ or history.jsonl, broken links, PATH and the
short alias. Each failure names its fix. Exit 1 when a check failed.

Examples:
  roamr doctor
  roamr doctor --json`,
  undo: `roamr undo [--yes] [--json]

Take back the last roamr init run, newest step first: restore backed-up files and remove what
it created. A file changed since is left alone and reported. A new profile folder that now
holds a login is kept; sign out of it first.

At a terminal it asks. Piped or inside Claude Code only --yes writes.

Examples:
  roamr undo
  roamr undo --yes`,
};

const COMMANDS = new Set(["init", "status", "doctor", "undo", "help"]);
/** Every command shown in help; completion and typo suggestions list exactly these. */
const VISIBLE_COMMANDS = [...COMMANDS, "list", "carry", "switch"];

function csv(value: string | undefined): string[] | null {
  return value === undefined ? null : value.split(",").map((s) => s.trim()).filter((s) => s !== "");
}

function makeCtx(json: boolean): Ctx {
  const env = process.env;
  const mode = detectMode(env, json, process.stdout.isTTY === true);
  const interactive = mode === "rich" && process.stdin.isTTY === true && !underAgent(env);
  return {
    env,
    home: homedir(),
    cwd: realpathSync(process.cwd()),
    mode,
    color: colorEnabled(env, mode),
    prompt: interactive ? clackPrompter : null,
    stdout: process.stdout,
    stderr: process.stderr,
    now: Date.now,
    platform: process.platform,
  };
}

function parse<T extends Record<string, { type: "boolean" | "string"; short?: string }>>(args: string[], options: T, positionals = 0) {
  try {
    const parsed = parseArgs({ args, options: { ...options, help: { type: "boolean", short: "h" } }, allowPositionals: positionals > 0, strict: true });
    if (parsed.positionals.length > positionals) throw new UsageError(`unexpected argument '${parsed.positionals[positionals]}'`);
    return parsed;
  } catch (e) {
    if (e instanceof RoamrError) throw e;
    throw new UsageError(errorMessage(e));
  }
}

function help(topic: string): number {
  const message = Object.hasOwn(HELP, topic) ? HELP[topic] : mainHelp(makeCtx(false));
  process.stdout.write(`${message}\n`);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [first, ...rest] = argv;
  if (first === "-h" || first === "--help" || first === "help") return help(rest[0] === "accounts" && rest[1] === "list" ? "list" : rest[0] ?? "main");
  if (first === "-V" || first === "--version") {
    process.stdout.write(`${version()}\n`);
    return 0;
  }

  if (first === undefined || first === "--json") {
    const { values } = parse(argv, { json: { type: "boolean" } });
    return home(makeCtx(values.json === true));
  }

  const explicitList = first === "accounts" && rest[0] === "list";
  if (explicitList || (first === "list" && !loadList(makeCtx(false))?.included.includes("list"))) {
    const { values } = parse(explicitList ? rest.slice(1) : rest, { json: { type: "boolean" }, scan: { type: "boolean" } });
    if (values.help) return help("list");
    return accountsList(makeCtx(values.json === true), values.scan === true);
  }

  if (first === "__complete") {
    const ctx = makeCtx(false);
    const list = loadList(ctx);
    const profiles = list?.included ?? [];
    let items = profiles;
    if (rest[0] === "sessions") items = findSessions(ctx, profiles).map(s => s.id);
    if (rest[0] === "words") {
      const words = rest.slice(1);
      const command = words[0];
      const switching = command === "--switch" || (command === "switch" && !profiles.includes("switch"));
      if (!command) {
        const fallbacks = [
          ...(profiles.includes("list") || profiles.includes("accounts") ? ["accounts"] : []),
          ...(profiles.includes("switch") ? ["--switch"] : []),
        ];
        items = [...new Set([...VISIBLE_COMMANDS, ...fallbacks, ...profiles])];
      }
      else if (command === "accounts" && words.length === 1) {
        items = ["list"];
        if (profiles.includes("accounts") && profiles.includes("me")) items.push(...findSessions(ctx, ["me"]).map(s => s.id));
      }
      else if (command === "init") items = ["--claude", "--codex", "--agent", "--dry-run", "--yes"];
      else if ((switching || command === "carry") && words.length === 1) items = profiles;
      else if (command === "carry" && words.length === 2 && profiles.includes(words[1] ?? "")) items = findSessions(ctx, profiles).map(s => s.id);
      else {
        const accountArgs = switching ? words.slice(1) : words;
        const [account] = accountArgs;
        items = accountArgs.length === 1 && account && profiles.includes(account) && profiles.includes("me")
          ? findSessions(ctx, ["me"]).map(s => s.id) : [];
      }
    }
    process.stdout.write(items.map((i) => `${i}\n`).join(""));
    return 0;
  }

  if (first === "switch" || first === "--switch") {
    const ctx = makeCtx(false);
    if (first === "--switch" || !loadList(ctx)?.included.includes("switch")) {
      const { values, positionals } = parse(rest, {}, 2);
      if (values.help === true) return help("switch");
      return switchAccount(ctx, positionals[0], positionals[1]);
    }
  }

  if (COMMANDS.has(first)) {
    switch (first) {
      case "init": {
        const { values, positionals } = parse(rest, {
          yes: { type: "boolean", short: "y" },
          "dry-run": { type: "boolean" },
          verbose: { type: "boolean" },
          json: { type: "boolean" },
          agent: { type: "string" },
          runtime: { type: "string" }, // hidden alias of --agent
          claude: { type: "boolean" },
          codex: { type: "boolean" },
          "with-desktop": { type: "boolean" },
          md: { type: "boolean" },
          "no-md": { type: "boolean" },
          sync: { type: "boolean" },
          "no-sync": { type: "boolean" },
          from: { type: "string" },
          session: { type: "string" },
          "copy-setting": { type: "string" },
          profiles: { type: "string" },
          new: { type: "string" },
          share: { type: "string" },
          "no-aliases": { type: "boolean" },
          "no-completions": { type: "boolean" },
          "short-alias": { type: "string" },
        }, 1);
        if (values.help === true) return help("init");
        const [name] = positionals;
        if (name !== undefined && values.new !== undefined && name !== values.new) throw new UsageError(`'${name}' and --new ${values.new} name different profiles; use one`);
        const picks = [values.agent, values.runtime, values.claude ? "claude" : undefined, values.codex ? "codex" : undefined].filter(pick => pick !== undefined);
        if (new Set(picks).size > 1) throw new UsageError("Choose one agent: --claude, --codex or --agent");
        if (values.md && values["no-md"]) throw new UsageError("choose one: --md or --no-md");
        if (values.sync && values["no-sync"]) throw new UsageError("choose one: --sync or --no-sync");
        const md = values.md ? true : values["no-md"] ? false : undefined;
        const sync = values.sync ? true : values["no-sync"] ? false : undefined;
        const ctx = makeCtx(values.json === true);
        return onboard(ctx, {
          md, sync,
          runtime: picks[0], verbose: values.verbose === true, desktop: values["with-desktop"], source: values.from,
          session: values.session, setting: values["copy-setting"],
          yes: values.yes === true,
          dryRun: values["dry-run"] === true,
          profiles: csv(values.profiles),
          newProfile: name ?? values.new ?? null,
          share: csv(values.share),
          aliases: values["no-aliases"] !== true,
          completions: values["no-completions"] !== true,
          shortAlias: values["short-alias"] ?? null,
        });
      }
      case "status":
      case "doctor": {
        const { values } = parse(rest, { json: { type: "boolean" } });
        if (values.help === true) return help(first);
        const ctx = makeCtx(values.json === true);
        return first === "status" ? status(ctx) : doctor(ctx);
      }
      case "undo": {
        const { values } = parse(rest, { yes: { type: "boolean", short: "y" }, json: { type: "boolean" } });
        if (values.help === true) return help("undo");
        return undo(makeCtx(values.json === true), values.yes === true);
      }
    }
  }

  if (first.startsWith("-")) throw new UsageError(`unknown option '${first}'; see roamr --help`);
  if (first === "carry") {
    const split = rest.indexOf("--");
    const own = split === -1 ? rest : rest.slice(0, split);
    const { values, positionals } = parse(own, { yes: { type: "boolean", short: "y" }, from: { type: "string" } }, 2);
    if (values.help === true) return help("carry");
    const [profile, id] = positionals;
    const ctx = makeCtx(false);
    assertSupportedPlatform(ctx, "carry");
    const chosen = profile ?? await chooseCarryProfile(ctx, values.yes === true);
    const list = loadList(ctx);
    if (list !== null && !list.included.includes(chosen) && closeProfile(list, chosen) !== null) throw notOptedIn(list, chosen);
    return carry(ctx, {
      profile: chosen,
      id: id ?? null,
      yes: values.yes === true,
      from: values.from ?? null,
      claudeArgs: split === -1 ? [] : rest.slice(split + 1),
    });
  }
  if (first !== "accounts") {
    const list = loadList(makeCtx(false));
    const enrolled = list?.included ?? [];
    if (!enrolled.includes(first)) {
      const hint = nearest(first, [...VISIBLE_COMMANDS, ...enrolled]);
      if (list !== null || hint !== null) {
        throw new UsageError(`'${first}' is not a command or an enrolled account.${hint === null ? "" : ` Did you mean: roamr ${hint}?`}`);
      }
    }
  }
  if (rest.some(arg => arg === "--" || arg === "-y" || arg === "--yes" || arg === "--from" || arg.startsWith("--from="))) {
    throw new UsageError(`copy options require the explicit command: roamr carry ${first} [session-id] [options]`);
  }
  const { values, positionals } = parse(rest, {}, 1);
  if (values.help === true) return help("switch");
  const ctx = makeCtx(false);
  const included = first === "accounts" ? loadList(ctx)?.included : undefined;
  if (first === "accounts" && !included?.includes("accounts")) {
    const listCommand = included?.includes("list") ? "roamr accounts list" : "roamr list";
    throw new UsageError(`no account named 'accounts'; to list profiles run: ${listCommand}`);
  }
  return switchAccount(ctx, first, positionals[0]);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    if (e instanceof RoamrError) {
      process.stderr.write(`roamr: ${e.message}\n`);
      if (e instanceof UsageError) process.stderr.write("see: roamr --help\n");
      process.exitCode = e.exitCode;
      return;
    }
    process.stderr.write(`roamr: unexpected error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    process.exitCode = 1;
  },
);
