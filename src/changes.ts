import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  openSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Ctx } from "./context.js";
import { errorCode, errorMessage, RoamrError } from "./context.js";
import { editCodexSettings, readCodexFile, validCodexSettings, type CodexSettings } from "./codex-settings.js";
import { paint } from "./output.js";
import { roamrHome } from "./paths.js";
import { readOrNull } from "./shell.js";

export type Change =
  | ({ kind: "codex-settings"; path: string } & CodexSettings)
  | { kind: "file"; path: string; before: string | null; after: string; mode?: number }
  | { kind: "mkdir"; path: string }
  | { kind: "symlink"; path: string; target: string };

type StepState = "pending" | "done" | "undone" | "kept";

export interface Step {
  kind: Change["kind"];
  /** For files, the real path written (an rc symlink is followed). */
  path: string;
  target?: string;
  backup: string | null;
  afterHash?: string;
  settings?: CodexSettings;
  afterMode?: number;
  realParent?: string;
  state: StepState;
}

export interface SetupScope {
  runtime: string;
  profile: string;
  retainedPaths?: string[];
}

export interface Journal {
  setup?: SetupScope;
  version: 1;
  command: string;
  createdAt: string;
  state: "applying" | "applied" | "undone";
  steps: Step[];
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Lines of a small diff: unchanged head and tail kept as context, the middle as -/+. */
export function lineDiff(before: string, after: string): string[] {
  const a = before === "" ? [] : before.replace(/\n$/, "").split("\n");
  const b = after === "" ? [] : after.replace(/\n$/, "").split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const context = 2;
  const out: string[] = [];
  if (head > context) out.push(`  … ${head - context} unchanged lines`);
  for (const l of a.slice(Math.max(0, head - context), head)) out.push(`  ${l}`);
  for (const l of a.slice(head, a.length - tail)) out.push(`- ${l}`);
  for (const l of b.slice(head, b.length - tail)) out.push(`+ ${l}`);
  for (const l of a.slice(a.length - tail, a.length - tail + context)) out.push(`  ${l}`);
  if (tail > context) out.push(`  … ${tail - context} unchanged lines`);
  return out;
}

export function describeChange(ctx: Ctx, c: Change): string[] {
  switch (c.kind) {
    case "codex-settings":
      return [`set ${c.fields.map(f => f.key).join(", ")} in ${c.path}`];
    case "mkdir":
      return [`${paint(ctx, "bold", "create folder")} ${c.path}`];
    case "symlink":
      return [`${paint(ctx, "bold", "link")} ${c.path} → ${c.target}`];
    case "file": {
      const head = `${paint(ctx, "bold", c.before === null ? "create" : "edit")} ${c.path}`;
      const diff = lineDiff(c.before ?? "", c.after).map((l) =>
        l.startsWith("+ ") ? paint(ctx, "green", l) : l.startsWith("- ") ? paint(ctx, "red", l) : paint(ctx, "dim", l),
      );
      return [head, ...diff.map((l) => `    ${l}`)];
    }
  }
}

export function writeAtomic(path: string, content: string, mode: number, preserveMode = false, beforeRename?: () => void): void {
  const tmp = `${path}.roamr-tmp-${randomUUID()}`;
  const fd = openSync(tmp, "wx", mode);
  try {
    try {
      writeFileSync(fd, content);
      if (preserveMode) fchmodSync(fd, mode);
    } finally {
      closeSync(fd);
    }
    beforeRename?.();
    renameSync(tmp, path);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
}

function requireCurrentConfig(path: string, before: string | null, mode: number): void {
  const current = readCodexFile(path);
  if (current.text !== before || current.mode !== mode) throw new RoamrError(`${path} changed while processing settings; review and retry`);
}

function realTarget(path: string): string {
  return existsSync(path) ? realpathSync(path) : path;
}

function physicalParent(path: string): string {
  return existsSync(path) ? realpathSync(path) : join(physicalParent(dirname(path)), basename(path));
}

function saveJournal(runDir: string, journal: Journal): void {
  writeAtomic(join(runDir, "journal.json"), `${JSON.stringify(journal, null, 2)}\n`, 0o600);
}

export function runsDir(ctx: Ctx): string {
  return join(roamrHome(ctx), "runs");
}

/** Serializes setup and undo through any interactive login or transfer. */
export async function withSetupLock<T>(ctx: Ctx, run: () => T | Promise<T>): Promise<T> {
  const root = roamrHome(ctx);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = join(root, "onboarding.lock");
  try {
    writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (errorCode(e) === "EEXIST") {
      throw new RoamrError(`setup or undo is in progress; check the PID in ${path}. If that process has exited, remove the stale lock and retry`);
    }
    throw e;
  }
  try {
    return await run();
  } finally {
    unlinkSync(path);
  }
}

function latestRunStamp(ctx: Ctx): string | undefined {
  try {
    return readdirSync(runsDir(ctx)).filter(name => /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(name)).sort().at(-1);
  } catch (e) {
    if (errorCode(e) === "ENOENT") return undefined;
    throw e;
  }
}

/** The planned journal location; reserving it is deferred until apply. */
export function nextRunDir(ctx: Ctx): string {
  const latest = latestRunStamp(ctx);
  let time = ctx.now();
  if (latest) {
    const iso = latest.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/, "T$1:$2:$3.$4Z");
    time = Math.max(time, Date.parse(iso) + 1);
  }
  return join(runsDir(ctx), new Date(time).toISOString().replace(/[:.]/g, "-"));
}

/** Applies changes in order, journaling each step before it runs and backing up what it replaces. */
export function applyChanges(ctx: Ctx, command: string, changes: Change[], setup?: SetupScope, runDir = nextRunDir(ctx)): string {
  const latest = latestRunStamp(ctx);
  if (latest && basename(runDir) <= latest) throw new RoamrError("another setup started after preview; rerun init to review the latest state");
  mkdirSync(runsDir(ctx), { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { mode: 0o700 });
  mkdirSync(join(runDir, "backup"), { mode: 0o700 });
  const journal: Journal = { version: 1, command, setup, createdAt: new Date(ctx.now()).toISOString(), state: "applying", steps: [] };
  changes.forEach((c, i) => {
    let settingsWrite: { before: string | null; after: string; mode: number } | undefined;
    const step: Step = { kind: c.kind, path: c.kind === "file" ? realTarget(c.path) : c.path, backup: null, state: "pending" };
    step.realParent = physicalParent(dirname(step.path));
    if (c.kind === "file") {
      if (readOrNull(step.path) !== c.before || (c.before === null && lstatSync(c.path, { throwIfNoEntry: false }))) {
        throw new RoamrError(`${c.path} changed after preview; rerun init to review it`);
      }
    } else if (c.kind === "codex-settings") {
      const { text, mode } = readCodexFile(c.path);
      const after = editCodexSettings(text, c, c.path);
      if (after === null) throw new RoamrError(`applying settings would remove ${c.path}`);
      settingsWrite = { before: text, after, mode };
      step.settings = { created: c.created, fields: c.fields };
    } else if (lstatSync(c.path, { throwIfNoEntry: false })) {
      throw new RoamrError(`${c.path} already exists; rerun init to review it`);
    }
    journal.steps.push(step);
    if (c.kind === "file") {
      step.afterHash = sha(c.after);
      // Windows file modes do not carry these bits, so only the content hash guards undo there.
      if (c.mode !== undefined && ctx.platform !== "win32") step.afterMode = c.mode & ~process.umask();
      if (existsSync(step.path)) {
        step.backup = join(runDir, "backup", String(i));
        copyFileSync(step.path, step.backup);
      }
    }
    if (c.kind === "symlink") step.target = c.target;
    saveJournal(runDir, journal);
    switch (c.kind) {
      case "codex-settings": {
        if (!settingsWrite) throw new RoamrError(`missing settings change for ${c.path}`);
        const { before, after, mode } = settingsWrite;
        writeAtomic(c.path, after, mode, before !== null, () => requireCurrentConfig(c.path, before, mode));
        break;
      }
      case "file": {
        const mode = c.mode ?? (existsSync(step.path) ? statSync(step.path).mode & 0o777 : 0o644);
        mkdirSync(dirname(step.path), { recursive: true });
        writeAtomic(step.path, c.after, mode);
        break;
      }
      case "mkdir":
        mkdirSync(c.path, { mode: 0o700 });
        break;
      case "symlink":
        symlinkSync(c.target, c.path);
        break;
    }
    step.state = "done";
    saveJournal(runDir, journal);
  });
  journal.state = "applied";
  saveJournal(runDir, journal);
  return runDir;
}

export interface UndoOutcome {
  path: string;
  outcome: "undone" | "kept" | "refused" | "skipped";
  why?: string;
}

function isStep(v: unknown): v is Step {
  if (typeof v !== "object" || v === null) return false;
  const step: Record<string, unknown> = { ...v };
  const kindOk =
    (step.kind === "codex-settings" && step.backup === null && typeof step.path === "string" && basename(step.path) === "config.toml" && validCodexSettings(step.settings)) ||
    (step.kind === "file" && typeof step.afterHash === "string") ||
    (step.kind === "symlink" && typeof step.target === "string") ||
    step.kind === "mkdir";
  return (
    kindOk &&
    (step.realParent === undefined || (typeof step.realParent === "string" && isAbsolute(step.realParent))) &&
    (step.afterMode === undefined || (typeof step.afterMode === "number" && Number.isInteger(step.afterMode) && step.afterMode >= 0 && step.afterMode <= 0o777)) &&
    typeof step.path === "string" &&
    isAbsolute(step.path) &&
    (step.backup === null || typeof step.backup === "string") &&
    ["pending", "done", "undone", "kept"].includes(String(step.state))
  );
}

function isSetupScope(v: unknown): v is SetupScope {
  return typeof v === "object" && v !== null
    && "runtime" in v && typeof v.runtime === "string" && /^[a-z0-9_-]+$/.test(v.runtime)
    && "profile" in v && typeof v.profile === "string" && /^[A-Za-z0-9_-]+$/.test(v.profile)
    && (!("retainedPaths" in v) || (Array.isArray(v.retainedPaths) && v.retainedPaths.every(p => typeof p === "string" && isAbsolute(p))));
}

/** A journal read back from disk; it drives deletions, so anything unexpected is an error. */
function parseJournal(text: string, path: string): Journal {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new RoamrError(`${path} is not valid JSON: ${errorMessage(e)}`);
  }
  if (
    typeof v === "object" &&
    v !== null &&
    "version" in v &&
    v.version === 1 &&
    (!("setup" in v) || isSetupScope(v.setup)) &&
    "command" in v &&
    typeof v.command === "string" &&
    "createdAt" in v &&
    typeof v.createdAt === "string" &&
    "state" in v &&
    (v.state === "applying" || v.state === "applied" || v.state === "undone") &&
    "steps" in v &&
    Array.isArray(v.steps) &&
    v.steps.every(isStep)
  ) {
    return { version: 1, setup: "setup" in v && isSetupScope(v.setup) ? v.setup : undefined, command: v.command, createdAt: v.createdAt, state: v.state, steps: v.steps };
  }
  throw new RoamrError(`${path} is not a roamr journal roamr can undo; leaving it untouched`);
}

/** The newest run not fully undone, if any. */
export function lastRun(ctx: Ctx): { dir: string; journal: Journal } | null {
  const root = runsDir(ctx);
  let names: string[];
  try {
    names = readdirSync(root).sort().reverse();
  } catch (e) {
    if (errorCode(e) === "ENOENT") return null;
    throw e;
  }
  for (const name of names) {
    const path = join(root, name, "journal.json");
    const text = readOrNull(path);
    if (text === null) continue;
    const journal = parseJournal(text, path);
    if (journal.state !== "undone") return { dir: join(root, name), journal };
  }
  return null;
}

function inspectStep(step: Step, removed: Set<string>, setup?: SetupScope, applySettings = false): UndoOutcome & { settingsAction?: string } {
  const path = step.path;
  if (step.realParent && physicalParent(dirname(path)) !== step.realParent) {
    return { path, outcome: "refused", why: "its parent folder now points elsewhere" };
  }
  if (step.kind === "codex-settings") {
    if (!step.settings) throw new RoamrError(`missing settings in the journal for ${path}`);
    try {
      const { text, mode } = readCodexFile(path);
      const edited = editCodexSettings(text, step.settings, path, true);
      if (text === edited) return { path, outcome: "skipped", why: "settings already restored" };
      if (applySettings) {
        if (edited === null) {
          requireCurrentConfig(path, text, mode);
          unlinkSync(path);
        } else {
          writeAtomic(path, edited, mode, true, () => requireCurrentConfig(path, text, mode));
        }
      }
      return { path, outcome: "undone", settingsAction: edited === null ? "remove" : `restore fields (${step.settings.fields.map(f => f.key).join(", ")})` };
    } catch (error) {
      if (error instanceof RoamrError) return { path, outcome: "refused", why: error.message };
      throw error;
    }
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (step.kind === "file") {
    if (stat && !stat.isFile()) return { path, outcome: "refused", why: "it is no longer the file roamr wrote" };
    const current = stat ? readFileSync(path, "utf8") : null;
    if (current === null || sha(current) !== step.afterHash) {
      if (step.state === "pending" && (current === null || (step.backup && current === readFileSync(step.backup, "utf8")))) {
        return { path, outcome: "skipped", why: "was never written" };
      }
      return { path, outcome: "refused", why: current === null ? "it was deleted since" : "it changed since roamr wrote it" };
    }
    if (stat && step.afterMode !== undefined && (stat.mode & 0o777) !== step.afterMode) {
      return { path, outcome: "refused", why: "its permissions changed since roamr wrote it" };
    }
    if (step.backup && !lstatSync(step.backup, { throwIfNoEntry: false })?.isFile()) {
      return { path, outcome: "refused", why: "its backup is missing or was replaced" };
    }
  } else if (!stat) {
    return { path, outcome: "skipped", why: "already gone" };
  } else if (step.kind === "symlink") {
    if (!stat.isSymbolicLink() || readlinkSync(path) !== step.target) {
      return { path, outcome: "refused", why: "it is no longer the link roamr made" };
    }
  } else {
    if (!stat.isDirectory()) return { path, outcome: "refused", why: "it is no longer the folder roamr made" };
    if (setup?.retainedPaths?.includes(path)) return { path, outcome: "kept", why: "profile data" };
    if (readdirSync(path).some(name => !removed.has(join(path, name)))) {
      const why = setup ? "it contains user files" : `it holds files added after init, such as a login. Sign out first (CLAUDE_CONFIG_DIR=${path} claude auth logout), then delete the folder yourself`;
      return { path, outcome: "kept", why };
    }
  }
  return { path, outcome: "undone" };
}

export function previewUndo(journal: Journal): Array<UndoOutcome & { action: string }> {
  const removed = new Set<string>();
  const preview = [];
  for (const step of [...journal.steps].reverse()) {
    if (step.state === "undone" || step.state === "kept") continue;
    const result = inspectStep(step, removed, journal.setup);
    let action: string = result.outcome;
    if (result.outcome === "undone") {
      if (step.kind === "codex-settings" ? result.settingsAction === "remove" : !step.backup) removed.add(step.path);
      if (result.settingsAction) action = result.settingsAction;
      else if (step.kind === "mkdir") action = "remove folder";
      else if (step.kind === "symlink") action = "remove link";
      else action = step.backup ? "restore" : "remove";
    }
    preview.push({ ...result, action });
  }
  for (const path of journal.setup?.retainedPaths ?? []) {
    if (!preview.some(item => item.path === path)) preview.push({ path, outcome: "kept" as const, action: "kept", why: "profile data" });
  }
  return preview;
}

function undoStep(step: Step, setup?: SetupScope): UndoOutcome {
  const result = inspectStep(step, new Set(), setup, true);
  if (result.outcome !== "undone" || step.kind === "codex-settings") return result;
  if (step.kind === "mkdir") rmdirSync(step.path);
  else if (step.backup) writeAtomic(step.path, readFileSync(step.backup, "utf8"), statSync(step.backup).mode & 0o777);
  else unlinkSync(step.path);
  return result;
}

/** Takes back the newest run that is not undone yet, newest step first. */
export function undoLastRun(ctx: Ctx, previewedDir?: string): { dir: string; command: string; outcomes: UndoOutcome[] } {
  const run = lastRun(ctx);
  if (run === null) throw new RoamrError("nothing to undo: no roamr init run on record");
  if (previewedDir && run.dir !== previewedDir) throw new RoamrError("the most recent setup changed during preview; rerun roamr undo");
  const outcomes: UndoOutcome[] = [];
  for (const step of [...run.journal.steps].reverse()) {
    if (step.state === "undone" || step.state === "kept") continue;
    const result = undoStep(step, run.journal.setup);
    outcomes.push(result);
    if (result.outcome === "undone" || result.outcome === "skipped") step.state = "undone";
    if (result.outcome === "kept") step.state = "kept";
    saveJournal(run.dir, run.journal);
  }
  if (outcomes.every((o) => o.outcome !== "refused")) run.journal.state = "undone";
  saveJournal(run.dir, run.journal);
  return { dir: run.dir, command: run.journal.command, outcomes };
}
