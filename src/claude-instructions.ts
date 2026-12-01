import { lstatSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import type { Change } from "./changes.js";
import { errorMessage, RoamrError, type Ctx } from "./context.js";
import { ME, profileDir } from "./paths.js";
import { readOrNull } from "./shell.js";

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

type SettingsState =
  | { kind: "linked"; path: string }
  | { kind: "file"; path: string; before: string | null; settings: Record<string, unknown>; missing: string[] };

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
  const missing = instructionExcludes(ctx).filter(entry => !current.includes(entry));
  return { kind: "file", path, before, settings: record, missing };
}

/** The settings.json change for a new or existing profile, or why none is made. */
export function excludesChange(ctx: Pick<Ctx, "home" | "platform">, name: string): { change: Change | null; detail: string } {
  const state = readSettings(ctx, name);
  if (state.kind === "linked") {
    return { change: null, detail: `Instructions: ${state.path} is linked to another file; left unchanged, so ~/.claude instructions still load` };
  }
  const detail = `Instructions: ${state.path} excludes ~/.claude CLAUDE.md, AGENTS.md and rules/`;
  if (state.missing.length === 0) return { change: null, detail };
  const existing = state.settings.claudeMdExcludes;
  const entries = [...(Array.isArray(existing) ? existing : []), ...state.missing];
  const after = JSON.stringify({ ...state.settings, claudeMdExcludes: entries }, null, 2) + "\n";
  return { change: { kind: "file", path: state.path, before: state.before, after }, detail };
}

/** Why a profile still loads ~/.claude instructions, or null when it does not. */
export function excludesProblem(ctx: Pick<Ctx, "home" | "platform">, name: string): { message: string; fix: string } | null {
  if (name === ME) return null;
  const fix = `roamr init ${name}`;
  let state: SettingsState;
  try {
    state = readSettings(ctx, name);
  } catch (e) {
    if (e instanceof RoamrError) return { message: e.message, fix };
    throw e;
  }
  if (state.kind === "linked") {
    return { message: `${state.path} is linked to another file, so ~/.claude instructions load in this profile`, fix: `replace the link with a file of its own, then ${fix}` };
  }
  if (state.missing.length === 0) return null;
  return { message: `~/.claude instructions load in this profile: ${state.path} lacks ${state.missing.length} of roamr's claudeMdExcludes entries`, fix };
}
