import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, rmSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "node:test";
import { findOnPath, nativeCommand } from "../src/claude.js";
import { onboard, type OnboardingOptions } from "../src/commands/onboard.js";
import { runDoctor } from "../src/commands/doctor.js";
import { assertSupportedPlatform, RoamrError, type Ctx } from "../src/context.js";
import type { RuntimeAdapter } from "../src/onboard-types.js";
import type { Prompter } from "../src/prompt.js";
import { claudeCmdLauncher } from "../src/onboard-claude.js";
import { codexCmdLauncher } from "../src/onboard-codex.js";
import { cmdLauncher, cmdPath } from "../src/windows.js";
import { CLI, ROOT } from "./helpers.js";

const HOME = "C:\\Users\\Ada Lovelace";
const UNSUPPORTED = (command: string) => `roamr ${command} is not supported on Windows; on Windows roamr supports init <name>, list, undo and doctor`;

describe("Windows launchers (all platforms)", () => {
  test("the Claude launcher refuses credential and provider variables, sets the profile and hands over", () => {
    const text = claudeCmdLauncher(HOME, "work", `${HOME}\\.local\\bin\\claude.exe`);
    const guard = (v: string) => `if defined ${v} (echo Unset ${v} before starting claude-work. 1>&2& exit /b 1)`;
    assert.equal(text, [
      "@echo off",
      "setlocal",
      ...["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR",
        "ANTHROPIC_BASE_URL", "ANTHROPIC_PROFILE", "ANTHROPIC_FEDERATION_RULE_ID", "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "ANTHROPIC_CUSTOM_HEADERS"].map(guard),
      'set "CLAUDE_CONFIG_DIR=%USERPROFILE%\\.claude-work"',
      '"%USERPROFILE%\\.local\\bin\\claude.exe" %*',
      "",
    ].join("\r\n"));
  });

  test("the Codex launcher passes the file credential store as a TOML literal string", () => {
    const text = codexCmdLauncher(HOME, "work", "C:\\Program Files\\nodejs\\codex.cmd");
    const guard = (v: string) => `if defined ${v} (echo Unset ${v} to use this Codex profile. 1>&2& exit /b 1)`;
    assert.equal(text, [
      "@echo off",
      "setlocal",
      ...["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL", "CODEX_SQLITE_HOME"].map(guard),
      'set "CODEX_HOME=%USERPROFILE%\\.codex-work"',
      `"C:\\Program Files\\nodejs\\codex.cmd" -c cli_auth_credentials_store='file' %*`,
      "",
    ].join("\r\n"));
  });

  test("paths under home are written through %USERPROFILE%, whatever the user name's characters", () => {
    assert.equal(cmdPath({ home: "C:\\Users\\José" }, "C:\\Users\\José\\.claude-work"), "%USERPROFILE%\\.claude-work");
    assert.equal(cmdPath({ home: "C:\\Users\\Ada" }, "c:\\users\\ada\\.local\\bin\\claude.exe"), "%USERPROFILE%\\.local\\bin\\claude.exe");
    assert.equal(cmdPath({ home: "C:\\Users\\Ada" }, "D:\\Tools (x86)\\claude.exe"), "D:\\Tools (x86)\\claude.exe");
  });

  test("paths a .cmd file cannot hold are refused", () => {
    for (const path of ["D:\\100%\\claude.exe", "D:\\Café\\claude.exe", "C:\\Users\\Ada\\50%\\.claude-work"]) {
      assert.throws(() => cmdPath({ home: "C:\\Users\\Ada" }, path), (e: unknown) => e instanceof RoamrError && e.message.includes("cannot write"));
    }
    assert.throws(() => cmdLauncher([{ name: "X", message: "a (b)" }], "Y", "z", "w"), /cmd metacharacter/);
  });
});

describe("cmd shim arguments (all platforms)", () => {
  const env = { ComSpec: "C:\\Windows\\system32\\cmd.exe" };

  test("a .cmd shim runs through cmd.exe with its fixed arguments", () => {
    assert.deepEqual(nativeCommand("C:\\Users\\Ada Lovelace\\AppData\\Roaming\\npm\\codex.cmd", ["-c", "cli_auth_credentials_store='file'", "app-server", "--listen", "stdio://"], env, "win32"), {
      file: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/s", "/c", `""C:\\Users\\Ada Lovelace\\AppData\\Roaming\\npm\\codex.cmd" -c cli_auth_credentials_store='file' app-server --listen stdio://"`],
      windowsVerbatimArguments: true,
    });
  });

  test("an .exe and every non-Windows target start directly", () => {
    assert.deepEqual(nativeCommand("C:\\bin\\claude.exe", ["auth", "status", "--json"], env, "win32"), { file: "C:\\bin\\claude.exe", args: ["auth", "status", "--json"] });
    assert.deepEqual(nativeCommand("/usr/bin/claude.cmd", ["a b", "&"], env, "linux"), { file: "/usr/bin/claude.cmd", args: ["a b", "&"] });
  });

  test("arguments with a cmd metacharacter, empty arguments and unsafe shim paths are refused", () => {
    for (const arg of ["a&b", "a|b", "a<b", "a>b", "a^b", "a%b", "a!b", "a(b", "a)b", 'a"b', "a b", "a\tb", ""]) {
      assert.throws(() => nativeCommand("C:\\npm\\claude.cmd", ["auth", arg], env, "win32"), (e: unknown) => e instanceof RoamrError && e.message.includes("cmd metacharacter"), JSON.stringify(arg));
    }
    assert.throws(() => nativeCommand("C:\\npm\\CLAUDE.BAT", ["a&b"], env, "win32"), /cmd metacharacter/);
    assert.throws(() => nativeCommand("C:\\100%\\claude.cmd", ["--version"], env, "win32"), /'%'/);
  });

  test("PATH lookup on Windows tries PATHEXT in order and reads the Path key", () => {
    const root = mkdtempSync(join(ROOT, "build-test", "pathext-"));
    const [a, b] = [join(root, "a"), join(root, "b")];
    mkdirSync(a);
    mkdirSync(b);
    for (const file of [join(a, "claude.cmd"), join(b, "claude.exe"), join(a, "claude")]) {
      writeFileSync(file, "");
      chmodSync(file, 0o755);
    }
    assert.equal(findOnPath({ Path: `${a};${b}`, PATHEXT: ".EXE;.CMD" }, "claude", "win32"), join(a, "claude.cmd"));
    assert.equal(findOnPath({ Path: `"${b}";${a}`, PATHEXT: ".EXE;.CMD" }, "claude", "win32"), join(b, "claude.exe"));
    assert.equal(findOnPath({ PATH: a }, "claude", "win32"), join(a, "claude.cmd"));
    assert.equal(findOnPath({ Path: a }, "claude", "linux"), null);
  });

  test("refusals name what Windows supports", () => {
    assert.throws(() => assertSupportedPlatform({ platform: "win32" }, "carry"), (e: unknown) => e instanceof RoamrError && e.message === UNSUPPORTED("carry"));
    assert.doesNotThrow(() => assertSupportedPlatform({ platform: "darwin" }, "carry"));
  });
});

const tempHomes: string[] = [];

function winCtx(env: NodeJS.ProcessEnv = {}, prompt: Prompter | null = null): Ctx {
  const home = mkdtempSync(join(tmpdir(), "roamr-win-"));
  tempHomes.push(home);
  return { env: { PATH: "", ...env }, home, cwd: home, mode: "plain", color: false, prompt, stdout: new PassThrough(), stderr: new PassThrough(), now: Date.now, platform: "win32" };
}

describe("Windows messages (all platforms)", () => {
  afterEach(() => {
    for (const home of tempHomes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  const claude = { id: "claude", label: "Claude Code", detect: async () => "2.1.0" } as unknown as RuntimeAdapter;
  const opts: OnboardingOptions = { yes: true, dryRun: false, profiles: null, newProfile: null, share: null, aliases: true, completions: true, shortAlias: null };

  test("roamr init with no name refuses next to an existing ~\\.claude, without a prompt", async () => {
    const ctx = winCtx();
    mkdirSync(join(ctx.home, ".claude"));
    await assert.rejects(onboard(ctx, opts, [claude]), (e: unknown) =>
      e instanceof RoamrError && e.message === UNSUPPORTED("init with --profiles, --share, --no-aliases, --no-completions or --short-alias"));
    assert.deepEqual(readdirSync(ctx.home), [".claude"]);
  });

  test("init does not show the enrollment menu", async () => {
    const offered: string[] = [];
    const stop = new Error("stop after the menu");
    const prompt = {
      select: async (_message: string, choices: Array<{ value: string | null }>) => {
        offered.push(...choices.map(c => String(c.value)));
        return ":new";
      },
      text: async () => { throw stop; },
    } as unknown as Prompter;
    const ctx = winCtx({}, prompt);
    mkdirSync(join(ctx.home, ".claude"));
    await assert.rejects(onboard(ctx, opts, [claude]), stop);
    assert.deepEqual(offered, []);
  });

  test("doctor gives PowerShell fixes and no carry warning", async () => {
    const bin = join(ROOT, "test", "fixtures", process.platform === "win32" ? "bin-windows" : "bin");
    const client = process.platform === "win32" ? { PATH: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD", SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : { PATH: bin };
    const ctx = winCtx({ ...client, ANTHROPIC_API_KEY: "x", CLAUDE_CODE_PROJECT_DIR_NAME: "x", CLAUDE_CONFIG_DIR: "C:\\x" });
    mkdirSync(join(ctx.home, ".config", "roamr"), { recursive: true });
    writeFileSync(join(ctx.home, ".config", "roamr", "profiles"), "work\n");
    const checks = await runDoctor(ctx);
    const fixes = checks.filter(c => c.area === "env").map(c => c.fix);
    assert.deepEqual(fixes, ["Remove-Item Env:ANTHROPIC_API_KEY", "Remove-Item Env:CLAUDE_CODE_PROJECT_DIR_NAME", "Remove-Item Env:CLAUDE_CONFIG_DIR and use the claude-<name> launchers"]);
    assert.ok(!checks.some(c => c.message.includes("nothing to carry between")), JSON.stringify(checks));
  });
});

const FIXTURES = join(ROOT, "test", "fixtures");
const WIN = process.platform === "win32";

interface WinWorld {
  home: string;
  cwd: string;
  calls: string;
  launches: string;
  codexCalls: string;
  env: NodeJS.ProcessEnv;
}

/** A temporary USERPROFILE under build-test\worlds with fake .cmd clients first on PATH. */
function winWorld(prefix = "home-"): WinWorld {
  const worlds = join(ROOT, "build-test", "worlds");
  mkdirSync(worlds, { recursive: true });
  const home = mkdtempSync(join(realpathSync.native(worlds), prefix));
  const cwd = join(home, "work", "proj");
  mkdirSync(cwd, { recursive: true });
  const system = process.env.SystemRoot ?? "C:\\Windows";
  // Client logs live beside the home folder so "nothing written" checks can compare the whole home.
  const logs = `${home}.logs`;
  mkdirSync(logs);
  const w = { home, cwd, calls: join(logs, "calls.jsonl"), launches: join(logs, "launches.jsonl"), codexCalls: join(logs, "codex-calls.jsonl") };
  return {
    ...w,
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: [join(FIXTURES, "bin-windows"), dirname(process.execPath), join(system, "System32")].join(";"),
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      SystemRoot: system,
      ComSpec: process.env.ComSpec ?? join(system, "System32", "cmd.exe"),
      TEMP: logs,
      TMP: logs,
      FAKE_CLAUDE_CALLS: w.calls,
      FAKE_CLAUDE_LOG: w.launches,
      FAKE_CODEX_CALLS: w.codexCalls,
      NODE_OPTIONS: `--import=${pathToFileURL(join(FIXTURES, "no-network.mjs")).href}`,
    },
  };
}

function roamr(w: WinWorld, args: string[], env: NodeJS.ProcessEnv = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: w.cwd, env: { ...w.env, ...env }, encoding: "utf8", timeout: 60_000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Runs a launcher through cmd.exe, as typing its name in cmd or PowerShell does. */
function launch(w: WinWorld, launcher: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const r = spawnSync(w.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `""${launcher}" ${args.join(" ")}"`], {
    cwd: w.cwd, env: { ...w.env, ...env }, encoding: "utf8", windowsVerbatimArguments: true, timeout: 60_000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function lines(path: string): Array<Record<string, unknown>> {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(l => JSON.parse(l) as Record<string, unknown>) : [];
}

function tree(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map(e => join(e.parentPath, e.name))
    .map(path => `${path}:${lstatSync(path).isDirectory() ? "" : lstatSync(path).size}`)
    .sort();
}

/** Every PATH-like key removed, so a child sees exactly one PATH. */
function withoutPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !["PATH", "HOME", "USERPROFILE"].includes(key.toUpperCase())));
}

const needsWindows = WIN ? false : "needs Windows cmd.exe and PowerShell";

describe("Windows end to end", { skip: needsWindows }, () => {
  for (const prefix of ["home-", "home with space-"]) {
    test(`Claude: init, sign-in, launcher, list, doctor and undo (${prefix.trim()})`, () => {
      const w = winWorld(prefix);
      const launcher = join(w.home, ".local", "bin", "claude-work.cmd");
      const profile = join(w.home, ".claude-work");

      const dry = roamr(w, ["init", "work", "--dry-run"]);
      assert.equal(dry.code, 0, dry.stderr);
      assert.match(dry.stdout, /claude-work\.cmd/);
      assert.match(dry.stdout, /Dry run: nothing written\./);
      assert.equal(existsSync(launcher), false);
      assert.equal(existsSync(profile), false);

      const json = JSON.parse(roamr(w, ["init", "work", "--dry-run", "--json"]).stdout) as { changes: Array<{ path: string }> };
      assert.ok(json.changes.some(c => c.path === launcher), JSON.stringify(json.changes));

      const pending = roamr(w, ["init", "work", "--yes"]);
      assert.equal(pending.code, 1, pending.stdout + pending.stderr);
      assert.match(pending.stdout + pending.stderr, /sign-in or identity verification is pending/);
      assert.equal(readFileSync(launcher, "utf8"), claudeCmdLauncher(w.home, "work", join(FIXTURES, "bin-windows", "claude.cmd")));
      assert.match(readFileSync(join(w.home, ".config", "roamr", "profiles"), "utf8"), /^work$/m);

      writeFileSync(join(profile, "fake-auth.json"), JSON.stringify({ email: "work@example.com", subscriptionType: "max" }));
      const ready = roamr(w, ["init", "work", "--yes"]);
      assert.equal(ready.code, 0, ready.stdout + ready.stderr);
      assert.match(ready.stdout, /Claude account for work: work@example\.com/);
      assert.match(ready.stdout, /Claude Code profile work is ready\./);
      assert.match(ready.stdout, /SetEnvironmentVariable\("Path"/);
      assert.ok(ready.stdout.includes(`Add ${join(w.home, ".local", "bin")} to your user PATH, then open a new terminal, or run ${launcher}.`), ready.stdout);

      const run = launch(w, launcher, ["--model", "opus"], { FAKE_CLAUDE_EXIT: "7" });
      assert.equal(run.code, 7, run.stderr);
      assert.deepEqual(lines(w.launches).at(-1), { args: ["--model", "opus"], configDir: profile });

      const blocked = launch(w, launcher, ["x"], { ANTHROPIC_API_KEY: "sk-test" });
      assert.equal(blocked.code, 1);
      assert.match(blocked.stderr, /Unset ANTHROPIC_API_KEY before starting claude-work\./);
      assert.equal(lines(w.launches).length, 1);

      const list = JSON.parse(roamr(w, ["list", "--json"]).stdout) as { accounts: Array<{ agent: string; name: string; command: string }> };
      assert.deepEqual(list.accounts.map(a => [a.agent, a.name, a.command]), [["claude", "work", "claude-work"]]);

      const doctor = JSON.parse(roamr(w, ["doctor", "--json"]).stdout) as { checks: Array<{ level: string; area: string; message: string }> };
      assert.ok(!doctor.checks.some(c => c.area === "platform" && c.level === "fail"), JSON.stringify(doctor.checks));
      assert.ok(doctor.checks.some(c => c.area === "platform" && c.level === "info" && c.message.includes("init <name>, list, undo and doctor")));
      assert.ok(doctor.checks.some(c => c.area === "path" && c.level === "warn" && c.message.includes(".local\\bin")));

      const undone = roamr(w, ["undo", "--yes"]);
      assert.equal(undone.code, 0, undone.stdout + undone.stderr);
      assert.equal(existsSync(launcher), false);
      assert.equal(existsSync(join(w.home, ".config", "roamr", "profiles")), false);
      assert.equal(existsSync(join(profile, "fake-auth.json")), true);
    });
  }

  test("PowerShell finds the launcher on PATH and gets its exit code", () => {
    const w = winWorld();
    assert.equal(roamr(w, ["init", "work", "--yes"]).code, 1);
    const bin = join(w.home, ".local", "bin");
    const pwsh = findOnPath(process.env, "pwsh") ?? findOnPath(process.env, "powershell");
    assert.ok(pwsh, "PowerShell is not on PATH");
    const r = spawnSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", "claude-work hello; exit $LASTEXITCODE"], {
      cwd: w.cwd, encoding: "utf8", timeout: 60_000,
      env: { ...withoutPath(process.env), ...w.env, PATH: `${bin};${w.env.PATH}`, FAKE_CLAUDE_EXIT: "5" },
    });
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.deepEqual(lines(w.launches).at(-1), { args: ["hello"], configDir: join(w.home, ".claude-work") });
  });

  test("Codex: the launcher sets CODEX_HOME and keeps the file store argument intact", () => {
    const w = winWorld();
    const launcher = join(w.home, ".local", "bin", "codex-work.cmd");
    const pending = roamr(w, ["init", "work", "--codex", "--yes"]);
    assert.equal(pending.code, 1, pending.stdout + pending.stderr);
    const store = ["-c", "cli_auth_credentials_store='file'"];
    assert.ok(lines(w.codexCalls).some(c => JSON.stringify(c.args) === JSON.stringify([...store, "app-server", "--listen", "stdio://"])), JSON.stringify(lines(w.codexCalls)));
    assert.equal(readFileSync(launcher, "utf8"), codexCmdLauncher(w.home, "work", join(FIXTURES, "bin-windows", "codex.cmd")));
    const run = launch(w, launcher, ["exec", "--json"]);
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(lines(w.codexCalls).at(-1)?.args, [...store, "exec", "--json"]);
    assert.equal(lines(w.codexCalls).at(-1)?.home, join(w.home, ".codex-work"));
    const blocked = launch(w, launcher, ["exec"], { OPENAI_API_KEY: "sk-test" });
    assert.equal(blocked.code, 1);
    assert.match(blocked.stderr, /Unset OPENAI_API_KEY to use this Codex profile\./);
  });

  const refused: Array<[string[], string]> = [
    [["carry", "work"], "carry"],
    [["switch"], "switch"],
    [["status"], "status"],
    [[], "without a command"],
    [["init", "--profiles", "me,work"], "init with --profiles, --share, --no-aliases, --no-completions or --short-alias"],
    [["init", "work", "--session", "11111111-1111-4111-8111-111111111111"], "init --session"],
    [["init", "work", "--from", "me"], "init --from with Claude Code"],
  ];
  for (const [args, command] of refused) {
    test(`roamr ${args.join(" ") || "(no command)"} is refused and writes nothing`, () => {
      const w = winWorld();
      const before = tree(w.home);
      const r = roamr(w, args);
      assert.equal(r.code, 1, r.stdout + r.stderr);
      assert.equal(r.stderr, `roamr: ${UNSUPPORTED(command)}\n`);
      assert.deepEqual(tree(w.home), before);
    });
  }
});
