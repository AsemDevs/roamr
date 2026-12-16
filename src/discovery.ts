import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { ME } from "./paths.js";

export interface FoundProfile {
  name: string;
  dir: string;
  /** The profile whose folder this one links to, when the same folder is reachable under two names. */
  linkOf: string | null;
}

/**
 * Profile folders in the home directory: `~/.<agent>` as `me` and `~/.<agent>-<name>` as `<name>`.
 * Symlinks to folders count. Names the agent cannot use are returned in `skipped`. Reads directory
 * entries only, never folder contents.
 */
export function findProfileFolders(
  home: string,
  agent: "claude" | "codex",
  nameProblem: (name: string) => string | undefined,
): { found: FoundProfile[]; skipped: string[] } {
  const bare = "." + agent;
  const prefix = bare + "-";
  const skipped: string[] = [];
  const entries: Array<{ name: string; dir: string; real: string; isLink: boolean }> = [];
  for (const entry of readdirSync(home).sort()) {
    let name: string;
    if (entry === bare) name = ME;
    else if (entry.startsWith(prefix)) name = entry.slice(prefix.length);
    else continue;
    const dir = join(home, entry);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    if (entry !== bare && (name === ME || nameProblem(name) !== undefined)) {
      skipped.push(entry);
      continue;
    }
    entries.push({ name, dir, real: realpathSync(dir), isLink: lstatSync(dir).isSymbolicLink() });
  }
  const owner = new Map<string, string>();
  for (const e of entries) if (!e.isLink && !owner.has(e.real)) owner.set(e.real, e.name);
  for (const e of entries) if (!owner.has(e.real)) owner.set(e.real, e.name);
  return {
    found: entries.map(e => ({ name: e.name, dir: e.dir, linkOf: owner.get(e.real) === e.name ? null : owner.get(e.real) ?? null })),
    skipped,
  };
}
