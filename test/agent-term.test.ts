import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { applyChanges, lastRun } from "../src/changes.js";
import { ctxFor, makeWorld, run } from "./helpers.js";

const LEGACY_JOURNAL = (path: string) => `${JSON.stringify({
  version: 1, command: "init", setup: { runtime: "claude", profile: "work" }, createdAt: "2026-01-01T00:00:00.000Z", state: "applied",
  steps: [{ kind: "mkdir", path, backup: null, state: "done" }],
}, null, 2)}\n`;

test("--agent and the hidden --runtime alias pick the same agent; help lists only --agent", () => {
  const w = makeWorld();
  const viaAgent = run(w, ["init", "dev", "--agent", "claude", "--dry-run", "--json"]);
  const viaRuntime = run(w, ["init", "dev", "--runtime", "claude", "--dry-run", "--json"]);
  assert.equal(viaAgent.code, 0, viaAgent.stderr);
  assert.equal(viaRuntime.code, 0, viaRuntime.stderr);
  const plan = JSON.parse(viaAgent.stdout) as Record<string, unknown>;
  assert.equal(plan.agent, "claude");
  assert.equal("runtime" in plan, false);
  const { journal: _a, ...a } = plan;
  const { journal: _b, ...b } = JSON.parse(viaRuntime.stdout) as Record<string, unknown>;
  assert.deepEqual(b, a);
  const help = run(w, ["init", "--help"]).stdout;
  assert.match(help, /--agent claude\|codex/);
  assert.doesNotMatch(help, /runtime/i);
  const bad = run(w, ["init", "dev", "--agent", "gemini", "--dry-run"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /choose --agent claude or codex/);
});

test("a journal written by an older build is read, previewed and undone; new journals keep the runtime key", async () => {
  const w = makeWorld();
  const ctx = ctxFor(w, null);
  const file = join(ctx.home, "legacy-dir");
  const dir = join(ctx.home, ".config/roamr/runs/2026-01-01T00-00-00-000Z");
  mkdirSync(dir, { recursive: true });
  mkdirSync(file);
  writeFileSync(join(dir, "journal.json"), LEGACY_JOURNAL(file));
  assert.equal(lastRun(ctx)?.journal.setup?.runtime, "claude");

  const preview = JSON.parse(run(w, ["undo", "--json"]).stdout) as { setup: Record<string, unknown> };
  assert.deepEqual(preview.setup, { agent: "claude", profile: "work" });
  const applied = JSON.parse(run(w, ["undo", "--yes", "--json"]).stdout) as { applied: boolean; setup: Record<string, unknown> };
  assert.equal(applied.applied, true);
  assert.equal("runtime" in applied.setup, false);

  const written = applyChanges(ctx, "init", [{ kind: "mkdir", path: join(ctx.home, "x") }], { runtime: "codex", profile: "work" });
  const saved = JSON.parse(readFileSync(join(written, "journal.json"), "utf8")) as { setup: Record<string, unknown> };
  assert.deepEqual(saved.setup, { runtime: "codex", profile: "work" });
});

test("list and init --json say agent for profiles enrolled by an older build", () => {
  const w = makeWorld();
  const run0 = run(w, ["init", "work", "--yes"]);
  assert.match(run0.stdout, /Profile work and launcher claude-work are set up/);
  const record = JSON.parse(readFileSync(join(w.home, ".config/roamr/onboarding/claude/work.json"), "utf8")) as Record<string, unknown>;
  assert.equal("agent" in record, false);
  assert.equal("runtime" in record, false);
  const list = JSON.parse(run(w, ["list", "--json"]).stdout) as { accounts: Array<Record<string, unknown>> };
  assert.deepEqual(list.accounts.map(p => [p.agent, p.name, "runtime" in p]), [["claude", "work", false]]);
  const again = JSON.parse(run(w, ["init", "work", "--dry-run", "--json"]).stdout) as Record<string, unknown>;
  assert.equal(again.agent, "claude");
  const accounts = JSON.parse(run(w, ["accounts", "list", "--json"]).stdout) as { accounts: Array<Record<string, unknown>> };
  assert.ok(accounts.accounts.every(a => "agent" in a && !("runtime" in a)));
});
