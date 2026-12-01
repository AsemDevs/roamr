import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { carry } from "../src/carry.js";
import { undo } from "../src/commands/undo.js";
import { onboard, type OnboardingOptions } from "../src/commands/onboard.js";
import { addProfile, addSession, ctxFor, ID1, launches, makeWorld, scripted, writeList } from "./helpers.js";

for (const side of ["source", "destination"]) {
  for (const leaf of ["transcript", "subagent", "checkpoint"]) {
    for (const link of [symlinkSync, linkSync]) {
      test(`standalone carry rejects ${link.name} on ${side} ${leaf} before backup or transfer`, async () => {
        const w = makeWorld();
        const a = addProfile(w, "me");
        const b = addProfile(w, "work");
        writeList(w, ["me", "work"]);
        const source = addSession(w, "me", ID1, { prompts: ["A"], subagents: 1, checkpoints: 1 });
        const dest = addSession(w, "work", ID1, { prompts: ["B"], subagents: 1, checkpoints: 1 });
        const home = side === "source" ? a : b;
        const transcript = side === "source" ? source : dest;
        const path = leaf === "transcript" ? transcript : leaf === "subagent"
          ? join(dirname(transcript), ID1, "subagents", "agent-0.jsonl") : join(home, "file-history", ID1, "hash0@v1");
        unlinkSync(path);
        const secret = join(home, ".credentials.json");
        link(secret, path);
        const before = readFileSync(dest);
        const credentials = readFileSync(secret);
        await assert.rejects(carry(ctxFor(w, null), {
          profile: "work", id: leaf === "checkpoint" ? null : ID1, from: leaf === "checkpoint" ? null : "me", yes: true, claudeArgs: [],
        }), /unsafe session path/);
        assert.deepEqual(readFileSync(dest), before);
        assert.deepEqual(readFileSync(secret), credentials);
        assert.equal(existsSync(join(w.home, ".config/roamr/carries")), false);
        assert.deepEqual(launches(w), []);
      });
    }
  }
}

test("standalone carry rechecks both profiles after a confirmation and refuses an external backup root", async () => {
  for (const tamper of ["source", "destination", "backup"]) {
    const w = makeWorld();
    const home = addProfile(w, "me", { subscriptionType: "team" });
    addProfile(w, "work");
    writeList(w, ["me", "work"]);
    const src = addSession(w, "me", ID1, { prompts: ["a"], subagents: 1 });
    const dest = addSession(w, "work", ID1, { prompts: ["b"], subagents: 1 });
    const prompt = scripted([]);
    const backup = join(w.home, ".config/roamr/carries");
    const empty = join(w.home, "external");
    mkdirSync(empty);
    prompt.confirm = async () => {
      if (tamper === "backup") symlinkSync(empty, backup);
      else linkSync(join(home, ".credentials.json"), join(dirname(tamper === "source" ? src : dest), ID1, "subagents", "credential"));
      return true;
    };
    const before = readFileSync(dest);
    await assert.rejects(carry(ctxFor(w, prompt), { profile: "work", id: ID1, from: "me", yes: false, claudeArgs: [] }), /unsafe (session path|backup directory)/);
    assert.deepEqual(readFileSync(dest), before);
    assert.deepEqual(launches(w), []);
  }
});

test("an open transferred conversation allows an unrelated onboarding and propagates the child exit code", async () => {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "work");
  addProfile(w, "second");
  writeList(w, ["me", "work"]);
  addSession(w, "me", ID1);
  const hold = join(w.home, "hold");
  writeFileSync(hold, "");
  w.env.FAKE_SESSION_WAIT = hold;
  w.env.FAKE_CLAUDE_EXIT = "7";
  const ctx = ctxFor(w, scripted([]));
  const choices: OnboardingOptions = { yes: true, dryRun: false, profiles: null, newProfile: "work", runtime: "claude",
    share: null, aliases: true, completions: true, shortAlias: null, source: "me", session: ID1 };
  const first = onboard(ctx, choices);
  const stopped = assert.rejects(first, error => error instanceof Error && /exited 7/.test(error.message));
  try {
    const until = Date.now() + 5000;
    while (!launches(w).length && Date.now() < until) await delay(25);
    assert.deepEqual(launches(w).map(l => l.args), [["--resume", ID1]]);
    assert.equal(existsSync(join(w.home, ".config/roamr/onboarding.lock")), false);
    assert.match(ctx.out(), /Claude Code profile work is ready/);
    assert.equal(await undo(ctxFor(w, null), true), 0);
    assert.equal(existsSync(join(w.home, ".local/bin/claude-work")), false);
    assert.equal(launches(w).length, 1);
    const second = await onboard(ctxFor(w, null), { ...choices, newProfile: "second", source: undefined, session: undefined });
    assert.equal(second, 0);
  } finally {
    unlinkSync(hold);
    await stopped;
  }
  assert.equal(ctx.out().match(/Claude Code profile work is ready/g)?.length, 1);
});
