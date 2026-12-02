import { lstatSync, readFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import type { Change } from "./changes.js";
import { errorCode, errorMessage, RoamrError, type Ctx } from "./context.js";
import { ME, profileDir, roamrHome } from "./paths.js";
import { readOrNull } from "./shell.js";

/** What a Claude profile takes from the main setup: the main instructions, and claude.ai account sync. */
export interface Inheritance {
  md: boolean;
  sync: boolean;
}

export const DEFAULT_INHERITANCE: Inheritance = { md: false, sync: true };

/** The settings roamr writes to turn off claude.ai account sync in a profile. */
export const SYNC_OFF: Readonly<Record<string, boolean>> = {
  syncClaudeAiSkills: false,
  syncClaudeAiPlugins: false,
  disableClaudeAiConnectors: true,
};

/** Claude Code matches these with picomatch; a one-character class keeps each literal. */
function globLiteral(path: string): string {
  return path.replace(/[()[\]{}*?!]/g, c => `[${c}]`);
}

/** claudeMdExcludes entries that keep the default profile's instructions out of another profile. */
export function instructionExcludes(ctx: Pick<Ctx, "home" | "platform">): string[] {
  const path = ctx.platform === "win32" ? win32 : posix;
  const dir = path.join(ctx.home, ".claude");
  return [path.join(dir, "CLAUDE.md"), path.join(dir, "AGENTS.md"), globLiteral(path.join(dir, "rules")) + "/**"];
}

/** Reads the optional md and sync fields of an enrollment record; absent fields are the defaults. */
export function inheritanceFields(data: object, path: string): Partial<Inheritance> {
  const fields: Partial<Inheritance> = {};
  if ("md" in data) {
    if (data.md !== true) throw new RoamrError(`invalid md in ${path}: expected true or no md field`);
    fields.md = true;
  }
  if ("sync" in data) {
    if (data.sync !== false) throw new RoamrError(`invalid sync in ${path}: expected false or no sync field`);
    fields.sync = false;
  }
  return fields;
}

function recordPath(ctx: Pick<Ctx, "home" | "env">, name: string): string {
  return join(roamrHome(ctx), "onboarding", "claude", name + ".json");
}

/** The saved md and sync fields of a Claude profile, or null when it has no enrollment record. */
export function savedInheritance(ctx: Pick<Ctx, "home" | "env">, name: string): Partial<Inheritance> | null {
  const path = recordPath(ctx, name);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (errorCode(e) === "ENOENT") return null;
    throw e;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new RoamrError(`invalid JSON in ${path}: ${errorMessage(e)}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new RoamrError(`invalid enrollment record at ${path}`);
  return inheritanceFields(data, path);
}

type SettingsState =
  | { kind: "linked"; path: string }
  | { kind: "file"; path: string; before: string | null; settings: Record<string, unknown>; excludes: string[] };

/** Reads a profile's settings.json; malformed content is an error naming the file and the fix. */
function readSettings(ctx: Pick<Ctx, "home" | "platform">, name: string): SettingsState {
  const path = join(profileDir(ctx, name), "settings.json");
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || (st.isFile() && st.nlink > 1))) return { kind: "linked", path };
  const before = readOrNull(path);
  const fix = `fix or remove it, then rerun roamr init ${name}`;
  let settings: unknown = {};
  if (before !== null) {
    try {
      settings = JSON.parse(before);
    } catch (e) {
      throw new RoamrError(`${path} is not valid JSON (${errorMessage(e)}); ${fix}`);
    }
  }
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    throw new RoamrError(`${path} must hold a JSON object; ${fix}`);
  }
  const record: Record<string, unknown> = { ...settings };
  const current = record.claudeMdExcludes ?? [];
  if (!Array.isArray(current) || !current.every(entry => typeof entry === "string")) {
    throw new RoamrError(`claudeMdExcludes in ${path} must be a list of strings; fix it, then rerun roamr init ${name}`);
  }
  return { kind: "file", path, before, settings: record, excludes: current };
}

function syncKeysOff(settings: Record<string, unknown>): string[] {
  return Object.entries(SYNC_OFF).filter(([key, value]) => settings[key] === value).map(([key]) => key);
}

/**
 * The settings.json change that gives a profile the chosen inheritance, or why none is made.
 * `removeSync` drops roamr's sync keys when sync is on; without it, keys roamr did not record are left alone.
 */
export function profileSettingsChange(
  ctx: Pick<Ctx, "home" | "platform">, name: string, choice: Inheritance, removeSync: boolean,
): { change: Change | null; detail: string } {
  const state = readSettings(ctx, name);
  if (state.kind === "linked") {
    return { change: null, detail: `Instructions: ${state.path} is linked to another file; left unchanged, so ~/.claude instructions still load` };
  }
  const ours = instructionExcludes(ctx);
  const excludes = choice.md
    ? state.excludes.filter(entry => !ours.includes(entry))
    : [...state.excludes, ...ours.filter(entry => !state.excludes.includes(entry))];
  const settings: Record<string, unknown> = { ...state.settings };
  if (excludes.length > 0) settings.claudeMdExcludes = excludes;
  else delete settings.claudeMdExcludes;
  if (!choice.sync) Object.assign(settings, SYNC_OFF);
  else if (removeSync) for (const key of syncKeysOff(settings)) delete settings[key];
  const detail = choice.md
    ? `Instructions: ${state.path} has none of roamr's claudeMdExcludes, so ~/.claude CLAUDE.md (or AGENTS.md) and rules/ load for projects under your home folder`
    : `Instructions: ${state.path} excludes ~/.claude CLAUDE.md, AGENTS.md and rules/`;
  if (JSON.stringify(settings) === JSON.stringify(state.settings)) return { change: null, detail };
  const after = JSON.stringify(settings, null, 2) + "\n";
  return { change: { kind: "file", path: state.path, before: state.before, after }, detail };
}

/** The settings.json change for a profile with the default inheritance. */
export function excludesChange(ctx: Pick<Ctx, "home" | "platform">, name: string): { change: Change | null; detail: string } {
  return profileSettingsChange(ctx, name, DEFAULT_INHERITANCE, false);
}

/** roamr's sync keys that a profile's settings.json already holds with roamr's values; none for a linked file. */
export function syncKeysSet(ctx: Pick<Ctx, "home" | "platform">, name: string): string[] {
  const state = readSettings(ctx, name);
  return state.kind === "linked" ? [] : syncKeysOff(state.settings);
}

/** Problems with how a profile's settings.json matches its saved choices, each with a level and a fix. */
export function inheritanceProblems(ctx: Pick<Ctx, "home" | "platform" | "env">, name: string): Array<{ level: "warn" | "info"; message: string; fix: string }> {
  if (name === ME) return [];
  const fix = `roamr init ${name}`;
  let state: SettingsState;
  let saved: Partial<Inheritance> | null;
  try {
    saved = savedInheritance(ctx, name);
    state = readSettings(ctx, name);
  } catch (e) {
    if (e instanceof RoamrError) return [{ level: "warn", message: e.message, fix }];
    throw e;
  }
  const choice = { ...DEFAULT_INHERITANCE, ...saved };
  if (state.kind === "linked") {
    return [{ level: "warn", message: `${state.path} is linked to another file, so ~/.claude instructions load in this profile`, fix: `replace the link with a file of its own, then ${fix}` }];
  }
  const problems: Array<{ level: "warn" | "info"; message: string; fix: string }> = [];
  const missing = instructionExcludes(ctx).filter(entry => !state.excludes.includes(entry));
  if (!choice.md && missing.length > 0) {
    problems.push({ level: "warn", message: `~/.claude instructions load in this profile: ${state.path} lacks ${missing.length} of roamr's claudeMdExcludes entries`, fix });
  }
  const off = syncKeysOff(state.settings);
  const total = Object.keys(SYNC_OFF).length;
  if (!choice.sync && off.length < total) {
    problems.push({ level: "warn", message: `claude.ai sync is on in this profile: ${state.path} lacks ${total - off.length} of roamr's sync settings`, fix });
  } else if (choice.sync && off.length > 0) {
    const how = off.length === total ? "off" : "partly off";
    problems.push({ level: "info", message: `claude.ai sync is ${how} in ${state.path} but not recorded by roamr (${off.join(", ")})`, fix: `roamr init ${name} --sync to turn it on, or --no-sync to record it` });
  }
  return problems;
}
