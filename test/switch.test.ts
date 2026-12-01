import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { home } from "../src/commands/home.js";
import { switchAccount } from "../src/commands/switch.js";
import { addProfile, addSession, assertNoLeaks, calls, ctxFor, encode, ID1, ID2, launches, makeWorld, ROOT, run, scripted, writeList } from "./helpers.js";
import type { World } from "./helpers.js";

const accountMap = (w: World) => join(w.home, ".config/roamr/switch-accounts.json");

function world() {
  const w = makeWorld();
  addProfile(w, "me");
  addProfile(w, "org", { email: "org@example.com", subscriptionType: "pro" });
  writeList(w, ["me", "org", "!excluded"]);
  const native = join(w.home, ".local/bin/claude");
  mkdirSync(dirname(native), { recursive: true });
  symlinkSync(join(ROOT, "test/fixtures/bin/claude"), native);
  const shims = join(w.home, "wrappers");
  mkdirSync(shims);
  writeFileSync(join(shims, "claude"), "#!/bin/sh\nexit 79\n", { mode: 0o700 });
  w.env.PATH = shims + ":" + w.env.PATH;
  return w;
}

async function enroll(w: World) {
  const ctx = ctxFor(w, scripted([["confirm", true], ["confirm", false]]));
  assert.equal(await switchAccount(ctx, "me"), 0);
}

test("manual Max to Pro to Max keeps one project, transcript and ID and stable aliases", async () => {
  const w = world();
  const file = addSession(w, "me", ID1, { title: "Original conversation" });
  const original = readFileSync(file);
  const context = ctxFor(w, scripted([["confirm", true]]));
  w.env.CLAUDE_CONFIG_DIR = join(w.home, ".claude-org");
  assert.equal(await switchAccount(context, "org", ID1), 0);
  assert.match(context.out(), /me\s+me@example.com/);
  const mapping = readFileSync(accountMap(w), "utf8");
  assert.deepEqual(JSON.parse(mapping), [{ name: "me", email: "me@example.com" }, { name: "org", email: "org@example.com" }]);
  assert.equal(statSync(accountMap(w)).mode & 0o777, 0o600);
  const added = JSON.stringify({ type: "user", sessionId: ID1, message: { role: "user", content: "Pro turn" } }) + "\n";
  const inode = statSync(file).ino;
  appendFileSync(file, added);
  assert.equal(run(w, ["me", ID1]).code, 0);
  assert.equal(run(w, ["switch", "me", ID1]).code, 0);
  assert.equal(statSync(file).ino, inode);
  assert.equal(readFileSync(accountMap(w), "utf8"), mapping);
  assert.deepEqual(launches(w), Array(3).fill({ args: ["--resume", ID1], configDir: null }));
  const loginCalls = calls(w).filter(c => c.args[0] === "auth" && c.args[1] === "login");
  assert.deepEqual(loginCalls.map(c => c.args), ["org", "me"].map(a => ["auth", "login", "--claudeai", "--email", a + "@example.com"]));
  assert.ok(loginCalls.every(c => !c.configDirSet));
  assert.ok(calls(w).every(c => c.cwd === w.cwd));
  assert.ok(calls(w).every(c => !c.configDir.includes("excluded")));
  assert.deepEqual(readFileSync(file), Buffer.concat([original, Buffer.from(added)]));
  assert.equal(existsSync(join(w.home, ".claude-org/projects", encode(w.cwd), ID1 + ".jsonl")), false);
  assertNoLeaks(w, context.out());
});

test("pick an account and conversation by title; offer a fresh conversation only when empty", async () => {
  const w = world();
  await enroll(w);
  assert.deepEqual(launches(w), []);
  assert.equal(await switchAccount(ctxFor(w, scripted([["confirm", true]])), "me"), 0);
  addSession(w, "me", ID1);
  addSession(w, "me", ID2, { title: "Second" });
  const pick = scripted([["select", "org"], ["select", ID2]]);
  const ctx = ctxFor(w, pick);
  assert.equal(await home(ctx), 0, ctx.out());
  assert.deepEqual(launches(w).map(c => c.args), [[], ["--resume", ID2]]);
  assert.equal(run(w, ["switch", "me", "bogus"]).code, 2);
  assert.match(run(w, ["switch", "me", "33333333-3333-4333-8333-333333333333"]).stderr, /no session/);
});

test("declining enrollment, cancelling login, wrong account and failed status never resume", async () => {
  const w = world();
  await assert.rejects(switchAccount(ctxFor(w, scripted([["confirm", false]])), "org"), /cancelled/);
  assert.equal(existsSync(accountMap(w)), false);
  await enroll(w);
  addSession(w, "me", ID1);
  const cancelled = run(w, ["switch", "org", ID1], { env: { FAKE_LOGIN_EXIT: "130" } });
  assert.equal(cancelled.code, 130);
  assert.match(cancelled.stderr, /no session launched/);
  const wrong = run(w, ["switch", "org", ID1], { env: { FAKE_LOGIN_EMAIL: "wrong@example.com" } });
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /expected org@example.com, native Claude reports wrong@example.com/);
  assert.match(run(w, ["switch", "org", ID1], { env: { FAKE_STATUS_EXIT: "3" } }).stderr, /status.*exit 3/);
  assert.deepEqual(launches(w), []);
});

test("refuse alternate credentials and endpoints; a profile named switch still works", async () => {
  const w = world();
  await enroll(w);
  addSession(w, "me", ID1);
  for (const [name, value] of Object.entries({
    ANTHROPIC_AUTH_TOKEN: "fake", ANTHROPIC_API_KEY: "fake", CLAUDE_CODE_OAUTH_TOKEN: "fake", ANTHROPIC_BASE_URL: "http://gateway.invalid",
    CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_PROFILE: "console", ANTHROPIC_CUSTOM_HEADERS: "X-Trace: fake",
  })) {
    const r = run(w, ["switch", "org", ID1], { env: { [name]: value } });
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes(name));
  }
  const authFile = join(w.home, ".claude/fake-auth.json");
  const original = readFileSync(authFile, "utf8");
  for (const patch of [{ apiProvider: "bedrock" }, { authMethod: "api_key" }, { configDirectory: w.home }]) {
    writeFileSync(authFile, JSON.stringify({ ...JSON.parse(original), ...patch }));
    assert.match(run(w, ["switch", "org", ID1]).stderr, /must report a first-party/);
  }
  writeFileSync(authFile, original);
  writeList(w, ["me", "org", "switch"]);
  addProfile(w, "switch");
  assert.match(run(w, ["switch", "--help"]).stdout, /native Claude login/);
  assert.match(run(w, ["--switch", "--help"]).stdout, /native Claude login/);
  assert.deepEqual(run(w, ["__complete", "words", "switch"]).stdout.trim().split("\n"), [ID1]);
  assert.deepEqual(run(w, ["__complete", "words", "--switch"]).stdout.trim().split("\n"), ["me", "org", "switch"]);
  assert.deepEqual(run(w, ["__complete", "words", "--switch", "me"]).stdout.trim().split("\n"), [ID1]);
  assert.deepEqual(launches(w), []);
  const ctx = ctxFor(w, scripted([["confirm", true]]));
  assert.equal(await switchAccount(ctx, "switch", ID1), 0);
  assert.equal(run(w, ["switch", ID1]).code, 0);
  assert.equal(run(w, ["switch", ID1], { env: { ANTHROPIC_CUSTOM_HEADERS: "" } }).code, 0, "an empty ANTHROPIC_CUSTOM_HEADERS is not set");
  assert.equal(launches(w).at(-1)?.configDir, null);
});

test("an occupied conversation uses in-session instructions; unrelated agents keep running", async () => {
  const w = world();
  await enroll(w);
  addSession(w, "me", ID1);
  addSession(w, "me", ID2);
  const owner = join(w.home, ".claude/sessions", process.pid + ".json");
  writeFileSync(owner, JSON.stringify({ sessionId: ID1 }));
  const live = run(w, ["switch", "org", ID1]);
  assert.equal(live.code, 0);
  assert.match(live.stdout, /\/login.*org@example.com.*\/status/);
  assert.deepEqual(launches(w), []);
  assert.ok(!calls(w).some(c => c.args.includes("login")));
  assert.equal(run(w, ["switch", "org", ID2]).code, 0);
  assert.ok(existsSync(owner));
  assert.deepEqual(launches(w).map(c => c.args), [["--resume", ID2]]);
});

test("overlapping login is refused and session ownership is checked again after login", async () => {
  const w = world();
  await enroll(w);
  addSession(w, "me", ID1);
  const gate = join(w.home, "pause-login");
  writeFileSync(gate, "");
  w.env.FAKE_LOGIN_WAIT = gate;
  const ctx = ctxFor(w, null);
  const first = switchAccount(ctx, "org", ID1);
  try {
    for (let i = 0; i < 250 && !calls(w).some(c => c.args.includes("login")); i++) await delay(20);
    assert.ok(calls(w).some(c => c.args.includes("login")));
    const competing = run(w, ["switch", "me", ID1]);
    assert.equal(competing.code, 1);
    assert.match(competing.stderr, /another switch is active/);
    writeFileSync(join(w.home, ".claude/sessions", process.pid + ".json"), JSON.stringify({ sessionId: ID1 }));
  } finally {
    unlinkSync(gate);
    await first;
  }
  assert.match(ctx.out(), /already running/);
  assert.deepEqual(launches(w), []);
  assert.ok(!existsSync(join(w.home, ".claude/roamr-switch.lock")));
});

test("a live resumed session releases the switch lock for other sessions after registering", async () => {
  const w = world();
  await enroll(w);
  addSession(w, "me", ID1);
  addSession(w, "me", ID2);
  const gate = join(w.home, "hold-session");
  writeFileSync(gate, "");
  const ctx = ctxFor(w, null);
  ctx.env = { ...w.env, FAKE_SESSION_WAIT: gate };
  const first = switchAccount(ctx, "me", ID1);
  try {
    const lock = join(w.home, ".claude/roamr-switch.lock");
    for (let i = 0; i < 250 && (existsSync(lock) || !launches(w).length); i++) await delay(20);
    assert.ok(!existsSync(lock));
    assert.match(run(w, ["switch", "org", ID1]).stdout, /already running/);
    assert.equal(run(w, ["switch", "org", ID2]).code, 0);
    assert.deepEqual(launches(w).map(c => c.args), [["--resume", ID1], ["--resume", ID2]]);
  } finally {
    unlinkSync(gate);
    await first;
  }
});

test("plain account names switch; only explicit carry imports a profile-only session", async () => {
  const w = world();
  await enroll(w);
  const original = addSession(w, "me", ID1);
  addSession(w, "org", ID2);
  const inheritedPath = w.env.PATH?.split(":").slice(1).join(":");
  const copied = join(w.home, ".claude/projects", encode(w.cwd), ID2 + ".jsonl");
  const inode = statSync(original).ino;
  assert.equal(run(w, ["org"]).code, 0);
  assert.deepEqual(launches(w), [{ args: ["--resume", ID1], configDir: null }]);
  assert.equal(statSync(original).ino, inode);
  assert.equal(existsSync(join(w.home, ".claude-org/projects", encode(w.cwd), ID1 + ".jsonl")), false);

  assert.equal(run(w, ["__complete", "words", "org"]).stdout.trim(), ID1);
  assert.deepEqual(run(w, ["__complete", "words", "carry"]).stdout.trim().split("\n"), ["me", "org"]);
  assert.deepEqual(new Set(run(w, ["__complete", "words", "carry", "me"]).stdout.trim().split("\n")), new Set([ID1, ID2]));
  assert.match(run(w, ["me", ID2]).stderr, /roamr carry me/);
  for (const args of [["-y"], ["--from", "org"], ["--", "--model", "opus"]]) {
    const result = run(w, ["me", ID2, ...args]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /roamr carry/);
  }
  assert.equal(run(w, ["carry"]).code, 2);
  assert.equal(launches(w).length, 1);
  assert.equal(existsSync(copied), false);
  const result = run(w, ["carry", "me", ID2], { env: { PATH: inheritedPath } });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(readFileSync(copied), readFileSync(join(w.home, ".claude-org/projects", encode(w.cwd), ID2 + ".jsonl")));
});

test("profile, codex, accounts and list remain bare Claude account names", async () => {
  const w = world();
  for (const name of ["profile", "codex", "accounts", "list"]) addProfile(w, name);
  writeList(w, ["me", "profile", "codex", "accounts", "list"]);
  await enroll(w);
  addSession(w, "me", ID1);
  assert.ok(JSON.parse(run(w, ["accounts", "list", "--json"]).stdout).accounts.some((a: {name: string}) => a.name === "list"));
  assert.equal(run(w, ["__complete", "words", "list"]).stdout.trim(), ID1);
  for (const name of ["profile", "codex", "accounts", "list"]) {
    const r = run(w, [name, ID1]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, new RegExp(name + "@example.com"));
    assert.deepEqual(launches(w).at(-1), { args: ["--resume", ID1], configDir: null });
  }
});

test("default completion hides the accounts and --switch fallbacks unless an account needs them", async () => {
  const menu = (w: World) => new Set(run(w, ["__complete", "words"]).stdout.trim().split("\n"));
  const base = ["carry", "doctor", "help", "init", "list", "status", "switch", "undo", "me", "org"];

  const plain = menu(world());
  for (const item of base) assert.ok(plain.has(item), item);
  assert.equal(plain.has("accounts"), false);
  assert.equal(plain.has("--switch"), false);

  for (const [name, shown, hidden] of [
    ["list", "accounts", "--switch"],
    ["accounts", "accounts", "--switch"],
    ["switch", "--switch", "accounts"],
  ] as const) {
    const w = world();
    addProfile(w, name);
    writeList(w, ["me", "org", name]);
    const items = menu(w);
    assert.ok(items.has(shown), `${name}: ${shown}`);
    assert.equal(items.has(hidden), false, `${name}: ${hidden}`);
    for (const item of [...base, name]) assert.ok(items.has(item), `${name}: ${item}`);
  }
});

test("accounts list and --switch still run when accounts named list or switch exist", async () => {
  const w = world();
  addProfile(w, "list");
  addProfile(w, "switch");
  writeList(w, ["me", "org", "list", "switch"]);
  await enroll(w);
  addSession(w, "me", ID1);
  assert.equal(run(w, ["accounts", "list"]).code, 0);
  assert.deepEqual(run(w, ["__complete", "words", "accounts"]).stdout.trim().split("\n"), ["list"]);
  assert.deepEqual(run(w, ["__complete", "words", "--switch"]).stdout.trim().split("\n"), ["me", "org", "list", "switch"]);
  const r = run(w, ["--switch", "org", ID1]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(launches(w).length, 1);
});

test("bare accounts points to roamr list unless an account is named accounts", async () => {
  const w = world();
  await enroll(w);
  for (const args of [["accounts"], ["accounts", ID1]]) {
    const r = run(w, args);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /roamr list/);
    assert.doesNotMatch(r.stderr, /not enrolled/);
  }
  assert.deepEqual(launches(w), []);
  assert.match(run(w, ["switch", "accounts"]).stderr, /account 'accounts' is not enrolled/);

  const enrolled = world();
  addProfile(enrolled, "accounts");
  writeList(enrolled, ["me", "org", "accounts"]);
  await enroll(enrolled);
  addSession(enrolled, "me", ID1);
  const r = run(enrolled, ["accounts", ID1]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(launches(enrolled).length, 1);
});

test("bare accounts suggests accounts list when an account is named list", async () => {
  const w = world();
  addProfile(w, "list");
  writeList(w, ["me", "org", "list"]);
  await enroll(w);
  const r = run(w, ["accounts"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /roamr accounts list/);
  assert.deepEqual(launches(w), []);
});
