import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { RoamrError, errorMessage } from "./context.js";
import { ME } from "./paths.js";

export interface FoundProfile {
  name: string;
  dir: string;
  /** The folder is a symlink; roamr does not adopt links. */
  isLink: boolean;
  /** Another profile name for the same folder that takes precedence, or null when this one does. */
  linkOf: string | null;
}

export interface SkippedEntry {
  entry: string;
  reason: string;
}

/** The filesystem calls discovery makes; tests replace them to raise errors a real disk rarely does. */
export interface DiscoveryFs {
  stat: typeof statSync;
  lstat: typeof lstatSync;
  realpath: typeof realpathSync;
}

const REAL_FS: DiscoveryFs = { stat: statSync, lstat: lstatSync, realpath: realpathSync };
const EXPECTED = new Set(["ELOOP", "EACCES", "EPERM", "ENOENT", "ENOTDIR"]);

/**
 * Profile folders in the home directory: `~/.<agent>` as `me` and `~/.<agent>-<name>` as `<name>`.
 * Names the agent cannot use and entries that cannot be read (a link loop, no permission) are
 * returned in `skipped` with the reason; dangling links are ignored. Any other filesystem error throws. Reads directory entries only, never folder
 * contents. When two names resolve to one folder, `managed` names win, then real folders, then the
 * first name.
 */
export function findProfileFolders(
  home: string,
  agent: "claude" | "codex",
  nameProblem: (name: string) => string | undefined,
  managed: ReadonlySet<string> = new Set(),
  fs: DiscoveryFs = REAL_FS,
): { found: FoundProfile[]; skipped: SkippedEntry[] } {
  const bare = "." + agent;
  const prefix = bare + "-";
  const skipped: SkippedEntry[] = [];
  const entries: Array<{ name: string; dir: string; real: string; isLink: boolean }> = [];
  for (const entry of readdirSync(home).sort()) {
    let name: string;
    if (entry === bare) name = ME;
    else if (entry.startsWith(prefix)) name = entry.slice(prefix.length);
    else continue;
    const dir = join(home, entry);
    try {
      if (!fs.stat(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      if (entry !== bare && (name === ME || nameProblem(name) !== undefined)) {
        skipped.push({ entry, reason: "not a usable profile name" });
        continue;
      }
      entries.push({ name, dir, real: fs.realpath(dir), isLink: fs.lstat(dir).isSymbolicLink() });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === undefined || !EXPECTED.has(code)) throw new RoamrError(`cannot read ${dir}: ${errorMessage(e)}`);
      skipped.push({ entry, reason: `cannot be read (${code})` });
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
