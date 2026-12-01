import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, test } from "node:test";
import { carry } from "../src/carry.js";
import { init } from "../src/commands/init.js";
import { onboard, type OnboardingOptions } from "../src/commands/onboard.js";
import { switchAccount } from "../src/commands/switch.js";
import { home } from "../src/commands/home.js";
import { status } from "../src/commands/status.js";
import { assertSupportedPlatform, RoamrError } from "../src/context.js";
import type { World } from "./helpers.js";
import { addProfile, calls, ctxFor, launches, makeWorld, run, writeList } from "./helpers.js";

const message = (command: string) => `roamr ${command} is not supported on Windows; on Windows roamr supports init <name>, list, undo and doctor`;
const base: OnboardingOptions = {
  yes: true, dryRun: false, profiles: null, newProfile: null, share: null,
  aliases: true, completions: true, shortAlias: null,
};

function tree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      out.push(`${path}:${entry.isDirectory() ? "" : lstatSync(path).size}`);
      if (entry.isDirectory()) walk(path);
    }
  };
  walk(root);
  return out.sort();
}

function winCtx(w: World) {
  return { ...ctxFor(w, null), platform: "win32" as const };
}

/** Runs `action` on win32 and asserts the refusal, no native client call and an unchanged HOME. */
async function refuses(w: World, command: string, action: (ctx: ReturnType<typeof winCtx>) => Promise<unknown>): Promise<void> {
  const before = tree(w.home);
  const ctx = winCtx(w);
  await assert.rejects(action(ctx), (e: unknown) => e instanceof RoamrError && e.message === message(command) && e.exitCode === 1);
  assert.deepEqual(calls(w), []);
  assert.deepEqual(launches(w), []);
  assert.equal(existsSync(w.tripwire), false);
  assert.deepEqual(tree(w.home), before);
}

function enrolled(): World {
  const w = makeWorld();
  addProfile(w, "me");
  writeList(w, ["me"]);
  return w;
}

const PRELOAD = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "test", "fixtures", "win32-platform.mjs")).href;

describe("Windows refusal", () => {
  for (const [args, command] of [[["carry"], "carry"], [["carry", "work"], "carry"], [["status"], "status"], [["switch"], "switch"], [[], "without a command"]] as const) {
    test(`roamr ${args.join(" ") || "(no command)"} through the CLI`, () => {
      const w = enrolled();
      const before = tree(w.home);
      const r = run(w, [...args], { env: { NODE_OPTIONS: `${w.env.NODE_OPTIONS ?? ""} --import=${PRELOAD}` } });
      assert.equal(r.code, 1, r.stderr);
      assert.equal(r.stderr, `roamr: ${message(command)}\n`);
      assert.equal(r.stdout, "");
      assert.deepEqual(calls(w), []);
      assert.deepEqual(launches(w), []);
      assert.deepEqual(tree(w.home), before);
    });
  }

  const legacy = "init with --profiles, --share, --no-aliases, --no-completions or --short-alias";
  test("Claude enrollment options through roamr init", async () => {
    await refuses(enrolled(), legacy, (ctx) => onboard(ctx, { ...base, profiles: ["me", "work"] }));
  });
  test("legacy init", async () => {
    await refuses(enrolled(), legacy, (ctx) => init(ctx, base));
  });
  test("roamr init --session", async () => {
    await refuses(enrolled(), "init --session", (ctx) => onboard(ctx, { ...base, newProfile: "work", session: "11111111-1111-4111-8111-111111111111" }));
  });
  test("carry", async () => {
    await refuses(enrolled(), "carry", (ctx) => carry(ctx, { profile: "work", id: null, yes: true, from: null, claudeArgs: [] }));
  });
  test("switch", async () => {
    await refuses(enrolled(), "switch", (ctx) => switchAccount(ctx, "me"));
  });
  test("status", async () => {
    await refuses(enrolled(), "status", (ctx) => status(ctx));
  });
  test("bare roamr", async () => {
    await refuses(enrolled(), "without a command", (ctx) => home(ctx));
  });
  test("macOS and Linux are not refused", () => {
    const w = makeWorld();
    for (const platform of ["darwin", "linux"] as const) {
      assert.doesNotThrow(() => assertSupportedPlatform({ ...ctxFor(w, null), platform }, "carry"));
    }
  });
});
