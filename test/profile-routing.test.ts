import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { STORAGE_OVERRIDE } from "../src/claude.js";
import { claudeAdapter } from "../src/onboard-claude.js";
import { onboardingCommand, profileAlias } from "../src/shell.js";
import { ID1, ROOT, addExcludes, addProfile, calls, ctxFor, makeWorld, run, writeList } from "./helpers.js";

test("bare startup discovers Codex and lists enrolled commands without Claude", () => {
  const w = makeWorld();
  const bin = join(w.home, "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  symlinkSync(join(ROOT, "test/fixtures/fake-codex.cjs"), join(bin, "codex"));
  w.env.PATH = bin;
  const first = run(w, []);
  assert.equal(first.code, 2);
  assert.match(first.stderr, /roamr init work/);
  const setup = run(w, ["init", "--new", "work", "--yes"]);
  assert.equal(setup.code, 1);
  assert.match(setup.stdout, /identity verification is pending/);
  const next = run(w, []);
  assert.equal(next.code, 0, next.stderr);
  assert.match(next.stdout, /Configured profiles:\s+codex-work/);
  writeList(w, ["me", "old-account"]);
  const json = run(w, ["--json"]);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { profiles: [{ agent: "codex", name: "work", command: "codex-work" }] });
});

test("credential namespace overrides are refused before onboarding, switching or native launch", () => {
  const w = makeWorld();
  addProfile(w, "me");
  writeList(w, ["me"]);
  const launcher = join(w.home, "claude-work");
  writeFileSync(launcher, claudeAdapter.launcher(ctxFor(w, null), "work"), { mode: 0o700 });
  for (const value of ["", join(w.home, "another-store")]) {
    const env = { ...w.env, [STORAGE_OVERRIDE]: value };
    for (const args of [["init", "--new", "work", "--runtime", "claude", "--yes"], ["init", "--profiles", "me", "--yes"], ["switch", "me", ID1]]) {
      const r = run(w, args, { env });
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, /CLAUDE_SECURESTORAGE_CONFIG_DIR/);
    }
    assert.equal(spawnSync(launcher, [], { env }).status, 1);
    assert.equal(existsSync(join(w.home, ".claude-work")), false);
    for (const shell of ["bash", "zsh"] as const) {
      const activate = shell === "bash" ? "shopt -s expand_aliases\n" : "";
      const command = activate + profileAlias(shell, "work") + "\neval 'claude-work --version'";
      const result = spawnSync("/bin/" + shell, ["-c", command], { env, encoding: "utf8" });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Unset CLAUDE_SECURESTORAGE_CONFIG_DIR/);
    }
  }
  assert.ok(calls(w).every(call => call.args[0] === "--version"));
});

test("a prior enrolled Claude launcher upgrades without overwriting customized scripts", () => {
  const w = makeWorld();
  addProfile(w, "work");
  const args = ["init", "--new", "work", "--runtime", "claude", "--yes"];
  assert.equal(run(w, args).code, 0);
  const path = join(w.home, ".local/bin/claude-work");
  const current = readFileSync(path, "utf8");
  const legacyGuard = [
    'if printf "%s\\n" "${ANTHROPIC_CUSTOM_HEADERS-}" | /usr/bin/grep -Eiq "^(authorization|proxy-authorization|x-api-key)[[:space:]]*:"; then',
    "  echo 'Remove authentication headers from ANTHROPIC_CUSTOM_HEADERS before starting Claude.' >&2; exit 1",
    "fi",
  ];
  const old = current.split("\n").filter(line => !line.includes(STORAGE_OVERRIDE))
    .flatMap(line => line.includes("ANTHROPIC_CUSTOM_HEADERS") ? legacyGuard : [line]).join("\n");
  assert.notEqual(current, old);
  writeFileSync(path, old);
  assert.equal(run(w, args).code, 0);
  assert.equal(readFileSync(path, "utf8"), current);
  writeFileSync(path, old + "# custom\n");
  chmodSync(path, 0o700);
  const conflict = run(w, args);
  assert.match(conflict.stderr, /resolve the conflict/);
  assert.equal(readFileSync(path, "utf8"), old + "# custom\n");
});

test("an enrolled Claude alias is recognized without creating a launcher, journal or login", () => {
  const w = makeWorld();
  const profile = addProfile(w, "org");
  addExcludes(w, "org");
  writeList(w, ["me", "org"]);
  const rc = join(w.home, ".zshrc");
  const shortHome = { ...ctxFor(w, null), home: "/Users/example", env: { ...w.env, ZDOTDIR: w.home } };
  const exact = 'alias claude-org="CLAUDE_CONFIG_DIR=$HOME/.claude-org claude"\n';
  writeFileSync(rc, exact);
  assert.equal(onboardingCommand(shortHome, "claude", "org").alias, true);
  const alias = `alias claude-org='CLAUDE_CONFIG_DIR="$HOME/.claude-org" claude'\n`;
  writeFileSync(rc, alias);
  symlinkSync(join(w.home, "archived-settings"), join(profile, ".settings.json.before-update"));
  const args = ["init", "--new", "org", "--runtime", "claude"];
  for (const flags of [[], ["--yes"], ["--dry-run"]]) {
    const result = run(w, [...args, ...flags]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Use alias claude-org/);
    if (process.platform === "darwin" && existsSync("/Applications/Claude.app/Contents/MacOS/Claude")) {
      assert.match(result.stdout, /Desktop  not included/);
    } else assert.match(result.stdout, /Desktop  not available here/);
    if (!flags.includes("--dry-run")) assert.match(result.stdout, /already configured and signed in/);
  }
  assert.equal(readFileSync(join(w.home, ".zshrc"), "utf8"), alias);
  assert.ok(!existsSync(join(w.home, ".local/bin/claude-org")));
  assert.ok(!existsSync(join(w.home, ".config/roamr/runs")));
  assert.ok(!calls(w).some(c => c.args[1] === "login"));
  rmSync(join(profile, "settings.json"));
  symlinkSync(join(w.home, "active-settings"), join(profile, "settings.json"));
  assert.match(run(w, args).stderr, /shared link/);
});

test("mismatched, executable and shadowing alias definitions remain conflicts", () => {
  const w = makeWorld();
  addProfile(w, "org");
  writeList(w, ["org"]);
  const good = `alias claude-org='CLAUDE_CONFIG_DIR="$HOME/.claude-org" claude'`;
  const args = ["init", "--new", "org", "--runtime", "claude", "--yes"];
  for (const definition of [
    good.replace(".claude-org", ".claude-other"),
    good.replace(" claude'", " claude; echo after'"),
    good + '\nalias -- claude-org="claude"',
    good + '\nclaude-org() { claude; }',
  ]) {
    writeFileSync(join(w.home, ".zshrc"), definition);
    assert.match(run(w, args).stderr, /already exists/);
  }
  writeFileSync(join(w.home, ".zshrc"), good);
  const bin = join(w.home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude-org"), "fixture", { mode: 0o755 });
  assert.match(run(w, args).stderr, /already exists/);
  assert.equal(readFileSync(join(bin, "claude-org"), "utf8"), "fixture");
});
