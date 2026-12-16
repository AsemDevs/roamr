import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { ME } from "./paths.js";

export interface FoundProfile {
  name: string;
  dir: string;
  /** The folder is a symlink; roamr does not adopt links. */
  isLink: boolean;
  /** Another profile name for the same folder that takes precedence, or null when this one does. */
  linkOf: string | null;
}

/**
 * Profile folders in the home directory: `~/.<agent>` as `me` and `~/.<agent>-<name>` as `<name>`.
 * Names the agent cannot use and entries that cannot be read (a link loop, no permission) are
 * returned in `skipped`; dangling links are ignored. Reads directory entries only, never folder
 * contents. When two names resolve to one folder, `managed` names win, then real folders, then the
 * first name.
 */
export function findProfileFolders(
  home: string,
  agent: "claude" | "codex",
  nameProblem: (name: string) => string | undefined,
  managed: ReadonlySet<string> = new Set(),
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
    try {
      if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      if (entry !== bare && (name === ME || nameProblem(name) !== undefined)) {
        skipped.push(entry);
        continue;
      }
      entries.push({ name, dir, real: realpathSync(dir), isLink: lstatSync(dir).isSymbolicLink() });
    } catch {
      skipped.push(entry);
    }
  }
  const rank = (e: { name: string; isLink: boolean }): number => (managed.has(e.name) ? 0 : 2) + (e.isLink ? 1 : 0);
  const owner = new Map<string, string>();
  for (const e of [...entries].sort((a, b) => rank(a) - rank(b))) if (!owner.has(e.real)) owner.set(e.real, e.name);
  return {
    found: entries.map(e => ({ name: e.name, dir: e.dir, isLink: e.isLink, linkOf: owner.get(e.real) === e.name ? null : owner.get(e.real) ?? null })),
    skipped,
  };
}
