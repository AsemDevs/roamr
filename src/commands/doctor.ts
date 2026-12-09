import { errorMessage, RoamrError, WINDOWS_SUPPORTED } from "../context.js";
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AuthStatus } from "../claude.js";
import { inheritanceProblems } from "../claude-instructions.js";
import { CREDENTIAL_VARS, SUPPORTED_SERIES, authStatus, claudeSeries, claudeVersion, findAllOnPath, findOnPath, isPersonalPlan, pathEntries, planLabel } from "../claude.js";
import type { Ctx } from "../context.js";
import type { Level } from "../output.js";
import { line, mark, paint, printJson } from "../output.js";
import { ME, profileDir } from "../paths.js";
import { loadList } from "../profiles.js";
import { findSessions } from "../sessions.js";
import { detectShell, rcPath, readOrNull, splitBlock } from "../shell.js";
import { launcherPath, samePath, windowsPathFix } from "../windows.js";

export interface Check {
  level: Level;
  area: string;
  message: string;
  fix?: string;
}

function loginCommand(ctx: Ctx, profile: string, verb: string): string {
  if (profile !== ME && ctx.platform === "win32") return `claude-${profile} auth ${verb}`;
  return profile === ME ? `claude auth ${verb}` : `CLAUDE_CONFIG_DIR=${profileDir(ctx, profile)} claude auth ${verb}`;
}

function sameDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    // A folder that does not exist yet can only be compared by name.
    return a === b;
  }
}

function profileChecks(ctx: Ctx, profile: string, auth: AuthStatus | Error): Check[] {
  const area = `profile ${profile}`;
  const dir = profileDir(ctx, profile);
  if (!existsSync(dir)) return [{ level: "fail", area, message: `${dir} does not exist`, fix: "roamr init" }];
  const checks: Check[] = [];
  if (auth instanceof Error) {
    checks.push({ level: "fail", area, message: auth.message });
  } else if (!auth.loggedIn) {
    checks.push({ level: "fail", area, message: "not signed in", fix: loginCommand(ctx, profile, "login") });
  } else if (auth.authMethod !== "claude.ai") {
    checks.push({ level: "fail", area, message: `authenticates with '${auth.authMethod}', not a claude.ai login`, fix: "check its settings 'env' and apiKeyHelper" });
  } else {
    checks.push({
      level: isPersonalPlan(auth) ? "ok" : "warn",
      area,
      message: `${auth.email ?? "unknown email"} · ${planLabel(auth)}${isPersonalPlan(auth) ? "" : " (may belong to an organization; carry only if its policy allows)"}`,
    });
    const projects = join(dir, "projects");
    if (auth.configDirectory !== null && !sameDir(auth.configDirectory, dir)) {
      checks.push({ level: "fail", area, message: `Claude Code uses ${auth.configDirectory} for this profile, roamr expects ${dir}` });
    }
    const reported = auth.projectsDirectory ?? (auth.configDirectory === null ? null : join(auth.configDirectory, "projects"));
    if (reported !== null && existsSync(projects) && !sameDir(reported, projects)) {
      checks.push({ level: "warn", area, message: `Claude Code keeps projects in ${reported}, roamr reads ${projects}` });
    }
  }
  for (const shared of ["projects", "history.jsonl"]) {
    const path = join(dir, shared);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
      checks.push({
        level: "fail",
        area,
        message: `${shared} is a symlink; each profile needs its own session history and memory`,
        fix: `replace ${path} with a real folder or file`,
      });
    }
  }
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (lstatSync(path).isSymbolicLink() && !existsSync(path)) {
      checks.push({ level: "fail", area, message: `broken link ${path}`, fix: `remove or repoint ${path}` });
    }
  }
  for (const problem of inheritanceProblems(ctx, profile)) checks.push({ area, ...problem });
  const projects = join(dir, "projects");
  if (existsSync(projects) && statSync(projects).isDirectory()) {
    const odd = readdirSync(projects).filter((n) => !/^[A-Za-z0-9-]+$/.test(n));
    if (odd.length > 0) {
      checks.push({ level: "warn", area, message: `project folders roamr does not recognise (naming may have changed): ${odd.slice(0, 3).join(", ")}` });
    }
  }
  return checks;
}

/** Node version managers keep a separate global bin per Node version. */
const PER_VERSION_BIN = /\/(fnm_multishells|node-versions|\.nvm\/versions\/node|\.asdf\/installs\/nodejs|\.local\/share\/mise\/installs\/node)\//;

function pathCheck(ctx: Ctx): Check {
  const matches = findAllOnPath(ctx.env, "roamr");
  const first = matches[0];
  if (first === undefined) return { level: "warn", area: "path", message: "roamr is not on PATH", fix: "npm install -g roamr" };
  // A link that does not resolve is skipped by findAllOnPath, so it never counts here.
  const lasting = matches.find((m) => !PER_VERSION_BIN.test(m));
  if (lasting !== undefined) return { level: "ok", area: "path", message: `roamr at ${lasting}` };
  return {
    level: "warn",
    area: "path",
    message: `roamr at ${first} is installed for one Node version; shells on another version will not find it`,
    fix: `ln -s ${realpathSync(first)} ~/.local/bin/roamr (helps shells where this Node version is not active; or install it under your default Node)`,
  };
}

/** Read-only checks of everything roamr relies on. */
export async function runDoctor(ctx: Ctx): Promise<Check[]> {
  const checks: Check[] = [];
  if (ctx.platform === "win32") {
    checks.push({ level: "info", area: "platform", message: `Windows: roamr supports ${WINDOWS_SUPPORTED}; switch, carry, status and desktop launchers need macOS or Linux` });
  }
  const node = Number(process.versions.node.split(".")[0]);
  checks.push({ level: node >= 22 ? "ok" : "fail", area: "node", message: `Node ${process.versions.node}${node >= 22 ? "" : "; roamr needs 22 or newer"}` });

  const claude = findOnPath(ctx.env, "claude");
  if (claude === null) {
    checks.push({ level: "fail", area: "claude", message: "Claude Code ('claude') is not on PATH" });
    return checks;
  }
  try {
    const version = await claudeVersion(ctx);
    const series = claudeSeries(version);
    checks.push(
      series === "supported"
        ? { level: "ok", area: "claude", message: `Claude Code ${version} at ${claude}` }
        : series === "newer"
          ? { level: "warn", area: "claude", message: `Claude Code ${version} at ${claude} is newer than ${SUPPORTED_SERIES}. Setup works; switch and carry need ${SUPPORTED_SERIES}`, fix: `install Claude Code ${SUPPORTED_SERIES} to use switch and carry` }
          : { level: "warn", area: "claude", message: `Claude Code ${version} at ${claude} is older than ${SUPPORTED_SERIES}; roamr init, switch and carry refuse it`, fix: `install Claude Code ${SUPPORTED_SERIES}` },
    );
  } catch (e) {
    checks.push({ level: "fail", area: "claude", message: errorMessage(e) });
  }

  const windows = ctx.platform === "win32";
  const unset = (name: string) => windows ? `Remove-Item Env:${name}` : `unset ${name}`;
  for (const name of CREDENTIAL_VARS) {
    if (ctx.env[name] !== undefined) checks.push({ level: "fail", area: "env", message: `${name} is exported and overrides every profile's login`, fix: unset(name) });
  }
  if (ctx.env.CLAUDE_CODE_PROJECT_DIR_NAME !== undefined) {
    checks.push({ level: "fail", area: "env", message: "CLAUDE_CODE_PROJECT_DIR_NAME is exported; roamr cannot find sessions", fix: unset("CLAUDE_CODE_PROJECT_DIR_NAME") });
  }
  if (ctx.env.CLAUDE_CONFIG_DIR !== undefined) {
    checks.push({ level: "warn", area: "env", message: `CLAUDE_CONFIG_DIR is exported (${ctx.env.CLAUDE_CONFIG_DIR}); plain 'claude' uses that profile`, fix: windows ? "Remove-Item Env:CLAUDE_CONFIG_DIR and use the claude-<name> launchers" : "unset it and use the claude-<name> aliases" });
  }

  const list = loadList(ctx);
  if (list === null) {
    checks.push({ level: "warn", area: "setup", message: "roamr is not set up", fix: "roamr init" });
  } else {
    const probes = await Promise.all(
      list.included.map(async (profile) => ({
        profile,
        auth: await authStatus(ctx, profile).catch((e: unknown) => new RoamrError(errorMessage(e))),
      })),
    );
    for (const { profile, auth } of probes) checks.push(...profileChecks(ctx, profile, auth));
    if (list.included.length < 2 && !windows) checks.push({ level: "warn", area: "setup", message: "fewer than two profiles opted in; nothing to carry between", fix: "roamr init" });
    if (list.excluded.length > 0) checks.push({ level: "info", area: "setup", message: `excluded, never checked: ${list.excluded.join(", ")}` });
    const sessions = findSessions(ctx, list.included);
    checks.push({ level: "info", area: "folder", message: `${sessions.length} session(s) for ${ctx.cwd}` });
  }

  checks.push(pathCheck(ctx));
  if (ctx.platform === "win32") {
    const bin = dirname(launcherPath(ctx, "claude"));
    checks.push(pathEntries(ctx.env, ctx.platform).some(dir => samePath(ctx, dir, bin))
      ? { level: "ok", area: "path", message: `profile launchers folder ${bin} is on PATH` }
      : { level: "warn", area: "path", message: `profile launchers in ${bin} are not on PATH`, fix: windowsPathFix() });
  }

  const shell = detectShell(ctx.env);
  if (shell !== null) {
    const block = splitBlock(readOrNull(rcPath(ctx, shell)) ?? "").block ?? "";
    for (const short of ["rr", "ro"]) {
      const other = findOnPath(ctx.env, short);
      if (new RegExp(`alias ${short}[= ]`).test(block) && other !== null) {
        checks.push({ level: "warn", area: "alias", message: `alias ${short} hides ${other}`, fix: "roamr init and choose another short alias" });
      }
    }
  }
  return checks;
}

export function printChecks(ctx: Ctx, checks: Check[]): void {
  for (const c of checks) {
    line(ctx, `  ${mark(ctx, c.level)} ${paint(ctx, "dim", c.area.padEnd(14))} ${c.message}`);
    if (c.fix !== undefined && c.level !== "ok") line(ctx, `      ${paint(ctx, "dim", "fix:")} ${c.fix}`);
  }
}

export async function doctor(ctx: Ctx): Promise<number> {
  const checks = await runDoctor(ctx);
  const failed = checks.some((c) => c.level === "fail");
  if (ctx.mode === "json") {
    printJson(ctx, { ok: !failed, checks });
  } else {
    line(ctx, paint(ctx, "bold", "roamr doctor"));
    printChecks(ctx, checks);
    line(ctx, failed ? paint(ctx, "red", "Some checks failed.") : paint(ctx, "green", "No failures."));
  }
  return failed ? 1 : 0;
}
