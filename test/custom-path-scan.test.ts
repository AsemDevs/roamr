import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { scanCustomPaths, type CustomPath, type ScanFs, type ScanSkipped } from "../src/custom-paths.js";
import { claudeAdapter } from "../src/onboard-claude.js";
import { codexAdapter } from "../src/onboard-codex.js";
import { withBlock } from "../src/shell.js";
import { CLI, ROOT, addProfile, assertNoLeaks, ctxFor, makeWorld, run } from "./helpers.js";
import type { World } from "./helpers.js";

interface Scan {
  custom: CustomPath[];
  customSkipped: ScanSkipped[];
}

const KEYS = {
  neighbour: "sk-ant-test-NEIGHBOUR-1111",
  aliasLine: "sk-ant-test-ALIASLINE-2222",
  unresolved: "sk-ant-test-UNRESOLVED-3333",
  wrapper: "sk-ant-test-WRAPPER-4444",
  wrapperLine: "sk-ant-test-WRAPPERLINE-5555",
};

function write(path: string, text: string | Buffer, mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
  return path;
}

function wrapper(w: World, name: string, text: string | Buffer): string {
  return write(join(w.home, "bin", name), text, 0o755);
}

function withBin(w: World): void {
  w.env.PATH = `${join(w.home, "bin")}:${w.env.PATH}`;
}

/** Runs list --scan as text and JSON; fails if any planted key reaches stdout or stderr. */
function scan(w: World, args: string[] = ["list", "--scan"], runner = run): { text: string; json: Scan } {
  const text = runner(w, args);
  const json = runner(w, [...args, "--json"]);
  for (const r of [text, json]) {
    assert.equal(r.code, 0, r.stderr);
    for (const key of Object.values(KEYS)) {
      assert.ok(!r.stdout.includes(key) && !r.stderr.includes(key), `${key} reached the output`);
    }
  }
  return { text: text.stdout, json: JSON.parse(json.stdout) as Scan };
}

function bySource(json: Scan, file: string, line: number): CustomPath | undefined {
  return json.custom.find(c => c.source === `${file}:${line}`);
}

test("--scan reports alias and PATH-wrapper profiles and never prints a planted key", () => {
  const w = makeWorld();
  withBin(w);
  mkdirSync(join(w.home, "accts/w2"), { recursive: true });
  mkdirSync(join(w.home, "accts/cx"), { recursive: true });
  const rc = write(join(w.home, ".zshrc"), [
    `export ANTHROPIC_API_KEY=${KEYS.neighbour}`,
    `alias w2='ANTHROPIC_API_KEY=${KEYS.aliasLine} CLAUDE_CONFIG_DIR=~/accts/w2 claude'`,
    `alias bad='CLAUDE_CONFIG_DIR=$X${KEYS.unresolved} claude'`,
    "",
  ].join("\n"));
  const cx = wrapper(w, "codex-cx", [
    "#!/bin/sh",
    `# OPENAI_API_KEY=${KEYS.wrapper}`,
    `export OPENAI_API_KEY=${KEYS.wrapper}`,
    `OPENAI_API_KEY=${KEYS.wrapperLine} CODEX_HOME="$HOME/accts/cx" exec codex "$@"`,
    "",
  ].join("\n"));
  const { text, json } = scan(w);
  assert.deepEqual(bySource(json, rc, 2), { agent: "claude", command: "w2", folder: join(w.home, "accts/w2"), source: `${rc}:2`, status: "custom", sameAs: null, reason: null });
  assert.deepEqual(bySource(json, rc, 3), { agent: "claude", command: "bad", folder: null, source: `${rc}:3`, status: "unresolved", sameAs: null, reason: "not a literal path" });
  assert.deepEqual(bySource(json, cx, 4), { agent: "codex", command: "codex-cx", folder: join(w.home, "accts/cx"), source: `${cx}:4`, status: "custom", sameAs: null, reason: null });
  assert.equal(json.custom.length, 3);
  assert.deepEqual(json.customSkipped, []);
  assert.match(text, /Custom paths \(--scan; reported only, roamr cannot manage these yet\)/);
  assert.match(text, /claude {2}w2 +~\/accts\/w2 +~\/\.zshrc:2 +custom/);
  assert.match(text, /claude {2}bad +— +~\/\.zshrc:3 +unresolved: not a literal path/);
  assert.match(text, /codex {3}codex-cx +~\/accts\/cx +~\/bin\/codex-cx:4 +custom/);
  assert.match(text, /Not read: shell functions, conditionals, sourced files, per-directory tools\./);
  const accounts = scan(w, ["accounts", "list", "--scan"]);
  assert.deepEqual(accounts.json.custom, json.custom);
});

test("values a shell would have to evaluate, or that name no folder, are unresolved without the value", () => {
  const w = makeWorld();
  mkdirSync(join(w.home, "p"));
  writeFileSync(join(w.home, "file"), "");
  const values = [
    "$OTHER/p", "$(echo ~/p)", "`echo ~/p`", "~/missing", "~/file", '"$HOME"/p', '"$HOME/p\\"x"',
    "'~/p'", "'$HOME/p'", '"~/p"', "relative/p", "~/p/../p", "${HOME:-/x}/p", "",
  ];
  const alias = (v: string, i: number) => v.includes("'") ? `alias u${i}="CLAUDE_CONFIG_DIR=${v} claude"` : `alias u${i}='CLAUDE_CONFIG_DIR=${v} claude'`;
  const rc = write(join(w.home, ".zshrc"), values.map(alias).join("\n") + "\n");
  const { json } = scan(w);
  values.forEach((_, i) => {
    const item = bySource(json, rc, i + 1);
    assert.ok(item, `line ${i + 1}`);
    assert.equal(item.status, "unresolved", `line ${i + 1}`);
    assert.equal(item.folder, null);
    assert.ok(["not a literal path", "folder does not exist", "not a folder", "not passed directly to claude"].includes(item.reason ?? ""), `line ${i + 1}: ${item.reason}`);
  });
  assert.equal(bySource(json, rc, 4)?.reason, "folder does not exist");
  assert.equal(bySource(json, rc, 5)?.reason, "not a folder");
});

test("an alias whose quoting continues past its first closing quote is unresolved, never partly read", () => {
  const w = makeWorld();
  mkdirSync(join(w.home, "p"));
  const rc = write(join(w.home, ".zshrc"), [
    `alias a='claude; CLAUDE_CONFIG_DIR=~/p'\\''${KEYS.unresolved}'`,
    `alias b='CLAUDE_CONFIG_DIR=~/p claude`,
    `alias c="CLAUDE_CONFIG_DIR=~/p \\"${KEYS.unresolved}\\" claude"`,
    `alias d='CLAUDE_CONFIG_DIR=~/p claude' # comment`,
    `alias e="echo \\"$CLAUDE_CONFIG_DIR\\""`,
    "",
  ].join("\n"));
  const { json } = scan(w);
  assert.deepEqual(json.custom.map(c => [c.source, c.status, c.folder]), [
    [`${rc}:1`, "unresolved", null],
    [`${rc}:2`, "unresolved", null],
    [`${rc}:3`, "unresolved", null],
    [`${rc}:4`, "custom", join(w.home, "p")],
  ]);
});

test("literal folders resolve in every accepted spelling", () => {
  const w = makeWorld();
  const dir = join(w.home, "p");
  mkdirSync(dir);
  const values = ["~/p", "$HOME/p", "${HOME}/p", '"$HOME/p"', '"${HOME}/p"', `${dir}`, `"${dir}"`];
  const rc = write(join(w.home, ".zshrc"), values.map((v, i) => `alias ok${i}='CLAUDE_CONFIG_DIR=${v} claude'`).join("\n") + "\n" +
    `alias dq="CLAUDE_CONFIG_DIR=$HOME/p claude"\n`);
  const { json } = scan(w);
  for (let i = 1; i <= values.length + 1; i++) assert.equal(bySource(json, rc, i)?.folder, dir, `line ${i}`);
});

test("an unreadable startup file is skipped by path and error code", { skip: process.getuid?.() === 0 ? "root reads any file" : false }, () => {
  const w = makeWorld();
  w.env.SHELL = "/bin/bash";
  mkdirSync(join(w.home, "p"));
  const rc = write(join(w.home, ".bashrc"), `export ANTHROPIC_API_KEY=${KEYS.neighbour}\nalias p='CLAUDE_CONFIG_DIR=~/p claude'\n`);
  const profile = write(join(w.home, ".profile"), "alias q='CLAUDE_CONFIG_DIR=~/p claude'\n");
  chmodSync(rc, 0o000);
  let output = "";
  const raw = (world: World, args: string[]) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: world.cwd, env: world.env, encoding: "utf8" });
    output += r.stdout + r.stderr;
    return { code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr };
  };
  try {
    const { text, json } = scan(w, ["list", "--scan"], raw);
    assert.deepEqual(json.customSkipped, [{ path: rc, reason: "cannot be read (EACCES)" }]);
    assert.deepEqual(json.custom.map(c => c.source), [`${profile}:1`]);
    assert.match(text, /skipped ~\/\.bashrc: cannot be read \(EACCES\)/);
  } finally {
    chmodSync(rc, 0o644);
  }
  assertNoLeaks(w, output);
});

test("oversized and binary wrappers are skipped silently; one just under the cap is parsed", () => {
  const w = makeWorld();
  withBin(w);
  mkdirSync(join(w.home, "p"));
  const body = "CLAUDE_CONFIG_DIR=~/p exec claude\n";
  const pad = (size: number) => "#!/bin/sh\n" + "#".repeat(size - 10 - body.length - 1) + "\n" + body;
  const under = wrapper(w, "claude-under", pad(64 * 1024 - 1));
  wrapper(w, "claude-over", pad(64 * 1024 + 1));
  wrapper(w, "claude-bin", Buffer.concat([Buffer.from("#!/bin/sh\n\0\n"), Buffer.from(`${KEYS.wrapper}\n${body}`)]));
  const { json } = scan(w);
  assert.deepEqual(json.custom.map(c => c.command), ["claude-under"]);
  assert.equal(json.custom[0]?.source, `${under}:3`);
  assert.deepEqual(json.customSkipped, []);
});

test("folders of known profiles and roamr's own launchers show as the same folder, never a new profile", () => {
  const w = makeWorld();
  withBin(w);
  mkdirSync(join(w.home, "bin"));
  symlinkSync(join(ROOT, "test/fixtures/fake-codex.cjs"), join(w.home, "bin", "codex"));
  addProfile(w, "x");
  mkdirSync(join(w.home, ".codex-y"));
  const ctx = ctxFor(w, null);
  const claudeLauncher = write(join(w.home, ".local/bin/claude-x"), claudeAdapter.launcher(ctx, "x"), 0o755);
  const codexLauncher = write(join(w.home, ".local/bin/codex-y"), codexAdapter.launcher(ctx, "y"), 0o755);
  w.env.PATH = `${join(w.home, ".local/bin")}:${w.env.PATH}`;
  const rc = write(join(w.home, ".zshrc"), 'alias x2="CLAUDE_CONFIG_DIR=$HOME/.claude-x claude"\n');
  const shadow = wrapper(w, "claude", "#!/bin/sh\nCLAUDE_CONFIG_DIR=~/.claude-x exec /usr/local/bin/claude \"$@\"\n");
  const { text, json } = scan(w);
  const same = (source: string) => json.custom.find(c => c.source.startsWith(source + ":"));
  assert.deepEqual([same(claudeLauncher)?.status, same(claudeLauncher)?.sameAs], ["same-folder", "x"]);
  assert.deepEqual([same(codexLauncher)?.status, same(codexLauncher)?.sameAs, same(codexLauncher)?.agent], ["same-folder", "y", "codex"]);
  assert.deepEqual([same(rc)?.status, same(rc)?.sameAs], ["same-folder", "x"]);
  assert.deepEqual([same(shadow)?.status, same(shadow)?.reason], ["same-folder", "also replaces the claude roamr runs"]);
  assert.ok(json.custom.every(c => c.status === "same-folder"), JSON.stringify(json.custom));
  assert.match(text, /claude-x +~\/\.claude-x +~\/\.local\/bin\/claude-x:\d+ +same folder as x/);
  assert.match(text, /same folder as x: also replaces the claude roamr runs/);
});

test("line numbers count from the original file, and roamr's own block is not read", () => {
  const w = makeWorld();
  mkdirSync(join(w.home, "p"));
  const block = withBlock("", ["alias inblock='CLAUDE_CONFIG_DIR=~/p claude'", "alias claude-a='CLAUDE_CONFIG_DIR=\"$HOME/p\" claude'"]);
  const rc = write(join(w.home, ".zshrc"), "# top\n" + block + "\nalias after='CLAUDE_CONFIG_DIR=~/p claude'\n");
  const { json } = scan(w);
  const lines = ("# top\n" + block).split("\n").length + 1;
  assert.deepEqual(json.custom.map(c => [c.command, c.source]), [["after", `${rc}:${lines}`]]);
});

test("PATH entries are read once each; empty, relative and missing entries are skipped", () => {
  const w = makeWorld();
  mkdirSync(join(w.home, "p"));
  const bin = join(w.home, "bin");
  wrapper(w, "claude-p", "#!/bin/sh\nCLAUDE_CONFIG_DIR=~/p exec claude\n");
  symlinkSync(bin, join(w.home, "bin-link"));
  write(join(w.cwd, "claude-evil"), "#!/bin/sh\nCLAUDE_CONFIG_DIR=~/p exec claude\n", 0o755);
  write(join(w.cwd, "rel", "claude-rel"), "#!/bin/sh\nCLAUDE_CONFIG_DIR=~/p exec claude\n", 0o755);
  const many = Array.from({ length: 200 }, (_, i) => join(w.home, `missing-${i}`));
  w.env.PATH = [bin, "", ".", "rel", bin, join(w.home, "bin-link"), ...many, `${bin}/`, w.env.PATH].join(":");
  const { json } = scan(w);
  assert.deepEqual(json.custom.map(c => c.command), ["claude-p"]);
  assert.deepEqual(json.customSkipped, []);
});

test("plain list neither reads nor reports the scan sources", () => {
  const w = makeWorld();
  withBin(w);
  addProfile(w, "x");
  mkdirSync(join(w.home, "p"));
  const sources = [
    write(join(w.home, ".zshrc"), `alias p='ANTHROPIC_API_KEY=${KEYS.aliasLine} CLAUDE_CONFIG_DIR=~/p claude'\n`),
    wrapper(w, "claude-p", "#!/bin/sh\nCLAUDE_CONFIG_DIR=~/p exec claude\n"),
  ];
  const plain = () => [run(w, ["list"]), run(w, ["list", "--json"]), run(w, ["accounts", "list"])].map(r => [r.code, r.stdout, r.stderr]);
  const before = plain();
  assert.ok(!String(before[1]?.[1]).includes('"custom"'));
  assert.ok(!String(before[0]?.[1]).includes("Custom paths"));
  for (const s of sources) rmSync(s);
  assert.deepEqual(plain(), before);
});

test("startup files follow the current shell: zsh, bash and fish", () => {
  const w = makeWorld();
  mkdirSync(join(w.home, "p"));
  const zsh = write(join(w.home, ".zshenv"), "alias z='CLAUDE_CONFIG_DIR=~/p claude'\n");
  const bash = write(join(w.home, ".bash_aliases"), "alias b=\"CODEX_HOME=$HOME/p codex\"\n");
  const fish = write(join(w.home, ".config/fish/conf.d/mine.fish"), "alias f 'env CLAUDE_CONFIG_DIR=$HOME/p claude'\n");
  write(join(w.home, ".config/fish/conf.d/roamr.fish"), "alias owned 'env CLAUDE_CONFIG_DIR=$HOME/p claude'\n");
  const sources = (shell: string) => {
    w.env.SHELL = shell;
    return scan(w).json.custom.map(c => [c.command, c.source, c.agent]);
  };
  assert.deepEqual(sources("/bin/zsh"), [["z", `${zsh}:1`, "claude"]]);
  assert.deepEqual(sources("/bin/bash"), [["b", `${bash}:1`, "codex"]]);
  assert.deepEqual(sources("/usr/bin/fish"), [["f", `${fish}:1`, "claude"]]);
  w.env.SHELL = "/bin/tcsh";
  const unknown = scan(w);
  assert.deepEqual(unknown.json.customSkipped, [{ path: null, reason: "shell unknown; startup files not scanned" }]);
  assert.match(unknown.text, /skipped: shell unknown; startup files not scanned/);
});

test("on Windows the scan reports nothing and says it is not supported", () => {
  const w = makeWorld();
  write(join(w.home, ".zshrc"), "alias z='CLAUDE_CONFIG_DIR=~ claude'\n");
  const ctx = { ...ctxFor(w, null), platform: "win32" as const };
  assert.deepEqual(scanCustomPaths(ctx), { custom: [], skipped: [{ path: null, reason: "not supported on Windows" }] });
});

test("whitespace a shell does not split on, and control or format characters, leave the value unresolved", () => {
  const w = makeWorld();
  withBin(w);
  mkdirSync(join(w.home, "p"));
  const chars = { nbsp: " ", vt: "\v", ff: "\f", bom: "﻿", ls: " ", zwsp: "​", esc: "\u001b" };
  const lines = Object.entries(chars).flatMap(([name, c]) => [
    `alias in_${name}='CLAUDE_CONFIG_DIR=~/p${c}${KEYS.unresolved} claude'`,
    `alias after_${name}='CLAUDE_CONFIG_DIR=~/p${c} claude'`,
    `alias quoted_${name}='CLAUDE_CONFIG_DIR="$HOME/p"${c} claude'`,
    `alias before_${name}='${c}CLAUDE_CONFIG_DIR=~/p claude'`,
  ]);
  const rc = write(join(w.home, ".zshrc"), lines.join("\n") + "\n");
  const wrapperFile = wrapper(w, "claude-nbsp", `#!/bin/sh\nCLAUDE_CONFIG_DIR=~/p ${KEYS.wrapperLine} exec claude "$@"\n`);
  const { json } = scan(w);
  lines.forEach((_, i) => {
    const item = bySource(json, rc, i + 1);
    assert.ok(item, `line ${i + 1} is reported`);
    assert.equal(item.status, "unresolved", `line ${i + 1}: ${lines[i]}`);
    assert.equal(item.folder, null);
  });
  assert.equal(bySource(json, wrapperFile, 2)?.status, "unresolved");
  assert.equal(json.custom.length, lines.length + 1);
});

test("only an exported value or a prefix assignment that runs claude or codex counts", () => {
  const w = makeWorld();
  withBin(w);
  mkdirSync(join(w.home, "p"));
  const p = join(w.home, "p");
  const cases: Array<[name: string, text: string, expected: Array<[line: number, status: string, reason: string | null]>]> = [
    ["claude-comment", `#!/bin/sh\nexec claude "$@" # was: CLAUDE_CONFIG_DIR=~/p ${KEYS.wrapper}\n`, []],
    ["claude-if", "#!/bin/sh\nif false; then CLAUDE_CONFIG_DIR=~/p; fi\nexec claude \"$@\"\n", [[2, "unresolved", "not passed directly to claude"]]],
    ["claude-block", "#!/bin/sh\nif [ -d ~/p ]; then\n  export CLAUDE_CONFIG_DIR=~/p\nfi\nexec claude \"$@\"\n", [[3, "unresolved", "not passed directly to claude"]]],
    ["claude-func", "#!/bin/sh\nrun() {\n  CLAUDE_CONFIG_DIR=~/p exec claude \"$@\"\n}\nrun\n", [[3, "unresolved", "not passed directly to claude"]]],
    ["claude-semi", "#!/bin/sh\nCLAUDE_CONFIG_DIR=~/p; exec claude \"$@\"\n", [[2, "unresolved", "not passed directly to claude"]]],
    ["claude-and", "#!/bin/sh\nCLAUDE_CONFIG_DIR=~/p && exec claude \"$@\"\n", [[2, "unresolved", "not passed directly to claude"]]],
    ["claude-pipe", "#!/bin/sh\nCLAUDE_CONFIG_DIR=~/p | claude\n", [[2, "unresolved", "not passed directly to claude"]]],
    ["claude-other", "#!/bin/sh\nCLAUDE_CONFIG_DIR=~/p exec codex\n", [[2, "unresolved", "not passed directly to claude"]]],
    ["claude-norun", "#!/bin/sh\nexport CLAUDE_CONFIG_DIR=~/p\nexec node app.js\n", [[2, "unresolved", "does not run claude"]]],
    ["claude-export", `#!/bin/sh\nexport OPENAI_API_KEY=${KEYS.wrapper} CLAUDE_CONFIG_DIR=~/p\nexec claude "$@" 2>&1\n`, [[2, "custom", null]]],
    ["claude-prefix", `#!/bin/sh\nANTHROPIC_API_KEY=${KEYS.wrapperLine} CLAUDE_CONFIG_DIR=~/p exec claude "$@" >/dev/null 2>&1\n`, [[2, "custom", null]]],
    ["claude-env", "#!/bin/sh\nexec env CLAUDE_CONFIG_DIR=~/p claude \"$@\"\n", [[2, "custom", null]]],
  ];
  const files = cases.map(([name, text]) => wrapper(w, name, text));
  const rc = write(join(w.home, ".zshrc"), [
    "alias a1='CLAUDE_CONFIG_DIR=~/p; claude'",
    "alias a2='CLAUDE_CONFIG_DIR=~/p && claude'",
    "alias a3='CLAUDE_CONFIG_DIR=~/p | claude'",
    "alias a4='export CLAUDE_CONFIG_DIR=~/p'",
    "alias a5='CLAUDE_CONFIG_DIR=~/p claude # CODEX_HOME=~/p'",
    "",
  ].join("\n"));
  const { json } = scan(w);
  cases.forEach(([name, , expected], i) => {
    const rows = json.custom.filter(c => c.source.startsWith(files[i] + ":"));
    assert.deepEqual(rows.map(r => [Number(r.source.slice(r.source.lastIndexOf(":") + 1)), r.status, r.reason]), expected, name);
    for (const r of rows) assert.equal(r.folder, r.status === "custom" ? p : null, name);
  });
  const aliases = json.custom.filter(c => c.source.startsWith(rc + ":"));
  assert.deepEqual(aliases.map(a => [a.command, a.status, a.reason]), [
    ["a1", "unresolved", "not passed directly to claude"],
    ["a2", "unresolved", "not passed directly to claude"],
    ["a3", "unresolved", "not passed directly to claude"],
    ["a4", "unresolved", "does not run claude"],
    ["a5", "custom", null],
  ]);
});

test("a folder or wrapper that disappears mid-scan is skipped by path and code; other errors name the path", () => {
  const w = makeWorld();
  withBin(w);
  mkdirSync(join(w.home, "p"));
  mkdirSync(join(w.home, "q"));
  const rc = write(join(w.home, ".zshrc"), "alias p='CLAUDE_CONFIG_DIR=~/p claude'\nalias q='CLAUDE_CONFIG_DIR=~/q claude'\n");
  const gone = wrapper(w, "claude-gone", "#!/bin/sh\nCLAUDE_CONFIG_DIR=~/q exec claude\n");
  const boom = (code: string) => Object.assign(new Error(`${code} injected`), { code });
  const ctx = ctxFor(w, null);
  for (const code of ["ENOENT", "ELOOP", "EACCES", "EPERM", "ENOTDIR"]) {
    const fs: ScanFs = {
      realpath: ((path: string) => {
        if (path === join(w.home, "p")) throw boom(code);
        return realpathSync(path);
      }) as unknown as typeof realpathSync,
      access: ((path: string, mode?: number) => {
        if (path === gone && code !== "EACCES") throw boom(code);
        accessSync(path, mode);
      }) as typeof accessSync,
    };
    const result = scanCustomPaths(ctx, fs);
    assert.deepEqual(result.custom.map(c => c.command), code === "EACCES" ? ["q", "claude-gone"] : ["q"], code);
    assert.deepEqual(result.skipped, [
      { path: rc, reason: `folder cannot be read (${code})` },
      ...(code === "EACCES" ? [] : [{ path: gone, reason: `cannot be read (${code})` }]),
    ], code);
  }
  const eio: ScanFs = { realpath: realpathSync, access: (() => { throw boom("EIO"); }) as typeof accessSync };
  assert.throws(() => scanCustomPaths(ctx, eio), (e: Error) => e.message.startsWith(`cannot check ${gone}: EIO injected`));
  const realEio: ScanFs = { realpath: (() => { throw boom("EIO"); }) as unknown as typeof realpathSync, access: accessSync };
  assert.throws(() => scanCustomPaths(ctx, realEio), (e: Error) => e.message === `cannot resolve ${join(w.home, "p")}: EIO injected`);
});

test("a startup file over 1 MiB is skipped as the user's own file, without reading it", () => {
  const w = makeWorld();
  mkdirSync(join(w.home, "p"));
  const rc = write(join(w.home, ".zshrc"), `alias p='ANTHROPIC_API_KEY=${KEYS.aliasLine} CLAUDE_CONFIG_DIR=~/p claude'\n`);
  truncateSync(rc, 1024 * 1024 + 1);
  const big = scan(w);
  assert.deepEqual(big.json.custom, []);
  assert.deepEqual(big.json.customSkipped, [{ path: rc, reason: "your startup file is larger than 1 MiB; not read" }]);
  assert.match(big.text, /skipped ~\/\.zshrc: your startup file is larger than 1 MiB; not read/);
  truncateSync(rc, 1024 * 1024);
  assert.equal(scan(w).json.custom[0]?.status, "custom");
});

test("roamr's own launchers under a HOME with an apostrophe are reported, not dropped", () => {
  const base = makeWorld();
  const home = join(base.home, "it's");
  mkdirSync(join(home, "bin"), { recursive: true });
  const w: World = { ...base, home, cwd: home, env: { ...base.env, HOME: home, PATH: `${join(home, ".local/bin")}:${join(home, "bin")}:${base.env.PATH}` } };
  symlinkSync(join(ROOT, "test/fixtures/fake-codex.cjs"), join(home, "bin", "codex"));
  addProfile(w, "x");
  mkdirSync(join(home, ".codex-y"));
  const ctx = ctxFor(w, null);
  const claudeLauncher = write(join(home, ".local/bin/claude-x"), claudeAdapter.launcher(ctx, "x"), 0o755);
  const codexLauncher = write(join(home, ".local/bin/codex-y"), codexAdapter.launcher(ctx, "y"), 0o755);
  const { json } = scan(w);
  const row = (file: string) => json.custom.find(c => c.source.startsWith(file + ":"));
  assert.deepEqual([row(claudeLauncher)?.status, row(claudeLauncher)?.reason], ["unresolved", "not a literal path"]);
  assert.deepEqual([row(codexLauncher)?.status, row(codexLauncher)?.reason, row(codexLauncher)?.agent], ["unresolved", "not a literal path", "codex"]);
});

test("assignments inside shell function bodies are not passed directly, whatever the brace style", () => {
  const w = makeWorld();
  withBin(w);
  mkdirSync(join(w.home, "p"));
  const body = "  CLAUDE_CONFIG_DIR=~/p exec claude \"$@\"";
  const headers: Array<[name: string, lines: string[]]> = [
    ["claude-fn-same", ["function f {"]],
    ["claude-fn-next", ["function f", "{"]],
    ["claude-paren-same", ["f() {"]],
    ["claude-paren-next", ["f()", "{"]],
    ["claude-both-same", ["function g() {"]],
    ["claude-both-next", ["function g()", "{"]],
  ];
  const files = headers.map(([name, header]) => [wrapper(w, name, ["#!/bin/sh", ...header, body, "}", "f \"$@\"", ""].join("\n")), header.length + 2] as const);
  const { json } = scan(w);
  for (const [file, line] of files) {
    assert.deepEqual(json.custom.filter(c => c.source.startsWith(file + ":")).map(c => [c.source, c.status, c.reason]),
      [[`${file}:${line}`, "unresolved", "not passed directly to claude"]], file);
  }
});

test("here-document bodies are text: never assignments, never block ends", () => {
  const w = makeWorld();
  withBin(w);
  mkdirSync(join(w.home, "p"));
  const assign = "CLAUDE_CONFIG_DIR=~/p exec claude \"$@\"";
  const cases: Array<[name: string, lines: string[], expected: Array<[line: number, status: string]>]> = [
    ["claude-hd-plain", ["cat <<EOF", `export K=${KEYS.wrapper}`, assign, "EOF", "exec claude"], []],
    ["claude-hd-dash", ["cat <<-EOF", `\t${assign}`, "\tEOF", "exec claude"], []],
    ["claude-hd-single", ["cat <<'EOF'", assign, "EOF", "exec claude"], []],
    ["claude-hd-double", ["cat << \"EOF\"", assign, "EOF", "exec claude"], []],
    ["claude-hd-after", ["cat <<EOF", "x", "EOF", assign], [[5, "custom"]]],
    ["claude-hd-fi", ["if [ -d ~/p ]; then", "  cat <<EOF", "fi", "EOF", `  ${assign}`, "fi"], [[6, "unresolved"]]],
    ["claude-hd-open", ["cat <<EOF", assign, "fi", assign], []],
    ["claude-hd-tab", ["cat <<EOF", "\tEOF", assign, "EOF", "exec claude"], []],
  ];
  const files = cases.map(([name, lines]) => wrapper(w, name, ["#!/bin/sh", ...lines, ""].join("\n")));
  const { json } = scan(w);
  cases.forEach(([name, , expected], i) => {
    const rows = json.custom.filter(c => c.source.startsWith(files[i] + ":"));
    assert.deepEqual(rows.map(r => [Number(r.source.slice(r.source.lastIndexOf(":") + 1)), r.status]), expected, name);
  });
});

test("a variable assigned twice in one command is reported once, with the value the shell uses", () => {
  const w = makeWorld();
  withBin(w);
  mkdirSync(join(w.home, "p"));
  mkdirSync(join(w.home, "q"));
  const prefix = wrapper(w, "claude-twice", "#!/bin/sh\nCLAUDE_CONFIG_DIR=~/p CLAUDE_CONFIG_DIR=~/q exec claude \"$@\"\n");
  const exported = wrapper(w, "claude-twice-export", "#!/bin/sh\nexport CLAUDE_CONFIG_DIR=~/p CLAUDE_CONFIG_DIR=~/q\nexec claude\n");
  const rc = write(join(w.home, ".zshrc"), "alias t='CLAUDE_CONFIG_DIR=~/q CLAUDE_CONFIG_DIR=~/p claude'\n");
  const { json } = scan(w);
  const rows = (file: string) => json.custom.filter(c => c.source.startsWith(file + ":")).map(c => c.folder);
  assert.deepEqual(rows(prefix), [join(w.home, "q")]);
  assert.deepEqual(rows(exported), [join(w.home, "q")]);
  assert.deepEqual(rows(rc), [join(w.home, "p")]);
});

test("a known profile folder that cannot be resolved is skipped by path and code; other errors name the path", () => {
  const w = makeWorld();
  addProfile(w, "x");
  mkdirSync(join(w.home, "p"));
  write(join(w.home, ".zshrc"), "alias p='CLAUDE_CONFIG_DIR=~/p claude'\n");
  const dir = join(w.home, ".claude-x");
  const boom = (code: string) => Object.assign(new Error(`${code} injected`), { code });
  const failing = (code: string): ScanFs => ({
    realpath: ((path: string) => {
      if (path === dir) throw boom(code);
      return realpathSync(path);
    }) as unknown as typeof realpathSync,
    access: accessSync,
  });
  const ctx = ctxFor(w, null);
  for (const code of ["ENOENT", "ELOOP", "EACCES", "EPERM", "ENOTDIR"]) {
    const result = scanCustomPaths(ctx, failing(code));
    assert.deepEqual(result.skipped, [{ path: dir, reason: `cannot be read (${code})` }], code);
    assert.deepEqual(result.custom.map(c => c.command), ["p"], code);
  }
  assert.throws(() => scanCustomPaths(ctx, failing("EIO")), (e: Error) => e.message === `cannot resolve ${dir}: EIO injected`);
});
