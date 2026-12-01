import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Change } from "../changes.js";
import { applyChanges, describeChange, withSetupLock } from "../changes.js";
import type { AuthStatus } from "../claude.js";
import { excludesChange } from "../claude-instructions.js";
import { authStatus, checkSetupVersion, checkStorageEnvironment, claudeVersion, isPersonalPlan, planLabel, profileEnv, requireClaude } from "../claude.js";
import type { Ctx } from "../context.js";
import { assertSupportedPlatform, errorMessage, RoamrError, UsageError } from "../context.js";
import { line, mark, paint, printJson } from "../output.js";
import { ME, listPath, nameProblem, profileDir } from "../paths.js";
import { loadList, serializeList } from "../profiles.js";
import type { Choice } from "../prompt.js";
import type { Shell } from "../shell.js";
import {
  completionPath,
  completionScript,
  detectShell,
  existingCommand,
  profileAlias,
  rcPath,
  readOrNull,
  splitBlock,
  shortAlias,
  sourceCompletion,
  withBlock,
} from "../shell.js";
import { printChecks, runDoctor } from "./doctor.js";

/** Parts of ~/.claude a new profile may share by symlink. */
export const SHAREABLE = ["settings.json", "skills", "plugins", "commands", "hooks", "CLAUDE.md"];
/** Never shared: Claude Code expects its own session history and memory in every profile. */
export const NEVER_SHARED = ["projects", "history.jsonl"];
export const SHORT_ALIASES = ["rr", "ro"];

export interface InitOptions {
  yes: boolean;
  dryRun: boolean;
  profiles: string[] | null;
  newProfile: string | null;
  share: string[] | null;
  aliases: boolean;
  completions: boolean;
  shortAlias: string | null;
}

interface Candidate {
  name: string;
  dir: string;
  auth: AuthStatus | null;
  error: string | null;
}

/** ~/.claude and ~/.claude-NAME folders; entries with names roamr cannot use are reported, not fatal. */
export function discoverProfiles(ctx: Ctx): { names: string[]; skipped: string[] } {
  const names: string[] = [];
  const skipped: string[] = [];
  for (const entry of readdirSync(ctx.home).sort()) {
    let name: string;
    if (entry === ".claude") name = ME;
    else if (entry.startsWith(".claude-")) name = entry.slice(".claude-".length);
    else continue;
    const path = join(ctx.home, entry);
    if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;
    if (entry !== ".claude" && (nameProblem(name) !== undefined || name === ME)) {
      skipped.push(entry);
      continue;
    }
    names.push(name);
  }
  return { names, skipped };
}

async function probe(ctx: Ctx, name: string): Promise<Candidate> {
  const dir = profileDir(ctx, name);
  try {
    return { name, dir, auth: await authStatus(ctx, name), error: null };
  } catch (e) {
    return { name, dir, auth: null, error: errorMessage(e) };
  }
}

function accountText(c: Candidate): string {
  if (c.error !== null) return "could not check";
  if (c.auth === null) return "not checked";
  if (!c.auth.loggedIn) return "signed out";
  return `${c.auth.email ?? "unknown email"} · ${planLabel(c.auth)}`;
}

/** Pre-checked only when signed in on a personal plan; failed probes and organization plans start unchecked. */
function startsChecked(c: Candidate | undefined): boolean {
  return c?.auth?.loggedIn === true && isPersonalPlan(c.auth);
}

/** Why a signed-in profile should not be opted in without thought, or null. */
function accountWarning(c: Candidate): string | null {
  if (c.auth === null || !c.auth.loggedIn || isPersonalPlan(c.auth)) return null;
  if (c.auth.authMethod !== "claude.ai") {
    return `signs in with ${c.auth.authMethod}, not a claude.ai login; roamr refuses to carry into it`;
  }
  return `${planLabel(c.auth)}: may belong to an organization; include it only if its policy allows moving work into it`;
}

interface Selection {
  included: string[];
  excluded: string[];
  /** Listed profiles whose folder no longer exists. */
  dropped: string[];
  newProfile: string | null;
  share: string[];
  aliases: string[];
  completions: boolean;
  shortAlias: string | null;
  needsProfilesFlag: boolean;
}

async function choose(ctx: Ctx, opts: InitOptions, names: string[], candidates: Map<string, Candidate>, shell: Shell | null): Promise<Selection> {
  const own = loadList(ctx);
  const p = ctx.prompt;

  let defaults: string[];
  if (own !== null) defaults = own.included.filter((n) => names.includes(n));
  else defaults = names.filter((n) => startsChecked(candidates.get(n)));
  const dropped = (own?.included ?? []).filter((n) => !names.includes(n));

  let included: string[];
  let needsProfilesFlag = false;
  if (opts.profiles !== null) {
    for (const n of opts.profiles) {
      if (!names.includes(n) && n !== opts.newProfile) throw new UsageError(`--profiles names '${n}', but ${profileDir(ctx, n)} does not exist`);
    }
    included = opts.profiles.filter((n) => n !== opts.newProfile);
  } else if (p !== null) {
    const choices: Choice<string>[] = names.map((n) => {
      const c = candidates.get(n);
      if (c === undefined) return { value: n, label: `${n} · not checked`, hint: "left out of your list before; select it to check its account" };
      return { value: n, label: `${n} · ${accountText(c)}`, hint: c.error ?? accountWarning(c) ?? undefined };
    });
    included = await p.multiselect("Which profiles should roamr use?", choices, defaults);
    for (const n of included.filter((name) => !candidates.has(name))) {
      const c = await probe(ctx, n);
      candidates.set(n, c);
      line(ctx, `  ${n}: ${accountText(c)}${c.error === null ? "" : ` (${c.error})`}`);
      if (!startsChecked(c) && !(await p.confirm(`Include '${n}' anyway? ${accountWarning(c) ?? accountText(c)}`, false))) {
        included = included.filter((name) => name !== n);
      }
    }
  } else {
    included = defaults;
    needsProfilesFlag = own === null;
  }

  for (const n of included) {
    if (!candidates.has(n)) candidates.set(n, await probe(ctx, n));
  }

  let newProfile = opts.newProfile;
  let share = opts.share ?? [];
  if (newProfile === null && p !== null && (await p.confirm("Create a new profile for another of your accounts?", false))) {
    newProfile = await p.text("Profile name (its folder will be ~/.claude-<name>)", (v) => newProfileProblem(ctx, v));
    const available = SHAREABLE.filter((s) => existsSync(join(profileDir(ctx, ME), s)));
    share = await p.multiselect(
      "Share these from ~/.claude by symlink? (projects/ and history.jsonl always stay separate)",
      available.map((s) => ({ value: s, label: s })),
      available,
    );
  }
  if (newProfile !== null) {
    const problem = newProfileProblem(ctx, newProfile);
    if (problem !== undefined) throw new UsageError(problem);
    for (const s of share) {
      if (NEVER_SHARED.includes(s)) throw new UsageError(`${s} is never shared: each profile needs its own session history and memory`);
      if (!SHAREABLE.includes(s)) throw new UsageError(`cannot share '${s}'; choose from ${SHAREABLE.join(", ")}`);
    }
  }

  const all = newProfile === null ? included : [...included, newProfile];
  const excluded = names.filter((n) => !all.includes(n));

  let aliases: string[] = [];
  let completions = false;
  let short: string | null = null;
  if (shell !== null) {
    const previous = splitBlock(readOrNull(rcPath(ctx, shell)) ?? "").block;
    const previousShort = SHORT_ALIASES.find((s) => previous?.includes(`alias ${s}=`) === true || previous?.includes(`alias ${s} `) === true) ?? null;
    const completionsDefault = previous === null || previous.includes(completionPath(ctx, shell));
    const missing = all.filter((n) => n !== ME && existingCommand(ctx, shell, `claude-${n}`) === null);
    if (!opts.aliases) aliases = [];
    else if (p !== null && missing.length > 0) {
      aliases = await p.multiselect(
        "Add claude-<name> aliases to start Claude Code under a profile?",
        missing.map((n) => ({ value: n, label: `claude-${n}` })),
        missing,
      );
    } else aliases = missing;

    completions = opts.completions && (p === null ? completionsDefault : await p.confirm(`Install ${shell} completions for roamr?`, completionsDefault));

    const clashes = new Map(SHORT_ALIASES.map((s) => [s, existingCommand(ctx, shell, s)]));
    if (opts.shortAlias !== null) {
      const taken = clashes.get(opts.shortAlias);
      if (taken !== null && taken !== undefined) {
        const free = SHORT_ALIASES.find((s) => clashes.get(s) === null);
        throw new RoamrError(`'${opts.shortAlias}' is already a command (${taken})${free === undefined ? "" : `; try --short-alias ${free}`}`);
      }
      short = opts.shortAlias;
    } else if (p !== null) {
      const free = SHORT_ALIASES.filter((s) => clashes.get(s) === null);
      const taken = SHORT_ALIASES.filter((s) => clashes.get(s) !== null).map((s) => `${s} is taken (${clashes.get(s)})`);
      if (free.length > 0) {
        short = await p.select(
          `Add a short alias for roamr?${taken.length > 0 ? ` (${taken.join("; ")})` : ""}`,
          [{ value: null, label: "No, keep typing roamr" }, ...free.map((s) => ({ value: s, label: s }))],
          previousShort !== null && free.includes(previousShort) ? previousShort : null,
        );
      }
    } else if (previousShort !== null && clashes.get(previousShort) === null) {
      short = previousShort;
    }
  }
  return { included, excluded, dropped, newProfile, share, aliases, completions, shortAlias: short, needsProfilesFlag };
}

function newProfileProblem(ctx: Ctx, name: string): string | undefined {
  if (name === ME) return "'me' is ~/.claude; pick another name";
  const problem = nameProblem(name);
  if (problem !== undefined) return problem;
  if (existsSync(profileDir(ctx, name))) return `${profileDir(ctx, name)} already exists`;
  return undefined;
}

function buildChanges(ctx: Ctx, sel: Selection, shell: Shell | null): Change[] {
  const changes: Change[] = [];
  const included = sel.newProfile === null ? sel.included : [...sel.included, sel.newProfile];
  const listText = serializeList({ included, excluded: sel.excluded });
  const listFile = listPath(ctx);
  const listBefore = readOrNull(listFile);
  if (listBefore !== listText) changes.push({ kind: "file", path: listFile, before: listBefore, after: listText });

  if (sel.newProfile !== null) {
    const dir = profileDir(ctx, sel.newProfile);
    changes.push({ kind: "mkdir", path: dir });
    for (const s of sel.share) changes.push({ kind: "symlink", path: join(dir, s), target: join(profileDir(ctx, ME), s) });
    if (!sel.share.includes("settings.json")) {
      const { change } = excludesChange(ctx, sel.newProfile);
      if (change !== null) changes.push(change);
    }
  }

  if (shell !== null) {
    const body: string[] = sel.aliases.map((n) => profileAlias(shell, n));
    if (sel.shortAlias !== null) body.push(...shortAlias(shell, sel.shortAlias));
    if (sel.completions) {
      const path = completionPath(ctx, shell);
      const script = completionScript(shell, sel.shortAlias);
      const before = readOrNull(path);
      if (before !== script) changes.push({ kind: "file", path, before, after: script });
      body.push(...sourceCompletion(shell, path));
    }
    const rc = rcPath(ctx, shell);
    const before = readOrNull(rc);
    const after = withBlock(before ?? "", body);
    if (after !== (before ?? "")) changes.push({ kind: "file", path: rc, before, after });
  }
  return changes;
}

function login(ctx: Ctx, profile: string): Promise<number> {
  const claude = requireClaude(ctx);
  return new Promise((resolve, reject) => {
    const child = spawn(claude, ["auth", "login"], { stdio: "inherit", env: profileEnv(ctx, profile) });
    child.on("error", (e) => reject(new RoamrError(`could not run claude auth login: ${e.message}`)));
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

function checkOptions(opts: InitOptions, shell: Shell | null): void {
  if (opts.shortAlias !== null && !SHORT_ALIASES.includes(opts.shortAlias)) {
    throw new UsageError(`--short-alias must be one of ${SHORT_ALIASES.join(", ")}`);
  }
  if (opts.share !== null && opts.newProfile === null) throw new UsageError("--share applies only with --new NAME");
  if (opts.shortAlias !== null && shell === null) throw new UsageError("--short-alias needs zsh, bash or fish as $SHELL");
}

export async function init(ctx: Ctx, opts: InitOptions): Promise<number> {
  assertSupportedPlatform(ctx, "init with --profiles, --share, --no-aliases, --no-completions or --short-alias");
  checkStorageEnvironment(ctx);
  const shell = detectShell(ctx.env);
  checkOptions(opts, shell);
  const claude = requireClaude(ctx);
  const version = await claudeVersion(ctx);
  checkSetupVersion(ctx, version);
  const { names, skipped } = discoverProfiles(ctx);
  if (!names.includes(ME)) throw new RoamrError(`${profileDir(ctx, ME)} does not exist; run claude once to create it`);

  const own = loadList(ctx);
  const toProbe = own === null ? names : names.filter((n) => own.included.includes(n) || opts.profiles?.includes(n) === true);
  const candidates = new Map((await Promise.all(toProbe.map((n) => probe(ctx, n)))).map((c) => [c.name, c]));

  const human = ctx.mode !== "json";
  if (human) {
    line(ctx, paint(ctx, "bold", "roamr init"));
    line(ctx, `  Claude Code ${version} at ${claude}`);
    line(ctx);
    line(ctx, paint(ctx, "bold", "Profiles found"));
    for (const n of names) {
      const c = candidates.get(n);
      const text = c === undefined ? "not checked (left out of your list)" : accountText(c);
      line(ctx, `  ${n.padEnd(8)} ${text}  ${paint(ctx, "dim", profileDir(ctx, n))}`);
      const warning = c === undefined ? null : accountWarning(c);
      if (warning !== null) line(ctx, `  ${mark(ctx, "warn")} ${warning}`);
    }
    for (const s of skipped) line(ctx, paint(ctx, "dim", `  skipped ~/${s}: not a usable profile name`));
    line(ctx);
  }

  const sel = await choose(ctx, opts, names, candidates, shell);
  const changes = buildChanges(ctx, sel, shell);

  const summary = {
    claude: { path: claude, version },
    profiles: names.map((n) => {
      const c = candidates.get(n);
      return { name: n, dir: profileDir(ctx, n), checked: c !== undefined, auth: c?.auth ?? null, error: c?.error ?? null };
    }),
    skipped,
    included: sel.newProfile === null ? sel.included : [...sel.included, sel.newProfile],
    excluded: sel.excluded,
    dropped: sel.dropped,
    newProfile: sel.newProfile === null ? null : { name: sel.newProfile, share: sel.share },
    shell,
    changes,
  };

  if (human) {
    line(ctx, paint(ctx, "bold", "Plan"));
    line(ctx, `  enrolled profiles: ${summary.included.join(", ") || "(none)"}`);
    if (sel.excluded.length > 0) line(ctx, `  excluded, never checked again: ${sel.excluded.join(", ")}`);
    if (sel.newProfile !== null && sel.share.includes("settings.json")) {
      line(ctx, `  ${profileDir(ctx, sel.newProfile)}/settings.json is shared with ~/.claude; left unchanged, so ~/.claude instructions still load`);
    }
    for (const n of sel.dropped) line(ctx, `  ${mark(ctx, "warn")} '${n}' was on your list but ${profileDir(ctx, n)} is gone; it will be removed from the list`);
    if (shell === null) line(ctx, paint(ctx, "dim", `  shell ${ctx.env.SHELL ?? "(unset)"} is not zsh, bash or fish; skipping aliases and completions`));
    line(ctx);
    if (changes.length === 0) line(ctx, "  Nothing to change; roamr is already set up this way.");
    for (const c of changes) for (const l of describeChange(ctx, c)) line(ctx, `  ${l}`);
    line(ctx);
  }

  const wantsWrite = changes.length > 0 && !opts.dryRun;
  let apply = false;
  if (wantsWrite) {
    if (opts.yes) apply = true;
    else if (ctx.prompt !== null) apply = await ctx.prompt.confirm("Apply these changes?", true);
  }
  if (apply && sel.needsProfilesFlag) {
    throw new UsageError("no profile list to import; name the profiles to opt in, e.g. --profiles me,work");
  }

  if (!apply) {
    if (human && changes.length > 0) {
      line(ctx, opts.dryRun ? "Dry run: nothing written." : ctx.prompt === null ? "Nothing written. Rerun with --yes to apply." : "Nothing written.");
    }
    if (ctx.mode === "json") printJson(ctx, { ...summary, applied: false, runDir: null, doctor: [] });
    return 0;
  }
  return withSetupLock(ctx, async () => {
    const runDir = applyChanges(ctx, "init", changes);
    if (human) {
      line(ctx, `Applied. Backups and journal: ${runDir}`);
      line(ctx, "Undo with: roamr undo");
    }
    if (sel.newProfile !== null) {
      if (ctx.prompt !== null && (await ctx.prompt.confirm(`Sign in to '${sel.newProfile}' now (claude auth login)?`, true))) {
        const code = await login(ctx, sel.newProfile);
        if (code !== 0) line(ctx, `claude auth login exited ${code}; sign in later with: CLAUDE_CONFIG_DIR=${profileDir(ctx, sel.newProfile)} claude auth login`);
      } else if (human) {
        line(ctx, `Next: sign in with CLAUDE_CONFIG_DIR=${profileDir(ctx, sel.newProfile)} claude auth login`);
      }
    }
    if (shell !== null && human) line(ctx, `Open a new shell (or source ${rcPath(ctx, shell)}) to use the aliases.`);
    const doctorChecks = await runDoctor(ctx);
    if (human) {
      line(ctx);
      line(ctx, paint(ctx, "bold", "roamr doctor"));
      printChecks(ctx, doctorChecks);
    }
    if (ctx.mode === "json") printJson(ctx, { ...summary, applied: true, runDir, doctor: doctorChecks });
    return doctorChecks.some((c) => c.level === "fail") ? 1 : 0;
  });
}
