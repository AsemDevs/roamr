import { readFileSync } from "node:fs";
import type { Ctx } from "./context.js";
import { errorCode, RoamrError } from "./context.js";
import { listPath, nameProblem } from "./paths.js";

/** Opted-in profiles, and profiles the user turned down (never probed again). */
export interface ProfileList {
  included: string[];
  excluded: string[];
}

export interface LoadedList extends ProfileList {
  path: string;
}

function readIfPresent(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (errorCode(e) === "ENOENT") return null;
    throw e;
  }
}

/** Parses the line format `name`, `!name` (roamr only), `# comment`. */
export function parseList(text: string, path: string): ProfileList {
  const included: string[] = [];
  const excluded: string[] = [];
  text.split("\n").forEach((raw, i) => {
    const entry = raw.trim();
    if (entry === "" || entry.startsWith("#")) return;
    const negated = entry.startsWith("!");
    const name = negated ? entry.slice(1) : entry;
    const problem = nameProblem(name);
    if (problem !== undefined) throw new RoamrError(`${path}:${i + 1}: ${problem}`);
    const into = negated ? excluded : included;
    if (!into.includes(name)) into.push(name);
  });
  const both = included.filter((n) => excluded.includes(n));
  if (both.length > 0) throw new RoamrError(`${path}: '${both[0]}' is both included and excluded`);
  return { included, excluded };
}

export function serializeList(list: ProfileList): string {
  return [
    "# Profiles roamr may carry sessions between. 'me' is ~/.claude, NAME is ~/.claude-NAME.",
    "# '!NAME' marks a profile you turned down; roamr never asks Claude Code about it.",
    ...list.included,
    ...list.excluded.map((n) => `!${n}`),
    "",
  ].join("\n");
}

/** roamr's own list; null when roamr has not been set up. */
export function loadList(ctx: Ctx): LoadedList | null {
  const path = listPath(ctx);
  const text = readIfPresent(path);
  return text === null ? null : { ...parseList(text, path), path };
}

/** The opted-in list, or an error telling the user to run init. */
export function requireList(ctx: Ctx): LoadedList {
  const list = loadList(ctx);
  if (list === null) throw new RoamrError("roamr is not set up yet; run: roamr init");
  return list;
}
