import { join, win32 } from "node:path";
import type { Ctx } from "./context.js";
import { RoamrError } from "./context.js";

/** Where `roamr init` writes a profile's launcher: `~/.local/bin/<command>`, with `.cmd` on Windows. */
export function launcherPath(ctx: Pick<Ctx, "home" | "platform">, command: string): string {
  return ctx.platform === "win32" ? win32.join(ctx.home, ".local", "bin", `${command}.cmd`) : join(ctx.home, ".local", "bin", command);
}

/** True when two paths name the same file; Windows paths compare case-insensitively. */
export function samePath(ctx: Pick<Ctx, "platform">, a: string, b: string): boolean {
  return ctx.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * A path as written into a .cmd file: under the home folder as `%USERPROFILE%\...`, otherwise literal.
 * cmd reads batch files in the console code page and expands `%`, so other characters are refused.
 */
export function cmdPath(ctx: Pick<Ctx, "home">, path: string): string {
  const home = ctx.home + "\\";
  const relative = path.toLowerCase().startsWith(home.toLowerCase()) ? path.slice(ctx.home.length) : null;
  const literal = relative ?? path;
  if (!/^[\x20-\x7e]*$/.test(literal) || /["%]/.test(literal)) {
    throw new RoamrError(`cannot write ${path} into a .cmd launcher; it needs plain ASCII characters without '%' or '"'`);
  }
  return relative === null ? path : `%USERPROFILE%${relative}`;
}

/** A .cmd launcher: refuses when any `blocked` variable is set, sets `variable` and hands over to `command`. */
export function cmdLauncher(blocked: ReadonlyArray<{ name: string; message: string }>, variable: string, value: string, command: string): string {
  return [
    "@echo off",
    "setlocal",
    ...blocked.map(({ name, message }) => {
      if (/[()&|<>^%"]/.test(message)) throw new RoamrError(`launcher message contains a cmd metacharacter: ${message}`);
      return `if defined ${name} (echo ${message} 1>&2& exit /b 1)`;
    }),
    `set "${variable}=${value}"`,
    `${command} %*`,
    "",
  ].join("\r\n");
}

/** How to put the launcher folder on the user PATH; roamr prints this and never runs it. */
export function windowsPathFix(): string {
  return `[Environment]::SetEnvironmentVariable("Path", [Environment]::GetEnvironmentVariable("Path", "User") + ";$HOME\\.local\\bin", "User")`;
}
