import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { instructionExcludes } from "../src/claude-instructions.js";
import { onboard, type OnboardingOptions } from "../src/commands/onboard.js";
import { createClaudeAdapter } from "../src/onboard-claude.js";
import { createCodexAdapter } from "../src/onboard-codex.js";
import { addExcludes, addProfile, calls, ctxFor, makeWorld, ROOT, run, scripted, writeList, type World } from "./helpers.js";

const entries = (w: World) => instructionExcludes({ home: w.home, platform: process.platform });
const settingsPath = (w: World, name: string) => join(w.home, `.claude-${name}`, "settings.json");
const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

test("excludes name the default profile's CLAUDE.md, AGENTS.md and rules, with glob characters kept literal", () => {
  assert.deepEqual(instructionExcludes({ home: "/Users/a", platform: "darwin" }), [
    "/Users/a/.claude/CLAUDE.md", "/Users/a/.claude/AGENTS.md", "/Users/a/.claude/rules/**",
  ]);
  assert.deepEqual(instructionExcludes({ home: "/h/x (1) [2] {3} *?!", platform: "linux" }), [
    "/h/x (1) [2] {3} *?!/.claude/CLAUDE.md", "/h/x (1) [2] {3} *?!/.claude/AGENTS.md",
    "/h/x [(]1[)] [[]2[]] [{]3[}] [*][?][!]/.claude/rules/**",
  ]);
  assert.deepEqual(instructionExcludes({ home: "C:\\Users\\a", platform: "win32" }), [
    "C:\\Users\\a\\.claude\\CLAUDE.md", "C:\\Users\\a\\.claude\\AGENTS.md", "C:\\Users\\a\\.claude\\rules/**",
  ]);
});

test("setup creates the profile's settings.json with the excludes and undo removes it", () => {
  const w = makeWorld();
  const r = run(w, ["init", "work", "--yes"]);
  assert.match(r.stdout, /Create +~\/\.claude-work\/settings\.json/);
  assert.deepEqual(read(settingsPath(w, "work")), { claudeMdExcludes: entries(w) });
  assert.equal(run(w, ["undo", "--yes"]).code, 0);
  assert.ok(!existsSync(settingsPath(w, "work")));
});

test("an existing settings.json keeps its keys and entries, gains only missing excludes, and undo restores it exactly", () => {
  const w = makeWorld();
  addProfile(w, "work");
  writeList(w, ["work"]);
  const own = "/somewhere/CLAUDE.md";
  const before = `{"model":"opus",  "claudeMdExcludes":["${own}","${entries(w)[0]}"],"env":{"A":"1"}}`;
  writeFileSync(settingsPath(w, "work"), before);
  const r = run(w, ["init", "work", "--yes"]);
  assert.match(r.stdout, /Update +~\/\.claude-work\/settings\.json/);
  assert.deepEqual(read(settingsPath(w, "work")), { model: "opus", claudeMdExcludes: [own, ...entries(w)], env: { A: "1" } });

  const again = run(w, ["init", "work", "--yes"]);
  assert.equal(again.code, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /settings\.json/);

  assert.equal(run(w, ["undo", "--yes"]).code, 0);
  assert.equal(readFileSync(settingsPath(w, "work"), "utf8"), before);
});

test("a settings.json without claudeMdExcludes keeps every other key", () => {
  const w = makeWorld();
  addProfile(w, "work");
  writeFileSync(settingsPath(w, "work"), JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }));
  assert.equal(run(w, ["init", "work", "--yes"]).code, 0);
  assert.deepEqual(read(settingsPath(w, "work")), { permissions: { allow: ["Bash(ls)"] }, claudeMdExcludes: entries(w) });
});

test("invalid settings.json or a non-list claudeMdExcludes stops setup, names the file and leaves it unchanged", () => {
  for (const bad of ["{not json", '{"claudeMdExcludes":"/x/CLAUDE.md"}', '{"claudeMdExcludes":[1]}', "[]"]) {
    const w = makeWorld();
    addProfile(w, "work");
    writeFileSync(settingsPath(w, "work"), bad);
    const r = run(w, ["init", "work", "--yes"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /\.claude-work\/settings\.json/);
    assert.match(r.stderr, /fix (or remove )?it, then rerun roamr init work/);
    assert.equal(readFileSync(settingsPath(w, "work"), "utf8"), bad);
    assert.ok(!existsSync(join(w.home, ".config/roamr/runs")));
  }
});

test("an invalid settings.json also stops a rerun of an enrolled profile", () => {
  const w = makeWorld();
  run(w, ["init", "work", "--yes"]);
  assert.ok(existsSync(join(w.home, ".config/roamr/onboarding/claude/work.json")));
  writeFileSync(settingsPath(w, "work"), "{oops");
  const r = run(w, ["init", "work", "--yes"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /settings\.json is not valid JSON .*rerun roamr init work/);
  assert.equal(readFileSync(settingsPath(w, "work"), "utf8"), "{oops");
});

test("--dry-run previews the settings.json change and the excluded files without writing", () => {
  const w = makeWorld();
  const r = run(w, ["init", "work", "--dry-run"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Create +~\/\.claude-work\/settings\.json/);
  assert.match(r.stdout, /Instructions: ~\/\.claude-work\/settings\.json excludes ~\/\.claude CLAUDE\.md, AGENTS\.md and rules\//);
  assert.ok(!existsSync(join(w.home, ".claude-work")));
});

test("legacy --new writes the excludes and refuses to share settings.json", () => {
  const w = makeWorld();
  addProfile(w, "me");
  writeFileSync(join(w.home, ".claude", "settings.json"), "{}\n");
  writeList(w, ["me"]);
  run(w, ["init", "--yes", "--new", "work", "--share", "skills"]);
  assert.deepEqual(read(settingsPath(w, "work")), { claudeMdExcludes: entries(w) });

  const shared = run(w, ["init", "--yes", "--new", "lab", "--share", "settings.json"]);
  assert.equal(shared.code, 2);
  assert.match(shared.stderr, /settings\.json is not shared/);
  assert.ok(!existsSync(join(w.home, ".claude-lab")));
  assert.equal(readFileSync(join(w.home, ".claude", "settings.json"), "utf8"), "{}\n");
});

test("doctor warns when an enrolled profile lacks the excludes or links its settings, and passes after roamr init adds them", () => {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "work");
  addProfile(w, "lab");
  writeList(w, ["me", "work", "lab"]);
  addExcludes(w, "lab");
  const before = run(w, ["doctor", "--json"]);
  const checks = (JSON.parse(before.stdout) as { checks: Array<{ level: string; area: string; message: string; fix?: string }> }).checks;
  const work = checks.find(c => c.area === "profile work" && /~\/\.claude instructions load/.test(c.message));
  assert.equal(work?.level, "warn");
  assert.equal(work?.fix, "roamr init work");
  assert.ok(!checks.some(c => (c.area === "profile lab" || c.area === "profile me") && /instructions/.test(c.message)));

  assert.equal(run(w, ["init", "work", "--yes"]).code, 0);
  assert.deepEqual(read(settingsPath(w, "work")), { claudeMdExcludes: entries(w) });
  assert.doesNotMatch(run(w, ["doctor"]).stdout, /instructions/);

  writeFileSync(join(w.home, "shared.json"), "{}");
  rmSync(settingsPath(w, "lab"));
  symlinkSync(join(w.home, "shared.json"), settingsPath(w, "lab"));
  const linked = run(w, ["doctor"]);
  assert.match(linked.stdout, /\.claude-lab\/settings\.json is linked to another file/);
  assert.match(linked.stdout, /replace the link with a file of its own, then roamr init lab/);
});

const SYNC_KEYS = { syncClaudeAiSkills: false, syncClaudeAiPlugins: false, disableClaudeAiConnectors: true };
const recordPath = (w: World, name: string) => join(w.home, ".config/roamr/onboarding/claude", `${name}.json`);
const ONE_ITEM = (name: string) => `What should ${name} take from your main setup?`;
const QUESTION = (name: string) => `${ONE_ITEM(name)}\nSelect nothing to leave both out.`;
const claudeOnly = () => [createClaudeAdapter(() => null)];
const options = (extra: Partial<OnboardingOptions> = {}): OnboardingOptions =>
  ({ yes: false, dryRun: false, profiles: null, newProfile: "dev", share: null, aliases: true, completions: true, shortAlias: null, ...extra });
type DoctorCheck = { level: string; area: string; message: string; fix?: string };
const doctorChecks = (w: World) => (JSON.parse(run(w, ["doctor", "--json"]).stdout) as { checks: DoctorCheck[] }).checks;

test("init NAME writes the excludes and keeps sync by default", () => {
  const w = makeWorld();
  run(w, ["init", "work", "--yes"]);
  assert.deepEqual(read(settingsPath(w, "work")), { claudeMdExcludes: entries(w) });
  assert.deepEqual(read(recordPath(w, "work")), { desktop: false, reuse: null });
});

test("init NAME --md leaves out roamr's excludes and records md", () => {
  const w = makeWorld();
  const r = run(w, ["init", "work", "--md", "--yes"]);
  assert.match(r.stdout, /^Main md  loaded for projects under your home folder \(--no-md leaves them out\)$/m);
  assert.ok(!existsSync(settingsPath(w, "work")), "nothing to write when only the excludes are left out");
  assert.deepEqual(read(recordPath(w, "work")), { desktop: false, reuse: null, md: true });
});

test("init NAME --no-sync writes the three sync keys and records sync off", () => {
  const w = makeWorld();
  const r = run(w, ["init", "work", "--no-sync", "--yes"]);
  assert.match(r.stdout, /^Sync     claude\.ai skills, plugins and connectors off \(--sync turns them on\)$/m);
  assert.deepEqual(read(settingsPath(w, "work")), { claudeMdExcludes: entries(w), ...SYNC_KEYS });
  assert.deepEqual(read(recordPath(w, "work")), { desktop: false, reuse: null, sync: false });
});

test("init NAME --md --no-sync -y applies both without asking", async () => {
  const w = makeWorld();
  const prompt = scripted([]);
  await onboard(ctxFor(w, prompt), options({ newProfile: "work", yes: true, md: true, sync: false }), claudeOnly());
  assert.deepEqual(prompt.asked, []);
  assert.deepEqual(read(settingsPath(w, "work")), SYNC_KEYS);
  assert.deepEqual(read(recordPath(w, "work")), { desktop: false, reuse: null, md: true, sync: false });
});

test("piped init NAME --no-sync without --yes previews the Sync row and writes nothing", () => {
  const w = makeWorld();
  const r = run(w, ["init", "work", "--no-sync"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Sync     claude\.ai skills, plugins and connectors off/m);
  assert.match(r.stdout, /Nothing written\. Rerun with --yes to apply\./);
  assert.ok(!existsSync(join(w.home, ".claude-work")));
  assert.ok(!existsSync(join(w.home, ".config/roamr")));
});

test("rerun without flags keeps the saved --md and --no-sync choices", () => {
  const w = makeWorld();
  run(w, ["init", "work", "--md", "--no-sync", "--yes"]);
  const settings = readFileSync(settingsPath(w, "work"), "utf8");
  const record = readFileSync(recordPath(w, "work"), "utf8");
  const r = run(w, ["init", "work", "--yes"]);
  assert.match(r.stdout, /^Main md  loaded/m);
  assert.match(r.stdout, /^Sync     .* off/m);
  assert.equal(readFileSync(settingsPath(w, "work"), "utf8"), settings);
  assert.equal(readFileSync(recordPath(w, "work"), "utf8"), record);
});

test("rerun with --no-md restores only roamr's excludes", () => {
  const w = makeWorld();
  addProfile(w, "work");
  const own = "/somewhere/CLAUDE.md";
  writeFileSync(settingsPath(w, "work"), JSON.stringify({ model: "opus", claudeMdExcludes: [own, ...entries(w)] }));
  run(w, ["init", "work", "--md", "--yes"]);
  assert.deepEqual(read(settingsPath(w, "work")), { model: "opus", claudeMdExcludes: [own] });
  run(w, ["init", "work", "--no-md", "--yes"]);
  assert.deepEqual(read(settingsPath(w, "work")), { model: "opus", claudeMdExcludes: [own, ...entries(w)] });
  assert.deepEqual(read(recordPath(w, "work")), { desktop: false, reuse: null });
});

test("rerun with --sync removes only the keys roamr wrote", () => {
  const w = makeWorld();
  addProfile(w, "work");
  writeFileSync(settingsPath(w, "work"), JSON.stringify({ model: "opus", syncClaudeAiSkills: true }));
  run(w, ["init", "work", "--no-sync", "--yes"]);
  assert.deepEqual(read(settingsPath(w, "work")), { model: "opus", ...SYNC_KEYS, claudeMdExcludes: entries(w) });
  run(w, ["init", "work", "--sync", "--yes"]);
  assert.deepEqual(read(settingsPath(w, "work")), { model: "opus", claudeMdExcludes: entries(w) });
  assert.deepEqual(read(recordPath(w, "work")), { desktop: false, reuse: null });
});

test("an enrollment record without md or sync reads as the defaults and stays unchanged", () => {
  const w = makeWorld();
  run(w, ["init", "work", "--yes"]);
  const record = readFileSync(recordPath(w, "work"), "utf8");
  const runs = readdirSync(join(w.home, ".config/roamr/runs"));
  const r = run(w, ["init", "work", "--yes"]);
  assert.match(r.stdout, /^Main md  ~\/\.claude CLAUDE\.md \(or AGENTS\.md\) and rules\/ left out \(add --md\)$/m);
  assert.match(r.stdout, /^Sync     claude\.ai skills, plugins and connectors synced \(add --no-sync\)$/m);
  assert.equal(readFileSync(recordPath(w, "work"), "utf8"), record);
  assert.deepEqual(readdirSync(join(w.home, ".config/roamr/runs")), runs);
});

test("doctor skips the excludes warning for an --md profile", () => {
  const w = makeWorld();
  addProfile(w, "me");
  run(w, ["init", "work", "--md", "--yes"]);
  writeList(w, ["me", "work"]);
  assert.ok(!doctorChecks(w).some(c => c.area === "profile work" && /instructions|claudeMdExcludes|sync/.test(c.message)));
});

test("doctor warns when a --no-sync profile lacks a sync key", () => {
  const w = makeWorld();
  addProfile(w, "me");
  run(w, ["init", "work", "--no-sync", "--yes"]);
  writeList(w, ["me", "work"]);
  const settings = read(settingsPath(w, "work"));
  delete settings.syncClaudeAiPlugins;
  writeFileSync(settingsPath(w, "work"), JSON.stringify(settings));
  const warn = doctorChecks(w).find(c => c.area === "profile work" && /claude\.ai sync is on/.test(c.message));
  assert.equal(warn?.level, "warn");
  assert.equal(warn?.fix, "roamr init work");
  run(w, ["init", "work", "--yes"]);
  assert.deepEqual(read(settingsPath(w, "work")), { claudeMdExcludes: entries(w), syncClaudeAiSkills: false, disableClaudeAiConnectors: true, syncClaudeAiPlugins: false });
  assert.ok(!doctorChecks(w).some(c => c.area === "profile work" && /sync/.test(c.message)));
});

test("doctor keeps today's checks for a profile with no enrollment record", () => {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "work");
  addExcludes(w, "work");
  writeList(w, ["me", "work"]);
  assert.ok(!doctorChecks(w).some(c => c.area === "profile work" && /instructions|sync/.test(c.message)));
  writeFileSync(settingsPath(w, "work"), "{}");
  assert.equal(doctorChecks(w).find(c => c.area === "profile work" && /instructions load/.test(c.message))?.level, "warn");
});

test("undo restores settings.json and the record after --md", () => {
  const w = makeWorld();
  run(w, ["init", "work", "--yes"]);
  const settings = readFileSync(settingsPath(w, "work"), "utf8");
  const record = readFileSync(recordPath(w, "work"), "utf8");
  run(w, ["init", "work", "--md", "--yes"]);
  assert.deepEqual(read(settingsPath(w, "work")), {});
  assert.equal(run(w, ["undo", "--yes"]).code, 0);
  assert.equal(readFileSync(settingsPath(w, "work"), "utf8"), settings);
  assert.equal(readFileSync(recordPath(w, "work"), "utf8"), record);
});

test("undo restores settings.json and the record after --no-sync", () => {
  const w = makeWorld();
  run(w, ["init", "work", "--yes"]);
  const settings = readFileSync(settingsPath(w, "work"), "utf8");
  const record = readFileSync(recordPath(w, "work"), "utf8");
  run(w, ["init", "work", "--no-sync", "--yes"]);
  assert.equal(run(w, ["undo", "--yes"]).code, 0);
  assert.equal(readFileSync(settingsPath(w, "work"), "utf8"), settings);
  assert.equal(readFileSync(recordPath(w, "work"), "utf8"), record);
});

test("--md with --no-md, or --sync with --no-sync, is refused before any question", () => {
  const w = makeWorld();
  for (const [args, message] of [[["--md", "--no-md"], "choose one: --md or --no-md"], [["--sync", "--no-sync"], "choose one: --sync or --no-sync"]] as const) {
    const r = run(w, ["init", "work", ...args, "--yes"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, new RegExp(message));
  }
  assert.deepEqual(calls(w), []);
  assert.ok(!existsSync(join(w.home, ".config/roamr")));
});

test("--md, --no-md, --sync and --no-sync are refused with --codex", () => {
  const w = makeWorld();
  for (const flag of ["--md", "--no-md", "--sync", "--no-sync"]) {
    for (const agent of [["--codex"], ["--agent", "codex"]]) {
      const r = run(w, ["init", "work", flag, ...agent, "--yes"]);
      assert.equal(r.code, 2, `${flag} ${agent.join(" ")}`);
      assert.match(r.stderr, /--md, --no-md, --sync and --no-sync apply to Claude Code profiles/);
    }
  }
  assert.ok(!existsSync(join(w.home, ".config/roamr")));
});

test("--md, --no-md, --sync and --no-sync are refused with Claude enrollment flags", () => {
  const w = makeWorld();
  addProfile(w, "me");
  for (const legacy of [["--share", "skills"], ["--profiles", "me"], ["--no-aliases"], ["--no-completions"], ["--short-alias", "rr"]]) {
    const r = run(w, ["init", "--new", "work", "--no-sync", ...legacy, "--yes"]);
    assert.equal(r.code, 2, legacy.join(" "));
    assert.match(r.stderr, /cannot be combined with Claude enrollment flags/);
  }
  assert.ok(!existsSync(join(w.home, ".claude-work")));
  assert.ok(!existsSync(join(w.home, ".config/roamr")));
});

test("init NAME at a terminal asks what a new profile takes from the main setup", async () => {
  const w = makeWorld();
  const prompt = scripted([["multiselect", ["sync"]], ["confirm", false]]);
  const ctx = ctxFor(w, prompt);
  assert.equal(await onboard(ctx, options(), claudeOnly()), 0);
  assert.deepEqual(prompt.questions[0], { message: QUESTION("dev"), values: ["md", "sync"], initial: ["sync"] });
  assert.match(ctx.out(), /Main md  ~\/\.claude CLAUDE\.md \(or AGENTS\.md\) and rules\/ left out/);
});

test("roamr init without a name asks the same question for a new profile", async () => {
  const w = makeWorld();
  const prompt = scripted([["text", "dev"], ["multiselect", ["sync"]], ["confirm", false]]);
  assert.equal(await onboard(ctxFor(w, prompt), options({ newProfile: null }), claudeOnly()), 0);
  assert.deepEqual(prompt.asked, ["Profile name?", QUESTION("dev"), "Apply these changes and sign in?"]);
});

test("pressing Enter at the question keeps today's defaults and writes no record fields", async () => {
  const w = makeWorld();
  const ctx = ctxFor(w, scripted([["multiselect", ["sync"]], ["confirm", true]]));
  assert.equal(await onboard(ctx, options(), claudeOnly()), 0, ctx.out());
  assert.deepEqual(read(settingsPath(w, "dev")), { claudeMdExcludes: entries(w) });
  assert.deepEqual(read(recordPath(w, "dev")), { desktop: false, reuse: null });
  assert.doesNotMatch(ctx.out(), /Same setup later/);
});

test("choosing main md and no sync writes both and prints the Same setup later line with --md --no-sync", async () => {
  const w = makeWorld();
  const ctx = ctxFor(w, scripted([["multiselect", ["md"]], ["confirm", true]]));
  assert.equal(await onboard(ctx, options(), claudeOnly()), 0, ctx.out());
  assert.deepEqual(read(settingsPath(w, "dev")), SYNC_KEYS);
  assert.deepEqual(read(recordPath(w, "dev")), { desktop: false, reuse: null, md: true, sync: false });
  assert.match(ctx.out(), /Same setup later: roamr init dev --md --no-sync/);
});

test("a flag removes its item from the question; both flags skip it", async () => {
  const one = scripted([["multiselect", []], ["confirm", false]]);
  assert.equal(await onboard(ctxFor(makeWorld(), one), options({ md: true }), claudeOnly()), 0);
  assert.deepEqual(one.questions[0], { message: ONE_ITEM("dev"), values: ["sync"], initial: ["sync"] });
  const other = scripted([["multiselect", []], ["confirm", false]]);
  assert.equal(await onboard(ctxFor(makeWorld(), other), options({ sync: false }), claudeOnly()), 0);
  assert.deepEqual(other.questions[0], { message: ONE_ITEM("dev"), values: ["md"], initial: [] });
  const both = scripted([["confirm", false]]);
  assert.equal(await onboard(ctxFor(makeWorld(), both), options({ md: false, sync: true }), claudeOnly()), 0);
  assert.deepEqual(both.asked, ["Apply these changes and sign in?"]);
});

test("a one-item question after --md, --no-md, --sync or --no-sync does not offer the empty-selection hint", async () => {
  for (const flag of [{ md: true }, { md: false }, { sync: true }, { sync: false }]) {
    const prompt = scripted([["multiselect", []], ["confirm", false]]);
    assert.equal(await onboard(ctxFor(makeWorld(), prompt), options(flag), claudeOnly()), 0);
    assert.equal(prompt.questions[0]?.message, ONE_ITEM("dev"), JSON.stringify(flag));
  }
});

test("init NAME does not ask with -y, --dry-run, piped input or CLAUDECODE set", async () => {
  const yes = scripted([]);
  await onboard(ctxFor(makeWorld(), yes), options({ yes: true }), claudeOnly());
  assert.deepEqual(yes.asked, []);
  const dry = scripted([]);
  assert.equal(await onboard(ctxFor(makeWorld(), dry), options({ dryRun: true }), claudeOnly()), 0);
  assert.deepEqual(dry.asked, []);
  const piped = run(makeWorld(), ["init", "dev"]);
  assert.equal(piped.code, 0, piped.stderr);
  assert.doesNotMatch(piped.stdout, /take from your main setup/);
  // Inside Claude Code roamr has no prompter, and init stops before any question.
  const agent = run(makeWorld({ CLAUDECODE: "1" }), ["init", "dev"]);
  assert.equal(agent.code, 1);
  assert.match(agent.stderr, /run roamr in your own terminal/);
  assert.doesNotMatch(agent.stdout + agent.stderr, /take from your main setup/);
});

test("roamr init -y without a name asks the question in the picker like the desktop question", async () => {
  const w = makeWorld();
  const prompt = scripted([["text", "dev"], ["multiselect", ["sync"]]]);
  await onboard(ctxFor(w, prompt), options({ newProfile: null, yes: true }), claudeOnly());
  assert.deepEqual(prompt.asked, ["Profile name?", QUESTION("dev")]);
});

test("roamr init --no-sync --yes without a name is refused, not passed to enrollment", () => {
  const w = makeWorld();
  addProfile(w, "me");
  writeList(w, ["me"]);
  const profiles = readFileSync(join(w.home, ".config/roamr/profiles"), "utf8");
  const r = run(w, ["init", "--no-sync", "--yes"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--md, --no-md, --sync and --no-sync need a profile name, e\.g\. roamr init work --no-sync/);
  assert.equal(readFileSync(join(w.home, ".config/roamr/profiles"), "utf8"), profiles);
  assert.ok(!existsSync(join(w.home, ".config/roamr/runs")));
});

test("the picker hides Manage existing Claude enrollment while --md or --no-sync is set", async () => {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "old");
  writeList(w, ["me", "old"]);
  const plain = scripted([["select", ":new"], ["text", "dev"], ["multiselect", ["sync"]], ["confirm", false]]);
  await onboard(ctxFor(w, plain), options({ newProfile: null }), claudeOnly());
  assert.ok(plain.questions[0]?.values.includes(":enrollment"));
  for (const flags of [{ md: true }, { sync: false }]) {
    const prompt = scripted([["select", ":new"], ["text", "dev"], ["multiselect", []], ["confirm", false]]);
    await onboard(ctxFor(w, prompt), options({ newProfile: null, ...flags }), claudeOnly());
    assert.deepEqual(prompt.questions[0]?.values, [":new", "old"]);
  }
});

test("--md on a configured profile whose excludes were removed by hand still saves the choice", () => {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "dev");
  writeList(w, ["me", "dev"]);
  writeFileSync(join(w.home, ".zshrc"), `alias claude-dev='CLAUDE_CONFIG_DIR="$HOME/.claude-dev" claude'\n`);
  writeFileSync(settingsPath(w, "dev"), "{}\n");
  const r = run(w, ["init", "dev", "--md", "--yes"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(read(recordPath(w, "dev")), { desktop: false, reuse: null, md: true });
  assert.equal(readFileSync(settingsPath(w, "dev"), "utf8"), "{}\n");
});

test("rerun without flags leaves sync keys that roamr did not record, and doctor reports them as info", () => {
  const w = makeWorld();
  addProfile(w, "me");
  run(w, ["init", "work", "--yes"]);
  writeList(w, ["me", "work"]);
  writeFileSync(settingsPath(w, "work"), JSON.stringify({ claudeMdExcludes: entries(w), ...SYNC_KEYS }));
  const rerun = run(w, ["init", "work", "--yes"]);
  assert.match(rerun.stdout, /^Sync     claude\.ai skills, plugins and connectors off in settings\.json, not set by roamr \(--sync turns them on, --no-sync records it\)$/m);
  assert.deepEqual(read(settingsPath(w, "work")), { claudeMdExcludes: entries(w), ...SYNC_KEYS });
  const info = doctorChecks(w).find(c => c.area === "profile work" && /sync/.test(c.message));
  assert.equal(info?.level, "info");
  assert.match(info?.message ?? "", /claude\.ai sync is off in .*settings\.json but not recorded by roamr \(syncClaudeAiSkills, syncClaudeAiPlugins, disableClaudeAiConnectors\)/);
  assert.equal(info?.fix, "roamr init work --sync to turn it on, or --no-sync to record it");
  const human = run(w, ["doctor"]).stdout;
  assert.match(human, /claude\.ai sync is off in .*but not recorded by roamr.*\n +fix: roamr init work --sync to turn it on, or --no-sync to record it$/m);
  assert.match(run(w, ["init", "work", "--sync", "--dry-run"]).stdout, /^Sync     claude\.ai skills, plugins and connectors synced \(add --no-sync\)$/m);
});

test("the preview and doctor name the sync keys when only some are set and not recorded", () => {
  const w = makeWorld();
  addProfile(w, "me");
  run(w, ["init", "work", "--yes"]);
  writeList(w, ["me", "work"]);
  writeFileSync(settingsPath(w, "work"), JSON.stringify({ claudeMdExcludes: entries(w), syncClaudeAiSkills: false, disableClaudeAiConnectors: true }));
  assert.match(run(w, ["init", "work", "--dry-run"]).stdout, /^Sync     claude\.ai skills, plugins and connectors partly off in settings\.json \(syncClaudeAiSkills, disableClaudeAiConnectors\), not set by roamr \(--sync turns them on, --no-sync records it\)$/m);
  assert.match(run(w, ["init", "work", "--sync", "--dry-run"]).stdout, /^Sync     claude\.ai skills, plugins and connectors synced \(add --no-sync\)$/m);
  const info = doctorChecks(w).find(c => c.area === "profile work" && /sync/.test(c.message));
  assert.equal(info?.level, "info");
  assert.match(info?.message ?? "", /claude\.ai sync is partly off in .*settings\.json but not recorded by roamr \(syncClaudeAiSkills, disableClaudeAiConnectors\)$/);
  assert.match(run(w, ["doctor"]).stdout, /partly off .*\n +fix: roamr init work --sync to turn it on, or --no-sync to record it$/m);
});

test("doctor reports info after undo past first launch leaves the --no-sync keys", () => {
  const w = makeWorld();
  addProfile(w, "me");
  run(w, ["init", "work", "--yes"]);
  run(w, ["init", "work", "--no-sync", "--yes"]);
  writeList(w, ["me", "work"]);
  // Claude Code adds its own keys on first launch.
  writeFileSync(settingsPath(w, "work"), JSON.stringify({ ...read(settingsPath(w, "work")), theme: "auto" }));
  const undo = run(w, ["undo", "--yes"]);
  assert.equal(undo.code, 1);
  assert.match(undo.stdout, /refused .*settings\.json/);
  assert.deepEqual(read(recordPath(w, "work")), { desktop: false, reuse: null });
  assert.equal(doctorChecks(w).find(c => c.area === "profile work" && /sync/.test(c.message))?.level, "info");
});

test("the md preview row, help and question name CLAUDE.md (or AGENTS.md) and rules/", () => {
  const w = makeWorld();
  assert.match(run(w, ["init", "--help"]).stdout, /--md {19}load ~\/\.claude CLAUDE\.md \(or AGENTS\.md\) and rules\/ for/);
  assert.match(run(w, ["init", "dev"]).stdout, /^Main md  ~\/\.claude CLAUDE\.md \(or AGENTS\.md\) and rules\/ left out \(add --md\)$/m);
});

test("rerun on an enrolled profile keeps saved choices without asking", async () => {
  const w = makeWorld();
  run(w, ["init", "dev", "--no-sync", "--yes"]);
  const prompt = scripted([["confirm", false]]);
  const ctx = ctxFor(w, prompt);
  assert.equal(await onboard(ctx, options(), claudeOnly()), 0);
  assert.ok(!prompt.asked.includes(QUESTION("dev")));
  assert.match(ctx.out(), /Sync     claude\.ai skills, plugins and connectors off/);
});

test("adopting an existing profile folder without a record does not ask", async () => {
  const w = makeWorld();
  addProfile(w, "dev", null);
  const prompt = scripted([["confirm", false]]);
  assert.equal(await onboard(ctxFor(w, prompt), options(), claudeOnly()), 0);
  assert.deepEqual(prompt.asked, ["Apply these changes and sign in?"]);
});

test("init NAME --codex at a terminal does not ask the md or sync question", async () => {
  const w = makeWorld();
  const bin = join(w.home, "bin");
  mkdirSync(bin);
  symlinkSync(join(ROOT, "test/fixtures/fake-codex.cjs"), join(bin, "codex"));
  w.env.PATH = bin + ":" + w.env.PATH;
  const prompt = scripted([["confirm", false]]);
  assert.equal(await onboard(ctxFor(w, prompt), options({ runtime: "codex" }), [createCodexAdapter(() => null)]), 0);
  assert.deepEqual(prompt.asked, ["Apply these changes and sign in?"]);
});
