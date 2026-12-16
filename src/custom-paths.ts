import { accessSync, constants, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { pathEntries } from "./claude.js";
import { RoamrError, errorCode, errorMessage, type Ctx } from "./context.js";
import { findProfileFolders } from "./discovery.js";
import { detectShell, splitBlock, startupFiles } from "./shell.js";

type Agent = "claude" | "codex";

/** A profile folder set by a wrapper or alias; every field is parsed, never copied from the file. */
export interface CustomPath {
  agent: Agent;
  command: string | null;
  folder: string | null;
  /** `file:line` of the assignment. */
  source: string;
  status: "custom" | "same-folder" | "unresolved";
  sameAs: string | null;
  reason: string | null;
}

export interface ScanSkipped {
  path: string | null;
  reason: string;
}

/** The filesystem calls that can fail mid-scan; tests replace them to raise errors a real disk rarely does. */
export interface ScanFs {
  realpath: typeof realpathSync;
  access: typeof accessSync;
}

const REAL_FS: ScanFs = { realpath: realpathSync, access: accessSync };
const SKIPPABLE = new Set(["ENOENT", "ELOOP", "EACCES", "EPERM", "ENOTDIR"]);
const AGENT_OF: Record<string, Agent> = { CLAUDE_CONFIG_DIR: "claude", CODEX_HOME: "codex" };
const MAX_WRAPPER = 64 * 1024;
const MAX_STARTUP_FILE = 1024 * 1024;
const SAFE_NAME = /^[A-Za-z0-9_.+-]{1,64}$/;
const ASSIGNED = /(CLAUDE_CONFIG_DIR|CODEX_HOME)=/;
const NAME_EQ = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Whitespace other than a plain space, control and invisible format characters: a shell would not split on them. */
const UNSAFE_CHAR = /(?! )[\s\p{Cc}\p{Cf}]/u;
const OPENERS = new Set(["if", "while", "until", "for", "case", "select", "{"]);
const CLOSERS = new Set(["fi", "done", "esac", "}"]);
const LEADERS = new Set(["then", "do", "else", "elif", "!"]);
const NOT_LITERAL = "not a literal path";
const notDirect = (agent: Agent): string => `not passed directly to ${agent}`;
const shadowNote = (agent: Agent): string => `also replaces the ${agent} roamr runs`;

/** Profiles whose CLAUDE_CONFIG_DIR / CODEX_HOME is set by a PATH wrapper or a startup-file alias. Never runs either. */
export function scanCustomPaths(ctx: Ctx, fs: ScanFs = REAL_FS): { custom: CustomPath[]; skipped: ScanSkipped[] } {
  if (ctx.platform === "win32") return { custom: [], skipped: [{ path: null, reason: "not supported on Windows" }] };
  const skipped: ScanSkipped[] = [];
  const scan: Scan = { ctx, fs, known: knownFolders(ctx.home, fs, skipped), custom: [], skipped };
  const shell = detectShell(ctx.env);
  if (shell === null) scan.skipped.push({ path: null, reason: "shell unknown; startup files not scanned" });
  else {
    let files: string[] = [];
    try {
      files = startupFiles(ctx, shell);
    } catch (e) {
      scan.skipped.push({ path: null, reason: `startup files cannot be listed (${errorCode(e) ?? "unknown error"})` });
    }
    for (const file of files) scanStartupFile(scan, file);
  }
  scanPath(scan);
  return { custom: scan.custom, skipped: scan.skipped };
}

interface Scan {
  ctx: Ctx;
  fs: ScanFs;
  known: Map<string, { agent: Agent; name: string }>;
  custom: CustomPath[];
  skipped: ScanSkipped[];
}

function knownFolders(home: string, fs: ScanFs, skipped: ScanSkipped[]): Map<string, { agent: Agent; name: string }> {
  const known = new Map<string, { agent: Agent; name: string }>();
  for (const agent of ["claude", "codex"] as const) {
    for (const found of findProfileFolders(home, agent, () => undefined).found) {
      if (found.linkOf !== null) continue;
      try {
        known.set(fs.realpath(found.dir), { agent, name: found.name });
      } catch (e) {
        const code = errorCode(e);
        if (code === undefined || !SKIPPABLE.has(code)) throw new RoamrError(`cannot resolve ${found.dir}: ${errorMessage(e)}`);
        skipped.push({ path: found.dir, reason: `cannot be read (${code})` });
      }
    }
  }
  return known;
}

function readStartupFile(path: string, skipped: ScanSkipped[]): string | null {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) {
      skipped.push({ path, reason: "not a regular file" });
      return null;
    }
    if (stat.size > MAX_STARTUP_FILE) {
      skipped.push({ path, reason: "your startup file is larger than 1 MiB; not read" });
      return null;
    }
    return readFileSync(path, "utf8");
  } catch (e) {
    const code = errorCode(e);
    if (code !== "ENOENT") skipped.push({ path, reason: `cannot be read (${code ?? "unknown error"})` });
    return null;
  }
}

/** Zero-based line indexes of roamr's own block. */
function blockLines(text: string): { from: number; to: number } | null {
  const { block } = splitBlock(text);
  if (block === null) return null;
  const from = text.slice(0, text.indexOf(block)).split("\n").length - 1;
  return { from, to: from + block.replace(/\n$/, "").split("\n").length };
}

function scanStartupFile(scan: Scan, file: string): void {
  const text = readStartupFile(file, scan.skipped);
  if (text === null) return;
  const block = blockLines(text);
  text.split("\n").forEach((raw, index) => {
    if (block !== null && index >= block.from && index < block.to) return;
    const line = raw.replace(/\r$/, "");
    if (!ASSIGNED.test(line)) return;
    const alias = /^[ \t]*alias[ \t]+(?:-[^ \t]+[ \t]+)*([^ \t='"]+)(=|[ \t]+)(.*)$/s.exec(line);
    if (alias === null) return;
    const name = alias[1] ?? "";
    const command = SAFE_NAME.test(name) ? name : null;
    const source = `${file}:${index + 1}`;
    const body = aliasBody(alias[3] ?? "");
    const parsed = body === null ? null : parseLine(body);
    if (parsed === null) {
      for (const agent of agentsIn(line)) scan.custom.push(unresolved(agent, command, source, NOT_LITERAL));
      return;
    }
    for (const found of directAssignments(scan.ctx.home, parsed, 0, new Set())) push(scan, found, command, source, null);
  });
}

/** Agents whose variable is assigned somewhere on the line, not merely mentioned. */
function agentsIn(line: string): Agent[] {
  return [...new Set([...line.matchAll(/(CLAUDE_CONFIG_DIR|CODEX_HOME)=/g)].map(m => AGENT_OF[m[1] ?? ""]).filter(a => a !== undefined))];
}

/** The text an alias expands to, with its outer quotes removed; null unless one quoted word closes on this line. */
function aliasBody(rest: string): string | null {
  const quote = rest[0];
  if (quote !== "'" && quote !== '"') return rest;
  const end = rest.indexOf(quote, 1);
  if (end === -1) return null;
  const body = rest.slice(1, end);
  const after = rest.slice(end + 1);
  if (quote === '"' && body.includes("\\")) return null;
  return /^[ \t]*(#.*)?$/s.test(after) ? body : null;
}

/** One line split into simple commands (raw words); null when a quote does not close on the line. */
interface ParsedLine {
  commands: string[][];
  /** Here-document terminators opened on this line, in order; `strip` for `<<-`. */
  heredocs: Array<{ word: string; strip: boolean }>;
  /** Joined by `;`, `&&`, `||`, `|`, `&` or parentheses. */
  joined: boolean;
}

/** Splits a line the way sh does for blanks, quotes, operators and a `#` comment; words keep their quotes. */
function parseLine(line: string): ParsedLine | null {
  const commands: string[][] = [[]];
  const heredocs: ParsedLine["heredocs"] = [];
  let joined = false;
  let skipNext = false;
  let heredoc: boolean | null = null;
  let i = 0;
  while (i < line.length) {
    const c = line[i] ?? "";
    if (c === " " || c === "\t") {
      i++;
      continue;
    }
    if (c === "#") break;
    const op = /^(?:&&|\|\||;;|\d*(?:<<<|<<-?|>>|>&|<&|&>|[<>])|[;|&()])/.exec(line.slice(i))?.[0];
    if (op !== undefined) {
      i += op.length;
      if (/<<-?$/.test(op) && !op.endsWith("<<<")) heredoc = op.endsWith("-");
      else if (/[<>]/.test(op)) skipNext = true;
      else {
        joined = true;
        commands.push([]);
      }
      continue;
    }
    const end = wordEnd(line, i);
    if (end === -1) return null;
    if (heredoc !== null) {
      heredocs.push({ word: unquote(line.slice(i, end)), strip: heredoc });
      heredoc = null;
    } else if (skipNext) skipNext = false;
    else commands[commands.length - 1]?.push(line.slice(i, end));
    i = end;
  }
  return { commands: commands.filter(words => words.length > 0), heredocs, joined };
}

/** Index after the shell word starting at `i`, or -1 when a quote does not close. */
function wordEnd(line: string, i: number): number {
  let j = i;
  while (j < line.length) {
    const c = line[j];
    if (c === " " || c === "\t" || (c !== undefined && /[;&|()<>]/.test(c))) break;
    if (c === "\\") j += 2;
    else if (c === "'") {
      const close = line.indexOf("'", j + 1);
      if (close === -1) return -1;
      j = close + 1;
    } else if (c === '"') {
      let k = j + 1;
      while (k < line.length && line[k] !== '"') k += line[k] === "\\" ? 2 : 1;
      if (k >= line.length) return -1;
      j = k + 1;
    } else j++;
  }
  return Math.min(j, line.length);
}

/** A word with its quotes and backslashes removed; used for command names, never for values. */
function unquote(word: string): string {
  let out = "";
  for (let j = 0; j < word.length; j++) {
    const c = word[j];
    if (c === "\\") out += word[++j] ?? "";
    else if (c === "'") {
      const close = word.indexOf("'", j + 1);
      out += word.slice(j + 1, close);
      j = close;
    } else if (c === '"') {
      let k = j + 1;
      for (; k < word.length && word[k] !== '"'; k++) out += word[k] === "\\" ? word[++k] ?? "" : word[k];
      j = k;
    } else out += c;
  }
  return out;
}

/** The agent a simple command starts, skipping keywords, `exec`, `env` and leading assignments. */
function commandAgent(words: readonly string[]): Agent | null {
  let i = 0;
  while (i < words.length && LEADERS.has(words[i] ?? "")) i++;
  while (i < words.length && (words[i] === "exec" || words[i] === "env" || NAME_EQ.test(words[i] ?? ""))) i++;
  const name = basename(unquote(words[i] ?? ""));
  return name === "claude" || name === "codex" ? name : null;
}

/** How a line changes the nesting of if/while/for/case blocks and `{ }` groups. */
function depthChange(parsed: ParsedLine): number {
  let change = 0;
  for (const words of parsed.commands) {
    let i = 0;
    while (i < words.length && LEADERS.has(words[i] ?? "")) i++;
    const first = words[i];
    if (first === undefined) continue;
    if (OPENERS.has(first) || (first === "function" && words[words.length - 1] === "{")) change++;
    else if (CLOSERS.has(first)) change--;
  }
  return change;
}

interface Found {
  agent: Agent;
  folder: string | null;
  reason: string | null;
}

/**
 * Each CLAUDE_CONFIG_DIR / CODEX_HOME assignment on the line. Only `export VAR=…` alone on a line, or
 * `VAR=… [exec] claude|codex` as one simple command, passes the value on; any other is unresolved.
 */
function directAssignments(home: string, parsed: ParsedLine, depth: number, runs: ReadonlySet<Agent>): Found[] {
  const out: Found[] = [];
  const nested = depth > 0 || parsed.joined || parsed.commands.length !== 1 || depthChange(parsed) !== 0;
  for (const words of parsed.commands) {
    const exported = words[0] === "export" && words.length > 1 && words.slice(1).every(w => NAME_EQ.test(w));
    let i = 0;
    if (words[i] === "exec") i++;
    if (words[i] === "env") i++;
    const first = i;
    while (NAME_EQ.test(words[i] ?? "")) i++;
    const last = i;
    if (words[i] === "exec") i++;
    const command = basename(unquote(words[i] ?? ""));
    const runsAgent = last > first && (command === "claude" || command === "codex") ? command : null;
    for (const [index, word] of words.entries()) {
      const match = ASSIGNED.exec(word);
      const wanted = AGENT_OF[match?.[1] ?? ""];
      if (match === null || wanted === undefined) continue;
      const inPosition = match.index === 0 && (exported ? index > 0 : index >= first && index < last);
      const prefix = match[0];
      if (inPosition && words.some((later, j) => j > index && (exported || j < last) && later.startsWith(prefix))) continue;
      if (nested || !inPosition || (!exported && runsAgent !== wanted)) out.push({ agent: wanted, folder: null, reason: notDirect(wanted) });
      else if (exported && !runs.has(wanted)) out.push({ agent: wanted, folder: null, reason: `does not run ${wanted}` });
      else out.push(resolve(home, wanted, word.slice(match[0].length)));
    }
  }
  return out;
}

function resolve(home: string, agent: Agent, value: string): Found {
  const path = literalPath(home, value);
  if (path === null) return { agent, folder: null, reason: NOT_LITERAL };
  try {
    if (statSync(path).isDirectory()) return { agent, folder: path, reason: null };
    return { agent, folder: null, reason: "not a folder" };
  } catch (e) {
    const code = errorCode(e);
    return { agent, folder: null, reason: code === "ENOENT" || code === "ENOTDIR" ? "folder does not exist" : `folder cannot be read (${code ?? "unknown error"})` };
  }
}

/** The absolute path a whole word spells literally, or null for anything a shell would have to evaluate. */
function literalPath(home: string, word: string): string | null {
  if (word === "" || UNSAFE_CHAR.test(word)) return null;
  let raw = word;
  let expandTilde = true;
  let expandHome = true;
  const quote = word[0];
  if (quote === "'" || quote === '"') {
    if (word.length < 2 || word[word.length - 1] !== quote) return null;
    raw = word.slice(1, -1);
    expandTilde = false;
    expandHome = quote === '"';
  }
  if (/[\\`'"]/.test(raw)) return null;
  if (expandTilde && raw.startsWith("~/")) raw = home + raw.slice(1);
  else if (expandHome && raw.startsWith("$HOME/")) raw = home + raw.slice(5);
  else if (expandHome && raw.startsWith("${HOME}/")) raw = home + raw.slice(7);
  if (raw.includes("$") || raw.includes("~") || !isAbsolute(raw)) return null;
  if (raw.split("/").includes("..")) return null;
  return raw;
}

function unresolved(agent: Agent, command: string | null, source: string, reason: string): CustomPath {
  return { agent, command, folder: null, source, status: "unresolved", sameAs: null, reason };
}

function push(scan: Scan, found: Found, command: string | null, source: string, note: string | null): void {
  if (found.folder === null) {
    scan.custom.push(unresolved(found.agent, command, source, [found.reason ?? NOT_LITERAL, note].filter(r => r !== null).join("; ")));
    return;
  }
  let real: string;
  try {
    real = scan.fs.realpath(found.folder);
  } catch (e) {
    const code = errorCode(e);
    if (code === undefined || !SKIPPABLE.has(code)) throw new RoamrError(`cannot resolve ${found.folder}: ${errorMessage(e)}`);
    scan.skipped.push({ path: source.slice(0, source.lastIndexOf(":")), reason: `folder cannot be read (${code})` });
    return;
  }
  const owner = scan.known.get(real);
  const same = owner !== undefined && owner.agent === found.agent;
  scan.custom.push({ agent: found.agent, command, folder: found.folder, source, status: same ? "same-folder" : "custom", sameAs: same ? owner.name : null, reason: note });
}

function scanPath(scan: Scan): void {
  const seen = new Set<string>();
  for (const dir of pathEntries(scan.ctx.env, scan.ctx.platform)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    let real: string;
    let names: string[];
    try {
      real = realpathSync(dir);
      if (seen.has(real)) continue;
      seen.add(real);
      names = readdirSync(real);
    } catch (e) {
      const code = errorCode(e);
      if (code !== "ENOENT" && code !== "ENOTDIR") scan.skipped.push({ path: dir, reason: `cannot be read (${code ?? "unknown error"})` });
      continue;
    }
    for (const name of names.sort()) {
      if ((!name.startsWith("claude") && !name.startsWith("codex")) || !SAFE_NAME.test(name)) continue;
      scanWrapper(scan, join(dir, name), name);
    }
  }
}

function scanWrapper(scan: Scan, file: string, name: string): void {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_WRAPPER) return;
  } catch (e) {
    const code = errorCode(e);
    if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") scan.skipped.push({ path: file, reason: `cannot be read (${code ?? "unknown error"})` });
    return;
  }
  try {
    scan.fs.access(file, constants.X_OK);
  } catch (e) {
    const code = errorCode(e);
    // EACCES here means not executable, so not a command this shell would run.
    if (code === "EACCES") return;
    if (code === undefined || !SKIPPABLE.has(code)) throw new RoamrError(`cannot check ${file}: ${errorMessage(e)}`);
    scan.skipped.push({ path: file, reason: `cannot be read (${code})` });
    return;
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (e) {
    scan.skipped.push({ path: file, reason: `cannot be read (${errorCode(e) ?? "unknown error"})` });
    return;
  }
  if (bytes.length > MAX_WRAPPER || bytes.includes(0)) return;
  const lines = bytes.toString("utf8").split("\n").map(line => line.replace(/\r$/, ""));
  const parsed = parseScript(lines);
  const runs = new Set<Agent>();
  for (const line of parsed) for (const words of line === "heredoc" ? [] : line?.commands ?? []) {
    const agent = commandAgent(words);
    if (agent !== null) runs.add(agent);
  }
  let depth = 0;
  parsed.forEach((line, index) => {
    const source = `${file}:${index + 1}`;
    if (line === "heredoc") return;
    if (line === null) {
      for (const agent of agentsIn(lines[index] ?? "")) scan.custom.push(unresolved(agent, name, source, NOT_LITERAL));
      return;
    }
    for (const found of directAssignments(scan.ctx.home, line, depth, runs)) {
      push(scan, found, name, source, basename(file) === found.agent ? shadowNote(found.agent) : null);
    }
    depth = Math.max(0, depth + depthChange(line));
  });
}

/** Each line parsed, with here-document bodies and their terminator lines marked "heredoc"; an unterminated one runs to the end. */
function parseScript(lines: readonly string[]): Array<ParsedLine | null | "heredoc"> {
  const out: Array<ParsedLine | null | "heredoc"> = [];
  const pending: ParsedLine["heredocs"] = [];
  for (const line of lines) {
    const open = pending[0];
    if (open !== undefined) {
      if ((open.strip ? line.replace(/^\t+/, "") : line) === open.word) pending.shift();
      out.push("heredoc");
      continue;
    }
    const parsed = parseLine(line);
    out.push(parsed);
    if (parsed !== null) pending.push(...parsed.heredocs);
  }
  return out;
}
