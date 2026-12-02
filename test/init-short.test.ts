import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RoamrError } from "../src/context.js";
import { onboard, type OnboardingOptions } from "../src/commands/onboard.js";
import { createClaudeAdapter } from "../src/onboard-claude.js";
import { createCodexAdapter } from "../src/onboard-codex.js";
import { addExcludes, addProfile, addSession, ctxFor, ID1, makeWorld, ROOT, run, scripted, writeList, type World } from "./helpers.js";

function both(): World {
  const w = makeWorld();
  const bin = join(w.home, "bin");
  mkdirSync(bin);
  symlinkSync(join(ROOT, "test/fixtures/fake-codex.cjs"), join(bin, "codex"));
  w.env.PATH = bin + ":" + w.env.PATH;
  return w;
}

function plan(w: World, args: string[]): Record<string, unknown> {
  const result = run(w, ["init", ...args, "--dry-run", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const { journal: _journal, ...rest } = JSON.parse(result.stdout) as Record<string, unknown>;
  return rest;
}

test("a positional name and --new produce the same plan", () => {
  const w = makeWorld();
  const short = plan(w, ["dev"]);
  assert.deepEqual(plan(w, ["--new", "dev"]), short);
  assert.deepEqual(plan(w, ["--new", "dev", "--agent", "claude"]), short);
  assert.deepEqual(plan(w, ["--new", "dev", "--runtime", "claude"]), short);
  assert.deepEqual(plan(w, ["dev", "--new", "dev"]), short);
  assert.equal(short.agent, "claude");
  assert.equal(short.equivalent, "roamr init --new dev --agent claude");
});

test("a positional name that disagrees with --new is a usage error", () => {
  const result = run(makeWorld(), ["init", "dev", "--new", "other", "--dry-run"]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /different profiles/);
  assert.equal(run(makeWorld(), ["init", "dev", "extra", "--dry-run"]).code, 2);
});

test("with both agents installed a named profile defaults to Claude and the shorthands choose", () => {
  const w = both();
  const preview = run(w, ["init", "dev", "--dry-run"]);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /^Agent    Claude Code \(default; add --codex for Codex\)$/m);
  assert.equal(plan(w, ["dev"]).agent, "claude");
  assert.equal(plan(w, ["dev", "--claude"]).agent, "claude");
  for (const args of [["dev", "--codex"], ["dev", "--agent", "codex"], ["dev", "--runtime", "codex"], ["--new", "dev", "--agent", "codex"]]) {
    assert.equal(plan(w, args).agent, "codex");
  }
  assert.doesNotMatch(run(w, ["init", "dev", "--codex", "--dry-run"]).stdout, /default;/);
  assert.equal(plan(w, ["dev", "--codex"]).equivalent, "roamr init --new dev --agent codex");
});

test("conflicting agent choices are rejected", () => {
  const w = both();
  for (const args of [["--claude", "--codex"], ["--codex", "--agent", "claude"], ["--claude", "--agent", "codex"], ["--agent", "claude", "--runtime", "codex"], ["--codex", "--runtime", "claude"]]) {
    const result = run(w, ["init", "dev", ...args, "--dry-run"]);
    assert.equal(result.code, 2, args.join(" "));
    assert.match(result.stderr, /Choose one agent/);
  }
  assert.equal(run(w, ["init", "dev", "--claude", "--runtime", "claude", "--dry-run"]).code, 0);
});

test("a bare piped init with both agents asks for a choice and writes nothing", () => {
  const w = both();
  const result = run(w, ["init", "--yes"]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /Name a profile, e.g. roamr init work, or add --claude or --codex/);
  assert.ok(!existsSync(join(w.home, ".config/roamr")));
});

test("piped init with both agents previews Claude, then applies with --yes", () => {
  const w = both();
  const preview = run(w, ["init", "dev"]);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /Nothing written\. Rerun with --yes to apply\./);
  assert.ok(!existsSync(join(w.home, ".claude-dev")));
  const applied = run(w, ["init", "dev", "--yes"]);
  assert.equal(applied.code, 1, applied.stderr);
  assert.match(applied.stdout, /Profile dev and launcher claude-dev are set up; sign-in or identity verification is pending\. Run roamr init dev in a terminal to finish\./);
  assert.ok(existsSync(join(w.home, ".claude-dev")));
  assert.ok(existsSync(join(w.home, ".local/bin/claude-dev")));
  assert.ok(!existsSync(join(w.home, ".codex-dev")));
});

test("the default preview shows what the user decides and hides Roamr's own files", () => {
  const w = makeWorld();
  const first = run(w, ["init", "dev"]);
  assert.equal(first.code, 0, first.stderr);
  const out = first.stdout;
  const labels = out.split("\n").map(l => l.split(/\s\s+/)[0]);
  assert.deepEqual(labels.slice(0, 8), ["Agent", "Profile", "Folder", "Command", "Sign-in", "Desktop", "Main md", "Sync"]);
  assert.match(out, /^Folder   ~\/\.claude-dev$/m);
  assert.match(out, /^Command  claude-dev  \(~\/\.local\/bin\/claude-dev\)$/m);
  assert.doesNotMatch(out, /Reuse/);
  assert.match(out, /^Also     roamr's own records: profile list and setup notes \(--verbose lists the files\)$/m);
  assert.match(out, /Desktop  (not included \(add --with-desktop\)|not available here)/);
  assert.doesNotMatch(out, /Journal|Record|onboarding|\/profiles|Same setup later|Build \d|CLI \d/);
  assert.ok(!out.includes(w.home), out);
  assert.ok(out.trimEnd().split("\n").length <= 11, out);
});

test("--verbose and --dry-run add Roamr's files, with the record listed once", () => {
  const w = makeWorld();
  for (const flag of ["--verbose", "--dry-run"]) {
    const result = run(w, ["init", "dev", flag]);
    assert.equal(result.code, 0, result.stderr);
    const out = result.stdout;
    assert.match(out, /Journal  /);
    assert.doesNotMatch(out, /^Record /m);
    assert.match(out, /\/profiles$/m);
    assert.equal(out.split("onboarding/claude/dev.json").length - 1, 1, out);
  }
});

test("a profile named on the command line does not print a replay line", () => {
  const w = makeWorld();
  const result = run(w, ["init", "dev", "--dry-run"]);
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /Same setup later/);
});

test("help and completion lead with the short form", () => {
  const w = makeWorld();
  assert.match(run(w, ["init", "--help"]).stdout, /^roamr init \[name\] \[options\]/);
  assert.match(run(w, ["--help"]).stdout, /^  roamr init work/m);
  assert.deepEqual(run(w, ["__complete", "words", "init"]).stdout.trim().split("\n"), ["--claude", "--codex", "--agent", "--dry-run", "--yes"]);
  assert.doesNotMatch(run(w, ["__complete", "words", "init"]).stdout, /--runtime/);
});

test("at a terminal a named profile skips the agent question and a bare init asks with Claude preselected", async () => {
  const base: OnboardingOptions = { yes: false, dryRun: false, profiles: null, newProfile: null, share: null, aliases: true, completions: true, shortAlias: null };
  const adapters = () => [createClaudeAdapter(() => null), createCodexAdapter(() => null)];
  const named = scripted([["multiselect", ["sync"]], ["confirm", false]]);
  assert.equal(await onboard(ctxFor(both(), named), { ...base, newProfile: "dev" }, adapters()), 0);
  assert.deepEqual(named.asked, ["What should dev take from your main setup?\nSelect nothing for a clean profile.", "Apply these changes and sign in?"]);
  assert.equal(named.questions[1]?.initial, true);
  const bare = scripted([["select", "codex"], ["text", "dev"], ["confirm", false]]);
  assert.equal(await onboard(ctxFor(both(), bare), base, adapters()), 0);
  assert.equal(bare.questions[0]?.message, "Which agent?");
  assert.equal(bare.questions[0]?.initial, "claude");
});

test("the default preview discloses what a carried conversation copies and sends", () => {
  const w = makeWorld();
  addProfile(w, "me");
  writeList(w, ["me"]);
  addSession(w, "me", ID1);
  const result = run(w, ["init", "work", "--from", "me", "--session", ID1]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^Reuse    me → work: /m);
  assert.match(result.stdout, /^Carry    Copy from me into work, including subagent transcripts and checkpoints\..*Resuming sends prior content under the destination account\./m);
});

test("--json keeps the long form in equivalent, and the prompt text is accurate for --yes and --dry-run", () => {
  const w = makeWorld();
  const json = JSON.parse(run(w, ["init", "dev", "--dry-run", "--json"]).stdout) as { equivalent: string };
  assert.equal(json.equivalent, "roamr init --new dev --agent claude");
  assert.match(run(w, ["init", "dev"]).stdout, /Sign-in  .*, after you confirm/);
  for (const flag of ["--yes", "--dry-run"]) assert.doesNotMatch(run(w, ["init", "dev", flag]).stdout, /after you confirm/);
});

test("an included desktop with an unfamiliar build says to verify before the confirm", async () => {
  const w = makeWorld();
  const adapter = createClaudeAdapter((_version, explain) => {
    explain?.("Unfamiliar build: verify on this Mac.");
    return { executable: "/fixture/desktop", qualification: "q" };
  });
  const ctx = ctxFor(w, scripted([["multiselect", ["sync"]], ["confirm", false]]));
  const base: OnboardingOptions = { yes: false, dryRun: false, profiles: null, newProfile: "dev", share: null, aliases: true, completions: true, shortAlias: null, desktop: true };
  assert.equal(await onboard(ctx, base, [adapter]), 0);
  assert.match(ctx.out(), /^│  Desktop  included \(verify on this Mac\)$/m);
});

test("a newer Claude Code version is a warning and init continues", () => {
  const w = makeWorld({ FAKE_CLAUDE_VERSION: "2.2.0" });
  const r = run(w, ["init", "dev", "--dry-run"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr.trim(), "Claude Code 2.2.0 is newer than 2.1.x, which roamr was tested with. Setup continues; switch and carry need 2.1.x.");
  assert.doesNotMatch(r.stderr, /unsupported/);
});

test("human output shows ~ for paths under HOME, other paths stay absolute, --json keeps absolute paths", () => {
  const w = makeWorld();
  const outside = "/roamr-outside-home/xdg";
  const human = run(w, ["init", "dev", "--dry-run"], { env: { XDG_CONFIG_HOME: outside } });
  assert.equal(human.code, 0, human.stderr);
  assert.ok(!human.stdout.includes(w.home), human.stdout);
  assert.match(human.stdout, /^Folder   ~\/\.claude-dev$/m);
  assert.match(human.stdout, new RegExp(`^Journal  ${outside}/`, "m"));
  const json = JSON.parse(run(w, ["init", "dev", "--dry-run", "--json"]).stdout) as { home: string; journal: string; record: string };
  assert.equal(json.home, join(w.home, ".claude-dev"));
  assert.ok(json.journal.startsWith(w.home + "/") && json.record.startsWith(w.home + "/"));
});

test("a failed sign-in says what exists and how to finish, and keeps the exit code", async () => {
  const w = makeWorld({ FAKE_LOGIN_EXIT: "7" });
  const base: OnboardingOptions = { yes: false, dryRun: false, profiles: null, newProfile: "dev", share: null, aliases: true, completions: true, shortAlias: null };
  const ctx = ctxFor(w, scripted([["multiselect", ["sync"]], ["confirm", true]]));
  await assert.rejects(onboard(ctx, base, [createClaudeAdapter(() => null)]), (e: unknown) => {
    assert.ok(e instanceof RoamrError);
    assert.equal(e.exitCode, 7);
    assert.equal(e.message, "Profile dev and launcher claude-dev are set up; sign-in is pending. Run roamr init dev to finish.");
    return true;
  });
  assert.ok(existsSync(join(w.home, ".claude-dev")));
  assert.ok(existsSync(join(w.home, ".local/bin/claude-dev")));
});

test("a Codex sign-in failure names the Codex rerun command", async () => {
  const w = both();
  w.env.FAKE_CODEX_LOGIN_EXIT = "5";
  const base: OnboardingOptions = { yes: false, dryRun: false, profiles: null, newProfile: "dev", share: null, aliases: true, completions: true, shortAlias: null, runtime: "codex" };
  const ctx = ctxFor(w, scripted([["confirm", true]]));
  await assert.rejects(onboard(ctx, base, [createCodexAdapter(() => null)]), (e: unknown) => {
    assert.ok(e instanceof RoamrError);
    assert.equal(e.exitCode, 5);
    assert.match(e.message, /^Profile dev and launcher codex-dev are set up; sign-in is pending\. Run roamr init dev --codex to finish\.$/);
    return true;
  });
});

test("the preview joins the prompt frame whenever a prompt follows, and only then", async () => {
  const frame = /[┌│└◆]/;
  const base: OnboardingOptions = { yes: false, dryRun: false, profiles: null, newProfile: "dev", share: null, aliases: true, completions: true, shortAlias: null };
  const adapter = () => [createClaudeAdapter(() => null)];
  const coloured = ctxFor(makeWorld(), scripted([["multiselect", ["sync"]], ["confirm", false]]));
  coloured.color = true;
  assert.equal(await onboard(coloured, base, adapter()), 0);
  assert.match(coloured.out(), /^┌  roamr init dev\n│  Agent    Claude Code\n│  Profile  dev\n/);
  assert.match(coloured.out(), /lists the files\)\nCancelled before applying\.\n$/);
  const noColor = ctxFor(makeWorld({ NO_COLOR: "1" }), scripted([["multiselect", ["sync"]], ["confirm", false]]));
  assert.equal(noColor.color, false);
  assert.equal(await onboard(noColor, base, adapter()), 0);
  assert.match(noColor.out(), /^┌  roamr init dev\n│  Agent    Claude Code\n/);
  assert.match(noColor.out(), /lists the files\)\nCancelled before applying\.\n$/);
  const w = makeWorld();
  for (const env of [{}, { ROAMR_OUTPUT: "plain" }, { NO_COLOR: "1" }, { ROAMR_OUTPUT: "rich", NO_COLOR: "1" }, { ROAMR_OUTPUT: "rich" }]) {
    for (const args of [["init", "dev"], ["init", "dev", "--dry-run"], ["init", "dev", "--yes"]]) {
      const r = run(w, args, { env });
      assert.doesNotMatch(r.stdout + r.stderr, frame, `${JSON.stringify(env)} ${args.join(" ")}`);
    }
  }
});

test("a failed sign-in on an adopted alias names the alias and keeps the exit code", async () => {
  const w = makeWorld({ FAKE_LOGIN_EXIT: "3" });
  addProfile(w, "me");
  addProfile(w, "dev", null);
  writeList(w, ["me", "dev"]);
  writeFileSync(join(w.home, ".zshrc"), `alias claude-dev='CLAUDE_CONFIG_DIR="$HOME/.claude-dev" claude'\n`);
  const base: OnboardingOptions = { yes: false, dryRun: false, profiles: null, newProfile: "dev", share: null, aliases: true, completions: true, shortAlias: null };
  const ctx = ctxFor(w, scripted([["confirm", true]]));
  await assert.rejects(onboard(ctx, base, [createClaudeAdapter(() => null)]), (e: unknown) => {
    assert.ok(e instanceof RoamrError);
    assert.equal(e.exitCode, 3);
    assert.equal(e.message, "Profile dev and alias claude-dev are set up; sign-in is pending. Run roamr init dev to finish.");
    return true;
  });
  assert.ok(!existsSync(join(w.home, ".local/bin/claude-dev")));
});

test("an already configured, signed-in profile prints no frame and no confirm wording", async () => {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "dev");
  addExcludes(w, "dev");
  writeList(w, ["me", "dev"]);
  writeFileSync(join(w.home, ".zshrc"), `alias claude-dev='CLAUDE_CONFIG_DIR="$HOME/.claude-dev" claude'\n`);
  const base: OnboardingOptions = { yes: false, dryRun: false, profiles: null, newProfile: "dev", share: null, aliases: true, completions: true, shortAlias: null };
  const ctx = ctxFor(w, scripted([]));
  ctx.color = true;
  assert.equal(await onboard(ctx, base, [createClaudeAdapter(() => null)]), 0);
  assert.match(ctx.out(), /already configured and signed in/);
  assert.doesNotMatch(ctx.out(), /[┌│└◆]|after you confirm/);
});

test("--dry-run omits the desktop build line unless the desktop is part of the plan", async () => {
  const w = makeWorld();
  const adapter = createClaudeAdapter((_version, explain) => {
    explain?.("Build 1, CLI 2, Darwin 3 (arm64): verify on this Mac.");
    return { executable: "/fixture/desktop", qualification: "q" };
  });
  const base: OnboardingOptions = { yes: false, dryRun: true, profiles: null, newProfile: "dev", share: null, aliases: true, completions: true, shortAlias: null, desktop: false };
  const without = ctxFor(w, scripted([]));
  assert.equal(await onboard(without, base, [adapter]), 0);
  assert.match(without.out(), /^Desktop  not included \(add --with-desktop\)$/m);
  assert.doesNotMatch(without.out(), /verify on this Mac|Build 1/);
  const included = ctxFor(w, scripted([]));
  assert.equal(await onboard(included, { ...base, desktop: true }, [adapter]), 0);
  assert.match(included.out(), /^Build 1, CLI 2, Darwin 3 \(arm64\): verify on this Mac\.$/m);
});

test("--dry-run states sign-in once and --json details keep the scoped line", () => {
  const w = both();
  for (const args of [["dev"], ["dev", "--codex"]]) {
    for (const flag of ["--dry-run", "--verbose"]) {
      const r = run(w, ["init", ...args, ...(flag === "--verbose" ? ["--dry-run", flag] : [flag])]);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout.match(/^Sign-in/gm)?.length, 1, r.stdout);
      assert.match(r.stdout, /^Sign-in  .* login for this profile$/m);
    }
  }
  const json = JSON.parse(run(w, ["init", "dev", "--dry-run", "--json"]).stdout) as { details: string[] };
  assert.ok(json.details.some(d => /^Sign-in: native Claude Code login scoped to .*\.claude-dev$/.test(d)), String(json.details));
});
