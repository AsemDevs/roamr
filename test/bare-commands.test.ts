import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseCarryProfile } from "../src/carry.js";
import { UsageError } from "../src/context.js";
import { nearest } from "../src/suggest.js";
import { addProfile, calls, ctxFor, makeWorld, run, scripted, writeList } from "./helpers.js";

function world(extra: string[] = []) {
  const w = makeWorld();
  for (const name of ["me", "work", ...extra]) addProfile(w, name);
  writeList(w, ["me", "work", ...extra]);
  return w;
}

test("nearest tolerates two edits and prefers the earlier candidate on a tie", () => {
  assert.equal(nearest("swtich", ["init", "switch"]), "switch");
  assert.equal(nearest("xyzzy", ["init", "switch"]), null);
  assert.equal(nearest("ab", ["ac", "ab2"]), "ac");
  assert.equal(nearest("wrok", ["init", "work"]), "work");
});

test("a mistyped command is a usage error with a suggestion and costs no claude call", () => {
  const w = world();
  const r = run(w, ["swtich"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /'swtich' is not a command or an enrolled account\. Did you mean: roamr switch\?/);
  assert.doesNotMatch(r.stderr, /opt in 'me'/);
  assert.deepEqual(calls(w), []);
});

test("an unknown word with no close match gets the plain message", () => {
  const w = world();
  const r = run(w, ["qqqqqqq"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /'qqqqqqq' is not a command or an enrolled account\.\n/);
  assert.doesNotMatch(r.stderr, /Did you mean/);
});

test("a mistyped account suggests the account, never a hidden command", () => {
  const w = world();
  const r = run(w, ["wrok"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Did you mean: roamr work\?/);
  assert.doesNotMatch(r.stderr, /__complete/);
  assert.deepEqual(calls(w), []);
});

test("an enrolled account named like a command still reaches switch", () => {
  const w = world(["list"]);
  const r = run(w, ["list"]);
  assert.doesNotMatch(r.stderr, /not a command or an enrolled account/);
  assert.match(r.stderr, /native Claude/);
  const typo = run(w, ["switch", "wrok"]);
  assert.equal(typo.code, 2);
  assert.match(typo.stderr, /account 'wrok' is not enrolled/);
});

test("an enrolled account reaches the account switch, not the typo error", () => {
  const w = world();
  const r = run(w, ["work"]);
  assert.doesNotMatch(r.stderr, /not a command or an enrolled account/);
});

test("before setup, a word that is not near a command keeps the setup message", () => {
  const w = makeWorld();
  addProfile(w, "me");
  assert.match(run(w, ["me"]).stderr, /not set up yet/);
});

test("bare carry piped lists the enrolled profiles and exits with the usage code", () => {
  const w = world();
  const r = run(w, ["carry"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /choose a destination with: roamr carry <profile> \[session-id\]\nenrolled profiles: me, work/);
  assert.deepEqual(calls(w), []);
});

test("bare carry never prompts under --yes or inside an agent run", async () => {
  const w = world();
  assert.equal(run(w, ["carry", "--yes"]).code, 2);
  const agent = run(w, ["carry"], { env: { CLAUDECODE: "1" } });
  assert.equal(agent.code, 2);
  assert.match(agent.stderr, /enrolled profiles: me, work/);
  const prompt = scripted([]);
  await assert.rejects(chooseCarryProfile(ctxFor(w, prompt), true), UsageError);
  assert.deepEqual(prompt.asked, []);
});

test("bare carry at a terminal offers the enrolled profiles", async () => {
  const w = world();
  const prompt = scripted([["select", "work"]]);
  assert.equal(await chooseCarryProfile(ctxFor(w, prompt), false), "work");
  assert.equal(prompt.asked.length, 1);
  assert.deepEqual(prompt.questions[0]?.values, ["me", "work"]);
});

test("carry to a mistyped profile suggests the close one before any claude call", () => {
  const w = world();
  const r = run(w, ["carry", "wrok"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /profile 'wrok' is not opted in \(it is not in your list\); did you mean: roamr carry work\? Otherwise add it with: roamr init/);
  assert.deepEqual(calls(w), []);
});

test("an excluded account given as the first word is not second-guessed as a typo target", () => {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "work");
  writeList(w, ["me", "!work"]);
  const r = run(w, ["work"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /'work' is not a command or an enrolled account\./);
  const carry = run(w, ["carry", "work"]);
  assert.equal(carry.code, 1);
  assert.match(carry.stderr, /you excluded it\); add it with: roamr init/);
  assert.doesNotMatch(carry.stderr, /did you mean/);
});

test("an unknown word with --help is still the typo error", () => {
  const w = world();
  const r = run(w, ["swtich", "--help"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Did you mean: roamr switch\?/);
});

test("bare carry with no enrolled profiles points at init", () => {
  const w = makeWorld();
  const r = run(w, ["carry"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /no profiles are enrolled yet; run: roamr init/);
});
