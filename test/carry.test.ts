import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { World } from "./helpers.js";
import { ID1, ID2, addProfile, addSession, encode, launches, makeWorld, run, transcript, writeList } from "./helpers.js";

const HOUR = 3600_000;

function world(): World {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "org", { email: "org@example.com", subscriptionType: "pro" });
  writeList(w, ["me", "org"]);
  return w;
}

const sleepers: number[] = [];
after(() => {
  for (const pid of sleepers) {
    try {
      process.kill(pid);
    } catch {
      // Already exited.
    }
  }
});

function startSleeper(): { pid: number; procStart: string } {
  const child = spawn("sleep", ["120"], { stdio: "ignore", detached: true });
  child.unref();
  const pid = child.pid as number;
  sleepers.push(pid);
  const procStart = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { env: { TZ: "UTC", LC_ALL: "C", PATH: "/bin:/usr/bin" }, encoding: "utf8" }).trim();
  return { pid, procStart };
}

describe("carry", () => {
  test("copies the newest copy with subagents and checkpoints, then resumes under the target", () => {
    const w = world();
    const src = addSession(w, "me", ID1, { title: "Login fix", prompts: ["one", "two", "three"], subagents: 2, checkpoints: 3 });
    const r = run(w, ["carry", "org"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Login fix/);
    assert.match(r.stdout, /3 prompts/);
    assert.match(r.stdout, /me \(Max\) → org \(Pro\)/);
    assert.match(r.stdout, /rebuilds the prompt cache/);
    const destDir = join(w.home, ".claude-org", "projects", encode(w.cwd));
    const dest = join(destDir, `${ID1}.jsonl`);
    assert.equal(readFileSync(dest, "utf8"), readFileSync(src, "utf8"));
    assert.equal(statSync(dest).mode & 0o777, 0o600);
    assert.ok(Math.abs(statSync(dest).mtimeMs - statSync(src).mtimeMs) < 2, "keeps the transcript's modification time");
    assert.equal(readdirSync(join(destDir, ID1, "subagents")).length, 2);
    assert.equal(readdirSync(join(w.home, ".claude-org", "file-history", ID1)).length, 3);
    assert.ok(!readdirSync(destDir).some((f) => f.includes("roamr-tmp")));
    assert.deepEqual(launches(w), [{ args: ["--resume", ID1], configDir: join(w.home, ".claude-org") }]);
  });

  test("'me' launches with CLAUDE_CONFIG_DIR unset", () => {
    const w = world();
    addSession(w, "org", ID1);
    const r = run(w, ["carry", "me"], { env: { CLAUDE_CONFIG_DIR: join(w.home, ".claude-org") } });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(launches(w), [{ args: ["--resume", ID1], configDir: null }]);
    assert.ok(existsSync(join(w.home, ".claude", "projects", encode(w.cwd), `${ID1}.jsonl`)));
  });

  test("takes the newest copy across profiles and continues where it already is", () => {
    const w = world();
    addSession(w, "me", ID1, { prompts: ["a"], ageMs: 2 * 60_000 });
    addSession(w, "org", ID1, { prompts: ["a"], extra: ['{"type":"user","message":{"content":"b"}}'], ageMs: 60_000 });
    const r = run(w, ["carry", "org"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /already newest in 'org'/);
    const back = run(w, ["carry", "me"]);
    assert.equal(back.code, 0, back.stderr);
    const me = readFileSync(join(w.home, ".claude", "projects", encode(w.cwd), `${ID1}.jsonl`), "utf8");
    assert.match(me, /"content":"b"/);
  });

  test("a copy touched without new turns does not count as newest", () => {
    const w = world();
    addSession(w, "org", ID1, { prompts: ["a", "work done under org"], ageMs: 10 * 60_000 });
    const mine = addSession(w, "me", ID1, { prompts: ["a"], ageMs: 60_000 });
    const status = JSON.parse(run(w, ["status", "--json"]).stdout) as { sessions: Array<{ newest: string; diverged: boolean }> };
    assert.deepEqual(status.sessions.map((x) => [x.newest, x.diverged]), [["org", false]]);
    const r = run(w, ["carry", "me"]);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /nothing to copy/);
    assert.match(readFileSync(mine, "utf8"), /work done under org/);
  });

  test("an explicit id picks that session", () => {
    const w = world();
    addSession(w, "me", ID1, { title: "older", ageMs: 30 * 60_000 });
    addSession(w, "me", ID2, { title: "newer" });
    const r = run(w, ["carry", "org", ID1]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /older/);
    assert.match(r.stdout, /1 prompt · /);
    assert.match(r.stdout, /0 subagent files, 0 checkpoints/);
    assert.deepEqual(launches(w)[0]?.args, ["--resume", ID1]);
  });

  test("passes arguments after -- to claude", () => {
    const w = world();
    addSession(w, "me", ID1);
    const r = run(w, ["carry", "org", "-y", "--", "--model", "opus"]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(launches(w)[0]?.args, ["--resume", ID1, "--model", "opus"]);
  });

  test("forwards claude's exit code and death by signal", () => {
    const w = world();
    addSession(w, "me", ID1);
    assert.equal(run(w, ["carry", "org"], { env: { FAKE_CLAUDE_EXIT: "7" } }).code, 7);
    assert.equal(run(w, ["carry", "me"], { env: { FAKE_CLAUDE_SIGNAL: "SIGTERM" } }).code, 143);
  });

  test("finds sessions when the folder is reached through a symlink", () => {
    const w = world();
    addSession(w, "me", ID1);
    const link = join(w.home, "link-to-proj");
    symlinkSync(w.cwd, link);
    const r = run(w, ["carry", "org"], { cwd: link });
    assert.equal(r.code, 0, r.stderr);
  });

  test("handles folder names Claude Code shortens past 200 characters", () => {
    const w = world();
    const deep = join(w.home, "x".repeat(120), "y".repeat(120));
    mkdirSync(deep, { recursive: true });
    const folder = `${encode(deep).slice(0, 200)}-1a2b3c`;
    addSession(w, "me", ID1, { cwd: deep, folder });
    const r = run(w, ["carry", "org"], { cwd: deep });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(existsSync(join(w.home, ".claude-org", "projects", folder, `${ID1}.jsonl`)));
  });
});

describe("carry asks before risky carries", () => {
  test("no id and the newest session is over 2 hours old: refuses without -y", () => {
    const w = world();
    addSession(w, "me", ID1, { ageMs: 3 * HOUR });
    const r = run(w, ["carry", "org"]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /last active 3 h ago/);
    assert.match(r.stderr, /needs a yes/);
    assert.deepEqual(launches(w), []);
    assert.ok(!existsSync(join(w.home, ".claude-org", "projects")));
    assert.equal(run(w, ["carry", "org", "-y"]).code, 0);
  });

  test("an explicit id under a day old needs no yes; over a day old does", () => {
    const w = world();
    addSession(w, "me", ID1, { ageMs: 3 * HOUR });
    addSession(w, "me", ID2, { ageMs: 4 * 24 * HOUR });
    assert.equal(run(w, ["carry", "org", ID1]).code, 0);
    const old = run(w, ["carry", "org", ID2]);
    assert.equal(old.code, 1);
    assert.match(old.stdout, /4 days ago/);
  });

  test("a temporary folder or home folder needs a yes", () => {
    const w = world();
    addSession(w, "me", ID1, { cwd: w.home });
    const r = run(w, ["carry", "org"], { cwd: w.home });
    assert.equal(r.code, 1);
    assert.match(r.stdout, /home folder/);
    const tmp = mkdtempSync(join(realpathSync(tmpdir()), "roamr-cwd-"));
    addSession(w, "me", ID2, { cwd: tmp });
    const t = run(w, ["carry", "org"], { cwd: tmp });
    rmSync(tmp, { recursive: true });
    assert.equal(t.code, 1);
    assert.match(t.stdout, /temporary folder/);
  });

  test("a Team plan needs a yes", () => {
    const w = makeWorld();
    addProfile(w, "me");
    addProfile(w, "work", { email: "a@corp.example", subscriptionType: "team" });
    writeList(w, ["me", "work"]);
    addSession(w, "me", ID1);
    const r = run(w, ["carry", "work"]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /Team plan/);
  });
});

describe("carry refuses", () => {
  test("while the session runs in any opted-in profile, target included", () => {
    const w = world();
    addSession(w, "me", ID1);
    const { pid, procStart } = startSleeper();
    writeFileSync(join(w.home, ".claude-org", "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: ID1, procStart }));
    const r = run(w, ["carry", "org", "-y"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /still running in profile 'org' \(pid \d+\)/);
    assert.deepEqual(launches(w), []);
  });

  test("a live pid with a start time roamr cannot read counts as running", () => {
    const w = world();
    addSession(w, "me", ID1);
    const { pid } = startSleeper();
    writeFileSync(join(w.home, ".claude", "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: ID1, procStart: new Date().toISOString() }));
    const r = run(w, ["carry", "org", "-y"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /still running in profile 'me'/);
  });

  test("a pid owned by another user counts as running", () => {
    const w = world();
    addSession(w, "me", ID1);
    writeFileSync(join(w.home, ".claude", "sessions", "1.json"), JSON.stringify({ pid: 1, sessionId: ID1 }));
    const r = run(w, ["carry", "org", "-y"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /still running .*pid 1\)/);
  });

  test("a dead pid or a reused pid does not count as running", () => {
    const w = world();
    addSession(w, "me", ID1);
    mkdirSync(join(w.home, ".claude", "jobs"), { recursive: true });
    writeFileSync(join(w.home, ".claude", "jobs", "pins.json"), "{}");
    const { pid } = startSleeper();
    writeFileSync(join(w.home, ".claude", "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: ID1, procStart: "Mon Jan  1 00:00:00 2001" }));
    writeFileSync(join(w.home, ".claude", "sessions", "4000000.json"), JSON.stringify({ pid: 4000000, sessionId: ID1, procStart: "x" }));
    assert.equal(run(w, ["carry", "org"]).code, 0);
  });

  test("while a background job holds the session", () => {
    const w = world();
    addSession(w, "me", ID1);
    mkdirSync(join(w.home, ".claude", "jobs", "abc"), { recursive: true });
    writeFileSync(join(w.home, ".claude", "jobs", "pins.json"), "{}");
    writeFileSync(join(w.home, ".claude", "jobs", "abc", "state.json"), JSON.stringify({ sessionId: ID1, state: "blocked" }));
    const r = run(w, ["carry", "org"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /background job abc, state 'blocked'/);
  });

  for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_PROJECT_DIR_NAME"]) {
    test(`when ${name} is exported`, () => {
      const w = world();
      addSession(w, "me", ID1);
      const r = run(w, ["carry", "org"], { env: { [name]: "" } });
      assert.equal(r.code, 1);
      assert.match(r.stderr, new RegExp(name));
    });
  }

  test("inside Claude Code", () => {
    const w = world();
    addSession(w, "me", ID1);
    const r = run(w, ["carry", "org"], { env: { CLAUDECODE: "1" } });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /your own terminal/);
  });

  for (const args of [["--resume"], ["-r", ID1], [`-r${ID2}`], ["-r=x"], ["--resume=x"], ["-c"], ["--continue"], ["--session-id", ID1], ["--fork-session"], ["--from-pr", "7"], ["--teleport"], ["--teleport=abc"], ["-pc"]]) {
    test(`passing ${args.join(" ")} through to claude`, () => {
      const w = world();
      addSession(w, "me", ID1);
      const r = run(w, ["carry", "org", "--", ...args]);
      assert.equal(r.code, 2);
      assert.match(r.stderr, /roamr picks the session itself/);
    });
  }

  test("malformed, reserved, unlisted and excluded profile names", () => {
    const w = world();
    addProfile(w, "ada", { email: "x@corp.example", subscriptionType: "enterprise" });
    writeList(w, ["me", "org", "!ada"]);
    addSession(w, "me", ID1);
    assert.equal(run(w, ["carry", "../x"]).code, 2);
    assert.match(run(w, ["carry", "undo-me!"]).stderr, /letters, digits/);
    assert.match(run(w, ["carry", "ada"]).stderr, /you excluded it/);
    assert.match(run(w, ["carry", "zed"]).stderr, /not in your list/);
    assert.match(run(w, ["carry", "org", "not-an-id"]).stderr, /not a session id/);
    assert.equal(run(w, ["carry", "org", "--bogus"]).code, 2);
  });

  test("when both copies have turns the other lacks, until --from picks one", () => {
    const w = world();
    addSession(w, "me", ID1, { prompts: ["a", "from me"], ageMs: 60_000 });
    const theirs = addSession(w, "org", ID1, { prompts: ["a", "from org", "more from org"], ageMs: 5 * 60_000 });
    const status = JSON.parse(run(w, ["status", "--json"]).stdout) as { sessions: Array<{ diverged: boolean }> };
    assert.equal(status.sessions[0]?.diverged, true);
    const r = run(w, ["carry", "org"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /have diverged/);
    assert.match(r.stderr, /me: 2 turns the other copies lack/);
    assert.match(r.stderr, /org: 4 turns the other copies lack/);
    assert.deepEqual(launches(w), []);
    const before = readFileSync(theirs, "utf8");
    const o = run(w, ["carry", "org", "--from", "me", "-y"]);
    assert.equal(o.code, 0, o.stderr);
    assert.match(readFileSync(theirs, "utf8"), /from me/);
    const backups = join(w.home, ".config", "roamr", "carries");
    const [dir] = readdirSync(backups);
    assert.equal(readFileSync(join(backups, dir as string, `${ID1}.jsonl`), "utf8"), before);
    assert.match(run(w, ["carry", "org", "--from", "nobody"]).stderr, /has no copy/);
  });

  test("a copy that gained only bookkeeping lines is backed up and replaced without asking", () => {
    const w = world();
    const bookkeeping = ['{"type":"cost-state","sessionId":"x"}', '{"type":"permission-mode","mode":"auto"}', '{"type":"custom-title","customTitle":"t"}'];
    const mine = addSession(w, "me", ID1, { prompts: ["a"], extra: bookkeeping, ageMs: 60_000 });
    addSession(w, "org", ID1, { prompts: ["a", "work under org"], ageMs: 10 * 60_000 });
    const before = readFileSync(mine, "utf8");
    const r = run(w, ["carry", "me"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /accounts\s+org \(Pro\) → me \(Max\)/);
    assert.match(r.stdout, /only bookkeeping lines and no turns/);
    assert.match(readFileSync(mine, "utf8"), /work under org/);
    const backups = join(w.home, ".config", "roamr", "carries");
    const [dir] = readdirSync(backups);
    assert.equal(readFileSync(join(backups, dir as string, `${ID1}.jsonl`), "utf8"), before);
  });

  test("--from replaces and backs up conflicting checkpoints", () => {
    const w = world();
    addSession(w, "me", ID1, { prompts: ["a", "from me"], ageMs: 60_000 });
    addSession(w, "org", ID1, { prompts: ["a", "from org"], ageMs: 5 * 60_000 });
    for (const [profile, dir] of [["me", ".claude"], ["org", ".claude-org"]] as const) {
      mkdirSync(join(w.home, dir, "file-history", ID1), { recursive: true });
      writeFileSync(join(w.home, dir, "file-history", ID1, "abc@v2"), `checkpoint written by ${profile}\n`);
    }
    assert.equal(run(w, ["carry", "org", "--from", "me", "-y"]).code, 0);
    assert.equal(readFileSync(join(w.home, ".claude-org", "file-history", ID1, "abc@v2"), "utf8"), "checkpoint written by me\n");
    const backups = join(w.home, ".config", "roamr", "carries");
    const [dir] = readdirSync(backups);
    assert.equal(readFileSync(join(backups, dir as string, "file-history", ID1, "abc@v2"), "utf8"), "checkpoint written by org\n");
  });

  test("a temp file left by an interrupted copy does not break the next carry", () => {
    const w = world();
    addSession(w, "me", ID1);
    const destDir = join(w.home, ".claude-org", "projects", encode(w.cwd));
    mkdirSync(destDir, { recursive: true });
    writeFileSync(join(destDir, `.${ID1}.roamr-tmp`), '{"type":"us');
    assert.equal(run(w, ["carry", "org"]).code, 0);
    assert.deepEqual(readdirSync(destDir), [`${ID1}.jsonl`]);
    assert.equal(run(w, ["status"]).code, 0);
  });

  test("when the transcript ends mid-line", () => {
    const w = world();
    const file = addSession(w, "me", ID1);
    appendFileSync(file, '{"type":"user"');
    const r = run(w, ["carry", "org"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /ends mid-line/);
  });

  test("when the target is signed out or would not use its claude.ai login", () => {
    const w = makeWorld();
    addProfile(w, "me");
    addProfile(w, "out", null);
    addProfile(w, "key", { authMethod: "api_key", subscriptionType: "max" });
    writeList(w, ["me", "out", "key"]);
    addSession(w, "me", ID1);
    assert.match(run(w, ["carry", "out"]).stderr, /not signed in/);
    assert.match(run(w, ["carry", "key"]).stderr, /authenticate with 'api_key'/);
    assert.deepEqual(launches(w), []);
  });

  test("with no session for this folder, or before setup", () => {
    const w = world();
    assert.match(run(w, ["carry", "org"]).stderr, /no session for/);
    const fresh = makeWorld();
    addProfile(fresh, "me");
    assert.match(run(fresh, ["me"]).stderr, /not set up yet/);
  });
});

test("transcript fixture is valid JSON lines", () => {
  for (const l of transcript(ID1, "/x", { title: "t" }).trim().split("\n")) JSON.parse(l);
});
