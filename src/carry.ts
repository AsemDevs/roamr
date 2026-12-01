import { chmodSync, constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { AuthStatus } from "./claude.js";
import { CREDENTIAL_VARS, authStatus, isPersonalPlan, planLabel, profileEnv, requireClaude, requireSupportedClaude, runInteractive } from "./claude.js";
import type { Ctx } from "./context.js";
import { assertSupportedPlatform, errorMessage, RoamrError, underAgent, UsageError } from "./context.js";
import { nearest } from "./suggest.js";
import { ago, bytes, count, line, paint, rows } from "./output.js";
import { ME, SESSION_ID, nameProblem, profileDir, roamrHome } from "./paths.js";
import type { LoadedList } from "./profiles.js";
import { loadList, requireList } from "./profiles.js";
import type { Copy, Session } from "./sessions.js";
import { commonPrefix, countFiles, countPrompts, endsMidLine, findRunning, findSessions, isPrefix, sessionTitle, turnsAfter } from "./sessions.js";

export interface CarryOptions {
  profile: string;
  id: string | null;
  yes: boolean;
  /** Profile whose copy to carry when the copies diverged; the others' copies are backed up. */
  from: string | null;
  claudeArgs: string[];
}

const HOUR = 3600_000;
/** Without an explicit id, a newest session older than this needs a yes. */
export const NOT_RECENT_MS = 2 * HOUR;
/** Any session older than this needs a yes. */
export const OLD_MS = 24 * HOUR;

const FORBIDDEN_LONG = /^--(resume|continue|session-id|fork-session|from-pr|teleport)(=.*)?$/;
/** A short flag cluster such as -c, -pc or -r<id>: the letters before any value or '='. */
const SHORT_CLUSTER = /^-([A-Za-z]+)/;

/** Refuses claude flags that would pick a different session than the one roamr carried. */
export function checkPassthrough(args: string[]): void {
  for (const arg of args) {
    const letters = arg.startsWith("--") ? "" : (SHORT_CLUSTER.exec(arg)?.[1] ?? "");
    if (FORBIDDEN_LONG.test(arg) || /[rc]/.test(letters)) {
      throw new UsageError(`roamr picks the session itself; do not pass ${arg} to claude (give the id as: roamr carry <profile> <session-id>)`);
    }
  }
}

/** Refusals that do not depend on the session: agent, credential variables. */
export function checkEnvironment(ctx: Ctx): void {
  if (underAgent(ctx.env)) {
    throw new RoamrError("run roamr in your own terminal to start an interactive Claude Code session");
  }
  for (const name of CREDENTIAL_VARS) {
    if (ctx.env[name] !== undefined) {
      throw new RoamrError(`${name} is set in this shell and would override the profile's login; unset it first`);
    }
  }
  if (ctx.env.CLAUDE_CODE_PROJECT_DIR_NAME !== undefined) {
    throw new RoamrError("CLAUDE_CODE_PROJECT_DIR_NAME is set, so roamr cannot tell which folder holds this project's sessions; unset it first");
  }
}

export function profileLabel(name: string, auth: AuthStatus): string {
  return `${name} (${planLabel(auth)})`;
}

function isTempOrHome(ctx: Ctx): string | null {
  if (ctx.cwd === ctx.home) return "this is your home folder, not a project";
  const temps = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/folders"];
  try {
    temps.push(realpathSync(tmpdir()));
  } catch (e) {
    throw new RoamrError(`cannot resolve the temp folder ${tmpdir()}: ${errorMessage(e)}`);
  }
  return temps.some((t) => ctx.cwd === t || ctx.cwd.startsWith(`${t}/`)) ? "this is a temporary folder" : null;
}

function assertNotRunning(ctx: Ctx, profiles: string[], id: string): void {
  const running = findRunning(ctx, profiles, id);
  if (running !== null) {
    throw new RoamrError(`session ${id} is still running in profile '${running.profile}' (${running.detail}); exit it first`);
  }
}

function pickSession(ctx: Ctx, sessions: Session[], id: string | null, profiles: string[]): Session {
  const where = `${ctx.cwd} in profiles: ${profiles.join(", ")}`;
  if (id === null) {
    const newest = sessions[0];
    if (newest === undefined) throw new RoamrError(`no session for ${where}`);
    return newest;
  }
  const found = sessions.find((s) => s.id === id);
  if (found === undefined) throw new RoamrError(`no session ${id} for ${where}`);
  return found;
}

interface Plan {
  session: Session;
  source: Copy;
  target: string;
  targetCopy: Copy | undefined;
  /** The target's copy when it differs from the source beyond a prefix; it is backed up and replaced. */
  conflict: Copy | null;
  /** Turns in the conflicting copy that the source lacks. */
  conflictTurns: number;
}

function turnsMissingFrom(copy: Copy, other: Copy): number {
  return turnsAfter(copy, commonPrefix(copy, other));
}

function planCopy(session: Session, target: string, from: string | null): Plan {
  let source = session.newest;
  if (from !== null) {
    const chosen = session.copies.find((c) => c.profile === from);
    if (chosen === undefined) {
      throw new RoamrError(`--from ${from}: profile '${from}' has no copy of ${session.id} (copies: ${session.copies.map((c) => c.profile).join(", ")})`);
    }
    source = chosen;
  } else if (session.diverged) {
    const lines = session.copies.map((c) => {
      const missing = Math.max(...session.copies.filter((o) => o !== c).map((o) => turnsMissingFrom(c, o)));
      return `  ${c.profile}: ${count(missing, "turn")} the other copies lack (${bytes(c.size)}, ${ago(Date.now() - c.mtimeMs)})`;
    });
    throw new RoamrError(
      [
        `the copies of ${session.id} have diverged: each has turns the other lacks.`,
        ...lines,
        `Choose the copy to keep: roamr carry ${target} ${session.id} --from <profile>. The other copy is backed up first.`,
      ].join("\n"),
    );
  }
  const targetCopy = session.copies.find((c) => c.profile === target);
  const conflict = targetCopy !== undefined && targetCopy !== source && !isPrefix(targetCopy, source) ? targetCopy : null;
  const conflictTurns = conflict === null ? 0 : turnsMissingFrom(conflict, source);
  return { session, source, target, targetCopy, conflict, conflictTurns };
}

function unsafeEntry(path: string, directory: boolean): string | null {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st || (directory ? st.isDirectory() : st.isFile() && st.nlink === 1)) return null;
  return path;
}

function unsafeTree(path: string): string | null {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st || (st.isFile() && st.nlink === 1)) return null;
  if (!st.isDirectory()) return path;
  for (const child of readdirSync(path)) {
    const unsafe = unsafeTree(join(path, child));
    if (unsafe) return unsafe;
  }
  return null;
}

/** Identifies links and special files that would escape a private session copy. */
export function unsafeSessionPath(ctx: Ctx, profile: string, project: string, id: string): string | null {
  const root = profileDir(ctx, profile);
  const projects = join(root, "projects");
  const dir = join(projects, project);
  const history = join(root, "file-history");
  for (const parent of [root, projects, dir, history, join(dir, id), join(history, id)]) {
    const bad = unsafeEntry(parent, true);
    if (bad) return bad;
  }
  return unsafeEntry(join(dir, id + ".jsonl"), false) ?? unsafeEntry(join(dir, "." + id + ".roamr-tmp"), false)
    ?? unsafeTree(join(dir, id)) ?? unsafeTree(join(history, id));
}

function checkSessionPaths(ctx: Ctx, session: Session, target: string, source: Copy): void {
  const destination = session.copies.find(copy => copy.profile === target) ?? { profile: target, projectDir: source.projectDir };
  for (const copy of destination === source ? [source] : [source, destination]) {
    const bad = unsafeSessionPath(ctx, copy.profile, basename(copy.projectDir), session.id);
    if (bad) throw new RoamrError(`unsafe session path ${bad}; carry requires private regular files and directories`);
  }
}

/** Saves the target's transcript, subagent folder and checkpoints before an overwrite. */
function backupConflict(ctx: Ctx, plan: Plan, copy: Copy): string {
  const stamp = new Date(ctx.now()).toISOString().replace(/[:.]/g, "-");
  const root = roamrHome(ctx);
  const backups = join(root, "carries");
  const unsafe = unsafeEntry(root, true) ?? unsafeEntry(backups, true);
  if (unsafe) throw new RoamrError(`unsafe backup directory ${unsafe}`);
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(backups, `${stamp}-${plan.session.id}-`));
  cpSync(copy.file, join(dir, basename(copy.file)), { preserveTimestamps: true });
  const sub = join(copy.projectDir, plan.session.id);
  if (existsSync(sub)) cpSync(sub, join(dir, plan.session.id), { recursive: true, preserveTimestamps: true });
  const history = join(profileDir(ctx, copy.profile), "file-history", plan.session.id);
  if (existsSync(history)) cpSync(history, join(dir, "file-history", plan.session.id), { recursive: true, preserveTimestamps: true });
  return dir;
}

/** Copies subagent transcripts and checkpoints first, then the transcript through a temp file. */
function copySession(ctx: Ctx, plan: Plan, profiles: string[]): void {
  const { source, session, target } = plan;
  const id = session.id;
  const targetRoot = profileDir(ctx, target);
  const destDir = plan.targetCopy?.projectDir ?? join(targetRoot, "projects", basename(source.projectDir));
  mkdirSync(destDir, { recursive: true, mode: 0o700 });

  const sub = join(source.projectDir, id);
  if (existsSync(sub)) cpSync(sub, join(destDir, id), { recursive: true, force: true, preserveTimestamps: true });

  const history = join(profileDir(ctx, source.profile), "file-history", id);
  if (existsSync(history)) {
    cpSync(history, join(targetRoot, "file-history", id), {
      recursive: true,
      force: plan.conflict !== null,
      errorOnExist: false,
      preserveTimestamps: true,
    });
  }

  assertNotRunning(ctx, profiles, id);
  const tmp = join(destDir, `.${id}.roamr-tmp`);
  // Remove a stale private temp file; exclusive creation never follows a replacement link.
  rmSync(tmp, { force: true });
  copyFileSync(source.file, tmp, constants.COPYFILE_EXCL);
  try {
    chmodSync(tmp, source.mode & 0o777);
    const when = new Date(source.mtimeMs);
    utimesSync(tmp, when, when);
    renameSync(tmp, join(destDir, `${id}.jsonl`));
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Copies the approved session and returns its native launch as a separate step. */
export async function prepareCarry(ctx: Ctx, opts: CarryOptions, native?: string, verifyTransfer?: (source: Copy) => void): Promise<(() => Promise<number>) | false> {
  assertSupportedPlatform(ctx, "carry");
  checkEnvironment(ctx);
  await requireSupportedClaude(ctx, "carry", native);
  checkPassthrough(opts.claudeArgs);
  const problem = nameProblem(opts.profile);
  if (problem !== undefined) throw new UsageError(problem);
  if (opts.id !== null && !SESSION_ID.test(opts.id)) throw new UsageError(`'${opts.id}' is not a session id`);

  const list = requireList(ctx);
  if (!list.included.includes(opts.profile)) {
    throw notOptedIn(list, opts.profile);
  }
  const targetDir = profileDir(ctx, opts.profile);
  if (!existsSync(targetDir)) throw new RoamrError(`profile folder ${targetDir} does not exist`);

  const profiles = list.included;
  const session = pickSession(ctx, findSessions(ctx, profiles, opts.id), opts.id, profiles);
  assertNotRunning(ctx, profiles, session.id);
  const candidates = opts.from === null ? session.copies : session.copies.filter(copy => copy.profile === opts.from);
  for (const candidate of candidates) checkSessionPaths(ctx, session, opts.profile, candidate);
  const plan = planCopy(session, opts.profile, opts.from);
  const { source } = plan;
  if (endsMidLine(source)) {
    throw new RoamrError(`${source.file} ends mid-line; it may still be written to. Exit the session and try again`);
  }
  const t = plan.conflict;
  if (t !== null && plan.conflictTurns > 0 && opts.from === null) {
    throw new RoamrError(
      [
        `the '${t.profile}' copy of ${session.id} has ${count(plan.conflictTurns, "turn")} the '${source.profile}' copy lacks; carrying would drop them.`,
        `  ${source.profile}: ${bytes(source.size)}, ${ago(ctx.now() - source.mtimeMs)}`,
        `  ${t.profile}: ${bytes(t.size)}, ${ago(ctx.now() - t.mtimeMs)}`,
        `Choose the copy to keep: roamr carry ${opts.profile} ${session.id} --from <profile>. The other copy is backed up first.`,
      ].join("\n"),
    );
  }

  const [sourceAuth, targetAuth] = await Promise.all([
    authStatus(ctx, source.profile, profileEnv(ctx, source.profile), native),
    authStatus(ctx, opts.profile, profileEnv(ctx, opts.profile), native),
  ]);
  if (!targetAuth.loggedIn) {
    const how = opts.profile === ME ? "claude auth login" : `CLAUDE_CONFIG_DIR=${targetDir} claude auth login`;
    throw new RoamrError(`profile '${opts.profile}' is not signed in; sign in first: ${how}`);
  }
  if (targetAuth.authMethod !== "claude.ai") {
    throw new RoamrError(
      `profile '${opts.profile}' would authenticate with '${targetAuth.authMethod}', not its claude.ai login; check its settings 'env', apiKeyHelper and provider variables`,
    );
  }

  const age = ctx.now() - source.mtimeMs;
  const reasons: string[] = [];
  if (opts.id === null && age > NOT_RECENT_MS) reasons.push(`the newest session here was last active ${ago(age)}`);
  else if (age > OLD_MS) reasons.push(`this session was last active ${ago(age)}`);
  const place = isTempOrHome(ctx);
  if (place !== null) reasons.push(place);
  for (const [name, auth] of [
    [source.profile, sourceAuth],
    [opts.profile, targetAuth],
  ] as const) {
    if (isPersonalPlan(auth)) continue;
    reasons.push(
      auth.authMethod === "claude.ai"
        ? `'${name}' is on a ${planLabel(auth)} plan, which may belong to an organization`
        : `'${name}' signs in with ${auth.authMethod}, not a claude.ai login`,
    );
  }
  if (t !== null && plan.conflictTurns > 0) {
    reasons.push(`the '${t.profile}' copy's ${count(plan.conflictTurns, "turn")} will be backed up and replaced by the '${source.profile}' copy`);
  }

  const moving = source.profile !== opts.profile;
  const subagents = countFiles(join(source.projectDir, session.id));
  const checkpoints = countFiles(join(profileDir(ctx, source.profile), "file-history", session.id));
  const { prompts, unreadable } = await countPrompts(source.file);
  const title = sessionTitle(source) ?? "(untitled)";

  line(ctx, paint(ctx, "bold", "roamr carry"));
  rows(ctx, [
    ["session", title],
    ["id", session.id],
    ["folder", ctx.cwd],
    ["activity", `${count(prompts, "prompt")} · last active ${ago(age)}${unreadable > 0 ? ` · ${count(unreadable, "unreadable prompt line")}` : ""}`],
    ["accounts", `${profileLabel(source.profile, sourceAuth)} → ${profileLabel(opts.profile, targetAuth)}`],
    [
      "copies",
      moving
        ? `transcript (${bytes(source.size)}), ${count(subagents, "subagent file")}, ${count(checkpoints, "checkpoint")}`
        : `already newest in '${opts.profile}'; nothing to copy`,
    ],
    ["note", `the first reply rebuilds the prompt cache under '${opts.profile}' and costs more`],
    ...(t !== null && plan.conflictTurns === 0
      ? ([["replaces", `the '${t.profile}' copy, which has only bookkeeping lines and no turns the '${source.profile}' copy lacks (backed up first)`]] as Array<[string, string]>)
      : []),
  ]);
  for (const reason of reasons) line(ctx, `  ${paint(ctx, "yellow", "!")} ${reason}`);

  if (reasons.length > 0 && !opts.yes) {
    if (ctx.prompt === null) throw new RoamrError("this carry needs a yes (see above); rerun with -y if it is the right session");
    if (!(await ctx.prompt.confirm(`Continue '${title}' under '${opts.profile}'?`, false))) {
      line(ctx, "Nothing carried.");
      return false;
    }
  }

  if (moving) verifyTransfer?.(source);
  checkSessionPaths(ctx, session, opts.profile, source);
  if (moving) {
    if (t !== null) line(ctx, `  backed up the '${opts.profile}' copy to ${backupConflict(ctx, plan, t)}`);
    copySession(ctx, plan, profiles);
  }
  return () => {
    assertNotRunning(ctx, profiles, session.id);
    line(ctx, paint(ctx, "dim", `  starting claude --resume ${session.id} under '${opts.profile}'…`));
    return runInteractive(ctx, native ?? requireClaude(ctx), profileEnv(ctx, opts.profile), ["--resume", session.id, ...opts.claudeArgs]);
  };
}

/** Continues a session under another opted-in profile; resolves to Claude's exit code. */
export async function carry(ctx: Ctx, opts: CarryOptions): Promise<number> {
  const launch = await prepareCarry(ctx, opts);
  return launch ? launch() : 1;
}

/** The enrolled profile nearest a mistyped one; an excluded profile is never second-guessed. */
export function closeProfile(list: LoadedList, profile: string): string | null {
  return list.excluded.includes(profile) ? null : nearest(profile, list.included);
}

/** The refusal for a profile that is not enrolled, with a close match when there is one. */
export function notOptedIn(list: LoadedList, profile: string): RoamrError {
  const why = list.excluded.includes(profile) ? "you excluded it" : "it is not in your list";
  const close = closeProfile(list, profile);
  return new RoamrError(`profile '${profile}' is not opted in (${why}); ${close === null ? "" : `did you mean: roamr carry ${close}? Otherwise `}add it with: roamr init`);
}

/** Asks which enrolled profile to carry into; without a terminal it fails with the usage line and the choices. */
export async function chooseCarryProfile(ctx: Ctx, yes: boolean): Promise<string> {
  const profiles = loadList(ctx)?.included ?? [];
  if (ctx.prompt !== null && !yes && profiles.length > 0) {
    const picked = await ctx.prompt.select("Carry into which profile?", profiles.map((value) => ({ value, label: value })), null);
    if (picked !== null) return picked;
  }
  const usage = "choose a destination with: roamr carry <profile> [session-id]";
  throw new UsageError(profiles.length > 0 ? `${usage}\nenrolled profiles: ${profiles.join(", ")}` : `${usage}\nno profiles are enrolled yet; run: roamr init`);
}
