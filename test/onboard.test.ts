import { desktopVerification, type DesktopInstallation } from "../src/desktop.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { onboard, type OnboardingOptions } from "../src/commands/onboard.js";
import { execFileSync } from "node:child_process";
import { createClaudeAdapter } from "../src/onboard-claude.js";
import { createCodexAdapter } from "../src/onboard-codex.js";
import { addProfile, addSession, calls, ctxFor, ID1, ROOT, makeWorld, run, scripted, writeList } from "./helpers.js";

const initial: OnboardingOptions = {
  yes: false, dryRun: false, profiles: null, newProfile: null, share: null,
  aliases: true, completions: true, shortAlias: null,
};

test("Claude picker and direct replay create the same setup and retain the last undo target on rerun", async () => {
  for (const reuse of [false, true]) {
    const results = [];
    for (const picker of [true, false]) {
      const w = makeWorld();
      addProfile(w, "me");
      writeList(w, ["me"]);
      addSession(w, "me", ID1);
      const prompt = picker
        ? scripted([["select", ":new"], ["text", "work"], ["multiselect", ["sync"]], ["select", reuse ? "reuse" : "fresh"],
          ...(reuse ? [["select", ID1] as ["select", string]] : []), ["confirm", true]])
        : scripted([["multiselect", ["sync"]], ["confirm", true]]);
      const opts = picker ? initial : { ...initial, newProfile: "work", runtime: "claude", ...(reuse && { source: "me", session: ID1 }) };
      const ctx = ctxFor(w, prompt);
      assert.equal(await onboard(ctx, opts, [createClaudeAdapter(() => null)]), 0, ctx.out());
      const replay = ctx.out().match(/Same setup later: (.+)/)?.[1];
      const expected = "roamr init work" + (reuse ? " --from me --session " + ID1 : "");
      assert.equal(replay, picker ? expected : undefined);
      const record = join(w.home, ".config/roamr/onboarding/claude/work.json");
      const script = join(w.home, ".local/bin/claude-work");
      const runs = join(w.home, ".config/roamr/runs");
      const journals = readdirSync(runs);
      assert.equal(journals.length, 1);
      const normalize = (s: string) => s.replaceAll(w.home, "~");
      const providerCalls = calls(w).filter(c => c.args[0] === "auth" || c.args[0] === "--resume");
      if (reuse) {
        // Carry checks the two native accounts concurrently just before resume.
        const checks = providerCalls.splice(-3, 2);
        assert.ok(checks.every(c => c.args.join(" ") === "auth status --json"));
        assert.deepEqual(checks.map(c => normalize(c.configDir)).sort(), ["~/.claude", "~/.claude-work"]);
        assert.deepEqual(providerCalls.at(-1)?.args, ["--resume", ID1]);
      }
      results.push([normalize(readFileSync(script, "utf8")), normalize(readFileSync(record, "utf8")),
        providerCalls.map(c => [c.args, normalize(c.configDir)])]);
      const rerun = run(w, [...expected.split(" ").slice(1), "--yes"]);
      assert.equal(rerun.code, 0, rerun.stderr);
      assert.deepEqual(readdirSync(runs), journals);
      unlinkSync(script);
      const repair = run(w, [...expected.split(" ").slice(1), "--yes"]);
      assert.equal(repair.code, 0, repair.stderr);
      assert.match(repair.stdout, /Repair/);
      assert.equal(readdirSync(runs).length, 2);
      const undo = run(w, ["undo", "--yes"]);
      assert.equal(undo.code, 0, undo.stderr);
      assert.ok(!existsSync(script) && existsSync(record));
    }
    assert.deepEqual(results[0], results[1]);
  }
});

test("discovery and direct setup fail before writing on missing decisions or unsupported surfaces", () => {
  const w = makeWorld();
  const bin = join(w.home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "other-agent"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.match(run(w, ["init"], { env: { PATH: bin } }).stderr, /Install Claude Code or Codex/);
  writeFileSync(join(bin, "codex"), "#!/bin/sh\necho codex-cli 0.162.2\n", { mode: 0o755 });
  const cli = (args: string[]) => run(w, ["init", ...args], { env: { PATH: bin + ":" + w.env.PATH } });
  assert.match(cli(["--yes"]).stderr, /Name a profile, e.g. roamr init work/);
  assert.match(cli(["--agent", "codex", "--yes"]).stderr, /roamr init work/);
  const probe = cli(["--new", "work", "--agent", "codex", "--dry-run", "--json"]);
  const desktop = cli(["--new", "work", "--runtime", "codex", "--with-desktop", "--dry-run"]);
  if (JSON.parse(probe.stdout).desktopAvailable) {
    assert.equal(desktop.code, 0, desktop.stderr);
    assert.match(desktop.stdout, /verify on this Mac/);
  } else assert.match(desktop.stderr, /Leave out --with-desktop/);
  assert.match(cli(["--new", "work", "--runtime", "codex", "--dry-run", "--yes"]).stdout, /Dry run: nothing written/);
  assert.match(cli(["--new", "work", "--runtime", "claude", "--yes", "--copy-setting", "model"]).stderr, /no eligible/);
  assert.ok(!existsSync(join(w.home, ".config/roamr")));
  assert.ok(!existsSync(join(w.home, ".codex-work")));
  const lone = run(w, ["init", "--new", "work", "--dry-run"], { env: { PATH: bin } });
  assert.equal(lone.code, 0, lone.stderr);
  assert.match(lone.stdout, /Agent    Codex/);
  assert.doesNotMatch(lone.stdout, /Same setup later|default;/);
});

test("cancelled preview creates no setup or credentials", async () => {
  const w = makeWorld();
  const ctx = ctxFor(w, scripted([["multiselect", ["sync"]], ["confirm", false]]));
  assert.equal(await onboard(ctx, { ...initial, newProfile: "work", runtime: "claude" }), 0);
  assert.ok(!existsSync(join(w.home, ".claude-work")));
  assert.ok(!existsSync(join(w.home, ".config/roamr")));
});

test("Codex picker and direct setup agree on CLI, model import and a qualified desktop", async () => {
  for (const variant of ["fresh", "copy", "desktop"]) {
    const results = [];
    for (const picker of [true, false]) {
      const w = makeWorld();
      const bin = join(w.home, "bin");
      mkdirSync(bin);
      symlinkSync(join(ROOT, "test/fixtures/fake-codex.cjs"), join(bin, "codex"));
      w.env.PATH = bin + ":" + w.env.PATH;
      const source = join(w.home, ".codex-personal");
      if (variant === "copy") {
        mkdirSync(source);
        writeFileSync(join(source, "config.toml"), 'model = "sample-model"\n');
      }
      const opened: string[] = [];
      const adapter = createCodexAdapter(
        () => variant === "desktop" ? { executable: "/fixture/ChatGPT", qualification: "fixture" } : null,
        async bundle => { opened.push(bundle); },
      );
      const prompts = picker ? scripted([...(variant === "copy" ? [["select", ":new"] as ["select", string]] : []), ["text", "work"],
        ...(variant === "desktop" ? [["select", "desktop"] as ["select", string]] : []),
        ...(variant === "copy" ? [["select", "reuse"], ["select", "model"]] as ["select", string][] : []),
        ["confirm", true], ["confirm", true]]) : scripted([["confirm", true], ["confirm", true]]);
      const ctx = ctxFor(w, prompts);
      const direct = { ...initial, newProfile: "work", runtime: "codex", desktop: variant === "desktop",
        ...(variant === "copy" && { source: "personal", setting: "model" }) };
      assert.equal(await onboard(ctx, picker ? initial : direct, [adapter]), 0, ctx.out());
      if (picker && variant === "copy") {
        assert.equal(prompts.questions.find(q => q.message === "How should work start?")?.initial, "fresh");
        assert.equal(prompts.questions.find(q => q.message === "Use the same default model as “personal” for “work”?")?.initial, "model");
      }
      const suffix = variant === "copy" ? " --from personal --copy-setting model" : variant === "desktop" ? " --with-desktop" : "";
      const replay = "roamr init work --codex" + suffix;
      assert.equal(ctx.out().includes("Same setup later: " + replay + "\n"), picker);
      const home = join(w.home, ".codex-work");
      assert.equal(readFileSync(join(home, "test-account"), "utf8"), "work@example.com");
      const normalize = (s: string) => s.replaceAll(w.home, "~");
      results.push([normalize(readFileSync(join(w.home, ".local/bin/codex-work"), "utf8")),
        normalize(readFileSync(join(w.home, ".config/roamr/onboarding/codex/work.json"), "utf8")), opened.map(normalize)]);
      if (variant === "copy") {
        writeFileSync(join(source, "config.toml"), 'model = "changed"\n');
        const rerun = ctxFor(w, scripted([["confirm", true]]));
        assert.equal(await onboard(rerun, { ...direct, yes: true }, [adapter]), 0);
        assert.equal(readFileSync(join(home, "config.toml"), "utf8"), 'model = "sample-model"\n');
      }
      assert.equal(readdirSync(join(w.home, ".config/roamr/runs")).length, 1);
      assert.equal(opened.length, variant === "desktop" ? 1 : 0);
    }
    assert.deepEqual(results[0], results[1]);
  }
});

test("desktop upgrade and latest undo retain the signed-in CLI profile and desktop conversations", async () => {
  const w = makeWorld();
  const bin = join(w.home, "bin");
  mkdirSync(bin);
  symlinkSync(join(ROOT, "test/fixtures/fake-codex.cjs"), join(bin, "codex"));
  w.env.PATH = bin + ":" + w.env.PATH;
  const adapter = createCodexAdapter(() => ({ executable: "/fixture/ChatGPT", qualification: "fixture" }), async () => {});
  const opts = { ...initial, newProfile: "work", runtime: "codex", yes: true };
  const enroll = (desktop: boolean) => onboard(ctxFor(w, scripted([["confirm", true]])), { ...opts, desktop }, [adapter]);
  assert.equal(await enroll(false), 0);
  const picker = ctxFor(w, scripted([["select", "work"], ["select", "desktop"], ["confirm", true], ["confirm", true]]));
  assert.equal(await onboard(picker, initial, [adapter]), 0, picker.out());
  assert.match(picker.out(), /roamr init work --codex --with-desktop/);
  const data = join(w.home, "Library/Application Support/ChatGPT-Work/conversation");
  writeFileSync(data, "a work conversation");
  const journals = join(w.home, ".config/roamr/runs");
  const runs = readdirSync(journals);
  assert.equal(runs.length, 2);
  assert.equal(await enroll(false), 0);
  assert.deepEqual(readdirSync(journals), runs);
  const undone = run(w, ["undo", "--yes"]);
  assert.equal(undone.code, 0, undone.stderr);
  assert.ok(!existsSync(join(w.home, "Applications/Codex Work.app")));
  assert.equal(readFileSync(data, "utf8"), "a work conversation");
  assert.ok(existsSync(join(w.home, ".local/bin/codex-work")));
  assert.ok(existsSync(join(w.home, ".codex-work/test-account")));
  const record = JSON.parse(readFileSync(join(w.home, ".config/roamr/onboarding/codex/work.json"), "utf8"));
  assert.equal(record.desktop, false);
});

test("Claude CLI and desktop setup preserves the alias and requires native workspace confirmation", async () => {
  for (const picker of [true, false]) {
    const w = makeWorld();
    const home = addProfile(w, "org");
    writeList(w, ["org"]);
    const rc = join(w.home, ".zshrc");
    const alias = `alias claude-org='CLAUDE_CONFIG_DIR="$HOME/.claude-org" claude'\n`;
    writeFileSync(rc, alias);
    const executable = join(w.home, "fake desktop");
    writeFileSync(executable, '#!/bin/sh\nprintf "%s\\n" "$CLAUDE_CONFIG_DIR" "$@"\n', { mode: 0o755 });
    const opened: string[] = [];
    const runtime = createClaudeAdapter(() => ({ executable, qualification: "fixture" }), async path => { opened.push(path); });
    const direct = { ...initial, runtime: "claude", newProfile: "org", desktop: true };
    const preview = ctxFor(w, null);
    assert.equal(await onboard(preview, { ...direct, dryRun: true }, [runtime]), 0);
    assert.deepEqual(opened, []);
    const bundle = join(w.home, "Applications/Claude Org.app");
    assert.ok(!existsSync(bundle));
    const prompt = picker ? scripted([["select", "org"], ["select", "desktop"], ["confirm", true], ["confirm", false]])
      : scripted([["confirm", true], ["confirm", false]]);
    const ctx = ctxFor(w, prompt);
    assert.equal(await onboard(ctx, picker ? initial : direct, [runtime]), 1);
    assert.match(ctx.out(), /Retry: roamr init org --with-desktop/);
    assert.match(ctx.out(), /CLI ready: claude-org/);
    assert.deepEqual(opened, [bundle]);
    const data = join(w.home, "Library/Application Support/Roamr-Claude-org");
    assert.equal(execFileSync(join(bundle, "Contents/MacOS/launch"), [], { env: w.env, encoding: "utf8" }), home + "\n--user-data-dir=" + data + "\n");
    const retry = ctxFor(w, scripted([["confirm", true]]));
    assert.equal(await onboard(retry, { ...direct, yes: true }, [runtime]), 0);
    assert.match(retry.out(), /Desktop: open Claude Org/);
    assert.equal(JSON.parse(readFileSync(join(data, ".roamr-desktop-verification.json"), "utf8")).qualification, "fixture");
    assert.equal(readdirSync(join(w.home, ".config/roamr/runs")).length, 1);
    writeFileSync(join(data, "user-work"), "keep");
    assert.equal(run(w, ["undo", "--yes"]).code, 0);
    assert.ok(!existsSync(bundle));
    assert.equal(readFileSync(join(data, "user-work"), "utf8"), "keep");
    assert.equal(readFileSync(rc, "utf8"), alias);
    assert.ok(!existsSync(join(w.home, ".local/bin/claude-org")));
  }
});

test("the preview explains a skipped desktop surface", async () => {
  const w = makeWorld();
  const bin = join(w.home, "bin");
  mkdirSync(bin);
  symlinkSync(join(ROOT, "test/fixtures/fake-codex.cjs"), join(bin, "codex"));
  w.env.PATH = bin + ":" + w.env.PATH;
  const runtime = createCodexAdapter();
  const reason = "Installed build 30000. Tested configurations: build 26605.";
  runtime.desktop = (_ctx, explain) => { explain?.(reason); return false; };
  const ctx = ctxFor(w, scripted([["text", "work"]]));
  assert.equal(await onboard(ctx, { ...initial, dryRun: true }, [runtime]), 0);
  assert.ok(ctx.out().includes("Desktop  not available here"));
  assert.ok(ctx.out().includes(reason), ctx.out());
  assert.ok(ctx.out().indexOf(reason) < ctx.out().indexOf("Same setup later:"));
  await assert.rejects(onboard(ctx, { ...initial, newProfile: "work", desktop: true }, [runtime]), /Installed build 30000.*build 26605/);
});

test("unfamiliar desktop builds can be verified locally, retried after a launch failure, and invalidated by updates", async () => {
  for (const id of ["claude", "codex"]) {
    const w = makeWorld();
    const bin = join(w.home, "bin");
    mkdirSync(bin);
    symlinkSync(join(ROOT, "test/fixtures/fake-codex.cjs"), join(bin, "codex"));
    w.env.PATH = bin + ":" + w.env.PATH;
    const native: DesktopInstallation = { executable: "/fixture/desktop", qualification: "arm64/kernel/new/cli" };
    const probe = (_v: string, explain?: (reason: string) => void) => {
      explain?.("Unfamiliar build: verify on this Mac.");
      return native;
    };
    let fail = true;
    const open = async () => { if (fail) throw new Error("fixture open failed"); };
    const adapter = id === "claude" ? createClaudeAdapter(probe, open) : createCodexAdapter(probe, open);
    const options = { ...initial, newProfile: "work", runtime: id, yes: true, desktop: true };
    const first = ctxFor(w, scripted([]));
    assert.equal(await onboard(first, options, [adapter]), 1);
    assert.match(first.out(), /fixture open failed/);
    assert.ok(first.out().includes("CLI ready: " + id + "-work"));
    const launcher = join(w.home, ".local/bin", id + "-work");
    execFileSync(launcher, ["--version"], { env: w.env, cwd: w.cwd });
    const data = join(w.home, "Library/Application Support", id === "claude" ? "Roamr-Claude-work" : "ChatGPT-Work");
    assert.match(desktopVerification(data, native), /pending/);
    fail = false;
    assert.equal(await onboard(ctxFor(w, scripted([["confirm", true]])), options, [adapter]), 0);
    assert.match(desktopVerification(data, native), /verified on this Mac/);
    assert.match(desktopVerification(data, { ...native, qualification: "next-build" }), /changed/);
    assert.equal(readdirSync(join(w.home, ".config/roamr/runs")).length, 1);
  }
});

test("a launcher written by the previous release is recognised and upgraded to the current guard", async () => {
  const current = "if [ -n \"${ANTHROPIC_CUSTOM_HEADERS-}\" ]; then echo 'Unset ANTHROPIC_CUSTOM_HEADERS before starting claude-work.' >&2; exit 1; fi";
  const legacyGuard = [
    'if printf "%s\\n" "${ANTHROPIC_CUSTOM_HEADERS-}" | /usr/bin/grep -Eiq "^(authorization|proxy-authorization|x-api-key)[[:space:]]*:"; then',
    "  echo 'Remove authentication headers from ANTHROPIC_CUSTOM_HEADERS before starting Claude.' >&2; exit 1",
    "fi",
  ].join("\n");
  const storageGuard = "if [ -n \"${CLAUDE_SECURESTORAGE_CONFIG_DIR+set}\" ]; then echo 'Unset CLAUDE_SECURESTORAGE_CONFIG_DIR before starting claude-work.' >&2; exit 1; fi\n";
  for (const withStorageGuard of [true, false]) {
    const w = makeWorld();
    addProfile(w, "me");
    writeList(w, ["me"]);
    const options = { ...initial, newProfile: "work", runtime: "claude", yes: true };
    const adapter = createClaudeAdapter(() => null);
    assert.equal(await onboard(ctxFor(w, scripted([])), options, [adapter]), 0);
    const script = join(w.home, ".local/bin/claude-work");
    const now = readFileSync(script, "utf8");
    assert.ok(now.includes(current));
    let legacy = now.replace(current, legacyGuard);
    if (!withStorageGuard) legacy = legacy.replace(storageGuard, "");
    assert.ok(legacy.includes(legacyGuard));
    assert.equal(legacy.includes("CLAUDE_SECURESTORAGE_CONFIG_DIR"), withStorageGuard);
    writeFileSync(script, legacy, { mode: 0o755 });
    const ctx = ctxFor(w, scripted([["confirm", true]]));
    assert.equal(await onboard(ctx, options, [adapter]), 0, ctx.out());
    assert.equal(readFileSync(script, "utf8"), now);
    assert.equal(readdirSync(join(w.home, ".config/roamr/runs")).length, 2);
  }
});
