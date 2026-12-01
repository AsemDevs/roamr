import assert from "node:assert/strict";
import { existsSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { instructionExcludes } from "../src/claude-instructions.js";
import { addExcludes, addProfile, makeWorld, run, writeList, type World } from "./helpers.js";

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

test("legacy --new writes the excludes unless settings.json is shared, which stays linked and untouched", () => {
  const w = makeWorld();
  addProfile(w, "me");
  writeFileSync(join(w.home, ".claude", "settings.json"), "{}\n");
  writeList(w, ["me"]);
  run(w, ["init", "--yes", "--new", "work", "--share", "skills"]);
  assert.deepEqual(read(settingsPath(w, "work")), { claudeMdExcludes: entries(w) });

  const shared = run(w, ["init", "--yes", "--new", "lab", "--share", "settings.json"]);
  assert.match(shared.stdout, /\.claude-lab\/settings\.json is shared with ~\/\.claude; left unchanged/);
  assert.equal(readlinkSync(settingsPath(w, "lab")), join(w.home, ".claude", "settings.json"));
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
