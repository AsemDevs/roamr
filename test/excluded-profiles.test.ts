import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { addProfile, addSession, ID1, makeWorld, run, writeList } from "./helpers.js";
import type { World } from "./helpers.js";

function enroll(w: World, name: string) {
  const record = join(w.home, ".config/roamr/onboarding/claude", name + ".json");
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, JSON.stringify({ desktop: false, reuse: null }));
}

function world(entries: string[]) {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "dev");
  addProfile(w, "work");
  enroll(w, "dev");
  enroll(w, "work");
  writeList(w, entries);
  return w;
}

test("list marks an excluded enrolled profile in text and JSON, for list and accounts list", () => {
  const w = world(["me", "work", "!dev"]);
  for (const args of [["list"], ["accounts", "list"]]) {
    const text = run(w, args);
    assert.equal(text.code, 0, text.stderr);
    const rows = text.stdout.split("\n");
    assert.match(rows[0] ?? "", /^Agent\s+Profile\s+CLI\s+Desktop launcher\s+Note$/);
    assert.match(rows.find(r => /\bdev\b/.test(r)) ?? "", /^claude\s+dev\s+claude-dev\s+—\s+excluded$/);
    assert.match(rows.find(r => /\bwork\b/.test(r) && r.startsWith("claude")) ?? "", /^claude\s+work\s+claude-work\s+—\s+—$/);
    assert.match(text.stdout, /dev is excluded, so switch, carry and --from skip it\. Add it with: roamr init --profiles me,work,dev\n/);
    assert.doesNotMatch(text.stdout, /--yes/);
    const json = JSON.parse(run(w, [...args, "--json"]).stdout) as { accounts: Array<{ name: string; excluded: boolean; command: string | null }> };
    assert.deepEqual(json.accounts.map(a => [a.name, a.excluded]), [["dev", true], ["work", false], ["me", false]].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
    assert.equal(json.accounts.find(a => a.name === "dev")?.command, "claude-dev");
  }
});

test("list output has no Note column and no hint when nothing is excluded", () => {
  const w = world(["me", "work", "dev"]);
  const text = run(w, ["list"]);
  assert.equal(text.code, 0, text.stderr);
  assert.doesNotMatch(text.stdout, /Note|excluded/);
  assert.equal(text.stdout.split("\n")[0], "Agent   Profile  CLI          Desktop launcher");
  const json = JSON.parse(run(w, ["list", "--json"]).stdout) as { accounts: Array<{ excluded: boolean }> };
  assert.ok(json.accounts.every(a => a.excluded === false));
});

test("excluded profiles stay out of switch, carry and status", () => {
  const w = world(["me", "work", "!dev"]);
  addSession(w, "dev", ID1);
  const status = run(w, ["status", "--json"]);
  assert.equal(status.code, 0, status.stderr);
  const data = JSON.parse(status.stdout) as { accounts: Array<{ name: string }>; excluded: string[] };
  assert.deepEqual(data.accounts.map(a => a.name), ["me", "work"]);
  assert.deepEqual(data.excluded, ["dev"]);
  const carry = run(w, ["carry", "dev"]);
  assert.notEqual(carry.code, 0);
  assert.match(carry.stderr, /you excluded it/);
  assert.notEqual(run(w, ["switch", "dev"]).code, 0);
});

test("--from an excluded profile explains the exclusion and how to include it", () => {
  const w = world(["me", "work", "!dev"]);
  addSession(w, "dev", ID1);
  const r = run(w, ["init", "dev2", "--from", "dev", "--session", ID1, "--yes"]);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /dev is excluded from your profile list, so roamr does not read its sessions\. Include it with: roamr init --profiles me,work,dev\n/);
  assert.doesNotMatch(r.stderr, /--yes/);
});

test("--from a profile with no folder says there is no such profile, with a close match", () => {
  const w = world(["me", "work", "!dev"]);
  const typo = run(w, ["init", "dev2", "--from", "wrok", "--session", ID1, "--yes"]);
  assert.equal(typo.code, 2, typo.stderr);
  assert.match(typo.stderr, /there is no profile named wrok\. Did you mean: work\?\n/);
  assert.doesNotMatch(typo.stderr, /--profiles/);
  const none = run(w, ["init", "dev2", "--from", "zzzzzz", "--session", ID1, "--yes"]);
  assert.equal(none.code, 2, none.stderr);
  assert.match(none.stderr, /there is no profile named zzzzzz\.\n/);
});

test("--from suggestions skip the profile being created and listed names with no folder", () => {
  const w = world(["me", "work", "!dev", "gone"]);
  const gone = run(w, ["init", "dev3", "--from", "gnoe", "--session", ID1, "--yes"]);
  assert.equal(gone.code, 2, gone.stderr);
  assert.match(gone.stderr, /there is no profile named gnoe\.\n/);
  const target = run(w, ["init", "work", "--from", "wrok2", "--session", ID1, "--yes"]);
  assert.equal(target.code, 2, target.stderr);
  assert.match(target.stderr, /there is no profile named wrok2\.\n/);
});

test("--from a profile that exists but is not in the list says so", () => {
  const w = world(["me", "work", "!dev"]);
  addProfile(w, "ghost");
  const r = run(w, ["init", "dev2", "--from", "ghost", "--session", ID1, "--yes"]);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /ghost is not in your profile list, so roamr does not read its sessions\. Add it with: roamr init --profiles me,work,ghost\n/);
});

test("--from an included profile with no matching session keeps the generic refusal", () => {
  const w = world(["me", "work", "!dev"]);
  const r = run(w, ["init", "dev2", "--from", "work", "--session", ID1, "--yes"]);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /no eligible session for Claude Code from work/);
});
