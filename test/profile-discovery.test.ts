import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { discoverProfiles } from "../src/commands/init.js";
import { findProfileFolders } from "../src/discovery.js";
import { ROOT, addProfile, ctxFor, makeWorld, run, writeList } from "./helpers.js";
import type { World } from "./helpers.js";

interface Listing {
  accounts: unknown[];
  discovered: Array<{ agent: string; name: string; folder: string; adopt: string | null; linkOf: string | null }>;
}

function enroll(w: World, agent: string, name: string): void {
  const record = join(w.home, ".config/roamr/onboarding", agent, name + ".json");
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, JSON.stringify({ desktop: false, reuse: null }));
}

function codexDir(w: World, name: string, config = "model = 'o3'\n"): string {
  const dir = join(w.home, name === "me" ? ".codex" : `.codex-${name}`);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(join(dir, "config.toml"), config);
  writeFileSync(join(dir, "auth.json"), '{"hand":"made"}');
  writeFileSync(join(dir, "sessions", "one.jsonl"), "{}\n");
  return dir;
}

function listing(w: World): Listing {
  const r = run(w, ["list", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout) as Listing;
}

function files(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile()).map(e => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name), "utf8")]));
}

function fakeCodexOnPath(w: World): void {
  const bin = join(w.home, "bin");
  mkdirSync(bin);
  symlinkSync(join(ROOT, "test/fixtures/fake-codex.cjs"), join(bin, "codex"));
  w.env.PATH = bin + ":" + w.env.PATH;
}

test("list shows unmanaged Claude and Codex profiles with the command that adopts each", () => {
  const w = makeWorld();
  addProfile(w, "x");
  codexDir(w, "y");
  const text = run(w, ["list"]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /Found on disk, not managed by roamr/);
  assert.match(text.stdout, /claude\s+x\s+~\/\.claude-x\s+roamr init x$/m);
  assert.match(text.stdout, /codex\s+y\s+~\/\.codex-y\s+roamr init y --codex$/m);
  assert.deepEqual(listing(w).discovered.map(d => [d.agent, d.name, d.adopt]), [["claude", "x", "roamr init x"], ["codex", "y", "roamr init y --codex"]]);
});

test("unmanaged ~/.claude is adopted through --profiles and ~/.codex is not adoptable yet", () => {
  const w = makeWorld();
  addProfile(w, "me");
  codexDir(w, "me");
  writeList(w, ["work"]);
  const d = listing(w).discovered;
  assert.deepEqual(d.map(x => [x.agent, x.name, x.adopt]), [["claude", "me", "roamr init --profiles work,me"], ["codex", "me", null]]);
  assert.match(run(w, ["list"]).stdout, /codex\s+me\s+\S+\s+not adoptable yet$/m);
});

test("a profile managed by a record, the included list or the excluded list is not listed again", () => {
  const w = makeWorld();
  for (const n of ["rec", "inc", "exc", "free"]) addProfile(w, n);
  addProfile(w, "me");
  codexDir(w, "crec");
  codexDir(w, "cfree");
  enroll(w, "claude", "rec");
  enroll(w, "codex", "crec");
  writeList(w, ["me", "inc", "!exc"]);
  const found = listing(w).discovered.map(d => `${d.agent}:${d.name}`);
  assert.deepEqual(found, ["claude:free", "codex:cfree"]);
});

test("folders with names an agent cannot use are skipped by that agent's rule", () => {
  const w = makeWorld();
  mkdirSync(join(w.home, ".claude-bad name"));
  mkdirSync(join(w.home, ".claude-init"));
  mkdirSync(join(w.home, ".claude-me"));
  mkdirSync(join(w.home, ".codex-bad name"));
  mkdirSync(join(w.home, ".codex--x"));
  mkdirSync(join(w.home, ".codex-ok_1"));
  addProfile(w, "fine");
  assert.deepEqual(listing(w).discovered.map(d => `${d.agent}:${d.name}`), ["claude:fine", "codex:ok_1"]);
  const ctx = ctxFor(w, null);
  assert.deepEqual(discoverProfiles(ctx), { names: ["fine"], skipped: [".claude-bad name", ".claude-init", ".claude-me"] });
});

test("accounts in the JSON listing are identical with and without discovered folders", () => {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "dev");
  enroll(w, "claude", "dev");
  writeList(w, ["me", "dev"]);
  const before = run(w, ["list", "--json"]).stdout;
  addProfile(w, "extra");
  codexDir(w, "other");
  const after = run(w, ["list", "--json"]).stdout;
  const pick = (s: string) => JSON.stringify((JSON.parse(s) as Listing).accounts);
  assert.equal(pick(after), pick(before));
  assert.deepEqual((JSON.parse(before) as Listing).discovered, []);
  assert.equal((JSON.parse(after) as Listing).discovered.length, 2);
  const text = run(w, ["list"]).stdout.split("\n\n");
  assert.match(text[0] ?? "", /^Agent\s+Profile\s+CLI\s+Desktop launcher\n/);
  assert.match(text[1] ?? "", /^Found on disk/);
});

test("a symlinked profile folder is followed, and a link to another profile is not offered separately", () => {
  const w = makeWorld();
  addProfile(w, "a");
  addProfile(w, "me");
  const elsewhere = join(w.home, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(join(w.home, ".claude-a"), join(w.home, ".claude-b"));
  symlinkSync(join(w.home, ".claude"), join(w.home, ".claude-c"));
  symlinkSync(elsewhere, join(w.home, ".claude-d"));
  symlinkSync(join(w.home, "missing"), join(w.home, ".claude-gone"));
  const found = findProfileFolders(w.home, "claude", () => undefined).found.map(f => [f.name, f.linkOf]);
  assert.deepEqual(found, [["me", null], ["a", null], ["b", "a"], ["c", "me"], ["d", null]]);
  const d = listing(w).discovered;
  assert.deepEqual(d.map(x => [x.name, x.adopt, x.linkOf]), [
    ["a", "roamr init a", null], ["b", null, "a"], ["c", null, "me"], ["d", "roamr init d", null], ["me", "roamr init --profiles me", null]]);
  assert.match(run(w, ["list"]).stdout, /claude\s+b\s+\S+\s+link to a; adopt a instead$/m);
});

test("a link to a managed profile is shown as that link, not as a second adoptable profile", () => {
  const w = makeWorld();
  addProfile(w, "a");
  addProfile(w, "me");
  enroll(w, "claude", "a");
  writeList(w, ["me"]);
  symlinkSync(join(w.home, ".claude-a"), join(w.home, ".claude-b"));
  codexDir(w, "k");
  enroll(w, "codex", "k");
  symlinkSync(join(w.home, ".codex-k"), join(w.home, ".codex-l"));
  const d = listing(w).discovered;
  assert.deepEqual(d.map(x => [x.agent, x.name, x.adopt, x.linkOf]), [["claude", "b", null, "a"], ["codex", "l", null, "k"]]);
});

test("adopting a hand-made Codex profile keeps its folder and files in place", () => {
  const w = makeWorld();
  fakeCodexOnPath(w);
  const dir = codexDir(w, "y");
  const before = files(dir);
  const dry = run(w, ["init", "y", "--codex", "--dry-run"]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /Adopt\s+\S*\.codex-y/);
  assert.deepEqual(files(dir), before);
  assert.deepEqual(readdirSync(w.home).filter(n => n.startsWith(".codex")), [".codex-y"]);
  const real = run(w, ["init", "y", "--codex", "--yes"]);
  assert.match(real.stdout, /Adopt\s+\S*\.codex-y/, real.stderr);
  assert.ok(existsSync(join(w.home, ".local/bin/codex-y")));
  assert.deepEqual(files(dir), before);
  assert.deepEqual(listing(w).discovered, []);
  assert.deepEqual(listing(w).accounts.length, 1);
});

test("a hand-made Codex profile with a non-file credential store is refused and left untouched", () => {
  const w = makeWorld();
  fakeCodexOnPath(w);
  const dir = codexDir(w, "y", 'cli_auth_credentials_store = "keyring"\n');
  const before = files(dir);
  const r = run(w, ["init", "y", "--codex", "--yes"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /the credential backend configured in \S+\.codex-y is not qualified for independent profiles/);
  assert.deepEqual(files(dir), before);
});

test("Codex model sources follow links to separate folders and skip links to another profile", async () => {
  const w = makeWorld();
  const { codexAdapter } = await import("../src/onboard-codex.js");
  codexDir(w, "a");
  const real = join(w.home, "real-b");
  mkdirSync(real);
  writeFileSync(join(real, "config.toml"), "model = 'o4'\n");
  symlinkSync(real, join(w.home, ".codex-b"));
  symlinkSync(join(w.home, ".codex-a"), join(w.home, ".codex-c"));
  const sources = await codexAdapter.reuse(ctxFor(w, null), "target");
  assert.deepEqual(sources.map(s => s.source), ["a", "b"]);
});
