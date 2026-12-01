import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { applyChanges, lastRun, previewUndo, undoLastRun, writeAtomic } from "../src/changes.js";
import { codexAdapter, createCodexAdapter } from "../src/onboard-codex.js";
import { ROOT, ctxFor, makeWorld, scripted } from "./helpers.js";

function world() {
  const w = makeWorld();
  const bin = join(w.home, "bin");
  mkdirSync(bin);
  symlinkSync(join(ROOT, "test/fixtures/fake-codex.cjs"), join(bin, "codex"));
  w.env.PATH = bin + ":" + w.env.PATH;
  const target = join(w.home, ".codex-work");
  mkdirSync(target);
  return { w, target, ctx: ctxFor(w, null) };
}

test("Codex uses the native profile-local account and managed policy before interactive login", async () => {
  const { w, target, ctx } = world();
  w.env.FAKE_CODEX_VERSION = "0.162.2";
  assert.equal(await codexAdapter.detect(ctx), "0.162.2");
  let reason = "";
  const available = codexAdapter.desktop(ctx, detail => { reason = detail; });
  assert.match(reason, available ? /verify on this Mac/ : /macOS|missing|Cannot/);
  const pending = await codexAdapter.plan(ctx, "work", null, false, false);
  assert.equal(await pending.signIn(), false);
  ctx.prompt = scripted([["confirm", true]]);
  w.env.FAKE_CODEX_STORE = "keyring";
  await assert.rejects(pending.signIn(), /managed Codex credential store/);
  assert.equal(existsSync(join(target, "test-account")), false);
  delete w.env.FAKE_CODEX_STORE;
  assert.equal(await pending.signIn(), true);
  assert.equal(readFileSync(join(target, "test-account"), "utf8"), "work@example.com");
});

test("Codex copies only the selected top-level model and preserves destination TOML", async () => {
  const { w, target, ctx } = world();
  const src = join(w.home, ".codex-personal");
  mkdirSync(src);
  writeFileSync(join(src, "config.toml"), "model = 'o3'\n[private]\nkey = 'source-only'\n");
  const dst = "'model' = 'old' # keep comment\n[private]\nmodel = 'table-model'\n";
  writeFileSync(join(target, "config.toml"), dst);
  const [item] = await codexAdapter.reuse(ctx, "work");
  assert.ok(item);
  const plan = await codexAdapter.plan(ctx, "work", item, false, false);
  assert.deepEqual(plan.changes, [{ kind: "codex-settings", path: join(target, "config.toml"), created: false,
    fields: [{ key: "model", before: "old", after: "o3" }] }]);
  applyChanges(ctx, "init", plan.changes);
  assert.equal(readFileSync(join(target, "config.toml"), "utf8"), dst.replace("'old'", "'o3'"));
  assert.ok(!JSON.stringify(plan).includes("source-only"));
  assert.deepEqual((await codexAdapter.plan(ctx, "work", null, false, false)).changes, []);
});

test("Codex refuses shared authentication, nested history links and launch environment overrides", async () => {
  const { w, target, ctx } = world();
  mkdirSync(join(target, "sessions"));
  symlinkSync(w.cwd, join(target, "sessions", "2026"));
  await assert.rejects(codexAdapter.plan(ctx, "work", null, false, false), /linked outside/);
  symlinkSync(join(w.home, ".codex", "auth.json"), join(target, "auth.json"));
  await assert.rejects(codexAdapter.plan(ctx, "work", null, false, false), /private regular file/);
  const launcher = join(w.home, "bin", "codex-work");
  writeFileSync(launcher, codexAdapter.launcher(ctx, "work"), { mode: 0o755 });
  w.env.FAKE_CODEX_CALLS = join(w.home, "calls");
  execFileSync(launcher, ["resume", "a b"], { env: w.env, cwd: w.cwd });
  assert.deepEqual(JSON.parse(readFileSync(w.env.FAKE_CODEX_CALLS, "utf8")), {
    args: ["-c", 'cli_auth_credentials_store="file"', "resume", "a b"], home: target, cwd: ctx.cwd,
  });
  assert.throws(() => execFileSync(launcher, [], { env: { ...w.env, OPENAI_API_KEY: "fake" }, stdio: "pipe" }), /Unset OPENAI_API_KEY/);
});

test("qualified desktop plans a distinct launcher, isolated app data, repair and upgrade undo", async () => {
  const { w, ctx, target } = world();
  const executable = join(w.home, "fake desktop");
  writeFileSync(executable, '#!/bin/sh\nprintf "%s\\n" "$CODEX_HOME" "$@" > "$HOME/desktop-call"\n');
  chmodSync(executable, 0o755);
  const runtime = createCodexAdapter(() => ({ executable, qualification: "fixture" }));
  assert.equal(runtime.desktop(ctx), true);
  const plan = await runtime.plan(ctx, "work", null, true, true, false);
  const data = join(w.home, "Library/Application Support/ChatGPT-Work");
  applyChanges(ctx, "init", plan.changes, { runtime: "codex", profile: "work", retainedPaths: [target, data] });
  const app = join(w.home, "Applications/Codex Work.app");
  const launch = join(app, "Contents/MacOS/launch");
  execFileSync(launch, [], { env: w.env });
  assert.equal(readFileSync(join(w.home, "desktop-call"), "utf8"), target + "\n--user-data-dir=" + data + "\n");
  assert.deepEqual((await runtime.plan(ctx, "work", null, true, true, true)).changes, []);
  unlinkSync(launch);
  const repair = await runtime.plan(ctx, "work", null, true, true, true);
  assert.deepEqual(repair.changes.map(c => c.path), [launch]);
  applyChanges(ctx, "init", repair.changes, { runtime: "codex", profile: "work", retainedPaths: [target, data] });
  undoLastRun(ctx);
  assert.equal(existsSync(app), true);
  writeFileSync(join(data, "conversation"), "keep");
  undoLastRun(ctx);
  assert.equal(existsSync(app), false);
  assert.equal(readFileSync(join(data, "conversation"), "utf8"), "keep");
});

test("Codex undo journals only the selected fields and restores them alongside later edits", async () => {
  const { w, ctx, target } = world();
  const runtime = createCodexAdapter(() => ({ executable: join(w.home, "fake desktop"), qualification: "fixture" }));
  const source = join(w.home, ".codex");
  mkdirSync(source);
  writeFileSync(join(source, "config.toml"), "model = 'o3'\n[env]\nSECRET = 'source-secret'\n");
  const path = join(target, "config.toml");
  const original = "\uFEFF'model' = 'old' # inline-secret\r\n[mcp_servers.private.env]\r\ntoken = 'dest-secret'\r\nmodel = 'nested'\r\n";
  writeFileSync(path, original);
  chmodSync(path, 0o640);
  const [item] = await runtime.reuse(ctx, "work");
  assert.ok(item);
  const plan = await runtime.plan(ctx, "work", item, true, false);
  const run = applyChanges(ctx, "init", plan.changes, { runtime: "codex", profile: "work" });
  assert.deepEqual(readdirSync(join(run, "backup")), []);
  for (const text of [JSON.stringify(plan), readFileSync(join(run, "journal.json"), "utf8")]) {
    assert.doesNotMatch(text, /inline-secret|dest-secret|source-secret|mcp_servers/);
  }
  assert.equal(statSync(path).mode & 0o777, 0o640);
  const later = "new = 'user setting'\r\n";
  writeFileSync(path, readFileSync(path, "utf8") + later);
  const journal = lastRun(ctx);
  assert.ok(journal);
  assert.match(previewUndo(journal.journal).find(row => row.path === path)?.action ?? "", /restore fields.*model.*cli_auth_credentials_store/);
  assert.ok(undoLastRun(ctx).outcomes.every(o => o.outcome !== "refused"));
  assert.equal(readFileSync(path, "utf8"), original + later);
  assert.equal(statSync(path).mode & 0o777, 0o640);
});

test("rollback of a created Codex config preserves later user fields and retries conflicts atomically", async () => {
  const { w, ctx, target } = world();
  const runtime = createCodexAdapter(() => ({ executable: join(w.home, "fake desktop"), qualification: "fixture" }));
  const source = join(w.home, ".codex");
  mkdirSync(source);
  writeFileSync(join(source, "config.toml"), "model = 'o3'\n");
  const [item] = await runtime.reuse(ctx, "work");
  assert.ok(item);
  const plan = await runtime.plan(ctx, "work", item, true, false);
  const change = plan.changes.find(c => c.kind === "codex-settings");
  assert.ok(change);
  const path = change.path;
  const run = applyChanges(ctx, "init", [change]);
  const created = readFileSync(path, "utf8");
  writeFileSync(path, created.replace('= "file"', '= "auto"') + "# local note\n");
  assert.equal(undoLastRun(ctx).outcomes[0]?.outcome, "refused");
  assert.match(readFileSync(path, "utf8"), /model = "o3"/);
  writeFileSync(path, created.replace('"o3"', '"o3" # user comment') + "[private]\nkey = 'added'\n");
  assert.equal(undoLastRun(ctx, run).outcomes[0]?.outcome, "undone");
  assert.equal(readFileSync(path, "utf8"), " # user comment\n[private]\nkey = 'added'\n");
});

test("interrupted Codex settings undo can retry before or after the atomic restoration", async () => {
  const { w, ctx } = world();
  const runtime = createCodexAdapter(() => ({ executable: join(w.home, "fake desktop"), qualification: "fixture" }));
  const setup = await runtime.plan(ctx, "work", null, true, false);
  const change = setup.changes.find(c => c.kind === "codex-settings");
  assert.ok(change);
  const run = applyChanges(ctx, "init", [change]);
  assert.match(readFileSync(change.path, "utf8"), /cli_auth_credentials_store/);
  assert.equal(undoLastRun(ctx).outcomes[0]?.outcome, "undone");
  assert.equal(existsSync(change.path), false);
  const pending = lastRun(ctx);
  assert.equal(pending, null);
  const journalPath = join(run, "journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.state = "applying";
  journal.steps[0].state = "pending";
  writeFileSync(journalPath, JSON.stringify(journal));
  assert.equal(undoLastRun(ctx).outcomes[0]?.outcome, "skipped");
  assert.equal(lastRun(ctx), null);
});

test("failed atomic config writes discard only the temporary private copy", () => {
  const { target } = world();
  const path = join(target, "config.toml");
  writeFileSync(path, "original");
  assert.throws(() => writeAtomic(path, "private settings", 0o600, true, () => {
    writeFileSync(path, "concurrent edit");
    throw new Error("changed during write");
  }), /changed during write/);
  assert.deepEqual(readdirSync(target), ["config.toml"]);
  assert.equal(readFileSync(path, "utf8"), "concurrent edit");
});

test("Codex initialize reports the version in package.json", async () => {
  const { w, ctx } = world();
  const log = join(w.home, "initialize.log");
  w.env.FAKE_CODEX_INIT_LOG = log;
  const pending = await codexAdapter.plan(ctx, "work", null, false, false);
  await pending.signIn();
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
  const sent = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as { params: { clientInfo: unknown } });
  assert.ok(sent.length > 0, "initialize was never sent");
  for (const { params } of sent) assert.deepEqual(params.clientInfo, { name: "roamr", version: pkg.version });
});
