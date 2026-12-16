import { accessSync, constants, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { pathEntries } from "./claude.js";
import { errorCode, type Ctx } from "./context.js";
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

const AGENT_OF: Record<string, Agent> = { CLAUDE_CONFIG_DIR: "claude", CODEX_HOME: "codex" };
const MAX_WRAPPER = 64 * 1024;
const SAFE_NAME = /^[A-Za-z0-9_.+-]{1,64}$/;
const ASSIGNMENT = /(?:^|[\s;&|({])(?:export\s+)?(CLAUDE_CONFIG_DIR|CODEX_HOME)=/g;
const RUNS = /(?:^|[\s;&|({])['"]?(?:[^\s'"=]*\/)?(claude|codex)['"]?(?=$|[\s;&|)])/g;
const WORD_END = /[\s;&|)<>]/;
const NOT_LITERAL = "not a literal path";
const shadowNote = (agent: Agent): string => `also replaces the ${agent} roamr runs`;

/** Profiles whose CLAUDE_CONFIG_DIR / CODEX_HOME is set by a PATH wrapper or a startup-file alias. Never runs either. */
export function scanCustomPaths(ctx: Ctx): { custom: CustomPath[]; skipped: ScanSkipped[] } {
  if (ctx.platform === "win32") return { custom: [], skipped: [{ path: null, reason: "not supported on Windows" }] };
  const custom: CustomPath[] = [];
  const skipped: ScanSkipped[] = [];
  const known = knownFolders(ctx.home);
  const shell = detectShell(ctx.env);
  if (shell === null) skipped.push({ path: null, reason: "shell unknown; startup files not scanned" });
  else {
    let files: string[] = [];
    try {
      files = startupFiles(ctx, shell);
    } catch (e) {
      skipped.push({ path: null, reason: `startup files cannot be listed (${errorCode(e) ?? "unknown error"})` });
    }
    for (const file of files) scanStartupFile(ctx, file, known, custom, skipped);
  }
  scanPath(ctx, known, custom, skipped);
  return { custom, skipped };
}

function knownFolders(home: string): Map<string, { agent: Agent; name: string }> {
  const known = new Map<string, { agent: Agent; name: string }>();
  for (const agent of ["claude", "codex"] as const) {
    for (const found of findProfileFolders(home, agent, () => undefined).found) {
      if (found.linkOf !== null) continue;
      try {
        known.set(realpathSync(found.dir), { agent, name: found.name });
      } catch (e) {
        if (errorCode(e) !== "ENOENT") throw e;
      }
    }
  }
  return known;
}

function readText(path: string, skipped: ScanSkipped[]): string | null {
  try {
    if (!statSync(path).isFile()) {
      skipped.push({ path, reason: "not a regular file" });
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

function scanStartupFile(ctx: Ctx, file: string, known: ReturnType<typeof knownFolders>, custom: CustomPath[], skipped: ScanSkipped[]): void {
  const text = readText(file, skipped);
  if (text === null) return;
  const block = blockLines(text);
  text.split("\n").forEach((line, index) => {
    if (block !== null && index >= block.from && index < block.to) return;
    if (!line.includes("CLAUDE_CONFIG_DIR") && !line.includes("CODEX_HOME")) return;
    const alias = /^\s*alias\s+(?:-\S+\s+)*([^\s='"]+)(=|\s+)(.*)$/.exec(line);
    if (alias === null) return;
    const name = alias[1] ?? "";
    const body = aliasBody(alias[3] ?? "");
    const source = `${file}:${index + 1}`;
    const command = SAFE_NAME.test(name) ? name : null;
    if (body === null) {
      for (const agent of agentsIn(line)) custom.push(unresolved(agent, command, source, NOT_LITERAL));
      return;
    }
    const runs = runAgents(body);
    for (const found of assignments(ctx, body)) {
      if (runs.has(found.agent)) custom.push(classify(found, command, source, known, null));
    }
  });
}

/** Agents whose variable is assigned somewhere on the line, not merely mentioned. */
function agentsIn(line: string): Agent[] {
  return [...new Set([...line.matchAll(/(?:^|[^\w$])(CLAUDE_CONFIG_DIR|CODEX_HOME)=/g)].map(m => AGENT_OF[m[1] ?? ""]).filter(a => a !== undefined))];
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
  return /^\s*(#.*)?$/.test(after) ? body : null;
}

function runAgents(text: string): Set<Agent> {
  return new Set([...text.matchAll(RUNS)].map(m => m[1] as Agent));
}

interface Assignment {
  agent: Agent;
  folder: string | null;
  reason: string | null;
}

/** Each CLAUDE_CONFIG_DIR / CODEX_HOME assignment in `text`, resolved to an existing folder or a reason. */
function assignments(ctx: Ctx, text: string): Assignment[] {
  const out: Assignment[] = [];
  for (const match of text.matchAll(ASSIGNMENT)) {
    const agent = AGENT_OF[match[1] ?? ""];
    if (agent === undefined) continue;
    const path = literalPath(ctx.home, text.slice(match.index + match[0].length));
    if (path === null) {
      out.push({ agent, folder: null, reason: NOT_LITERAL });
      continue;
    }
    try {
      if (statSync(path).isDirectory()) out.push({ agent, folder: path, reason: null });
      else out.push({ agent, folder: null, reason: "not a folder" });
    } catch (e) {
      const code = errorCode(e);
      out.push({ agent, folder: null, reason: code === "ENOENT" || code === "ENOTDIR" ? "folder does not exist" : `folder cannot be read (${code ?? "unknown error"})` });
    }
  }
  return out;
}

/** The absolute path a value spells literally, or null for anything a shell would have to evaluate. */
function literalPath(home: string, value: string): string | null {
  let raw: string;
  let expandTilde = false;
  let expandHome = false;
  const quote = value[0];
  if (quote === "'" || quote === '"') {
    const end = value.indexOf(quote, 1);
    if (end === -1) return null;
    const after = value[end + 1];
    if (after !== undefined && !WORD_END.test(after)) return null;
    raw = value.slice(1, end);
    expandHome = quote === '"';
  } else {
    const end = value.search(WORD_END);
    raw = end === -1 ? value : value.slice(0, end);
    expandTilde = true;
    expandHome = true;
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

function classify(found: Assignment, command: string | null, source: string, known: ReturnType<typeof knownFolders>, note: string | null): CustomPath {
  if (found.folder === null) return unresolved(found.agent, command, source, [found.reason ?? NOT_LITERAL, note].filter(r => r !== null).join("; "));
  const owner = known.get(realpathSync(found.folder));
  if (owner !== undefined && owner.agent === found.agent) {
    return { agent: found.agent, command, folder: found.folder, source, status: "same-folder", sameAs: owner.name, reason: note };
  }
  return { agent: found.agent, command, folder: found.folder, source, status: "custom", sameAs: null, reason: note };
}

function scanPath(ctx: Ctx, known: ReturnType<typeof knownFolders>, custom: CustomPath[], skipped: ScanSkipped[]): void {
  const seen = new Set<string>();
  for (const dir of pathEntries(ctx.env, ctx.platform)) {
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
      if (code !== "ENOENT" && code !== "ENOTDIR") skipped.push({ path: dir, reason: `cannot be read (${code ?? "unknown error"})` });
      continue;
    }
    for (const name of names.sort()) {
      if ((!name.startsWith("claude") && !name.startsWith("codex")) || !SAFE_NAME.test(name)) continue;
      scanWrapper(join(dir, name), name, known, ctx, custom, skipped);
    }
  }
}

function scanWrapper(file: string, name: string, known: ReturnType<typeof knownFolders>, ctx: Ctx, custom: CustomPath[], skipped: ScanSkipped[]): void {
  let bytes: Buffer;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_WRAPPER) return;
  } catch (e) {
    const code = errorCode(e);
    if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") skipped.push({ path: file, reason: `cannot be read (${code ?? "unknown error"})` });
    return;
  }
  try {
    accessSync(file, constants.X_OK);
  } catch (e) {
    if (errorCode(e) === "EACCES") return;
    throw e;
  }
  try {
    bytes = readFileSync(file);
  } catch (e) {
    skipped.push({ path: file, reason: `cannot be read (${errorCode(e) ?? "unknown error"})` });
    return;
  }
  if (bytes.length > MAX_WRAPPER || bytes.includes(0)) return;
  const lines = bytes.toString("utf8").split("\n").map(l => (/^\s*#/.test(l) ? "" : l));
  const runs = runAgents(lines.join("\n"));
  const base = basename(file);
  lines.forEach((line, index) => {
    for (const found of assignments(ctx, line)) {
      if (!runs.has(found.agent)) continue;
      const note = base === found.agent ? shadowNote(found.agent) : null;
      custom.push(classify(found, name, `${file}:${index + 1}`, known, note));
    }
  });
}
