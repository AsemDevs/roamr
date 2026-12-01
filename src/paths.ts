import { isAbsolute, join, sep } from "node:path";
import type { Ctx } from "./context.js";

/** The profile backed by ~/.claude, launched with CLAUDE_CONFIG_DIR unset. */
export const ME = "me";

const COMMANDS = new Set(["init", "status", "doctor", "undo", "help"]);
const NAME = /^[A-Za-z0-9_-]+$/;

/** Why `name` cannot be a profile name, or undefined when it can. */
export function nameProblem(name: string): string | undefined {
  if (!NAME.test(name)) return `profile names use letters, digits, '-' and '_' only: '${name}'`;
  if (COMMANDS.has(name)) return `'${name}' is a roamr command, not a profile name`;
  return undefined;
}

export function profileDir(ctx: Pick<Ctx, "home">, name: string): string {
  return name === ME ? join(ctx.home, ".claude") : join(ctx.home, `.claude-${name}`);
}

export function configHome(ctx: Pick<Ctx, "home" | "env">): string {
  const xdg = ctx.env.XDG_CONFIG_HOME;
  return xdg !== undefined && isAbsolute(xdg) ? xdg : join(ctx.home, ".config");
}

export function roamrHome(ctx: Pick<Ctx, "home" | "env">): string {
  return join(configHome(ctx), "roamr");
}

export function listPath(ctx: Pick<Ctx, "home" | "env">): string {
  return join(roamrHome(ctx), "profiles");
}

/** Claude Code's project-folder name for a path: every non-alphanumeric character becomes '-'. */
export function encodeProject(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

/** Claude Code truncates longer folder names and appends a hash of the full path. */
export const MAX_PROJECT_NAME = 200;

export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Shows a path under the home folder as `~/...`; other paths stay absolute. */
export function shortPath(ctx: Pick<Ctx, "home">, path: string): string {
  if (path === ctx.home) return "~";
  return path.startsWith(ctx.home + sep) ? "~" + path.slice(ctx.home.length) : path;
}

/** Rewrites every home-folder path inside free text to `~/...`. */
export function shortText(ctx: Pick<Ctx, "home">, text: string): string {
  return text.split(ctx.home + sep).join("~" + sep);
}
