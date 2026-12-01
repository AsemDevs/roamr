import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { applyChanges } from "../src/changes.js";
import { claudeAdapter as claude } from "../src/onboard-claude.js";
import { parseList } from "../src/profiles.js";
import { ROOT, ID1, ID2, addProfile, addSession, assertNoLeaks, calls, ctxFor, encode, launches, makeWorld, scripted, writeList } from "./helpers.js";

test("enrolls only the requested Claude profile and verifies scoped native login before carrying once", async () => {
  const w = makeWorld();
  const ctx = ctxFor(w, scripted([]));
  addProfile(w, "me");
  writeList(w, ["me", "!other"]);
  const src = addSession(w, "me", ID1, { title: "Resume this", subagents: 1, checkpoints: 1 });
  const [item] = await claude.reuse(ctx, "work");
  assert.ok(item);
  assert.equal(item.value, ID1);
  assert.match(item.label, /Resume this/);
  const setup = await claude.plan(ctx, "work", item, false, false);
  const target = claude.home(ctx, "work");
  applyChanges(ctx, "init", [{ kind: "mkdir", path: target }, ...setup.changes]);
  const path = join(w.home, ".config/roamr/profiles");
  assert.deepEqual(parseList(readFileSync(path, "utf8"), path), { included: ["me", "work"], excluded: ["other"] });
  assert.equal(await setup.signIn(), true);
  assert.ok(setup.finish);
  const resume = await setup.finish();
  assert.ok(resume);
  assert.deepEqual(launches(w), []);
  await resume();
  const dest = join(target, "projects", encode(w.cwd), ID1 + ".jsonl");
  assert.equal(readFileSync(dest, "utf8"), readFileSync(src, "utf8"));
  assert.ok(existsSync(join(target, "file-history", ID1, "hash0@v1")));
  assert.deepEqual(launches(w), [{ args: ["--resume", ID1], configDir: target }]);
  appendFileSync(dest, '{"type":"user","message":{"content":"Destination turn"}}\n');
  const rerun = await claude.plan(ctxFor(w, null, w.home), "work", item, false, true);
  assert.deepEqual(rerun.changes, []);
  assert.equal(rerun.finish, undefined);
  assert.match(readFileSync(dest, "utf8"), /Destination turn/);
  assert.doesNotMatch(readFileSync(src, "utf8"), /Destination turn/);
  const launch = join(w.home, "claude-work");
  writeFileSync(launch, claude.launcher(ctx, "work"), { mode: 0o700 });
  const r = spawnSync(launch, ["--resume", ID1], { cwd: w.cwd, env: w.env });
  assert.equal(r.status, 0, r.stderr.toString());
  assert.deepEqual(launches(w).at(-1), { args: ["--resume", ID1], configDir: target });
  for (const override of [{ ANTHROPIC_API_KEY: "override" }, { CLAUDE_CODE_USE_BEDROCK: "1" }, { ANTHROPIC_CUSTOM_HEADERS: "Authorization: secret" }, { ANTHROPIC_CUSTOM_HEADERS: "X-Trace: 1" }]) {
    const rejected = spawnSync(launch, [], { env: { ...w.env, ...override } });
    assert.equal(rejected.status, 1);
    assert.doesNotMatch(rejected.stderr.toString(), /secret/);
  }
  const empty = spawnSync(launch, [], { env: { ...w.env, ANTHROPIC_CUSTOM_HEADERS: "" } });
  assert.equal(empty.status, 0, "an empty ANTHROPIC_CUSTOM_HEADERS is not set: " + empty.stderr.toString());
  assertNoLeaks(w, ctx.out());
});

test("excludes live, excluded-profile, foreign-cwd and linked session data", async () => {
  const w = makeWorld();
  const ctx = ctxFor(w, null);
  const dir = addProfile(w, "me");
  addProfile(w, "other");
  writeList(w, ["me", "!other"]);
  addSession(w, "other", ID1);
  const source = addSession(w, "me", ID1, { cwd: w.cwd + "-other", folder: encode(w.cwd) });
  addSession(w, "me", ID2);
  const record = join(dir, "jobs", "busy", "state.json");
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, JSON.stringify({ sessionId: ID2, state: "running" }));
  assert.deepEqual(await claude.reuse(ctx, "work"), []);
  addSession(w, "me", ID1);
  const companion = join(dirname(source), ID1);
  mkdirSync(companion);
  symlinkSync(join(dir, ".credentials.json"), join(companion, "checkpoint"));
  assert.deepEqual(await claude.reuse(ctx, "work"), []);
});

test("requires a native login in the intended home and returns pending without a terminal", async () => {
  const w = makeWorld();
  const ctx = ctxFor(w, null);
  const target = addProfile(w, "work", null);
  const setup = await claude.plan(ctx, "work", null, false, false);
  assert.equal(await setup.signIn(), false);
  assert.equal(calls(w).some(c => c.args.includes("login")), false);
  writeFileSync(join(target, "fake-auth.json"), JSON.stringify({ email: "test@example.com", configDirectory: w.home }));
  await assert.rejects(setup.signIn(), /must report a first-party/);
  ctx.env.ANTHROPIC_API_KEY = "fixture";
  await assert.rejects(claude.plan(ctx, "work", null, false, false), /would override/);
});

test("bypasses the known Claude shim and rejects shared profile credentials", async () => {
  const w = makeWorld();
  const shim = join(w.home, ".local/share/cc-shim/claude");
  mkdirSync(dirname(shim), { recursive: true });
  writeFileSync(shim, "#!/bin/sh\nexit 9\n", { mode: 0o700 });
  const native = join(w.home, ".local/bin/claude");
  mkdirSync(dirname(native), { recursive: true });
  symlinkSync(join(ROOT, "test/fixtures/bin/claude"), native);
  symlinkSync(join(ROOT, "test/fixtures/fake-claude.cjs"), join(dirname(native), "../fake-claude.cjs"));
  w.env.PATH = dirname(shim) + ":" + w.env.PATH;
  const ctx = ctxFor(w, null);
  assert.equal(await claude.detect(ctx), "2.1.314");
  assert.ok(claude.launcher(ctx, "work").includes(native));
  w.env.FAKE_CLAUDE_VERSION = "1.2.3";
  await assert.rejects(claude.detect(ctx), /unsupported/);
  const personal = addProfile(w, "me");
  const work = join(w.home, ".claude-work");
  mkdirSync(work);
  symlinkSync(join(personal, ".credentials.json"), join(work, ".credentials.json"));
  await assert.rejects(claude.plan(ctx, "work", null, false, false), /shared link/);
});

test("checks linked companion files again after organization carry confirmation", async () => {
  const w = makeWorld();
  addProfile(w, "me", { email: "a@organization.example", subscriptionType: "team" });
  addProfile(w, "work");
  writeList(w, ["me", "work"]);
  const source = addSession(w, "me", ID1, { subagents: 1 });
  const prompt = scripted([]);
  prompt.confirm = async () => {
    symlinkSync(join(w.home, ".claude", ".credentials.json"), join(dirname(source), ID1, "subagents", "linked"));
    return true;
  };
  const ctx = ctxFor(w, prompt);
  const [item] = await claude.reuse(ctx, "work");
  assert.ok(item);
  const plan = await claude.plan(ctx, "work", item, false, true);
  assert.ok(plan.finish);
  await assert.rejects(plan.finish(), /changed before transfer/);
  assert.equal(existsSync(join(w.home, ".claude-work", "projects", encode(w.cwd), ID1 + ".jsonl")), false);
});
