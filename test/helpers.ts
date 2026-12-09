import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PassThrough } from "node:stream";
import { instructionExcludes } from "../src/claude-instructions.js";
import type { Ctx } from "../src/context.js";
import type { Choice, Prompter } from "../src/prompt.js";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, "..", "..");
export const CLI = join(ROOT, "dist", "cli.js");
const FIXTURES = join(ROOT, "test", "fixtures");
/** Worlds live outside the system temp folder, which roamr treats as a place to ask about. */
const WORLDS = join(ROOT, "build-test", "worlds");

/** A folder holding only `node`, so a roamr installed beside the running Node never reaches a test's PATH. */
function nodeOnlyBin(): string {
  const dir = join(WORLDS, "node-bin");
  mkdirSync(dir, { recursive: true });
  const link = join(dir, "node");
  if (!existsSync(link)) {
    try {
      symlinkSync(process.execPath, link);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  return dir;
}

/** Written into every fake profile; must never show up anywhere else. */
export const CANARY = "CANARY-7f3a9c-do-not-copy";

export interface World {
  home: string;
  cwd: string;
  calls: string;
  launches: string;
  tripwire: string;
  env: NodeJS.ProcessEnv;
}

/** A temporary HOME with a fake claude first on PATH and nothing inherited from the real shell. */
export function makeWorld(extraEnv: NodeJS.ProcessEnv = {}): World {
  mkdirSync(WORLDS, { recursive: true });
  const home = mkdtempSync(join(realpathSync(WORLDS), "home-"));
  assert.ok(home.includes("/build-test/worlds/home-") && home !== realpathSync(process.env.HOME ?? "/"), `refusing to use ${home} as a test HOME`);
  const cwd = join(home, "work", "proj");
  mkdirSync(cwd, { recursive: true });
  const w = {
    home,
    cwd,
    calls: join(home, ".calls.jsonl"),
    launches: join(home, ".launches.jsonl"),
    tripwire: join(home, ".tripwire"),
  };
  return {
    ...w,
    env: {
      HOME: home,
      PATH: `${join(FIXTURES, "bin")}:${nodeOnlyBin()}:/usr/bin:/bin`,
      SHELL: "/bin/zsh",
      TZ: "America/New_York",
      FAKE_CLAUDE_CALLS: w.calls,
      FAKE_CLAUDE_LOG: w.launches,
      FAKE_TRIPWIRE: w.tripwire,
      NODE_OPTIONS: `--import=${pathToFileURL(join(FIXTURES, "no-network.mjs")).href}`,
      ...extraEnv,
    },
  };
}

export interface AuthFixture {
  email?: string;
  subscriptionType?: string;
  authMethod?: string;
}

/** A profile folder, signed in unless `auth` is null, with canary login files. */
export function addProfile(w: World, name: string, auth: AuthFixture | null = { email: `${name}@example.com`, subscriptionType: "max" }): string {
  const dir = join(w.home, name === "me" ? ".claude" : `.claude-${name}`);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ token: CANARY }));
  writeFileSync(join(dir, "sessions", `99999.${"ab".repeat(8)}.key`), JSON.stringify({ peerToken: CANARY }));
  if (auth !== null) writeFileSync(join(dir, "fake-auth.json"), JSON.stringify(auth));
  return dir;
}

/** Writes the settings.json that setup leaves in a fully configured Claude profile. */
export function addExcludes(w: World, name: string): string {
  const path = join(w.home, `.claude-${name}`, "settings.json");
  writeFileSync(path, JSON.stringify({ claudeMdExcludes: instructionExcludes({ home: w.home, platform: process.platform }) }, null, 2) + "\n");
  return path;
}

export function writeList(w: World, lines: string[]): void {
  const dir = join(w.home, ".config", "roamr");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "profiles"), `${lines.join("\n")}\n`);
}

export function encode(path: string): string {
  return path.replace(/[^A-Za-z0-9]/g, "-");
}

export const ID1 = "11111111-1111-4111-8111-111111111111";
export const ID2 = "22222222-2222-4222-8222-222222222222";

export interface SessionFixture {
  prompts?: string[];
  title?: string;
  ageMs?: number;
  extra?: string[];
  subagents?: number;
  checkpoints?: number;
  cwd?: string;
  folder?: string;
}

export function transcript(id: string, cwd: string, f: SessionFixture): string {
  const lines = (f.prompts ?? ["Fix the login bug"]).flatMap((p, i) => [
    JSON.stringify({ type: "user", message: { role: "user", content: p }, cwd, sessionId: id, uuid: `u${i}` }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] }, cwd, sessionId: id }),
  ]);
  if (f.title !== undefined) lines.push(JSON.stringify({ type: "custom-title", customTitle: f.title, sessionId: id }));
  return `${[...lines, ...(f.extra ?? [])].join("\n")}\n`;
}

/** A session transcript, with optional subagent files and checkpoints, in one profile. */
export function addSession(w: World, profile: string, id: string, f: SessionFixture = {}): string {
  const dir = join(w.home, profile === "me" ? ".claude" : `.claude-${profile}`);
  const cwd = f.cwd ?? w.cwd;
  const projectDir = join(dir, "projects", f.folder ?? encode(cwd));
  mkdirSync(projectDir, { recursive: true });
  const file = join(projectDir, `${id}.jsonl`);
  writeFileSync(file, transcript(id, cwd, f), { mode: 0o600 });
  for (let i = 0; i < (f.subagents ?? 0); i++) {
    mkdirSync(join(projectDir, id, "subagents"), { recursive: true });
    writeFileSync(join(projectDir, id, "subagents", `agent-${i}.jsonl`), "{}\n");
  }
  for (let i = 0; i < (f.checkpoints ?? 0); i++) {
    mkdirSync(join(dir, "file-history", id), { recursive: true });
    writeFileSync(join(dir, "file-history", id, `hash${i}@v1`), `checkpoint ${i}\n`);
  }
  const when = new Date(Date.now() - (f.ageMs ?? 60_000));
  utimesSync(file, when, when);
  return file;
}

export interface Result {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export function run(w: World, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Result {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: opts.cwd ?? w.cwd,
    env: { ...w.env, ...opts.env },
    encoding: "utf8",
    timeout: 60_000,
  });
  assertNoLeaks(w, `${r.stdout}${r.stderr}`);
  return { code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr };
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

/** Fails when the keychain tool ran or a canary escaped its own login file. */
export function assertNoLeaks(w: World, output: string): void {
  assert.ok(!existsSync(w.tripwire), `the security tool was called: ${existsSync(w.tripwire) ? readFileSync(w.tripwire, "utf8") : ""}`);
  assert.ok(!output.includes(CANARY), "a canary appeared in roamr's output");
  for (const file of walk(w.home)) {
    if (file.endsWith(".credentials.json") || file.endsWith(".key")) continue;
    if (statSync(file).size > 5_000_000) continue;
    assert.ok(!readFileSync(file, "utf8").includes(CANARY), `a canary was copied into ${file}`);
  }
  const allowed = new RegExp(`^${w.home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.claude[^/]*/(\\.credentials\\.json|sessions/99999\\.[a-f]+\\.key)$`);
  for (const file of walk(w.home).filter((f) => f.endsWith(".credentials.json") || f.endsWith(".key"))) {
    assert.ok(allowed.test(file), `login file in an unexpected place: ${file}`);
  }
}

export function launches(w: World): Array<{ args: string[]; configDir: string | null }> {
  if (!existsSync(w.launches)) return [];
  return readFileSync(w.launches, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; configDir: string | null });
}

export function calls(w: World): Array<{ args: string[]; configDir: string; configDirSet: boolean; cwd: string }> {
  if (!existsSync(w.calls)) return [];
  return readFileSync(w.calls, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; configDir: string; configDirSet: boolean; cwd: string });
}

type Answer = string[] | string | boolean | null;

export interface Asked {
  message: string;
  values: Array<string | null>;
  initial: unknown;
}

/** Answers questions in order and records each question with its choices and default. */
export function scripted(answers: Array<[kind: "multiselect" | "select" | "confirm" | "text", answer: Answer]>): Prompter & { asked: string[]; questions: Asked[] } {
  const asked: string[] = [];
  const questions: Asked[] = [];
  const next = (kind: string, message: string, values: Array<string | null> = [], initial: unknown = undefined): Answer => {
    asked.push(message);
    questions.push({ message, values, initial });
    const item = answers.shift();
    assert.ok(item !== undefined, `unexpected question: ${message}`);
    assert.equal(item[0], kind, `expected a ${item[0]} question, got ${kind}: ${message}`);
    return item[1];
  };
  return {
    asked,
    questions,
    async multiselect(message: string, choices: Choice<string>[], initial: string[]) {
      return next("multiselect", message, choices.map((c) => c.value), initial) as string[];
    },
    async select(message: string, choices: Choice<string | null>[], initial: string | null) {
      return next("select", message, choices.map((c) => c.value), initial) as string | null;
    },
    async confirm(message: string, initial: boolean) {
      return next("confirm", message, [], initial) as boolean;
    },
    async text(message: string, validate: (v: string) => string | undefined) {
      const value = next("text", message) as string;
      assert.equal(validate(value), undefined, `scripted answer '${value}' failed validation`);
      return value;
    },
    note() {},
  };
}

/** An in-process context with captured output, for flows that ask questions. */
export function ctxFor(w: World, prompt: Prompter | null, cwd = w.cwd): Ctx & { out: () => string } {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let text = "";
  stdout.on("data", (d: Buffer) => {
    text += d.toString();
  });
  stderr.on("data", (d: Buffer) => {
    text += d.toString();
  });
  return {
    env: w.env,
    home: w.home,
    cwd: realpathSync(cwd),
    mode: "rich",
    color: false,
    prompt,
    stdout,
    stderr,
    now: Date.now,
    platform: process.platform,
    out: () => text,
  };
}

/** Every path under roamr's config folder with its contents (null for a directory), for whole-tree "nothing changed" checks. `files` lists regular files only and skips the run journal, which undo keeps. */
export function snapshotConfig(w: World, opts: { files?: boolean } = {}): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const root = join(w.home, ".config", "roamr");
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (opts.files === true && entry.name === "runs" && dir === root) continue;
        if (opts.files !== true) out.set(path, null);
        walk(path);
      } else {
        out.set(path, entry.isSymbolicLink() ? `-> ${readlinkSync(path)}` : readFileSync(path, "utf8"));
      }
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}
