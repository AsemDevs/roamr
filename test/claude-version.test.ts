import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { onboard, type OnboardingOptions } from "../src/commands/onboard.js";
import { createClaudeAdapter } from "../src/onboard-claude.js";
import { addProfile, addSession, calls, ctxFor, ID1, makeWorld, ROOT, run, scripted, writeList, type World } from "./helpers.js";

const NEWER = "Claude Code 2.2.0 is newer than 2.1.x, which roamr was tested with. Setup continues; switch and carry need 2.1.x.";

function enrolled(version: string): World {
  const w = makeWorld({ FAKE_CLAUDE_VERSION: version });
  addProfile(w, "me");
  addProfile(w, "org", { email: "org@example.com", subscriptionType: "pro" });
  writeList(w, ["me", "org"]);
  const native = join(w.home, ".local/bin/claude");
  mkdirSync(dirname(native), { recursive: true });
  symlinkSync(join(ROOT, "test/fixtures/bin/claude"), native);
  return w;
}

describe("init", () => {
  test("2.1.x prints no warning", () => {
    const r = run(makeWorld({ FAKE_CLAUDE_VERSION: "2.1.400" }), ["init", "dev", "--dry-run"]);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /newer than/);
  });

  test("a newer version completes setup with one warning", () => {
    const w = makeWorld({ FAKE_CLAUDE_VERSION: "2.2.0" });
    addProfile(w, "me");
    const r = run(w, ["init", "dev", "--yes"]);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stdout, /sign-in or identity verification is pending/);
    assert.equal(r.stderr.split(NEWER).length - 1, 1, r.stderr);
    assert.ok(existsSync(join(w.home, ".claude-dev")));
  });

  test("--json stays valid JSON on stdout while the warning goes to stderr", () => {
    const r = run(makeWorld({ FAKE_CLAUDE_VERSION: "2.2.0" }), ["init", "dev", "--dry-run", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(typeof JSON.parse(r.stdout) === "object");
    assert.match(r.stderr, new RegExp(NEWER.replace(/[.]/g, "\\.")));
    assert.doesNotMatch(r.stdout, /newer than/);
  });

  test("a version older than 2.1 is refused", () => {
    const r = run(makeWorld({ FAKE_CLAUDE_VERSION: "2.0.9" }), ["init", "dev", "--dry-run"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Claude Code 2\.0\.9 is unsupported for onboarding; expected 2\.1\.x or newer/);
    assert.match(r.stderr, /Install Claude Code 2\.1\.x or newer, or Codex 0\.162\.1 or later, then run roamr init again\./);
  });

  for (const bad of ["2.2.0-beta.1", "v2.2.0", "next"]) {
    test(`an unrecognised version ${JSON.stringify(bad)} is refused`, () => {
      const r = run(makeWorld({ FAKE_CLAUDE_VERSION: bad }), ["init", "dev", "--dry-run"]);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /'claude --version' printed an unrecognised version: /);
      assert.doesNotMatch(r.stderr, /newer than/);
    });
  }

  test("an empty version is refused as unrecognised", () => {
    const r = run(makeWorld({ FAKE_CLAUDE_VERSION: "" }), ["init", "dev", "--dry-run"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /'claude --version' printed an unrecognised version: /);
  });

  test("init on a newer version reaches ready with exit 0", async () => {
    const w = makeWorld({ FAKE_CLAUDE_VERSION: "2.2.0" });
    addProfile(w, "me");
    writeList(w, ["me"]);
    const opts: OnboardingOptions = { yes: false, dryRun: false, profiles: null, newProfile: "dev", share: null, aliases: true, completions: true, shortAlias: null, desktop: false };
    const ctx = ctxFor(w, scripted([["multiselect", ["sync"]], ["confirm", true]]));
    assert.equal(await onboard(ctx, opts, [createClaudeAdapter(() => null)]), 0);
    assert.match(ctx.out(), /Claude Code profile dev is ready/);
    assert.match(ctx.out(), /Claude Code 2\.2\.0 is newer than 2\.1\.x/);
  });

  test("session reuse on a newer version is refused before anything is written", () => {
    const w = makeWorld({ FAKE_CLAUDE_VERSION: "2.2.0" });
    addProfile(w, "me");
    writeList(w, ["me"]);
    addSession(w, "me", ID1);
    const r = run(w, ["init", "work", "--from", "me", "--session", ID1, "--yes"]);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /Copying a session needs Claude Code 2\.1\.x; found 2\.2\.0\. Run roamr init work without --session\./);
    assert.doesNotMatch(r.stderr, /undo/);
    assert.ok(!existsSync(join(w.home, ".claude-work")));
    assert.ok(!existsSync(join(w.home, ".local/bin/claude-work")));
  });

  test("the picker offers no session on a newer version", async () => {
    const w = makeWorld({ FAKE_CLAUDE_VERSION: "2.2.0" });
    addProfile(w, "me");
    writeList(w, ["me"]);
    addSession(w, "me", ID1);
    const opts: OnboardingOptions = { yes: false, dryRun: false, profiles: null, newProfile: "work", share: null, aliases: true, completions: true, shortAlias: null, desktop: false };
    const ctx = ctxFor(w, scripted([["multiselect", ["sync"]], ["confirm", true]]));
    assert.equal(await onboard(ctx, opts, [createClaudeAdapter(() => null)]), 0);
    assert.doesNotMatch(ctx.out(), /Reuse from an existing profile|Copy once/);
  });

  test("a saved session choice on a newer version is refused before writing and names undo", async () => {
    const w = makeWorld({ FAKE_CLAUDE_VERSION: "2.1.400" });
    addProfile(w, "me");
    writeList(w, ["me"]);
    addSession(w, "me", ID1);
    const first = run(w, ["init", "work", "--from", "me", "--session", ID1, "--yes"]);
    assert.ok(existsSync(join(w.home, ".config/roamr/onboarding/claude/work.json")), first.stderr + first.stdout);
    const second = run(w, ["init", "work", "--yes"], { env: { FAKE_CLAUDE_VERSION: "2.2.0" } });
    assert.equal(second.code, 1);
    assert.match(second.stderr, /Copying a session needs Claude Code 2\.1\.x; found 2\.2\.0\. Run roamr init work without --session\. If a saved choice brings this back, run roamr undo first\./);
  });

  test("bare init on a newer version prints the warning once", () => {
    const w = makeWorld({ FAKE_CLAUDE_VERSION: "2.2.0" });
    addProfile(w, "me");
    const r = run(w, ["init", "--yes", "--dry-run", "--profiles", "me"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr.split("is newer than 2.1.x").length - 1, 1, r.stderr);
    const bare = run(w, ["init", "--yes", "--dry-run"]);
    assert.equal(bare.stderr.split("is newer than 2.1.x").length - 1, 1, bare.stderr);
  });

  test("the old init path warns on a newer version and refuses an older one", () => {
    for (const flag of [["--profiles", "me"], ["--no-aliases"]]) {
      const w = makeWorld({ FAKE_CLAUDE_VERSION: "2.2.0" });
      addProfile(w, "me");
      const ok = run(w, ["init", "--yes", "--dry-run", ...flag]);
      assert.equal(ok.code, 0, ok.stderr);
      assert.match(ok.stderr, /Claude Code 2\.2\.0 is newer than 2\.1\.x/);
      const old = makeWorld({ FAKE_CLAUDE_VERSION: "2.0.9" });
      addProfile(old, "me");
      const refused = run(old, ["init", "--yes", "--dry-run", ...flag]);
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /Claude Code 2\.0\.9 is unsupported for onboarding; expected 2\.1\.x or newer/);
    }
  });

  test("unexpected 'claude auth status' output on a newer version is a clear error", () => {
    const w = makeWorld({ FAKE_CLAUDE_VERSION: "2.2.0", FAKE_CLAUDE_AUTH_STATUS: "Logged in as someone" });
    addProfile(w, "me");
    const r = run(w, ["init", "dev", "--yes"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /'claude auth status --json' for 'dev' did not print JSON: Logged in as someone/);
  });
});

describe("doctor", () => {
  test("2.1.x is ok with no claude warning", () => {
    const w = makeWorld({ FAKE_CLAUDE_VERSION: "2.1.400" });
    addProfile(w, "me");
    const r = run(w, ["doctor"]);
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /OK\s+claude\s+Claude Code 2\.1\.400/);
  });

  test("a newer version warns and exits 0", () => {
    const w = makeWorld({ FAKE_CLAUDE_VERSION: "2.2.0" });
    addProfile(w, "me");
    const r = run(w, ["doctor"]);
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /WARN\s+claude\s+Claude Code 2\.2\.0 at .* is newer than 2\.1\.x\. Setup works; switch and carry need 2\.1\.x/);
    assert.match(r.stdout, /fix: install Claude Code 2\.1\.x to use switch and carry/);
  });

  test("an older version warns and exits 0", () => {
    const w = makeWorld({ FAKE_CLAUDE_VERSION: "2.0.9" });
    addProfile(w, "me");
    const r = run(w, ["doctor"]);
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /WARN\s+claude\s+Claude Code 2\.0\.9 .* is older than 2\.1\.x; roamr init, switch and carry refuse it/);
  });
});

describe("switch and carry", () => {
  const refused: Array<[string, RegExp]> = [
    ["2.2.0", /Claude Code 2\.2\.0 is not supported by roamr (carry|switch); it reads Claude Code's session files and needs 2\.1\.x; install Claude Code 2\.1\.x to use it/],
    ["2.0.9", /Claude Code 2\.0\.9 is not supported by roamr (carry|switch); it reads Claude Code's session files and needs 2\.1\.x; install Claude Code 2\.1\.x to use it/],
    ["2.2.0-beta.1", /'claude --version' printed an unrecognised version: 2\.2\.0-beta\.1/],
  ];
  for (const [version, message] of refused) {
    for (const command of ["carry", "switch"]) {
      test(`${command} refuses ${version} before any other Claude call`, () => {
        const w = enrolled(version);
        addSession(w, "me", ID1);
        const r = run(w, [command, "org"]);
        assert.equal(r.code, 1, r.stderr);
        assert.match(r.stderr, message);
        assert.ok(calls(w).every(c => c.args[0] === "--version"), JSON.stringify(calls(w)));
      });
    }
  }

  test("carry on 2.1.x still works", () => {
    const w = enrolled("2.1.400");
    addSession(w, "me", ID1);
    const r = run(w, ["carry", "org", "--yes"]);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /not supported by roamr/);
  });
});
