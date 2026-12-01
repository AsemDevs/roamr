import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { init } from "../src/commands/init.js";
import { UsageError } from "../src/context.js";
import type { World } from "./helpers.js";
import { addProfile, calls, ctxFor, makeWorld, run, scripted, snapshotConfig, writeList } from "./helpers.js";

const ZSHRC_BEFORE = "export EDITOR=vim\nalias claude-org='CLAUDE_CONFIG_DIR=\"$HOME/.claude-org\" claude'\n";

/** A machine in miniature: a list with org, a corporate profile and a stray backup folder. */
function enrolledWorld(): World {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "org", { email: "org@example.com", subscriptionType: "pro" });
  addProfile(w, "ada", { email: "x@corp.example", subscriptionType: "enterprise" });
  addProfile(w, "local");
  mkdirSync(join(w.home, ".claude-ada.bak-20260730-115735"));
  writeList(w, ["me", "org"]);
  writeFileSync(join(w.home, ".zshrc"), ZSHRC_BEFORE);
  for (const s of ["settings.json", "CLAUDE.md"]) writeFileSync(join(w.home, ".claude", s), "{}\n");
  mkdirSync(join(w.home, ".claude", "skills"));
  return w;
}

const listFile = (w: World): string => join(w.home, ".config", "roamr", "profiles");
const probed = (w: World): string[] => calls(w).filter((c) => c.args[0] === "auth").map((c) => c.configDir);

describe("init", () => {
  test("piped without --yes prints the plan, writes nothing and exits 0", () => {
    const w = enrolledWorld();
    const before = snapshotConfig(w);
    const r = run(w, ["init"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /enrolled profiles: me, org/);
    assert.match(r.stdout, /excluded, never checked again: ada, local/);
    assert.match(r.stdout, /skipped ~\/\.claude-ada\.bak-20260730-115735/);
    assert.match(r.stdout, /Nothing written\. Rerun with --yes/);
    assert.deepEqual(snapshotConfig(w), before, "roamr config tree is unchanged");
    assert.equal(readFileSync(join(w.home, ".zshrc"), "utf8"), ZSHRC_BEFORE);
  });

  test("never asks Claude Code about profiles left out of the imported list", () => {
    const w = enrolledWorld();
    run(w, ["init"]);
    const dirs = probed(w);
    assert.ok(dirs.includes(join(w.home, ".claude-org")));
    assert.ok(!dirs.some((d) => d.includes(".claude-ada") || d.includes(".claude-local")));
    assert.ok(calls(w).some((c) => c.args[0] === "auth" && !c.configDirSet), "'me' is probed with CLAUDE_CONFIG_DIR unset");
  });

  test("--yes writes the list, a marked rc block and completions; undo puts everything back", () => {
    const w = enrolledWorld();
    const before = snapshotConfig(w, { files: true });
    writeFileSync(join(w.home, ".zshrc"), `${ZSHRC_BEFORE}`);
    const r = run(w, ["init", "--yes"]);
    assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /Applied\. Backups and journal/);
    assert.match(r.stdout, /roamr doctor/);
    assert.equal(readFileSync(listFile(w), "utf8").split("\n").filter((l) => !l.startsWith("#")).join(","), "me,org,!ada,!local,");
    const rc = readFileSync(join(w.home, ".zshrc"), "utf8");
    assert.ok(rc.startsWith(ZSHRC_BEFORE));
    assert.match(rc, /# >>> roamr >>>/);
    assert.ok(!rc.slice(ZSHRC_BEFORE.length).includes("alias claude-org"), "existing alias is not duplicated");
    assert.match(rc, /roamr\.zsh/);
    assert.ok(existsSync(join(w.home, ".config", "roamr", "completions", "roamr.zsh")));

    const again = run(w, ["init", "--yes"]);
    assert.match(again.stdout, /Nothing to change/);

    const u = run(w, ["undo", "--yes"]);
    assert.equal(u.code, 0, `${u.stdout}${u.stderr}`);
    assert.match(u.stdout, /restore .*\.zshrc/);
    assert.match(u.stdout, /restore .*roamr\/profiles/);
    assert.equal(readFileSync(join(w.home, ".zshrc"), "utf8"), ZSHRC_BEFORE);
    assert.deepEqual(snapshotConfig(w, { files: true }), before, "roamr config tree is unchanged");
    assert.ok(!existsSync(join(w.home, ".config", "roamr", "completions", "roamr.zsh")));
    assert.match(run(w, ["undo", "--yes"]).stderr, /nothing to undo/);
  });

  test("--dry-run writes nothing even with --yes", () => {
    const w = enrolledWorld();
    const before = snapshotConfig(w);
    const r = run(w, ["init", "--dry-run", "--yes"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /Dry run: nothing written/);
    assert.match(r.stdout, /\+ me/);
    assert.deepEqual(snapshotConfig(w), before, "roamr config tree is unchanged");
  });

  test("--json prints the plan as one document", () => {
    const w = enrolledWorld();
    const r = run(w, ["init", "--json"]);
    const plan = JSON.parse(r.stdout) as { included: string[]; excluded: string[]; applied: boolean; changes: unknown[] };
    assert.deepEqual(plan.included, ["me", "org"]);
    assert.deepEqual(plan.excluded, ["ada", "local"]);
    assert.equal(plan.applied, false);
    assert.ok(plan.changes.length > 0);
  });

  test("a fresh machine needs --profiles to write, and starts organization plans unchecked", () => {
    const w = makeWorld();
    addProfile(w, "me");
    addProfile(w, "work", { email: "a@corp.example", subscriptionType: "team" });
    addProfile(w, "side", { email: "b@example.com", subscriptionType: "pro" });
    const plan = JSON.parse(run(w, ["init", "--json"]).stdout) as { included: string[] };
    assert.deepEqual(plan.included, ["me", "side"]);
    const r = run(w, ["init", "--yes"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /--profiles me,work/);
    assert.equal(run(w, ["init", "--yes", "--profiles", "me,work"]).code, 0);
    assert.match(readFileSync(listFile(w), "utf8"), /^work$/m);
    assert.equal(run(w, ["undo", "--yes"]).code, 0);
    assert.ok(!existsSync(listFile(w)), "undo removes the list init created");
    assert.match(run(w, ["init", "--yes", "--profiles", "me,nope"]).stderr, /does not exist/);
  });

  test("--new creates a profile linking only the chosen parts, never projects or history", () => {
    const w = enrolledWorld();
    const r = run(w, ["init", "--yes", "--new", "work", "--share", "CLAUDE.md,skills"]);
    assert.equal(r.code, 1, "doctor fails until the new profile signs in");
    const dir = join(w.home, ".claude-work");
    assert.equal(readlinkSync(join(dir, "CLAUDE.md")), join(w.home, ".claude", "CLAUDE.md"));
    assert.ok(lstatSync(join(dir, "skills")).isSymbolicLink());
    assert.ok(lstatSync(join(dir, "settings.json")).isFile(), "the profile gets a settings.json of its own");
    assert.ok(!existsSync(join(dir, "projects")) && !existsSync(join(dir, "history.jsonl")));
    assert.match(readFileSync(join(w.home, ".zshrc"), "utf8"), /alias claude-work='[^\n]*CLAUDE_SECURESTORAGE_CONFIG_DIR[^\n]*CLAUDE_CONFIG_DIR="\$HOME\/\.claude-work" claude'/);
    assert.match(r.stdout, /CLAUDE_CONFIG_DIR=.*\.claude-work claude auth login/);
    assert.equal(run(w, ["undo", "--yes"]).code, 0);
    assert.ok(!existsSync(dir));

    for (const bad of ["projects", "history.jsonl"]) {
      const b = run(w, ["init", "--yes", "--new", "w2", "--share", bad]);
      assert.equal(b.code, 2);
      assert.match(b.stderr, /never shared/);
    }
    const before = snapshotConfig(w, { files: true });
    for (const share of ["settings.json", "skills,settings.json"]) {
      const s = run(w, ["init", "--yes", "--new", "w3", "--share", share]);
      assert.equal(s.code, 2);
      assert.match(s.stderr, /settings\.json is not shared: it can carry the main account's keys/);
      assert.ok(!existsSync(join(w.home, ".claude-w3")));
    }
    assert.deepEqual(snapshotConfig(w, { files: true }), before, "a refused --share writes nothing");
    const existing = run(w, ["init", "--yes", "--new", "org"]);
    assert.equal(existing.code, 0, existing.stderr);
    assert.match(existing.stdout, /Use alias claude-org/);
    assert.match(run(w, ["init", "--yes", "--new", "status"]).stderr, /roamr command/);
  });

  test("undo keeps a new profile folder that now holds a login", () => {
    const w = enrolledWorld();
    run(w, ["init", "--yes", "--new", "work", "--share", "skills"]);
    writeFileSync(join(w.home, ".claude-work", "fake-auth.json"), "{}");
    const u = run(w, ["undo", "--yes"]);
    assert.equal(u.code, 0, u.stdout);
    assert.match(u.stdout, /kept .*\.claude-work .*claude auth logout/);
    assert.ok(existsSync(join(w.home, ".claude-work", "fake-auth.json")));
    assert.ok(!existsSync(join(w.home, ".claude-work", "skills")));
  });

  test("undo refuses a file changed since init wrote it", () => {
    const w = enrolledWorld();
    const before = snapshotConfig(w, { files: true });
    run(w, ["init", "--yes"]);
    writeFileSync(join(w.home, ".zshrc"), `${readFileSync(join(w.home, ".zshrc"), "utf8")}export X=1\n`);
    const u = run(w, ["undo", "--yes"]);
    assert.equal(u.code, 1);
    assert.match(u.stdout, /refused .*\.zshrc \(it changed since roamr wrote it\)/);
    assert.deepEqual(snapshotConfig(w, { files: true }), before, "other steps are still undone");
  });

  test("short alias is opt-in and refuses a name already taken", () => {
    const w = enrolledWorld();
    const bin = join(w.home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "rr"), "#!/bin/sh\n", { mode: 0o755 });
    const env = { PATH: `${bin}:${w.env.PATH}` };
    const r = run(w, ["init", "--yes", "--short-alias", "rr"], { env });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /'rr' is already a command .*try --short-alias ro/);
    assert.equal(run(w, ["init", "--yes", "--short-alias", "ro"], { env }).code, 0);
    const rc = readFileSync(join(w.home, ".zshrc"), "utf8");
    assert.match(rc, /alias ro='roamr'/);
    assert.match(readFileSync(join(w.home, ".config", "roamr", "completions", "roamr.zsh"), "utf8"), /compdef _roamr roamr ro/);
    assert.ok(!/alias rr/.test(run(w, ["init", "--dry-run"], { env }).stdout));
  });

  test("an rc file that is a symlink is edited where it points", () => {
    const w = enrolledWorld();
    const real = join(w.home, "dotfiles", "zshrc");
    mkdirSync(join(w.home, "dotfiles"));
    writeFileSync(real, ZSHRC_BEFORE);
    const rc = join(w.home, ".zshrc");
    unlinkSync(rc);
    symlinkSync(real, rc);
    assert.equal(run(w, ["init", "--yes"]).code, 0);
    assert.ok(lstatSync(rc).isSymbolicLink());
    assert.match(readFileSync(real, "utf8"), /# >>> roamr >>>/);
  });

  test("bash and fish get their own files", () => {
    const b = enrolledWorld();
    assert.equal(run(b, ["init", "--yes"], { env: { SHELL: "/bin/bash" } }).code, 0);
    assert.match(readFileSync(join(b.home, ".bashrc"), "utf8"), /roamr\.bash/);
    const f = enrolledWorld();
    assert.equal(run(f, ["init", "--yes", "--profiles", "me,org,local"], { env: { SHELL: "/usr/bin/fish" } }).code, 0);
    assert.match(readFileSync(join(f.home, ".config", "fish", "conf.d", "roamr.fish"), "utf8"), /alias claude-local 'if set -q CLAUDE_SECURESTORAGE_CONFIG_DIR;[^\n]*env CLAUDE_CONFIG_DIR="\$HOME\/\.claude-local" claude'/);
    assert.ok(existsSync(join(f.home, ".config", "fish", "completions", "roamr.fish")));
  });
});

describe("init edge cases", () => {
  test("a first run does not pre-check Team, signed-out or unreadable profiles", () => {
    const w = makeWorld();
    addProfile(w, "me");
    addProfile(w, "work", { email: "a@corp.example", subscriptionType: "team" });
    addProfile(w, "out", null);
    const broke = addProfile(w, "broke");
    writeFileSync(join(broke, "fake-auth.json"), "{not json");
    addProfile(w, "side", { email: "b@example.com", subscriptionType: "pro" });
    const plan = JSON.parse(run(w, ["init", "--json"]).stdout) as { included: string[]; excluded: string[] };
    assert.deepEqual(plan.included, ["me", "side"]);
    assert.deepEqual(plan.excluded, ["broke", "out", "work"]);
  });

  test("inside Claude Code it prints the plan and writes nothing, even with ROAMR_OUTPUT=rich", () => {
    const w = enrolledWorld();
    const before = snapshotConfig(w);
    for (const env of [{ CLAUDECODE: "1" }, { CLAUDECODE: "1", ROAMR_OUTPUT: "rich" }]) {
      const r = run(w, ["init"], { env });
      assert.equal(r.code, 0);
      assert.match(r.stdout, /Nothing written\. Rerun with --yes/);
    }
    assert.deepEqual(snapshotConfig(w), before, "roamr config tree is unchanged");
  });

  test("a profile signed in with a token is not called a plan and starts unchecked", () => {
    const w = makeWorld();
    addProfile(w, "me");
    addProfile(w, "tok", { authMethod: "oauth_token" });
    const r = run(w, ["init"]);
    assert.match(r.stdout, /tok {6}unknown email · oauth_token login/);
    assert.match(r.stdout, /signs in with oauth_token, not a claude\.ai login; roamr refuses to carry into it/);
    assert.match(r.stdout, /enrolled profiles: me\n/);
  });

  test("flags that cannot apply are refused", () => {
    const w = enrolledWorld();
    const before = snapshotConfig(w);
    assert.match(run(w, ["init", "--yes", "--share", "skills"]).stderr, /--share applies only with --new/);
    assert.match(run(w, ["init", "--yes", "--short-alias", "zz"]).stderr, /--short-alias must be one of rr, ro/);
    assert.match(run(w, ["init", "--yes", "--short-alias", "ro"], { env: { SHELL: "/bin/sh" } }).stderr, /needs zsh, bash or fish/);
    assert.deepEqual(snapshotConfig(w), before, "roamr config tree is unchanged");
  });

  test("a rerun keeps the short alias and completions already set up", () => {
    const w = enrolledWorld();
    assert.equal(run(w, ["init", "--yes", "--short-alias", "ro"]).code, 0);
    const r = run(w, ["init", "--yes"]);
    assert.match(r.stdout, /Nothing to change/);
    assert.match(readFileSync(join(w.home, ".zshrc"), "utf8"), /alias ro='roamr'/);
  });

  test("a listed profile whose folder is gone is reported, not silently dropped", () => {
    const w = enrolledWorld();
    writeList(w, ["me", "org", "gone"]);
    const r = run(w, ["init"]);
    assert.match(r.stdout, /'gone' was on your list but .*\.claude-gone is gone/);
  });

  test("undo finishes a run that stopped half way", () => {
    const w = enrolledWorld();
    const before = snapshotConfig(w, { files: true });
    assert.equal(run(w, ["init", "--yes"]).code, 0);
    const runs = join(w.home, ".config", "roamr", "runs");
    const [dir] = readdirSync(runs);
    const journalPath = join(runs, dir as string, "journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { state: string; steps: Array<{ state: string }> };
    journal.state = "applying";
    const last = journal.steps.at(-1);
    if (last !== undefined) last.state = "pending";
    writeFileSync(journalPath, JSON.stringify(journal));
    assert.equal(run(w, ["undo", "--yes"]).code, 0);
    assert.equal(readFileSync(join(w.home, ".zshrc"), "utf8"), ZSHRC_BEFORE);
    assert.deepEqual(snapshotConfig(w, { files: true }), before, "roamr config tree is unchanged");
  });

  test("undo refuses a journal it cannot trust", () => {
    const w = enrolledWorld();
    assert.equal(run(w, ["init", "--yes"]).code, 0);
    const runs = join(w.home, ".config", "roamr", "runs");
    const [dir] = readdirSync(runs);
    writeFileSync(join(runs, dir as string, "journal.json"), JSON.stringify({ version: 1, command: "init", createdAt: "x", state: "applied", steps: [{ kind: "mkdir", path: "relative", backup: null, state: "done" }] }));
    const u = run(w, ["undo", "--yes"]);
    assert.equal(u.code, 1);
    assert.match(u.stderr, /not a roamr journal/);
  });
});

describe("init at a terminal", () => {
  test("starts organization plans unchecked and the short alias at No", async () => {
    const w = makeWorld();
    addProfile(w, "me");
    addProfile(w, "work", { email: "a@corp.example", subscriptionType: "enterprise" });
    writeFileSync(join(w.home, ".zshrc"), "");
    const prompt = scripted([
      ["multiselect", ["me"]],
      ["confirm", false],
      ["confirm", true],
      ["select", null],
      ["confirm", false],
    ]);
    const ctx = ctxFor(w, prompt);
    await init(ctx, { yes: false, dryRun: false, profiles: null, newProfile: null, share: null, aliases: true, completions: true, shortAlias: null });
    const [profiles, , , short] = prompt.questions;
    assert.deepEqual(profiles?.values, ["me", "work"]);
    assert.deepEqual(profiles?.initial, ["me"]);
    assert.equal(short?.initial, null);
    assert.ok(short?.values.includes("rr"));
  });

  test("asks, applies and offers sign-in for a new profile", async () => {
    const w = enrolledWorld();
    const prompt = scripted([
      ["multiselect", ["me", "org"]],
      ["confirm", true],
      ["text", "side"],
      ["multiselect", ["skills"]],
      ["multiselect", ["side"]],
      ["confirm", true],
      ["select", null],
      ["confirm", true],
      ["confirm", true],
    ]);
    const ctx = ctxFor(w, prompt);
    const code = await init(ctx, { yes: false, dryRun: false, profiles: null, newProfile: null, share: null, aliases: true, completions: true, shortAlias: null });
    assert.equal(code, 0, ctx.out());
    assert.match(prompt.asked[0] ?? "", /Which profiles/);
    assert.match(prompt.asked.at(-1) ?? "", /Sign in to 'side'/);
    const share = prompt.questions.find((q) => q.message.startsWith("Share these"));
    assert.deepEqual(share?.values, ["skills", "CLAUDE.md"], "settings.json is not offered");
    assert.deepEqual(share?.initial, ["skills", "CLAUDE.md"]);
    assert.ok(lstatSync(join(w.home, ".claude-side", "settings.json")).isFile());
    assert.ok(existsSync(join(w.home, ".claude-side", "fake-auth.json")), "claude auth login ran under the new profile");
    assert.match(readFileSync(listFile(w), "utf8"), /^side$/m);
  });

  test("shows the account of a profile checked only after you select it, and asks about organization plans", async () => {
    const w = enrolledWorld();
    const prompt = scripted([
      ["multiselect", ["me", "org", "local", "ada"]],
      ["confirm", false],
      ["confirm", false],
      ["multiselect", ["local"]],
      ["confirm", true],
      ["select", null],
    ]);
    const ctx = ctxFor(w, prompt);
    await init(ctx, { yes: false, dryRun: true, profiles: null, newProfile: null, share: null, aliases: true, completions: true, shortAlias: null });
    assert.match(ctx.out(), /local: local@example\.com · Max/);
    assert.match(ctx.out(), /ada: x@corp\.example · Enterprise/);
    assert.match(prompt.asked[1] ?? "", /Include 'ada' anyway\? Enterprise: may belong to an organization/);
    assert.match(ctx.out(), /enrolled profiles: me, org, local\n/);
    assert.match(ctx.out(), /excluded, never checked again: ada/);
  });

  test("a refused --share stops before any question or profile scan", async () => {
    const w = enrolledWorld();
    const before = snapshotConfig(w, { files: true });
    for (const share of [["settings.json"], ["skills", "nope"]]) {
      const prompt = scripted([]);
      const ctx = ctxFor(w, prompt);
      await assert.rejects(
        init(ctx, { yes: false, dryRun: false, profiles: null, newProfile: "demo2", share, aliases: true, completions: true, shortAlias: null }),
        (e: unknown) => e instanceof UsageError && /settings\.json is not shared|cannot share 'nope'/.test(e.message),
      );
      assert.deepEqual(prompt.asked, []);
      assert.equal(ctx.out(), "", "nothing printed before the refusal");
    }
    assert.equal(calls(w).length, 0, "Claude Code was not run");
    assert.deepEqual(snapshotConfig(w, { files: true }), before);
  });

  test("declining the apply question writes nothing", async () => {
    const w = enrolledWorld();
    const before = snapshotConfig(w);
    const prompt = scripted([
      ["multiselect", ["me", "org"]],
      ["confirm", false],
      ["confirm", true],
      ["select", null],
      ["confirm", false],
    ]);
    const ctx = ctxFor(w, prompt);
    await init(ctx, { yes: false, dryRun: false, profiles: null, newProfile: null, share: null, aliases: true, completions: true, shortAlias: null });
    assert.deepEqual(snapshotConfig(w), before, "roamr config tree is unchanged");
  });
});
