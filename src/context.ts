import type { Writable } from "node:stream";
import type { Prompter } from "./prompt.js";

export type Mode = "rich" | "plain" | "json";

/** A failure roamr reports as one line on stderr with this exit code. */
export class RoamrError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

export class UsageError extends RoamrError {
  constructor(message: string) {
    super(message, 2);
  }
}

export interface Ctx {
  env: NodeJS.ProcessEnv;
  home: string;
  /** Physical working directory, symlinks resolved. */
  cwd: string;
  mode: Mode;
  color: boolean;
  /** Null when nobody can answer a question: piped, under an agent, or --json. */
  prompt: Prompter | null;
  stdout: Writable;
  stderr: Writable;
  now: () => number;
  platform: NodeJS.Platform;
}

/** Picks the output mode: ROAMR_OUTPUT wins, then --json, then TTY outside an agent. */
export function detectMode(env: NodeJS.ProcessEnv, json: boolean, isTTY: boolean): Mode {
  const forced = env.ROAMR_OUTPUT;
  if (forced !== undefined && forced !== "") {
    if (forced === "rich" || forced === "plain" || forced === "json") return forced;
    throw new UsageError(`ROAMR_OUTPUT must be rich, plain or json, not '${forced}'`);
  }
  if (json) return "json";
  return isTTY && !underAgent(env) ? "rich" : "plain";
}

/** What roamr supports on Windows, for refusals and doctor. */
export const WINDOWS_SUPPORTED = "init <name>, list, undo and doctor";

/** Refuses `command` on Windows before any read or write. */
export function assertSupportedPlatform(ctx: Pick<Ctx, "platform">, command: string): void {
  if (ctx.platform === "win32") throw new RoamrError(`roamr ${command} is not supported on Windows; on Windows roamr supports ${WINDOWS_SUPPORTED}`);
}

export function underAgent(env: NodeJS.ProcessEnv): boolean {
  return env.CLAUDECODE !== undefined && env.CLAUDECODE !== "";
}

export function colorEnabled(env: NodeJS.ProcessEnv, mode: Mode): boolean {
  return mode === "rich" && (env.NO_COLOR === undefined || env.NO_COLOR === "");
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The errno code of a Node system error, such as ENOENT. */
export function errorCode(e: unknown): string | undefined {
  if (typeof e !== "object" || e === null || !("code" in e)) return undefined;
  return typeof e.code === "string" ? e.code : undefined;
}
