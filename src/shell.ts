import { errorCode } from "./context.js";
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { findOnPath, STORAGE_OVERRIDE } from "./claude.js";
import type { Ctx } from "./context.js";
import { configHome, roamrHome } from "./paths.js";

export type Shell = "zsh" | "bash" | "fish";

export const BLOCK_START = "# >>> roamr >>>";
export const BLOCK_END = "# <<< roamr <<<";

export function detectShell(env: NodeJS.ProcessEnv): Shell | null {
  const name = basename(env.SHELL ?? "");
  return name === "zsh" || name === "bash" || name === "fish" ? name : null;
}

function zdotdir(ctx: Pick<Ctx, "home" | "env">): string {
  const z = ctx.env.ZDOTDIR;
  return z !== undefined && z.startsWith("/") ? z : ctx.home;
}

/** The file roamr's marked block goes into. For fish it is a file roamr owns. */
export function rcPath(ctx: Pick<Ctx, "home" | "env">, shell: Shell): string {
  switch (shell) {
    case "zsh":
      return join(zdotdir(ctx), ".zshrc");
    case "bash":
      return join(ctx.home, ".bashrc");
    case "fish":
      return join(configHome(ctx), "fish", "conf.d", "roamr.fish");
  }
}

export function completionPath(ctx: Pick<Ctx, "home" | "env">, shell: Shell): string {
  return shell === "fish"
    ? join(configHome(ctx), "fish", "completions", "roamr.fish")
    : join(roamrHome(ctx), "completions", `roamr.${shell}`);
}

export function startupFiles(ctx: Pick<Ctx, "home" | "env">, shell: Shell): string[] {
  switch (shell) {
    case "zsh":
      return [".zshenv", ".zprofile", ".zshrc", ".zlogin"].map((f) => join(zdotdir(ctx), f));
    case "bash":
      return [".bashrc", ".bash_profile", ".bash_aliases", ".profile"].map((f) => join(ctx.home, f));
    case "fish": {
      const fish = join(configHome(ctx), "fish");
      const confd = join(fish, "conf.d");
      return [join(fish, "config.fish"), ...readDirOrEmpty(confd).filter((f) => f.endsWith(".fish") && f !== "roamr.fish").map((f) => join(confd, f))];
    }
  }
}

function readDirOrEmpty(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (e) {
    if (errorCode(e) === "ENOENT") return [];
    throw e;
  }
}

export function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (errorCode(e) === "ENOENT") return null;
    throw e;
  }
}

function findBlock(text: string): { start: number; end: number } | null {
  const start = text.indexOf(`${BLOCK_START}\n`);
  if (start === -1) return null;
  const endAt = text.indexOf(BLOCK_END, start);
  if (endAt === -1) return null;
  const end = endAt + BLOCK_END.length;
  return { start, end: text[end] === "\n" ? end + 1 : end };
}

/** Text with roamr's block removed, and the block's own lines. */
export function splitBlock(text: string): { rest: string; block: string | null } {
  const at = findBlock(text);
  if (at === null) return { rest: text, block: null };
  return { rest: text.slice(0, at.start) + text.slice(at.end), block: text.slice(at.start, at.end) };
}

/** Replaces roamr's block in place, appends it, or removes it when `body` is empty. */
export function withBlock(text: string, body: string[]): string {
  const block = body.length === 0 ? "" : [BLOCK_START, "# Added by roamr init; 'roamr undo' or deleting this block removes it.", ...body, BLOCK_END, ""].join("\n");
  const at = findBlock(text);
  if (at !== null) return text.slice(0, at.start) + block + text.slice(at.end);
  if (block === "") return text;
  if (text === "") return block;
  return `${text}${text.endsWith("\n") ? "" : "\n"}\n${block}`;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shellDefinitions(ctx: Pick<Ctx, "home" | "env">, shell: Shell | null, name: string, includeManaged: boolean) {
  const definitions: Array<{ location: string; line: string }> = [];
  const n = escapeRe(name);
  const patterns =
    shell === "fish"
      ? [new RegExp(`^\\s*alias\\s+${n}(\\s|=)`), new RegExp(`^\\s*function\\s+${n}\\b`)]
      : [new RegExp(`^\\s*alias\\s+(?:[-\\w]+\\s+)*['" ]?${n}['"]?=`), new RegExp(`^\\s*(function\\s+)?${n}\\s*\\(\\)`), new RegExp(`^\\s*function\\s+${n}(\\s|$)`)];
  const files = shell === null ? [] : startupFiles(ctx, shell);
  if (includeManaged && shell === "fish") files.push(rcPath(ctx, shell));
  for (const file of files) {
    const text = readOrNull(file);
    if (text === null) continue;
    const lines = (includeManaged ? text : splitBlock(text).rest).split("\n");
    lines.forEach((line, index) => {
      if (patterns.some(p => p.test(line))) definitions.push({ location: `${file}:${index + 1}`, line: line.trim() });
    });
  }
  return definitions;
}

/** Where a shell definition outside Roamr's block or a PATH executable occupies the name. */
export function existingCommand(ctx: Pick<Ctx, "home" | "env">, shell: Shell | null, name: string): string | null {
  return shellDefinitions(ctx, shell, name, false)[0]?.location ?? findOnPath(ctx.env, name);
}

/** Recognizes literal profile selectors without evaluating startup scripts. */
export function onboardingCommand(ctx: Ctx, runtime: string, profile: string) {
  const name = runtime + "-" + profile;
  const shell = detectShell(ctx.env);
  const definitions = shellDefinitions(ctx, shell, name, true);
  const executable = findOnPath(ctx.env, name);
  const first = definitions[0];
  if (!first) return { collision: executable, alias: false };
  const accepted = new Set<string>();
  if (runtime === "claude" && shell) {
    accepted.add(profileAlias(shell, profile));
    const dir = "$HOME/.claude-" + profile;
    if (shell === "fish") accepted.add(`alias ${name} 'env CLAUDE_CONFIG_DIR=${dir} claude'`);
    else {
      accepted.add(`alias ${name}='CLAUDE_CONFIG_DIR="${dir}" claude'`);
      if (/^\/[A-Za-z0-9_./-]+$/.test(ctx.home)) {
        accepted.add(`alias ${name}="CLAUDE_CONFIG_DIR=${dir} claude"`);
        accepted.add(`alias ${name}='CLAUDE_CONFIG_DIR=${dir} claude'`);
        accepted.add(`alias ${name}='CLAUDE_CONFIG_DIR=${ctx.home}/.claude-${profile} claude'`);
      }
    }
  }
  const conflict = definitions.find(def => !accepted.has(def.line));
  return { collision: conflict?.location ?? first.location, alias: !conflict && !executable };
}

export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function profileAlias(shell: Shell, profile: string): string {
  const warning = `Unset ${STORAGE_OVERRIDE} before starting claude-${profile}.`;
  if (shell === "fish") {
    return `alias claude-${profile} 'if set -q ${STORAGE_OVERRIDE}; echo "${warning}" >&2; return 1; end; env CLAUDE_CONFIG_DIR="$HOME/.claude-${profile}" claude'`;
  }
  const isSet = "${" + STORAGE_OVERRIDE + "+x}";
  const check = `[ -z "${isSet}" ] || { echo "${warning}" >&2; false; }`;
  return `alias claude-${profile}='{ ${check}; } && CLAUDE_CONFIG_DIR="$HOME/.claude-${profile}" claude'`;
}

export function shortAlias(shell: Shell, name: string): string[] {
  return shell === "fish" ? [`alias ${name} roamr`, `complete -c ${name} -w roamr`] : [`alias ${name}='roamr'`];
}

export function sourceCompletion(shell: Shell, path: string): string[] {
  return shell === "fish" ? [] : [`[ -f ${shQuote(path)} ] && . ${shQuote(path)}`];
}

export function completionScript(shell: Shell, short: string | null): string {
  switch (shell) {
    case "zsh":
      return [
        "#compdef roamr",
        "# roamr completion for zsh, written by roamr init.",
        "_roamr() {",
        "  local -a items",
        '  items=(${(f)"$(roamr __complete words "${words[@]:1:$((CURRENT - 2))}" 2>/dev/null)"})',
        "  (( ${#items} )) && compadd -a items",
        "}",
        `(( $+functions[compdef] )) && compdef _roamr roamr${short === null ? "" : ` ${short}`}`,
        "",
      ].join("\n");
    case "bash":
      return [
        "# roamr completion for bash, written by roamr init.",
        "_roamr() {",
        "  local cur=${COMP_WORDS[COMP_CWORD]}",
        '  COMPREPLY=($(compgen -W "$(roamr __complete words "${COMP_WORDS[@]:1:COMP_CWORD-1}" 2>/dev/null)" -- "$cur"))',
        "}",
        `complete -F _roamr roamr${short === null ? "" : ` ${short}`}`,
        "",
      ].join("\n");
    case "fish":
      return [
        "# roamr completion for fish, written by roamr init.",
        "complete -c roamr -f",
        "complete -c roamr -f -a '(roamr __complete words (commandline -opc)[2..-1] 2>/dev/null)'",
        "",
      ].join("\n");
  }
}
