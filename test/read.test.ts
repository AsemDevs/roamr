import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { describe, test } from "node:test";
import { findAllOnPath } from "../src/claude.js";
import { ID1, ID2, ROOT, addProfile, addSession, calls, makeWorld, run, writeList } from "./helpers.js";

function world() {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "org", { email: "org@example.com", subscriptionType: "pro" });
  writeList(w, ["me", "org", "!ada"]);
  return w;
}

describe("status", () => {
  test("lists accounts and this folder's sessions with the newest copy marked", () => {
    const w = world();
    addSession(w, "me", ID1, { title: "Login fix", ageMs: 10 * 60_000 });
    addSession(w, "org", ID1, { title: "Login fix", ageMs: 60_000 });
    addSession(w, "me", ID2, { prompts: ["Write the README"], ageMs: 3600_000 });
    const r = run(w, ["status"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /OK\s+me\s+me@example\.com\s+Max/);
    assert.match(r.stdout, /excluded, never checked: ada/);
    assert.match(r.stdout, /11111111\s+Login fix .* org\*, me$/m);
    assert.match(r.stdout, /22222222\s+Write the README .* me\*$/m);
    const data = JSON.parse(run(w, ["status", "--json"]).stdout) as { sessions: Array<{ id: string; newest: string }> };
    assert.deepEqual(
      data.sessions.map((s) => [s.id, s.newest]),
      [
        [ID1, "org"],
        [ID2, "me"],
      ],
    );
  });

  test("exits 1 when a profile is signed out", () => {
    const w = makeWorld();
    addProfile(w, "me");
    addProfile(w, "out", null);
    writeList(w, ["me", "out"]);
    const r = run(w, ["status"]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /signed out/);
  });

  test("rich output respects NO_COLOR and plain output has no escape codes", () => {
    const w = world();
    addSession(w, "me", ID1);
    assert.ok(!run(w, ["status"], { env: { ROAMR_OUTPUT: "rich", NO_COLOR: "1" } }).stdout.includes("\x1b["));
    assert.ok(run(w, ["status"], { env: { ROAMR_OUTPUT: "rich" } }).stdout.includes("\x1b["));
    assert.ok(!run(w, ["status"]).stdout.includes("\x1b["));
    assert.equal(run(w, ["status"], { env: { ROAMR_OUTPUT: "loud" } }).code, 2);
  });
});

describe("doctor", () => {
  test("passes on a good setup", () => {
    const w = world();
    const r = run(w, ["doctor"]);
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /OK\s+claude .*Claude Code 2\.1\.314/);
    assert.match(r.stdout, /profile org .*org@example\.com · Pro/);
  });

  test("tells a user whose roamr is off PATH how to install it", () => {
    const w = world();
    const r = run(w, ["doctor"]);
    assert.match(r.stdout, /roamr is not on PATH/);
    assert.match(r.stdout, /npm install -g roamr/);
  });

  test("fails on shared projects, broken links, exported credentials and signed-out profiles", () => {
    const w = world();
    const org = join(w.home, ".claude-org");
    symlinkSync(join(w.home, ".claude", "projects"), join(org, "projects"));
    symlinkSync(join(w.home, "nowhere"), join(org, "skills"));
    const r = run(w, ["doctor", "--json"], { env: { ANTHROPIC_API_KEY: "x", CLAUDE_CONFIG_DIR: org } });
    assert.equal(r.code, 1);
    const report = JSON.parse(r.stdout) as { ok: boolean; checks: Array<{ level: string; message: string }> };
    const failures = report.checks.filter((c) => c.level === "fail").map((c) => c.message);
    assert.ok(failures.some((m) => /projects is a symlink/.test(m)));
    assert.ok(failures.some((m) => /broken link .*skills/.test(m)));
    assert.ok(failures.some((m) => /ANTHROPIC_API_KEY/.test(m)));
    assert.ok(report.checks.some((c) => c.level === "warn" && /CLAUDE_CONFIG_DIR is exported/.test(c.message)));
  });

  test("warns when roamr is installed for one Node version only", () => {
    const w = world();
    const bin = join(w.home, ".local", "state", "fnm_multishells", "123_456", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "roamr"), "#!/bin/sh\n", { mode: 0o755 });
    const r = run(w, ["doctor"], { env: { PATH: `${bin}:${w.env.PATH}` } });
    assert.match(r.stdout, /WARN\s+path .*installed for one Node version/);
    assert.match(r.stdout, /fix: ln -s .*~\/\.local\/bin\/roamr \(helps shells where this Node version is not active/);
  });

  test("a test PATH exposes node without the rest of the Node bin folder", () => {
    const w = world();
    const dirs = w.env.PATH?.split(delimiter) ?? [];
    assert.ok(!dirs.includes(dirname(process.execPath)), w.env.PATH);
    assert.equal(findAllOnPath(w.env, "node").length, 1);
    assert.equal(findAllOnPath({ PATH: dirs.filter((d) => d.endsWith("node-bin")).join(delimiter) }, "roamr").length, 0);
  });

  test("is ok when a lasting roamr follows the per-version one", () => {
    const w = world();
    const perVersion = join(w.home, ".nvm", "versions", "node", "v26.14.0", "bin");
    const local = join(w.home, ".local", "bin");
    mkdirSync(perVersion, { recursive: true });
    mkdirSync(local, { recursive: true });
    writeFileSync(join(perVersion, "roamr"), "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync(join(perVersion, "roamr"), join(local, "roamr"));
    const r = run(w, ["doctor"], { env: { PATH: `${perVersion}:${local}:${w.env.PATH}` } });
    assert.match(r.stdout, new RegExp(`OK\\s+path\\s+roamr at ${local.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/roamr`));
    assert.doesNotMatch(r.stdout, /installed for one Node version/);
  });

  test("still warns when the extra roamr is a broken link", () => {
    const w = world();
    const perVersion = join(w.home, ".nvm", "versions", "node", "v26.14.0", "bin");
    const local = join(w.home, ".local", "bin");
    mkdirSync(perVersion, { recursive: true });
    mkdirSync(local, { recursive: true });
    writeFileSync(join(perVersion, "roamr"), "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync(join(w.home, "gone", "roamr"), join(local, "roamr"));
    const r = run(w, ["doctor"], { env: { PATH: `${perVersion}:${local}:${w.env.PATH}` } });
    assert.match(r.stdout, /WARN\s+path .*installed for one Node version/);
  });

  test("warns about a newer Claude Code version and odd project folders", () => {
    const w = world();
    mkdirSync(join(w.home, ".claude", "projects", "weird name"), { recursive: true });
    const r = run(w, ["doctor"], { env: { FAKE_CLAUDE_VERSION: "2.2.0" } });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /WARN\s+claude\s+Claude Code 2\.2\.0 at .* is newer than 2\.1\.x\. Setup works; switch and carry need 2\.1\.x/);
    assert.match(r.stdout, /naming may have changed\): weird name/);
  });
});

describe("roamr with no arguments", () => {
  test("starts onboarding before setup", () => {
    const w = makeWorld();
    addProfile(w, "me");
    const r = run(w, []);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /roamr init/);
  });

  test("piped, shows status and how to switch accounts", () => {
    const w = world();
    addSession(w, "me", ID1);
    const r = run(w, []);
    assert.match(r.stdout, /Switch accounts with: roamr <account>/);
  });
});

describe("cli", () => {
  test("every --help has examples", () => {
    const w = world();
    for (const args of [["--help"], ["init", "--help"], ["status", "--help"], ["doctor", "--help"], ["undo", "--help"], ["org", "--help"], ["carry", "--help"], ["switch", "--help"]]) {
      const r = run(w, args);
      assert.equal(r.code, 0, args.join(" "));
      assert.match(r.stdout, /Examples:/, args.join(" "));
    }
  });

  test("--version matches package.json", () => {
    const w = world();
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
    assert.equal(run(w, ["--version"]).stdout.trim(), pkg.version);
  });

  test("completion helper lists profiles and sessions", () => {
    const w = world();
    addSession(w, "me", ID1);
    assert.equal(run(w, ["__complete", "profiles"]).stdout, "me\norg\n");
    assert.equal(run(w, ["__complete", "sessions"]).stdout, `${ID1}\n`);
  });
});

describe("hard rules in the shipped code", () => {
  const dist = join(ROOT, "dist");
  const files = readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".js"))
    .map((e) => join(e.parentPath, e.name));

  test("never touches login files or the keychain", () => {
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const banned of [".credentials.json", "find-generic-password", "keychain", "Keychain"]) {
        assert.ok(!text.includes(banned), `${file} contains ${banned}`);
      }
      assert.ok(!/\bsecurity\b/.test(text), `${file} mentions the security tool`);
    }
  });

  test("makes no network requests", () => {
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const banned of ["node:http", "node:https", "node:http2", "node:net", "node:dns", "node:dgram", "node:tls", "fetch(", "WebSocket", "XMLHttpRequest"]) {
        assert.ok(!text.includes(banned), `${file} contains ${banned}`);
      }
    }
  });

  test("sessions/ is never copied: only the transcript, subagents and file-history move", () => {
    const w = world();
    addSession(w, "me", ID1);
    writeFileSync(join(w.home, ".claude", "sessions", "1.json"), JSON.stringify({ pid: 1, sessionId: "other" }));
    assert.equal(run(w, ["carry", "org"]).code, 0);
    assert.deepEqual(readdirSync(join(w.home, ".claude-org", "sessions")).sort(), [`99999.${"ab".repeat(8)}.key`]);
  });
});

describe("accounts list", () => {
  test("merges legacy and agent enrollment and marks excluded accounts without logging in", () => {
    const w = world();
    writeList(w, ["me", "org", "work", "!ada"]);
    writeFileSync(join(w.home, ".zshrc"), `alias claude-work='CLAUDE_CONFIG_DIR="$HOME/.claude-work" claude'\n`);
    for (const [runtime, profile, desktop] of [["claude", "org", true], ["claude", "ada", false], ["codex", "org", false]] as const) {
      const dir = join(w.home, ".config/roamr/onboarding", runtime);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, profile + ".json"), JSON.stringify({ desktop, reuse: null }));
    }
    const r = run(w, ["accounts", "list", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(run(w, ["list", "--json"]).stdout, r.stdout);
    assert.deepEqual(JSON.parse(r.stdout).accounts, [
      { agent: "claude", name: "ada", command: "claude-ada", desktop: null, excluded: true },
      { agent: "claude", name: "me", command: "claude", desktop: null, excluded: false },
      { agent: "claude", name: "org", command: "claude-org", desktop: "Claude Org.app", excluded: false },
      { agent: "claude", name: "work", command: "claude-work", desktop: null, excluded: false },
      { agent: "codex", name: "org", command: "codex-org", desktop: null, excluded: false },
    ]);
    assert.match(run(w, ["accounts", "list"]).stdout, /Agent\s+Profile\s+CLI\s+Desktop launcher\s+Note[\s\S]*ada\s+claude-ada\s+—\s+excluded/);
    assert.deepEqual(calls(w), []);
  });
  test("documents the read command, completes its verb and handles an empty installation", () => {
    const w = makeWorld();
    assert.deepEqual(JSON.parse(run(w, ["accounts", "list", "--json"]).stdout), { accounts: [], discovered: [], skipped: [] });
    assert.match(run(w, ["accounts", "list"]).stdout, /roamr init/);
    const help = run(w, ["--help"]).stdout;
    assert.match(help, /Everyday:[\s\S]*  list +Show configured profiles and launchers[\s\S]*Sessions:[\s\S]*Setup & state:[\s\S]*Examples:/);
    assert.equal(run(w, ["accounts", "list", "--help"]).stdout, run(w, ["help", "accounts", "list"]).stdout);
    assert.equal(run(w, ["list", "--help"]).stdout, run(w, ["accounts", "list", "--help"]).stdout);
    assert.match(run(w, ["__complete", "words"]).stdout, /^list$/m);
    assert.equal(run(w, ["__complete", "words", "accounts"]).stdout.trim(), "list");
    assert.equal(run(w, ["accounts", "list", "unexpected"]).code, 2);
  });
});

test("main help aligns each group independently and preserves the layout without color", () => {
  const w = makeWorld();
  const plain = run(w, ["--help"]).stdout;
  assert.match(plain, /^  init \[name\]  Create or update a profile$/m);
  assert.match(plain, /^  switch \[account\] \[session-id\]  Choose/m);
  assert.match(plain, /roamr work +Continue a default-profile conversation as work/);
  assert.match(plain, /claude-work +Open the isolated Claude profile named work/);
  const rich = run(w, ["--help"], { env: { ROAMR_OUTPUT: "rich" } }).stdout;
  assert.ok(rich.includes("\x1b[36minit \x1b[39m"));
  assert.ok(rich.includes("\x1b[2m[session-id]\x1b[22m"));
  assert.equal(rich.replace(/\x1b\[\d+m/g, ""), plain);
  assert.equal(run(w, ["--help"], { env: { ROAMR_OUTPUT: "rich", NO_COLOR: "1" } }).stdout, plain);
});
