import { errorCode, RoamrError } from "./context.js";
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Ctx } from "./context.js";
import { MAX_PROJECT_NAME, SESSION_ID, encodeProject, profileDir } from "./paths.js";

/** One profile's copy of a session transcript. */
export interface Copy {
  profile: string;
  projectDir: string;
  file: string;
  size: number;
  mtimeMs: number;
  mode: number;
}

export interface Session {
  id: string;
  /** Most recently modified first. */
  copies: Copy[];
  /** The copy that contains every other copy; the most recently modified one when they diverged. */
  newest: Copy;
  diverged: boolean;
}

function listDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch (e) {
    if (errorCode(e) === "ENOENT") return [];
    throw e;
  }
}

function openTranscript(file: string): number {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new RoamrError(`unsafe session path ${file}; expected a private regular transcript`);
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

function readHead(file: string, max: number): string {
  const fd = openTranscript(file);
  try {
    const buf = Buffer.alloc(max);
    const n = readSync(fd, buf, 0, max, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function readTail(file: string, size: number, max: number): string {
  const fd = openTranscript(file);
  try {
    const len = Math.min(size, max);
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, size - len);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function records(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const raw of text.split("\n")) {
    if (raw === "") continue;
    try {
      const value: unknown = JSON.parse(raw);
      if (typeof value === "object" && value !== null) out.push({ ...value });
    } catch {
      // A head or tail slice cuts its first or last line; those fragments are skipped.
    }
  }
  return out;
}

export function transcriptCwd(file: string): string | null {
  for (const r of records(readHead(file, 64 * 1024))) {
    if (typeof r.cwd === "string") return r.cwd;
  }
  return null;
}

type UnsafeCandidate = (path: string, id?: string) => void;

function isSafeDir(path: string, report?: UnsafeCandidate): boolean {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return false;
  if (st.isDirectory()) return true;
  report?.(path);
  return false;
}

function transcriptStat(file: string, id: string, report?: UnsafeCandidate) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st?.isFile() && st.nlink === 1) return st;
  if (st) report?.(file, id);
  return undefined;
}

function sessionId(name: string): string | undefined {
  if (!name.endsWith(".jsonl")) return undefined;
  const id = name.slice(0, -".jsonl".length);
  return SESSION_ID.test(id) ? id : undefined;
}

/** Folders under `<profile>/projects` that hold this cwd's sessions. */
export function projectDirs(ctx: Ctx, profile: string, report?: UnsafeCandidate): string[] {
  const dir = profileDir(ctx, profile);
  const root = join(dir, "projects");
  if (!isSafeDir(dir, report) || !isSafeDir(root, report)) return [];
  const encoded = encodeProject(ctx.cwd);
  if (encoded.length <= MAX_PROJECT_NAME) {
    const candidate = join(root, encoded);
    return isSafeDir(candidate, report) ? [candidate] : [];
  }
  const prefix = encoded.slice(0, MAX_PROJECT_NAME);
  return listDir(root)
    .filter(name => name.length > MAX_PROJECT_NAME && name.startsWith(prefix))
    .map(name => join(root, name))
    .filter(candidate => isSafeDir(candidate, report) && listDir(candidate).some(name => {
      const id = sessionId(name);
      const file = join(candidate, name);
      return id !== undefined && transcriptStat(file, id, report) !== undefined && transcriptCwd(file) === ctx.cwd;
    }));
}

/** This folder's private session transcripts, newest first. */
export function findSessions(ctx: Ctx, profiles: string[], requested?: string | null): Session[] {
  const byId = new Map<string, Copy[]>();
  let unsafeDirectory: string | undefined;
  const report: UnsafeCandidate = (path, id) => {
    if (!requested) return;
    if (id === requested) throw new RoamrError(`unsafe session path ${path}; expected a private regular transcript`);
    if (id === undefined) unsafeDirectory ??= path;
  };
  for (const profile of profiles) {
    for (const projectDir of projectDirs(ctx, profile, report)) {
      for (const name of listDir(projectDir)) {
        const id = sessionId(name);
        if (!id || (requested && id !== requested)) continue;
        const file = join(projectDir, name);
        const st = transcriptStat(file, id, report);
        if (!st) continue;
        const copy: Copy = { profile, projectDir, file, size: st.size, mtimeMs: st.mtimeMs, mode: st.mode };
        byId.set(id, [...(byId.get(id) ?? []), copy]);
      }
    }
  }
  if (requested && unsafeDirectory && !byId.has(requested)) {
    throw new RoamrError(`unsafe session path ${unsafeDirectory}; cannot search for ${requested} through this directory`);
  }
  const sessions: Session[] = [];
  for (const [id, copies] of byId) {
    copies.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const [latest] = copies;
    if (latest === undefined) continue;
    // Reopening a session touches its file and appends bookkeeping lines without new turns,
    // so content decides which copy is newest, not mtime.
    const fullest =
      copies.find((c) => copies.every((o) => o === c || isPrefix(o, c))) ??
      copies.find((c) => copies.every((o) => o === c || turnsAfter(o, commonPrefix(o, c)) === 0));
    sessions.push({ id, copies, newest: fullest ?? latest, diverged: fullest === undefined });
  }
  return sessions.sort((a, b) => (b.copies[0]?.mtimeMs ?? 0) - (a.copies[0]?.mtimeMs ?? 0));
}

function promptText(r: Record<string, unknown>): string | null {
  if (r.type !== "user" || r.isMeta === true || r.isSidechain === true) return null;
  const message = r.message;
  if (typeof message !== "object" || message === null || !("content" in message)) return null;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (typeof block === "object" && block !== null && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
      return block.text;
    }
  }
  return null;
}

function isTypedPrompt(text: string): boolean {
  const t = text.trimStart();
  return t !== "" && !t.startsWith("<");
}

/** Session title: the user's or Claude Code's title, else the first typed prompt. */
export function sessionTitle(copy: Copy): string | null {
  const tail = records(readTail(copy.file, copy.size, 256 * 1024));
  const head = records(readHead(copy.file, 256 * 1024));
  for (const key of ["customTitle", "aiTitle"] as const) {
    const type = key === "customTitle" ? "custom-title" : "ai-title";
    const found = [...head, ...tail].filter((r) => r.type === type && typeof r[key] === "string").pop();
    if (found !== undefined) return found[key] as string;
  }
  for (const r of head) {
    const text = promptText(r);
    if (text !== null && isTypedPrompt(text)) return text.replace(/\s+/g, " ").trim().slice(0, 80);
  }
  return null;
}

/** Prompts the user typed, and lines that are not JSON; reads the whole transcript. */
export async function countPrompts(file: string): Promise<{ prompts: number; unreadable: number }> {
  let prompts = 0;
  let unreadable = 0;
  const lines = createInterface({ input: createReadStream(file, { fd: openTranscript(file), autoClose: true }), crlfDelay: Infinity });
  for await (const raw of lines) {
    if (!raw.includes('"type":"user"')) continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      unreadable++;
      continue;
    }
    if (typeof value !== "object" || value === null) continue;
    const text = promptText({ ...value });
    if (text !== null && isTypedPrompt(text)) prompts++;
  }
  return { prompts, unreadable };
}

/** True when the last byte is not a newline, as while Claude Code is still writing. */
export function endsMidLine(copy: Copy): boolean {
  if (copy.size === 0) return false;
  return readTail(copy.file, copy.size, 1) !== "\n";
}

/** Byte length of the whole lines two transcripts share from the start. */
export function commonPrefix(a: Copy, b: Copy): number {
  const fa = openTranscript(a.file);
  let fb: number | undefined;
  try {
    fb = openTranscript(b.file);
    const chunk = 1024 * 1024;
    const bufA = Buffer.alloc(chunk);
    const bufB = Buffer.alloc(chunk);
    let lastNewline = 0;
    for (let pos = 0; ; pos += chunk) {
      const na = readSync(fa, bufA, 0, chunk, pos);
      const nb = readSync(fb, bufB, 0, chunk, pos);
      const n = Math.min(na, nb);
      let i = 0;
      while (i < n && bufA[i] === bufB[i]) {
        if (bufA[i] === 0x0a) lastNewline = pos + i + 1;
        i++;
      }
      if (i < chunk || na !== nb) return lastNewline;
    }
  } finally {
    closeSync(fa);
    if (fb !== undefined) closeSync(fb);
  }
}

/** Conversation turns (user and assistant records) in a transcript after byte `offset`. */
export function turnsAfter(copy: Copy, offset: number): number {
  if (offset >= copy.size) return 0;
  const fd = openTranscript(copy.file);
  try {
    const buf = Buffer.alloc(copy.size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    let turns = 0;
    for (const r of records(buf.toString("utf8"))) {
      if (r.type === "user" || r.type === "assistant") turns++;
    }
    return turns;
  } finally {
    closeSync(fd);
  }
}

/** True when `shorter` is byte for byte the start of `longer`. */
export function isPrefix(shorter: Copy, longer: Copy): boolean {
  if (shorter.size > longer.size) return false;
  const a = openTranscript(shorter.file);
  let b: number | undefined;
  try {
    b = openTranscript(longer.file);
    const chunk = 1024 * 1024;
    const bufA = Buffer.alloc(chunk);
    const bufB = Buffer.alloc(chunk);
    for (let pos = 0; pos < shorter.size; pos += chunk) {
      const len = Math.min(chunk, shorter.size - pos);
      if (readSync(a, bufA, 0, len, pos) !== len || readSync(b, bufB, 0, len, pos) !== len) return false;
      if (!bufA.subarray(0, len).equals(bufB.subarray(0, len))) return false;
    }
    return true;
  } finally {
    closeSync(a);
    if (b !== undefined) closeSync(b);
  }
}

export interface Running {
  profile: string;
  detail: string;
}

type PidState = "running" | "gone";

function normalizeDate(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** ps's lstart format, which Claude Code records in UTC: "Wed Oct 14 11:10:49 2026". */
const LSTART = /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/;

/** Whether `pid` is still the process recorded as started at `procStart`. Anything uncertain counts as running. */
export function pidState(pid: number, procStart: unknown): PidState {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (errorCode(e) === "ESRCH") return "gone";
  }
  const recorded = typeof procStart === "string" ? normalizeDate(procStart) : "";
  if (!LSTART.test(recorded)) return "running";
  let started: string;
  try {
    started = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { PATH: "/bin:/usr/bin", TZ: "UTC", LC_ALL: "C" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    // ps failed, or the process exited after the kill check; a retry settles it.
    return "running";
  }
  const actual = normalizeDate(started);
  if (!LSTART.test(actual)) return "running";
  return actual === recorded ? "running" : "gone";
}

const FINISHED_JOB_STATES = new Set(["done", "failed", "error", "cancelled", "canceled", "stopped", "killed", "exited"]);

function readJson(path: string): Record<string, unknown> | "unreadable" {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (errorCode(e) === "ENOENT") return {};
    throw e;
  }
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? { ...value } : "unreadable";
  } catch {
    return text.includes("sessionId") ? "unreadable" : {};
  }
}

/** Native registration becomes visible after the new process takes ownership of its session. */
export function registered(ctx: Ctx, profile: string, pid: number, id: string | null): boolean {
  const record = readJson(join(profileDir(ctx, profile), "sessions", `${pid}.json`));
  return record !== "unreadable" && typeof record.sessionId === "string" &&
    SESSION_ID.test(record.sessionId) && (id === null || record.sessionId === id);
}

/** Where session `id` is still running, if anywhere: an interactive process or a background job. */
export function findRunning(ctx: Ctx, profiles: string[], id: string): Running | null {
  for (const profile of profiles) {
    const dir = profileDir(ctx, profile);
    const sessionsDir = join(dir, "sessions");
    for (const name of listDir(sessionsDir)) {
      if (!/^\d+\.json$/.test(name)) continue;
      const path = join(sessionsDir, name);
      const data = readJson(path);
      if (data === "unreadable") {
        if (readFileSync(path, "utf8").includes(id)) return { profile, detail: `${path} mentions it and is unreadable` };
        continue;
      }
      if (data.sessionId !== id) continue;
      const pid = Number(name.slice(0, -".json".length));
      if (pidState(pid, data.procStart) === "running") return { profile, detail: `pid ${pid}` };
    }
    const jobsDir = join(dir, "jobs");
    for (const job of listDir(jobsDir)) {
      if (!statSync(join(jobsDir, job)).isDirectory()) continue;
      const path = join(jobsDir, job, "state.json");
      const data = readJson(path);
      if (data === "unreadable") {
        if (readFileSync(path, "utf8").includes(id)) return { profile, detail: `${path} mentions it and is unreadable` };
        continue;
      }
      if (data.sessionId !== id && data.resumeSessionId !== id) continue;
      const state = typeof data.state === "string" ? data.state : "unknown";
      if (!FINISHED_JOB_STATES.has(state)) return { profile, detail: `background job ${job}, state '${state}'` };
    }
  }
  return null;
}

/** Files under a folder, counted recursively; 0 when it does not exist. */
export function countFiles(dir: string): number {
  try {
    return readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).length;
  } catch (e) {
    if (errorCode(e) === "ENOENT") return 0;
    throw e;
  }
}
