import { existsSync, lstatSync, readFileSync, realpathSync, readdirSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { dirname, isAbsolute, join } from "node:path";
import { applyChanges, nextRunDir, withSetupLock, type Change } from "../changes.js";
import { assertSupportedPlatform, errorMessage, RoamrError, UsageError, type Ctx } from "../context.js";
import { pathEntries } from "../claude.js";
import { DEFAULT_INHERITANCE, inheritanceFields, SYNC_OFF, syncKeysSet, type Inheritance } from "../claude-instructions.js";
import { findProfileFolders } from "../discovery.js";
import { claudeAdapter } from "../onboard-claude.js";
import { codexAdapter } from "../onboard-codex.js";
import { LoginExitError, type ReuseItem, type RuntimeAdapter } from "../onboard-types.js";
import { line, printJson } from "../output.js";
import { loadList } from "../profiles.js";
import { includeCommand } from "./accounts.js";
import { listPath, profileDir, roamrHome, shortPath, shortText } from "../paths.js";
import { nearest } from "../suggest.js";
import { onboardingCommand, shQuote } from "../shell.js";
import { init, type InitOptions } from "./init.js";
import { launcherPath, samePath, windowsPathFix } from "../windows.js";

export interface OnboardingOptions extends InitOptions {
  runtime?: string;
  desktop?: boolean;
  source?: string;
  setting?: string;
  session?: string;
  verbose?: boolean;
  /** --md or --no-md; undefined when neither was given. */
  md?: boolean;
  /** --sync or --no-sync; undefined when neither was given. */
  sync?: boolean;
}

function identity(path: string): string {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return identity(dirname(path)) + "/" + path.slice(dirname(path).length + 1);
  return [realpathSync(path), st.dev, st.ino, st.mode].join(":");
}

const installedAdapters = [claudeAdapter, codexAdapter];

// The Sign-in row already states the login; this detail only repeats it with the profile folder.
const isSignInDetail = (detail: string): boolean => detail.startsWith("Sign-in: ");

async function selectRuntime(ctx: Ctx, runtimes: readonly RuntimeAdapter[], requested: string | undefined, named: boolean): Promise<{ runtime: RuntimeAdapter; defaulted: boolean }> {
  if (requested !== undefined && !runtimes.some(r => r.id === requested)) throw new UsageError("choose --agent " + runtimes.map(r => r.id).join(" or "));
  const choices = [];
  const errors: string[] = [];
  for (const runtime of runtimes.filter(r => !requested || r.id === requested)) {
    try {
      const version = await runtime.detect(ctx);
      if (version) choices.push({ value: runtime.id, label: runtime.label, hint: version, runtime });
    } catch (e) {
      errors.push(`${runtime.label}: ${errorMessage(e)}`);
    }
  }
  if (!choices.length && errors.length) throw new RoamrError(`${errors.join("\n")}\nInstall Claude Code 2.1.x or newer, or Codex 0.162.1 or later, then run roamr init again.`);
  if (errors.length) ctx.stderr.write(errors.join("\n") + "\n");
  if (!choices.length) throw new RoamrError(requested ? `No supported ${requested} found on PATH. Install it, then run roamr init again.` : "Install Claude Code or Codex, then run roamr init again.");
  if (choices.length === 1 && choices[0]) return { runtime: choices[0].runtime, defaulted: false };
  const preferred = choices.find(c => c.value === "claude") ?? choices[0];
  if (named && preferred) return { runtime: preferred.runtime, defaulted: true };
  if (!ctx.prompt) throw new UsageError("Both Claude Code and Codex are installed. Name a profile, e.g. roamr init work, or add --claude or --codex.");
  const selected = await ctx.prompt.select("Which agent?", choices, preferred?.value ?? null);
  const choice = choices.find(c => c.value === selected);
  if (!choice) throw new RoamrError("agent selection cancelled", 130);
  return { runtime: choice.runtime, defaulted: false };
}

interface Enrollment extends Partial<Inheritance> {
  desktop: boolean;
  reuse: ReuseItem | null;
}

function readEnrollment(path: string): { before: string | null; saved: Enrollment | null } {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return { before: null, saved: null };
  if (!file.isFile()) throw new RoamrError(`expected a regular enrollment record at ${path}`);
  const before = readFileSync(path, "utf8");
  let data: unknown;
  try {
    data = JSON.parse(before);
  } catch (e) {
    throw new RoamrError(`invalid JSON in ${path}: ${errorMessage(e)}`);
  }
  if (!data || typeof data !== "object" || !("desktop" in data) || typeof data.desktop !== "boolean" || !("reuse" in data)) throw new RoamrError(`invalid enrollment record at ${path}`);
  const item = data.reuse;
  const inherit = inheritanceFields(data, path);
  if (item === null) return { before, saved: { desktop: data.desktop, reuse: null, ...inherit } };
  if (!item || typeof item !== "object" || !("source" in item) || typeof item.source !== "string" ||
    !("value" in item) || typeof item.value !== "string" || !("flag" in item) || (item.flag !== "session" && item.flag !== "copy-setting") ||
    !("label" in item) || typeof item.label !== "string") throw new RoamrError(`invalid reuse selection at ${path}`);
  const cwd = "cwd" in item ? item.cwd : undefined;
  if (cwd !== undefined && (typeof cwd !== "string" || !isAbsolute(cwd))) throw new RoamrError(`invalid project directory in ${path}`);
  return { before, saved: { desktop: data.desktop, reuse: { ...(cwd && { cwd }), source: item.source, value: item.value, flag: item.flag, label: item.label }, ...inherit } };
}

export function enrolledAgentProfiles(ctx: Ctx): Array<{ agent: string; name: string; command: string; desktop: string | null }> {
  const profiles = [];
  for (const runtime of installedAdapters) {
    const dir = join(roamrHome(ctx), "onboarding", runtime.id);
    if (!lstatSync(dir, { throwIfNoEntry: false })) continue;
    for (const entry of readdirSync(dir).sort()) {
      if (!entry.endsWith(".json")) continue;
      const name = entry.slice(0, -5);
      const problem = runtime.validateName(name);
      if (problem) throw new RoamrError(`invalid enrollment filename ${entry}: ${problem}`);
      const enrollment = readEnrollment(join(dir, entry)).saved;
      if (enrollment) profiles.push({
        agent: runtime.id, name, command: runtime.id + "-" + name,
        desktop: enrollment.desktop && runtime.desktopName ? runtime.desktopName(name) + ".app" : null,
      });
    }
  }
  return profiles;
}

/** Names roamr already manages for an agent: enrollment records, plus for Claude the included and excluded lists. */
export function managedProfileNames(ctx: Ctx, agent: string): Set<string> {
  const names = new Set(enrolledAgentProfiles(ctx).filter(p => p.agent === agent).map(p => p.name));
  if (agent === "claude") for (const name of [...(loadList(ctx)?.included ?? []), ...(loadList(ctx)?.excluded ?? [])]) names.add(name);
  return names;
}

async function chooseReuse(ctx: Ctx, runtime: RuntimeAdapter, name: string, opts: OnboardingOptions, saved: Enrollment | null, picker: boolean): Promise<ReuseItem | null> {
  for (const [flag, value] of [["--from", opts.source], ["--session", opts.session], ["--copy-setting", opts.setting]]) {
    if (value === "") throw new UsageError(`${flag} requires a value`);
  }
  const explicit = opts.source !== undefined || opts.session !== undefined || opts.setting !== undefined;
  if (opts.session && opts.setting) throw new UsageError("choose one --session or --copy-setting");
  if (saved && (!explicit || (opts.source === saved.reuse?.source &&
      (opts.session ?? opts.setting) === saved.reuse?.value && (opts.session ? "session" : "copy-setting") === saved.reuse?.flag))) return saved.reuse;
  if (!explicit && (!picker || !ctx.prompt)) return null;
  const items = await runtime.reuse(ctx, name);
  if (!explicit) {
    if (!items.length || await ctx.prompt?.select(`How should ${name} start?`, [
      { value: "fresh", label: "Start fresh" }, { value: "reuse", label: runtime.id === "codex" ? "Copy a model preference" : "Reuse from an existing profile" },
    ], "fresh") !== "reuse") return null;
  }
  const flag = opts.session !== undefined ? "session" : opts.setting !== undefined ? "copy-setting" : undefined;
  if (runtime.id === "claude" && opts.source !== undefined && opts.source !== name) {
    const list = loadList(ctx);
    if (list && !list.included.includes(opts.source)) {
      if (!existsSync(profileDir(ctx, opts.source))) {
        const close = nearest(opts.source, [...list.included, ...list.excluded].filter(n => n !== name && existsSync(profileDir(ctx, n))));
        throw new UsageError(`there is no profile named ${opts.source}.${close === null ? "" : ` Did you mean: ${close}?`}`);
      }
      const excluded = list.excluded.includes(opts.source);
      throw new UsageError(`${opts.source} ${excluded ? "is excluded from" : "is not in"} your profile list, so roamr does not read its sessions. ${excluded ? "Include" : "Add"} it with: ${includeCommand(list.included, opts.source)}`);
    }
  }
  const eligible = items.filter(i => (!flag || i.flag === flag && i.value === (opts.session ?? opts.setting)) && (!opts.source || i.source === opts.source));
  if (!eligible.length && !items.length && flag === "session") {
    const reason = runtime.reuseUnavailable?.(ctx, name);
    if (reason) throw new UsageError(reason);
  }
  if (!eligible.length) throw new UsageError(`no eligible ${flag ?? "reuse item"} for ${runtime.label} from ${opts.source ?? "available profiles"}`);
  const sources = [...new Set(eligible.map(i => i.source))];
  let source = opts.source ?? (sources.length === 1 ? sources[0] : undefined);
  if (source === undefined) {
    if (!ctx.prompt) throw new UsageError("choose a named source with --from PROFILE");
    source = await ctx.prompt.select(runtime.id === "codex" ? "Copy the model preference from which profile?" : "Reuse from which local profile?", sources.map(value => ({ value, label: value })), null) ?? undefined;
  }
  const available = eligible.filter(i => i.source === source);
  if (flag && available.length === 1) return available[0] ?? null;
  if (!ctx.prompt) throw new UsageError(`select an item explicitly, e.g. --from ${source} --${available[0]?.flag} ${available[0]?.value}`);
  const [model] = available;
  if (runtime.id === "codex" && model?.flag === "copy-setting" && model.value === "model") {
    const selected = await ctx.prompt.select(`Use the same default model as “${source}” for “${name}”?`, [
      { value: null, label: "Keep the new profile’s default" },
      { value: model.value, label: model.label, hint: "You can change either profile’s model independently later." },
    ], model.value);
    return selected === model.value ? model : null;
  }
  const selected = await ctx.prompt.select("What should be copied once?", [
    { value: null, label: "Nothing (start fresh)" }, ...available.map(i => ({ value: i.value, label: i.label })),
  ], null);
  return available.find(i => i.value === selected) ?? null;
}

const INHERIT_FLAGS = "--md, --no-md, --sync and --no-sync";

export async function onboard(ctx: Ctx, opts: OnboardingOptions, runtimes: readonly RuntimeAdapter[] = installedAdapters): Promise<number> {
  const windows = ctx.platform === "win32";
  const legacy = opts.profiles !== null || opts.share !== null || !opts.aliases || !opts.completions || opts.shortAlias !== null;
  const inheritFlags = opts.md !== undefined || opts.sync !== undefined;
  if (inheritFlags) {
    if (opts.runtime !== undefined && opts.runtime !== "claude") throw new UsageError(`${INHERIT_FLAGS} apply to Claude Code profiles`);
    if (legacy) throw new UsageError(`${INHERIT_FLAGS} cannot be combined with Claude enrollment flags (--profiles, --share, --no-aliases, --no-completions, --short-alias)`);
    if (opts.newProfile === null && !ctx.prompt) throw new UsageError(`${INHERIT_FLAGS} need a profile name, e.g. roamr init work --no-sync`);
  }
  if (legacy) {
    if ((opts.runtime !== undefined && opts.runtime !== "claude") || opts.desktop || opts.setting !== undefined || opts.session !== undefined || opts.source !== undefined) throw new UsageError("Claude enrollment flags cannot be combined with another agent, desktop or a transfer");
    return init(ctx, opts);
  }
  if (windows && opts.session !== undefined) assertSupportedPlatform(ctx, "init --session");
  const { runtime, defaulted } = await selectRuntime(ctx, runtimes, opts.runtime, opts.newProfile !== null);
  if (inheritFlags && runtime.id !== "claude") throw new UsageError(`${INHERIT_FLAGS} apply to Claude Code profiles`);
  if (windows && runtime.id === "claude" && opts.source !== undefined) assertSupportedPlatform(ctx, "init --from with Claude Code");
  const picker = opts.newProfile === null;
  const enrollable = picker && !opts.runtime && runtime.id === "claude" && !opts.desktop &&
    !opts.source && !opts.session && !opts.setting && lstatSync(join(ctx.home, ".claude"), { throwIfNoEntry: false })?.isDirectory();
  const legacyEnrollment = !windows && enrollable;
  if (enrollable && !ctx.prompt) return init(ctx, opts);
  let name = opts.newProfile;
  if (picker && ctx.prompt) {
    const excluded = runtime.id === "claude" ? loadList(ctx)?.excluded ?? [] : [];
    const names = findProfileFolders(ctx.home, runtime.id === "claude" ? "claude" : "codex", n => runtime.validateName(n), managedProfileNames(ctx, runtime.id)).found
      .filter(f => f.name !== "me" && !f.isLink && f.linkOf === null && !excluded.includes(f.name))
      .map(f => f.name)
      .sort();
    const offerEnrollment = legacyEnrollment && !inheritFlags;
    if (names.length || offerEnrollment) {
      const options = [
        { value: ":new", label: "Set up a new profile" },
        ...names.map(value => ({ value, label: `Update existing profile: ${value}` })),
      ];
      if (offerEnrollment) options.push({ value: ":enrollment", label: "Manage existing Claude enrollment" });
      const choice = await ctx.prompt.select("What would you like to set up?", options, ":new");
      if (choice === ":enrollment") return init(ctx, opts);
      if (choice !== ":new") name = choice;
    }
    name ??= await ctx.prompt.text("Profile name?", n => runtime.validateName(n));
  }
  if (!name) throw new UsageError("Name the profile, e.g. roamr init work");
  const problem = runtime.validateName(name);
  if (problem) throw new UsageError(problem);
  const root = roamrHome(ctx);
  const record = join(root, "onboarding", runtime.id, name + ".json");
  const { before, saved } = readEnrollment(record);
  let desktop = opts.desktop || saved?.desktop || false;
  let desktopReason = "";
  const desktopAvailable = runtime.desktop(ctx, reason => { desktopReason = reason; });
  if (desktop && !desktopAvailable) throw new UsageError(`Desktop is not available for this ${runtime.label} installation. ${desktopReason} Leave out --with-desktop.`);
  const chosenDesktop = desktop;
  if (!desktop && picker && desktopAvailable && ctx.prompt) {
    desktop = await ctx.prompt.select("Where will you use it?", [{ value: "cli", label: "CLI only" }, { value: "desktop", label: desktopReason ? "CLI + desktop (verify on this Mac)" : "CLI + macOS desktop" }], "cli") === "desktop";
  }
  const claude = runtime.id === "claude";
  let md = opts.md ?? saved?.md ?? DEFAULT_INHERITANCE.md;
  let sync = opts.sync ?? saved?.sync ?? DEFAULT_INHERITANCE.sync;
  let inheritAnswered = false;
  const fresh = !saved && !lstatSync(runtime.home(ctx, name), { throwIfNoEntry: false });
  if (claude && fresh && ctx.prompt && !opts.dryRun && !(opts.yes && !picker) && (opts.md === undefined || opts.sync === undefined)) {
    const items = [
      ...(opts.md === undefined ? [{ value: "md", label: "Main CLAUDE.md (or AGENTS.md) and rules/ (projects under your home folder)" }] : []),
      ...(opts.sync === undefined ? [{ value: "sync", label: "claude.ai skills, plugins and connectors" }] : []),
    ];
    const hint = opts.md === undefined && opts.sync === undefined ? "\nSelect nothing to leave both out." : "";
    const picked = await ctx.prompt.multiselect(`What should ${name} take from your main setup?${hint}`, items, opts.sync === undefined ? ["sync"] : []);
    if (opts.md === undefined) md = picked.includes("md");
    if (opts.sync === undefined) sync = picked.includes("sync");
    inheritAnswered = md !== DEFAULT_INHERITANCE.md || sync !== DEFAULT_INHERITANCE.sync;
  }
  const inherit = claude ? { choice: { md, sync }, removeSync: sync && (opts.sync === true || saved?.sync === false) } : undefined;
  const reuse = await chooseReuse(ctx, runtime, name, opts, saved, picker);
  const alreadyCopied = !!saved?.reuse && !!reuse && saved.reuse.flag === "copy-setting" &&
    saved.reuse.source === reuse.source && saved.reuse.value === reuse.value && reuse.flag === "copy-setting";
  const home = runtime.home(ctx, name);
  const command = runtime.id + "-" + name;
  const launcher = launcherPath(ctx, command);
  const changes: Change[] = [];
  const actions: string[] = [];
  const dir = lstatSync(home, { throwIfNoEntry: false });
  if (dir && !dir.isDirectory()) throw new RoamrError(`profile home already exists and is not a directory: ${home}`);
  if (!dir) changes.push({ kind: "mkdir", path: home });
  else actions.push(`${saved ? "Use" : "Adopt"}      ${home}`);
  const script = runtime.launcher(ctx, name);
  const file = lstatSync(launcher, { throwIfNoEntry: false });
  const binding = onboardingCommand(ctx, runtime.id, name);
  const { alias, collision } = binding;
  const previous = file?.isFile() ? readFileSync(launcher, "utf8") : null;
  const upgrade = saved && previous !== script && previous !== null && !!runtime.previousLaunchers?.(ctx, name).includes(previous);
  // Windows reports no execute bits; the .cmd extension makes the launcher runnable there.
  const runnable = windows || !!(file && file.mode & 0o111);
  if ((alias && file) || (!alias && collision && !samePath(ctx, collision, launcher)) || (file && (!file.isFile() || !runnable || (previous !== script && !upgrade)))) {
    throw new RoamrError(`${command} already exists at ${collision ?? launcher}; resolve the conflict or choose another profile name`);
  }
  if (alias) actions.push(`Use alias ${command} → ${home} (${collision})`);
  else if (!file || upgrade) changes.push({ kind: "file", path: launcher, before: previous, after: script, mode: 0o755 });
  else actions.push(`${saved ? "Use" : "Adopt"}      ${launcher}`);
  const setup = await runtime.plan(ctx, name, alreadyCopied ? null : reuse, desktop, !!saved, saved?.desktop, inherit);
  changes.push(...setup.changes);
  const enrollment: Enrollment = { desktop, reuse, ...(claude && md && { md: true }), ...(claude && !sync && { sync: false }) };
  const after = JSON.stringify(enrollment, null, 2) + "\n";
  const sameChoice = (saved?.md ?? DEFAULT_INHERITANCE.md) === md && (saved?.sync ?? DEFAULT_INHERITANCE.sync) === sync;
  const alreadyConfigured = alias && dir && !desktop && !reuse && !changes.length && sameChoice;
  if (!alreadyConfigured && !isDeepStrictEqual(saved, enrollment)) changes.push({ kind: "file", path: record, before, after, mode: 0o600 });
  const tail: string[] = [];
  if (desktop) tail.push("--with-desktop");
  if (claude && md) tail.push("--md");
  if (claude && !sync) tail.push("--no-sync");
  if (reuse) tail.push("--from", reuse.source, "--" + reuse.flag, reuse.value);
  const quote = (args: string[]) => args.map(a => /^[a-zA-Z0-9_-]+$/.test(a) ? a : shQuote(a)).join(" ");
  const longForm = quote(["roamr", "init", "--new", name, "--agent", runtime.id, ...tail]);
  const replay = quote(["roamr", "init", name, ...(runtime.id !== "claude" ? ["--" + runtime.id] : []), ...tail]);
  const filledByPrompt = picker || inheritAnswered || (desktop && !chosenDesktop && !saved?.desktop) || (!!reuse && opts.source === undefined && !saved?.reuse);
  const homeIdentity = identity(home);
  const launcherIdentity = identity(launcher);
  const runDir = changes.length ? nextRunDir(ctx) : null;
  const preview = {
    agent: runtime.id, profile: name, home, command, desktop, desktopAvailable, desktopReason: desktopReason || null, reuse, equivalent: longForm,
    journal: runDir && join(runDir, "journal.json"), record, actions, ...(claude && { md, sync }),
    changes: changes.map(c => ({ action: (c.kind === "file" && c.before !== null) || (c.kind === "codex-settings" && !c.created) ? "Update" : saved && c.path === launcher ? "Repair" : "Create", path: c.path })),
    details: setup.details,
  };
  const human = ctx.mode !== "json";
  const ready = !opts.dryRun && !!alreadyConfigured && !!setup.signedIn && await setup.signedIn();
  const framed = human && ctx.mode === "rich" && ctx.prompt !== null && !opts.yes && !opts.dryRun && !ready;
  const tilde = (path: string) => human ? shortPath(ctx, path) : path;
  const row = (text: string) => line(ctx, framed ? `│  ${shortText(ctx, text)}` : shortText(ctx, text));
  if (human) {
    const full = opts.verbose === true || opts.dryRun;
    const state = new Set([listPath(ctx), record]);
    const implied = new Set([home, launcher]);
    if (framed) line(ctx, `┌  roamr init ${name}`);
    row(`Agent    ${runtime.label}${defaulted ? " (default; add --codex for Codex)" : ""}`);
    row(`Profile  ${name}`);
    row(`Folder   ${tilde(home)}`);
    row(`Command  ${command}${alias ? " (existing alias)" : `  (${tilde(launcher)})`}`);
    if (reuse) row(`Reuse    ${reuse.source + " → " + name + ": " + reuse.label}`);
    row(`Sign-in  ${runtime.label} login for this profile${opts.yes || opts.dryRun || ready ? "" : ", after you confirm"}`);
    const carry = reuse?.flag === "session" ? setup.details.find(d => d.startsWith(reuse.label)) : undefined;
    if (carry && reuse) row(`Carry    Copy${carry.slice(reuse.label.length)}`);
    row(`Desktop  ${desktop ? "included" + (desktopReason ? " (verify on this Mac)" : "") : desktopAvailable ? "not included (add --with-desktop)" : "not available here"}`);
    if (claude) {
      row(`Main md  ${md ? "loaded for projects under your home folder (--no-md leaves them out)" : "~/.claude CLAUDE.md (or AGENTS.md) and rules/ left out (add --md)"}`);
      const unrecorded = sync && !inherit?.removeSync ? syncKeysSet(ctx, name) : [];
      const state = unrecorded.length === Object.keys(SYNC_OFF).length ? "off in settings.json, not set by roamr"
        : unrecorded.length > 0 ? `partly off in settings.json (${unrecorded.join(", ")}), not set by roamr` : "";
      row(`Sync     claude.ai skills, plugins and connectors ${state ? `${state} (--sync turns them on, --no-sync records it)` : sync ? "synced (add --no-sync)" : "off (--sync turns them on)"}`);
    }
    for (const action of actions) row(action);
    for (const change of preview.changes) {
      if (!state.has(change.path) && (!implied.has(change.path) || change.action !== "Create")) row(`${change.action.padEnd(8)} ${tilde(change.path)}`);
    }
    if (!full && preview.changes.some(c => state.has(c.path))) row("Also     roamr's own records: profile list and setup notes (--verbose lists the files)");
    if (full) {
      for (const change of preview.changes) if (state.has(change.path)) row(`${change.action.padEnd(8)} ${tilde(change.path)}`);
      if (saved && !changes.some(c => c.path === record)) row(`Record   ${tilde(record)}`);
      row(`Journal  ${preview.journal ? tilde(preview.journal) : "none (nothing to write)"}`);
      if (desktopReason && (desktop || !desktopAvailable)) row(desktopReason);
      for (const detail of setup.details) if (detail !== carry && !isSignInDetail(detail)) row(detail);
    }
    if (filledByPrompt) row(`Same setup later: ${replay}`);
  }
  const respond = (state: string, message: string, code: number) => {
    if (ctx.mode === "json") printJson(ctx, { ...preview, state, message });
    else line(ctx, windows ? message : shortText(ctx, message));
    return code;
  };
  if (opts.dryRun) return respond("preview", "Dry run: nothing written.", 0);
  if (ready) {
    return respond("ready", `${runtime.label} profile ${name} is already configured and signed in.\nFrom your project: ${command}`, 0);
  }
  if (!opts.yes && !ctx.prompt) return respond("preview", "Nothing written. Rerun with --yes to apply.", 0);
  if (!opts.yes && ctx.prompt && !(await ctx.prompt.confirm("Apply these changes and sign in?", true))) return respond("cancelled", "Cancelled before applying.", 0);
  const outcome = await withSetupLock(ctx, async () => {
    if (identity(home) !== homeIdentity || identity(launcher) !== launcherIdentity ||
        readEnrollment(record).before !== before || runtime.launcher(ctx, name) !== script ||
        !isDeepStrictEqual(onboardingCommand(ctx, runtime.id, name), binding) ||
        (file && readFileSync(launcher, "utf8") !== previous)) {
      throw new RoamrError("profile or launcher changed after preview; rerun setup");
    }
    const confirmed = await runtime.plan(ctx, name, alreadyCopied ? null : reuse, desktop, !!saved, saved?.desktop, inherit);
    if (!isDeepStrictEqual(confirmed.changes, setup.changes) || !isDeepStrictEqual(confirmed.details, setup.details)) {
      throw new RoamrError("profile setup changed after preview; rerun setup");
    }
    if (runDir) applyChanges(ctx, "init", changes, { runtime: runtime.id, profile: name, retainedPaths: [home, ...(setup.retainedPaths ?? [])] }, runDir);
    const pending = `Profile ${name} and ${alias ? "alias" : "launcher"} ${command} are set up; sign-in is pending.`;
    const login = await confirmed.signIn().catch(e => {
      if (e instanceof LoginExitError) throw new RoamrError(`${shortText(ctx, pending)} Run ${replay} to finish.`, e.exitCode);
      throw e;
    });
    if (login === "desktop-pending") return respond("pending", `CLI ready: ${command}\nDesktop verification pending. Retry: ${replay}`, 1);
    if (!login) return respond("pending", `${pending.replace("sign-in is pending", "sign-in or identity verification is pending")} Run ${replay} in a terminal to finish.`, 1);
    const launch = confirmed.finish ? await confirmed.finish() : undefined;
    if (launch === false) return respond("pending", `Transfer pending. Rerun in a terminal: ${replay}`, 1);
    const bin = dirname(launcher);
    const onPath = pathEntries(ctx.env, ctx.platform).some(dir => samePath(ctx, dir, bin));
    const pathHint = alias || onPath ? "" : windows
      ? `\nAdd ${bin} to your user PATH, then open a new terminal, or run ${launcher}.\nPowerShell, if you choose to: ${windowsPathFix()}`
      : "\nAdd ~/.local/bin to PATH or use " + launcher;
    respond("ready", `${runtime.label} profile ${name} is ready.\nFrom your project: ${command}${pathHint}${desktop ? "\nDesktop: open " + runtime.desktopName?.(name) : ""}\nUndo the most recent setup: roamr undo`, 0);
    // Start the native process under the lock; only its interactive lifetime continues outside.
    return launch ? { completion: launch() } : 0;
  });
  if (typeof outcome === "number") return outcome;
  await outcome.completion;
  return 0;
}
