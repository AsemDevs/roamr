import { execFile, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { delimiter, join } from "node:path";
import type { Ctx } from "./context.js";
import { RoamrError } from "./context.js";
import { ME, profileDir } from "./paths.js";

/** The Claude Code series whose session files switch and carry are tested against. */
export const SUPPORTED_SERIES = "2.1.x";

export type ClaudeSeries = "supported" | "newer" | "older";

/** Compares a plain x.y.z version with the 2.1 series. */
export function claudeSeries(version: string): ClaudeSeries {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  if (major === 2 && minor === 1) return "supported";
  return major > 2 || (major === 2 && minor > 1) ? "newer" : "older";
}

export function newerClaudeWarning(version: string): string {
  return `Claude Code ${version} is newer than ${SUPPORTED_SERIES}, which roamr was tested with. Setup continues; switch and carry need ${SUPPORTED_SERIES}.`;
}

/** Refuses any Claude Code outside 2.1.x for commands that read its session files. */
export async function requireSupportedClaude(ctx: Ctx, command: string, claude = requireClaude(ctx)): Promise<void> {
  const version = await claudeVersion(ctx, claude);
  if (claudeSeries(version) !== "supported") {
    throw new RoamrError(`Claude Code ${version} is not supported by roamr ${command}; it reads Claude Code's session files and needs ${SUPPORTED_SERIES}; install Claude Code ${SUPPORTED_SERIES} to use it`);
  }
}

// One warning per command run, whichever setup path checks first.
const warned = new WeakSet<Ctx>();

/** Refuses Claude Code older than 2.1 for setup and warns on newer versions. */
export function checkSetupVersion(ctx: Ctx, version: string): void {
  const series = claudeSeries(version);
  if (series === "older") throw new RoamrError(`Claude Code ${version} is unsupported for onboarding; expected ${SUPPORTED_SERIES} or newer`);
  if (series === "newer" && !warned.has(ctx)) {
    warned.add(ctx);
    ctx.stderr.write(newerClaudeWarning(version) + "\n");
  }
}

export const STORAGE_OVERRIDE = "CLAUDE_SECURESTORAGE_CONFIG_DIR";

/** Variables that outrank a profile's own claude.ai login. */
export const CREDENTIAL_VARS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", STORAGE_OVERRIDE];

export interface AuthStatus {
  loggedIn: boolean;
  authMethod: string;
  email: string | null;
  apiProvider: string | null;
  orgName: string | null;
  subscriptionType: string | null;
  configDirectory: string | null;
  projectsDirectory: string | null;
}

const CONSUMER_PLANS = new Set(["pro", "max", "ultra"]);

/** True for plans billed to one person; Team, Enterprise and unknown plans are not. */
export function isPersonalPlan(auth: AuthStatus): boolean {
  return auth.authMethod === "claude.ai" && auth.subscriptionType !== null && CONSUMER_PLANS.has(auth.subscriptionType);
}

export function planLabel(auth: AuthStatus): string {
  if (!auth.loggedIn) return "signed out";
  if (auth.authMethod !== "claude.ai") return `${auth.authMethod} login`;
  const plan = auth.subscriptionType;
  if (plan === null || plan === "") return "unknown plan";
  return plan.charAt(0).toUpperCase() + plan.slice(1);
}

/** An environment variable, matched case-insensitively on Windows (`Path`, `ComSpec`). */
export function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "win32") return env[name];
  const key = Object.keys(env).find(k => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/** The PATH entries in search order. */
export function pathEntries(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== "win32") return (env.PATH ?? "").split(delimiter);
  return (envValue(env, "PATH", platform) ?? "").split(";").map(dir => dir.replace(/^"(.*)"$/, "$1"));
}

/** Every executable named `name` on PATH, in PATH order; on Windows, `name` plus each PATHEXT extension. */
export function findAllOnPath(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string[] {
  const names = platform === "win32"
    ? (envValue(env, "PATHEXT", platform) ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(ext => ext !== "").map(ext => name + ext.toLowerCase())
    : [name];
  const found: string[] = [];
  for (const dir of pathEntries(env, platform)) {
    if (dir === "") continue;
    for (const file of names) {
      const candidate = join(dir, file);
      try {
        accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) found.push(candidate);
      } catch {
        // Not in this PATH entry; try the next one.
      }
    }
  }
  return found;
}

/** The first executable named `name` on PATH; on Windows, `name` plus each PATHEXT extension. */
export function findOnPath(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | null {
  return findAllOnPath(env, name, platform)[0] ?? null;
}

export interface NativeCommand {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

const CMD_UNSAFE = /[\s"&|<>^%!()]/;

/**
 * How to start a native client. On Windows a `.cmd` or `.bat` shim runs through cmd.exe,
 * which only accepts fixed arguments free of cmd metacharacters.
 */
export function nativeCommand(file: string, args: readonly string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NativeCommand {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) return { file, args: [...args] };
  if (/["%\r\n]/.test(file)) throw new RoamrError(`cannot run ${file} through cmd.exe: its path contains '"', '%' or a line break`);
  const unsafe = args.find(arg => arg === "" || CMD_UNSAFE.test(arg));
  if (unsafe !== undefined) throw new RoamrError(`cannot pass '${unsafe}' to ${file} through cmd.exe: empty or contains a cmd metacharacter`);
  const shell = envValue(env, "ComSpec", platform) ?? "cmd.exe";
  return { file: shell, args: ["/d", "/s", "/c", `""${file}" ${args.join(" ")}"`], windowsVerbatimArguments: true };
}

export function requireClaude(ctx: Ctx): string {
  const path = findOnPath(ctx.env, "claude");
  if (path === null) throw new RoamrError("Claude Code ('claude') is not on PATH; install it first");
  return path;
}

export function checkStorageEnvironment(ctx: Ctx): void {
  if (ctx.env[STORAGE_OVERRIDE] !== undefined) {
    throw new RoamrError(`unset ${STORAGE_OVERRIDE} before using a Claude profile; Claude must select its native credential location`);
  }
}

/** The environment a profile's Claude Code runs with: 'me' unsets CLAUDE_CONFIG_DIR. */
export function profileEnv(ctx: Ctx, profile: string): NodeJS.ProcessEnv {
  checkStorageEnvironment(ctx);
  const env = { ...ctx.env };
  if (profile === ME) delete env.CLAUDE_CONFIG_DIR;
  else env.CLAUDE_CONFIG_DIR = profileDir(ctx, profile);
  return env;
}

function run(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const command = nativeCommand(file, args, env);
  return new Promise((resolve, reject) => {
    execFile(command.file, command.args, { env, cwd, timeout: 30_000, maxBuffer: 1024 * 1024, windowsVerbatimArguments: command.windowsVerbatimArguments }, (error, stdout, stderr) => {
      if (error !== null && typeof error.code !== "number") {
        reject(new RoamrError(`could not run ${file} ${args.join(" ")}: ${error.message}`));
        return;
      }
      resolve({ code: error === null ? 0 : Number(error.code), stdout, stderr });
    });
  });
}

export async function claudeVersion(ctx: Ctx, claude = requireClaude(ctx)): Promise<string> {
  const { code, stdout, stderr } = await run(claude, ["--version"], ctx.env, ctx.cwd);
  const match = /^(\d+\.\d+\.\d+)(?:\s|$)/.exec(stdout.trim());
  if (code !== 0) throw new RoamrError(`'claude --version' failed (exit ${code}): ${(stderr || stdout).trim()}`);
  if (match?.[1] === undefined) throw new RoamrError(`'claude --version' printed an unrecognised version: ${stdout.trim().slice(0, 200)}`);
  return match[1];
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function parseAuthStatus(text: string, profile: string): AuthStatus {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new RoamrError(`'claude auth status --json' for '${profile}' did not print JSON: ${text.trim().slice(0, 200)}`);
  }
  if (typeof data !== "object" || data === null || !("loggedIn" in data) || typeof data.loggedIn !== "boolean") {
    throw new RoamrError(`'claude auth status --json' for '${profile}' has no boolean 'loggedIn'`);
  }
  const d: Record<string, unknown> = { ...data };
  return {
    loggedIn: data.loggedIn,
    authMethod: str(d.authMethod) ?? "unknown",
    email: str(d.email),
    apiProvider: str(d.apiProvider),
    orgName: str(d.orgName),
    subscriptionType: str(d.subscriptionType),
    configDirectory: str(d.configDirectory),
    projectsDirectory: str(d.projectsDirectory),
  };
}

/** Account details as Claude Code itself reports them. roamr never reads login files. */
export async function authStatus(ctx: Ctx, profile: string, env = profileEnv(ctx, profile), native?: string): Promise<AuthStatus> {
  const claude = native ?? requireClaude(ctx);
  const { code, stdout, stderr } = await run(claude, ["auth", "status", "--json"], env, ctx.cwd);
  if (stdout.trim() === "") {
    throw new RoamrError(`'claude auth status --json' for '${profile}' printed nothing (exit ${code}): ${stderr.trim()}`);
  }
  const status = parseAuthStatus(stdout, profile);
  if (native && code !== 0 && !(code === 1 && !status.loggedIn && status.authMethod === "none")) {
    throw new RoamrError(`native auth status for '${profile}' failed (exit ${code}): ${stderr.trim() || "could not verify login"}`);
  }
  return status;
}

/** Run a native interactive command in the project terminal, forwarding termination signals. */
export function runInteractive(
  ctx: Ctx, claude: string, env: NodeJS.ProcessEnv, args: string[], onSpawn?: (pid: number) => void,
): Promise<number> {
  const command = nativeCommand(claude, args, env);
  const child = spawn(command.file, command.args, { cwd: ctx.cwd, stdio: "inherit", env, windowsVerbatimArguments: command.windowsVerbatimArguments });
  child.once("spawn", () => {
    if (child.pid !== undefined) onSpawn?.(child.pid);
  });
  const ignore = (): void => {};
  const forward = (signal: NodeJS.Signals): void => {
    child.kill(signal);
  };
  process.on("SIGINT", ignore);
  process.on("SIGTERM", forward);
  process.on("SIGHUP", forward);
  const cleanup = (): void => {
    process.off("SIGINT", ignore);
    process.off("SIGTERM", forward);
    process.off("SIGHUP", forward);
  };
  return new Promise((resolve, reject) => {
    child.on("error", (e) => {
      cleanup();
      reject(new RoamrError(`could not start ${claude}: ${e.message}`));
    });
    child.on("exit", (code, signal) => {
      cleanup();
      resolve(code ?? 128 + (signal === null ? 0 : (osConstants.signals[signal] ?? 0)));
    });
  });
}
