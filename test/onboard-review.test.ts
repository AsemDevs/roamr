import assert from "node:assert/strict";
import { existsSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { applyChanges, withSetupLock } from "../src/changes.js";
import { init } from "../src/commands/init.js";
import { onboard, type OnboardingOptions } from "../src/commands/onboard.js";
import { undo } from "../src/commands/undo.js";
import { addProfile, calls, ctxFor, makeWorld, scripted } from "./helpers.js";

const options: OnboardingOptions = {
  aliases: true, completions: true, shortAlias: null, profiles: null, newProfile: "work", runtime: "claude",
  share: null, yes: false, dryRun: false,
};

test("changing an adopted profile to a personal-home symlink after preview refuses sign-in", async () => {
  const w = makeWorld();
  const work = addProfile(w, "work");
  const personal = addProfile(w, "me");
  const p = scripted([]);
  p.confirm = async () => {
    renameSync(work, work + ".moved");
    symlinkSync(personal, work);
    return true;
  };
  await assert.rejects(onboard(ctxFor(w, p), options), /changed after preview/);
  assert.equal(calls(w).some(call => call.args[0] === "auth"), false);
  assert.equal(existsSync(join(w.home, ".local", "bin", "claude-work")), false);
});

test("a native onboarding phase excludes undo and legacy setup writes", async () => {
  const w = makeWorld();
  const ctx = ctxFor(w, null);
  addProfile(w, "me");
  const managed = join(ctx.home, "managed");
  applyChanges(ctx, "init", [{ kind: "file", path: managed, before: null, after: "work" }]);
  await withSetupLock(ctx, async () => {
    await assert.rejects(undo(ctx, true), /setup or undo is in progress/);
    await assert.rejects(init(ctx, { ...options, profiles: ["me"], newProfile: null, yes: true }), /setup or undo is in progress/);
    assert.equal(existsSync(managed), true);
    assert.equal(existsSync(join(w.home, ".config", "roamr", "profiles")), false);
  });
  assert.equal(await undo(ctx, true), 0);
  assert.equal(existsSync(managed), false);
});
