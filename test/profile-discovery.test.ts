import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { discoverProfiles } from "../src/commands/init.js";
import { onboard, type OnboardingOptions } from "../src/commands/onboard.js";
import { findProfileFolders } from "../src/discovery.js";
import { createClaudeAdapter } from "../src/onboard-claude.js";
import { ROOT, addProfile, ctxFor, makeWorld, run, scripted, writeList } from "./helpers.js";
import type { World } from "./helpers.js";

const initial: OnboardingOptions = {
  yes: false, dryRun: false, profiles: null, newProfile: null, share: null,
  aliases: true, completions: true, shortAlias: null,
};

interface Listing {
  accounts: unknown[];
  discovered: Array<{ agent: string; name: string; folder: string; adopt: string | null; link: boolean; excluded: boolean; linkOf: string | null }>;
  skipped: Array<{ agent: string; entry: string; reason: string }>;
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

test("a profile managed by a record or the included list is not listed again; an excluded one is listed once as excluded", () => {
  const w = makeWorld();
  for (const n of ["rec", "inc", "exc", "free"]) addProfile(w, n);
  addProfile(w, "me");
  codexDir(w, "crec");
  codexDir(w, "cfree");
  enroll(w, "claude", "rec");
  enroll(w, "codex", "crec");
  writeList(w, ["me", "inc", "!exc"]);
  const found = listing(w).discovered.map(d => `${d.agent}:${d.name}`);
  assert.deepEqual(found, ["claude:exc", "claude:free", "codex:cfree"]);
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

test("a symlinked profile folder is listed as a link with no command, and links to another profile name it", () => {
  const w = makeWorld();
  addProfile(w, "a");
  addProfile(w, "me");
  const elsewhere = join(w.home, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(join(w.home, ".claude-a"), join(w.home, ".claude-b"));
  symlinkSync(join(w.home, ".claude"), join(w.home, ".claude-c"));
  symlinkSync(elsewhere, join(w.home, ".claude-d"));
  symlinkSync(join(w.home, "missing"), join(w.home, ".claude-gone"));
  const found = findProfileFolders(w.home, "claude", () => undefined).found.map(f => [f.name, f.isLink, f.linkOf]);
  assert.deepEqual(found, [["me", false, null], ["a", false, null], ["b", true, "a"], ["c", true, "me"], ["d", true, null]]);
  const d = listing(w).discovered;
  assert.deepEqual(d.map(x => [x.name, x.adopt, x.link, x.linkOf]), [
    ["a", "roamr init a", false, null], ["b", null, true, "a"], ["c", null, true, "me"], ["d", null, true, null], ["me", "roamr init --profiles me", false, null]]);
  const text = run(w, ["list"]).stdout;
  assert.match(text, /claude\s+b\s+\S+\s+link to a, not adoptable yet$/m);
  assert.match(text, /claude\s+d\s+\S+\s+link, not adoptable yet$/m);
});

test("a folder that resolves to a managed profile is never offered, whichever name is the link", () => {
  const w = makeWorld();
  addProfile(w, "me");
  writeList(w, ["me"]);
  const store = join(w.home, "store", "work");
  mkdirSync(store, { recursive: true });
  symlinkSync(store, join(w.home, ".claude-work"));
  symlinkSync(store, join(w.home, ".claude-a"));
  enroll(w, "claude", "work");
  assert.deepEqual(listing(w).discovered.map(x => [x.name, x.adopt, x.linkOf]), [["a", null, "work"]]);
  assert.equal(listing(w).accounts.length, 2);

  const v = makeWorld();
  addProfile(v, "me");
  writeList(v, ["me"]);
  addProfile(v, "a");
  symlinkSync(join(v.home, ".claude-a"), join(v.home, ".claude-work"));
  enroll(v, "claude", "work");
  assert.deepEqual(listing(v).discovered.map(x => [x.name, x.adopt, x.link, x.linkOf]), [["a", null, false, "work"]]);

  const c = makeWorld();
  codexDir(c, "k");
  enroll(c, "codex", "k");
  symlinkSync(join(c.home, ".codex-k"), join(c.home, ".codex-l"));
  assert.deepEqual(listing(c).discovered.map(x => [x.agent, x.name, x.adopt, x.linkOf]), [["codex", "l", null, "k"]]);
});

test("a link loop or self-loop never crashes list, the picker or Codex sources", async () => {
  const w = makeWorld();
  addProfile(w, "ok");
  symlinkSync(join(w.home, ".claude-q"), join(w.home, ".claude-p"));
  symlinkSync(join(w.home, ".claude-p"), join(w.home, ".claude-q"));
  symlinkSync(join(w.home, ".codex-z"), join(w.home, ".codex-z"));
  symlinkSync(join(w.home, ".codex-y"), join(w.home, ".codex-x"));
  symlinkSync(join(w.home, ".codex-x"), join(w.home, ".codex-y"));
  codexDir(w, "good");
  const text = run(w, ["list"]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /claude\s+ok\s+\S+\s+roamr init ok$/m);
  assert.doesNotMatch(text.stdout, /^(claude|codex)\s+[pqxyz]\s/m);
  const json = run(w, ["list", "--json"]);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual((JSON.parse(json.stdout) as Listing).discovered.map(d => `${d.agent}:${d.name}`), ["claude:ok", "codex:good"]);
  assert.deepEqual(findProfileFolders(w.home, "claude", () => undefined).skipped.map(s => s.entry), [".claude-p", ".claude-q"]);
  assert.match(text.stdout, /^skipped ~\/\.claude-p: cannot be read \(ELOOP\)$/m);
  assert.match(text.stdout, /^skipped ~\/\.codex-z: cannot be read \(ELOOP\)$/m);
  assert.deepEqual((JSON.parse(json.stdout) as Listing).skipped.map(s => [s.agent, s.entry, s.reason]), [
    ["claude", ".claude-p", "cannot be read (ELOOP)"], ["claude", ".claude-q", "cannot be read (ELOOP)"],
    ["codex", ".codex-x", "cannot be read (ELOOP)"], ["codex", ".codex-y", "cannot be read (ELOOP)"], ["codex", ".codex-z", "cannot be read (ELOOP)"]]);
  assert.deepEqual(discoverProfiles(ctxFor(w, null)), { names: ["ok"], skipped: [".claude-p", ".claude-q"] });
  const { codexAdapter } = await import("../src/onboard-codex.js");
  assert.deepEqual((await codexAdapter.reuse(ctxFor(w, null), "target")).map(s => s.source), ["good"]);
  const prompt = scripted([["select", ":new"], ["text", "fresh"]]);
  const ctx = ctxFor(w, prompt);
  assert.equal(await onboard(ctx, { ...initial, newProfile: null, runtime: "claude", dryRun: true }, [createClaudeAdapter(() => null)]), 0, ctx.out());
  assert.deepEqual(prompt.questions[0]?.values, [":new", "ok"]);
});

test("the init picker does not offer symlinked or duplicate folders", async () => {
  const w = makeWorld();
  addProfile(w, "real");
  mkdirSync(join(w.home, "elsewhere"));
  symlinkSync(join(w.home, "elsewhere"), join(w.home, ".claude-link"));
  symlinkSync(join(w.home, ".claude-real"), join(w.home, ".claude-twin"));
  const prompt = scripted([["select", ":new"], ["text", "fresh"]]);
  const ctx = ctxFor(w, prompt);
  assert.equal(await onboard(ctx, { ...initial, newProfile: null, runtime: "claude", dryRun: true }, [createClaudeAdapter(() => null)]), 0, ctx.out());
  assert.deepEqual(prompt.questions[0]?.values, [":new", "real"]);
});

test("an excluded profile with no record is listed once, with its include command", () => {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "a");
  addProfile(w, "b");
  writeList(w, ["me", "!b"]);
  const d = listing(w).discovered;
  assert.deepEqual(d.map(x => [x.name, x.adopt, x.excluded]), [["a", "roamr init a", false], ["b", "roamr init --profiles me,b", true]]);
  assert.match(run(w, ["list"]).stdout, /claude\s+b\s+\S+\s+excluded; include it with: roamr init --profiles me,b$/m);
  assert.equal(JSON.stringify(listing(w).accounts), JSON.stringify([{ agent: "claude", name: "me", command: "claude", desktop: null, excluded: false }]));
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

test("Codex model sources skip symlinked folders", async () => {
  const w = makeWorld();
  const { codexAdapter } = await import("../src/onboard-codex.js");
  codexDir(w, "a");
  const real = join(w.home, "real-b");
  mkdirSync(real);
  writeFileSync(join(real, "config.toml"), "model = 'o4'\n");
  symlinkSync(real, join(w.home, ".codex-b"));
  symlinkSync(join(w.home, ".codex-a"), join(w.home, ".codex-c"));
  const sources = await codexAdapter.reuse(ctxFor(w, null), "target");
  assert.deepEqual(sources.map(s => s.source), ["a"]);
});

test("an unexpected filesystem error is rethrown with the path, not skipped", () => {
  const w = makeWorld();
  addProfile(w, "a");
  const boom = (code: string) => () => { throw Object.assign(new Error(`${code} injected`), { code }); };
  const real = { stat: statSync, lstat: lstatSync, realpath: realpathSync };
  assert.throws(() => findProfileFolders(w.home, "claude", () => undefined, new Set(), { ...real, realpath: boom("EIO") as unknown as typeof realpathSync }),
    /cannot read \S+\.claude-a: EIO injected/);
  const skipped = findProfileFolders(w.home, "claude", () => undefined, new Set(), { ...real, realpath: boom("EACCES") as unknown as typeof realpathSync }).skipped;
  assert.deepEqual(skipped, [{ entry: ".claude-a", reason: "cannot be read (EACCES)" }]);
});
