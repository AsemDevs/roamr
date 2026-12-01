import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, renameSync, symlinkSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { applyChanges, lastRun, nextRunDir, previewUndo, undoLastRun } from "../src/changes.js";
import { undo } from "../src/commands/undo.js";
import { ctxFor, makeWorld } from "./helpers.js";

test("undo previews the latest agent setup and preserves credentials, history and modified launchers", async () => {
  const w = makeWorld();
  const ctx = ctxFor(w, null);
  const dir = join(ctx.home, ".codex-work");
  const launcher = join(ctx.home, "codex-work");
  const setup = { runtime: "codex", profile: "work", retainedPaths: [dir] };
  const expected = nextRunDir(ctx);
  assert.equal(applyChanges(ctx, "init", [
    { kind: "mkdir", path: dir },
    { kind: "file", path: launcher, mode: 0o755, before: null, after: "start" },
  ], setup, expected), expected);
  assert.ok(statSync(launcher).mode & 0o100);
  writeFileSync(join(dir, "conversation.jsonl"), "a turn");
  writeFileSync(join(dir, "auth.json"), "test credential");
  chmodSync(launcher, 0o600);
  await undo(ctx, false);
  assert.match(ctx.out(), /Agent: codex · Profile: work/);
  assert.match(ctx.out(), /refused .*codex-work .*permissions changed/);
  assert.match(ctx.out(), /kept .*\.codex-work .*profile data/);
  assert.equal(await undo(ctx, true), 1);
  assert.equal(lastRun(ctx)?.dir, expected);
  chmodSync(launcher, 0o755);
  assert.equal(await undo(ctx, true), 0);
  assert.equal(existsSync(launcher), false);
  assert.deepEqual(readdirSync(dir).sort(), ["auth.json", "conversation.jsonl"]);
  assert.equal(lastRun(ctx), null);
});

test("a setup finishing during an undo prompt cannot replace the previewed target", () => {
  const ctx = ctxFor(makeWorld(), null);
  ctx.now = () => 123;
  const change = (name: string) => ({ kind: "file" as const, path: join(ctx.home, name), before: null, after: name });
  const one = applyChanges(ctx, "init", [change("one")]);
  const two = applyChanges(ctx, "init", [change("two")], { runtime: "codex", profile: "work" });
  assert.notEqual(one, two);
  assert.throws(() => undoLastRun(ctx, one), /most recent setup changed/);
  assert.equal(lastRun(ctx)?.dir, two);
  undoLastRun(ctx, two);
  assert.equal(readFileSync(join(ctx.home, "one"), "utf8"), "one");
  assert.equal(lastRun(ctx)?.dir, one);
});

test("undo preview removes an owned folder after its only managed file", () => {
  const ctx = ctxFor(makeWorld(), null);
  const dir = join(ctx.home, "launcher");
  const file = join(dir, "script");
  applyChanges(ctx, "init", [
    { kind: "mkdir", path: dir }, { kind: "file", path: file, before: null, after: "launch" },
  ], { runtime: "codex", profile: "work" });
  const run = lastRun(ctx);
  assert.ok(run);
  assert.deepEqual(previewUndo(run.journal).map(item => [item.path, item.action]), [[file, "remove"], [dir, "remove folder"]]);
  undoLastRun(ctx);
  assert.equal(existsSync(dir), false);
});

test("undo does not follow a profile directory replaced by a symlink", () => {
  const ctx = ctxFor(makeWorld(), null);
  const dir = join(ctx.home, ".codex-work");
  const other = join(ctx.home, ".codex-personal");
  const file = join(dir, "config.toml");
  applyChanges(ctx, "init", [{ kind: "mkdir", path: dir }, { kind: "file", path: file, before: null, after: "same" }],
    { runtime: "codex", profile: "work", retainedPaths: [dir] });
  renameSync(dir, `${dir}.moved`);
  mkdirSync(other);
  writeFileSync(join(other, "config.toml"), "same");
  symlinkSync(other, dir);
  assert.ok(undoLastRun(ctx).outcomes.every(o => o.outcome === "refused"));
  assert.equal(readFileSync(join(other, "config.toml"), "utf8"), "same");
});

test("delayed previews and a backwards clock cannot reorder latest setup undo", () => {
  const ctx = ctxFor(makeWorld(), null);
  ctx.now = () => 100;
  const earlier = nextRunDir(ctx);
  ctx.now = () => 200;
  const file = (name: string) => ({ kind: "file" as const, path: join(ctx.home, name), before: null, after: name });
  const first = applyChanges(ctx, "init", [file("first")]);
  assert.throws(() => applyChanges(ctx, "init", [file("earlier")], undefined, earlier), /setup started after preview/);
  assert.equal(existsSync(join(ctx.home, "earlier")), false);
  ctx.now = () => 50;
  const second = applyChanges(ctx, "init", [file("second")]);
  assert.ok(second > first);
  assert.equal(lastRun(ctx)?.dir, second);
});
