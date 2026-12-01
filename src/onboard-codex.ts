import { desktopVerification, openDesktop, verifyDesktop } from "./desktop.js";
import { execFile, spawn } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, win32 } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { TomlTable } from "smol-toml";
import { editCodexSettings, modelPattern, parseConfig, readCodexFile, type CodexField } from "./codex-settings.js";
import { findOnPath, nativeCommand, runInteractive } from "./claude.js";
import { RoamrError, UsageError, type Ctx } from "./context.js";
import type { Change } from "./changes.js";
import { desktopName, desktopPlan, qualifiedDesktop } from "./onboard-codex-desktop.js";
import { LoginExitError, type RuntimeAdapter, type ReuseItem } from "./onboard-types.js";
import { shQuote } from "./shell.js";
import { version } from "./version.js";
import { cmdLauncher, cmdPath } from "./windows.js";

/** Codex's `-c` value is TOML; Windows gets a literal string so cmd.exe never sees a double quote. */
function fileStore(ctx: Pick<Ctx, "platform">): string[] {
  return ["-c", ctx.platform === "win32" ? "cli_auth_credentials_store='file'" : 'cli_auth_credentials_store="file"'];
}
const conflictingEnv = ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL", "CODEX_SQLITE_HOME"];
const profileName = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

function home(ctx: Ctx, name: string): string {
  return join(ctx.home, name === "me" ? ".codex" : `.codex-${name}`);
}

/** The Windows launcher for a Codex profile: the same refusals as the sh launcher, then Codex with the file store. */
export function codexCmdLauncher(userHome: string, name: string, codex: string): string {
  const guards = conflictingEnv.map(key => ({ name: key, message: `Unset ${key} to use this Codex profile.` }));
  const ctx = { home: userHome };
  return cmdLauncher(guards, "CODEX_HOME", cmdPath(ctx, win32.join(userHome, `.codex-${name}`)), `"${cmdPath(ctx, codex)}" ${fileStore({ platform: "win32" }).join(" ")}`);
}

function binary(ctx: Ctx): string {
  const path = findOnPath(ctx.env, "codex");
  if (!path) throw new RoamrError("Codex is missing from PATH");
  return path;
}

function localFile(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new RoamrError(`expected a private regular file at ${path}; remove the conflicting link or select another profile`);
}

function readConfig(dir: string): { text: string | null; config: TomlTable } {
  const path = join(dir, "config.toml");
  const { text } = readCodexFile(path);
  return { text, config: parseConfig(text, path) };
}

function supportedModel(config: TomlTable): string | null {
  return typeof config.model === "string" && modelPattern.test(config.model) ? config.model : null;
}

function readSources(ctx: Ctx, target: string): ReuseItem[] {
  const items: ReuseItem[] = [];
  for (const entry of readdirSync(ctx.home, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const source = entry.name === ".codex" ? "me" : entry.name.startsWith(".codex-") ? entry.name.slice(7) : "";
    if (!profileName.test(source) || source === target || (source === "me" && entry.name !== ".codex")) continue;
    try {
      const model = supportedModel(readConfig(home(ctx, source)).config);
      if (model) items.push({ source, flag: "copy-setting", value: "model", label: `Use ${model}` });
    } catch (error) {
      if (!(error instanceof RoamrError)) throw error;
      ctx.stderr.write(`roamr: skipping source ${source}: ${error.message}\n`);
    }
  }
  return items.sort((a, b) => a.source.localeCompare(b.source));
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RoamrError("Codex returned an unrecognized account or configuration response");
  return { ...value };
}

async function inspectAccount(ctx: Ctx, dir: string): Promise<string | null> {
  const env = { ...ctx.env, CODEX_HOME: dir };
  const command = nativeCommand(binary(ctx), [...fileStore(ctx), "app-server", "--listen", "stdio://"], env);
  const child = spawn(command.file, command.args, {
    env, cwd: ctx.cwd, stdio: ["pipe", "pipe", "ignore"], windowsVerbatimArguments: command.windowsVerbatimArguments,
  });
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  let id = 0;
  async function request(method: string, params: object): Promise<Record<string, unknown>> {
    child.stdin.write(JSON.stringify({ method, id: ++id, params }) + "\n");
    for (;;) {
      const { done, value } = await replies.next();
      if (done) throw new RoamrError(`Codex closed before answering ${method} for ${dir}`);
      const reply = object(JSON.parse(value));
      if (reply.id !== id) continue;
      if (reply.error) throw new RoamrError(`Codex rejected ${method} for ${dir}; check native workspace and credential requirements`);
      return object(reply.result);
    }
  }
  async function verify(): Promise<string | null> {
    const init = await request("initialize", { clientInfo: { name: "roamr", version: version() }, capabilities: null });
    if (typeof init.codexHome !== "string" || realpathSync(init.codexHome) !== realpathSync(dir)) {
      throw new RoamrError(`native Codex did not confirm the isolated home ${dir}`);
    }
    child.stdin.write('{"method":"initialized","params":{}}\n');
    const { requirements } = await request("configRequirements/read", {});
    if (requirements !== null) {
      const req = object(requirements);
      if (req.cliAuthCredentialsStore != null && req.cliAuthCredentialsStore !== "file") throw new RoamrError("the managed Codex credential store is not qualified for independent Roamr profiles");
      if (Array.isArray(req.allowedLoginMethods) && !req.allowedLoginMethods.includes("chatgpt")) throw new RoamrError("managed Codex policy does not allow ChatGPT sign-in");
      if (req.sqliteHome != null) throw new RoamrError("managed Codex policy specifies an external session database; cannot verify independent history");
    }
    const config = object((await request("config/read", { cwd: ctx.cwd })).config);
    if (config.cli_auth_credentials_store !== "file") throw new RoamrError("native Codex did not confirm the profile-local file credential store");
    if (config.model_provider != null && config.model_provider !== "openai") throw new RoamrError("this Codex configuration selects another model provider; native ChatGPT profile isolation cannot be verified");
    if (config.sqlite_home != null) throw new RoamrError("Codex uses an external session database; cannot verify independent history");
    if (config.forced_login_method != null && config.forced_login_method !== "chatgpt") throw new RoamrError("this Codex profile requires a different login method");
    const { account } = await request("account/read", { refreshToken: false });
    if (account === null) return null;
    const identity = object(account);
    if (identity.type !== "chatgpt" || typeof identity.email !== "string" || !/^[^\s@\p{C}]+@[^\s@\p{C}]+$/u.test(identity.email)) {
      throw new RoamrError(`Codex did not report a ChatGPT account with an email for ${dir}`);
    }
    return identity.email;
  }
  let timer: NodeJS.Timeout | undefined;
  const failure = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RoamrError(`Codex did not verify the login and credential store for ${dir} within 15 seconds`)), 15_000);
    child.once("error", reject);
    child.stdin.once("error", reject);
  });
  try {
    return await Promise.race([verify(), failure]);
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

function checkHistory(path: string): void {
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) checkHistory(join(path, entry));
  } else if (!stat.isFile() || stat.nlink !== 1) {
    throw new RoamrError(`Codex history is linked outside the profile: ${path}`);
  }
}

export function createCodexAdapter(desktopProbe = qualifiedDesktop, launchDesktop = openDesktop): RuntimeAdapter {
  const installations = new WeakMap<Ctx, string>();
  return {
    id: "codex",
    label: "Codex",
    home,
    validateName: name => profileName.test(name) && name !== "me" ? undefined : "choose a short profile name using letters, numbers, hyphens or underscores ('me' is the default home)",
    async detect(ctx) {
      const path = findOnPath(ctx.env, "codex");
      if (!path) return null;
      // Even --version creates helper directories inside a writable CODEX_HOME.
      const env = { ...ctx.env, CODEX_HOME: ctx.platform === "win32" ? "NUL" : "/dev/null" };
      const command = nativeCommand(path, ["--version"], env);
      const result = await promisify(execFile)(command.file, command.args, { env, cwd: ctx.cwd, timeout: 5000, windowsVerbatimArguments: command.windowsVerbatimArguments });
      const match = /^codex-cli (\d+\.\d+\.\d+)$/m.exec(result.stdout);
      if (!match?.[1]) throw new RoamrError("unsupported Codex executable: expected codex-cli and a semantic version from --version");
      const [major, minor, patch] = match[1].split(".").map(Number);
      if (major === 0 && (Number(minor) < 162 || (minor === 162 && Number(patch) < 1))) throw new RoamrError(`Codex ${match[1]} predates the verified account and managed-credential protocol (0.162.1)`);
      installations.set(ctx, match[1]);
      return match[1];
    },
    desktop: (ctx, explain) => desktopProbe(installations.get(ctx) ?? "", explain) !== null,
    desktopName,
    launcher(ctx, name) {
      if (ctx.platform === "win32") return codexCmdLauncher(ctx.home, name, binary(ctx));
      const guard = conflictingEnv.map(key => `if [ -n "\${${key}:-}" ]; then echo "Unset ${key} to use this Codex profile." >&2; exit 1; fi`).join("\n");
      return `#!/bin/sh\n${guard}\nexport CODEX_HOME=${shQuote(home(ctx, name))}\nexec ${shQuote(binary(ctx))} -c 'cli_auth_credentials_store="file"' "$@"\n`;
    },
    async reuse(ctx, target) { return readSources(ctx, target); },
    async plan(ctx, name, item, desktop, _enrolled, previousDesktop = false) {
      const native = desktop ? desktopProbe(installations.get(ctx) ?? "") : null;
      if (desktop && !native) throw new UsageError("Codex desktop identity and restart isolation have not been qualified on this configuration; use CLI only");
      for (const key of conflictingEnv) if (ctx.env[key]) throw new RoamrError(`unset ${key} before using native Codex account onboarding`);
      const dir = home(ctx, name);
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new RoamrError(`Codex profile home must be an independent directory: ${dir}`);
      localFile(join(dir, "auth.json"));
      if (stat) {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith("state_") || entry.name.startsWith("thread_history_") || ["sqlite", "sessions", "session_index.jsonl", "history.jsonl", "archived_sessions"].includes(entry.name)) {
            checkHistory(join(dir, entry.name));
          }
        }
      }
      const { text, config } = readConfig(dir);
      if (config.cli_auth_credentials_store !== undefined && config.cli_auth_credentials_store !== "file") throw new RoamrError(`the credential backend configured in ${dir} is not qualified for independent profiles`);
      const details = [`Credential backend: profile-local file; Codex checks effective managed policy before sign-in`, `Resume: local sessions in ${dir}`];
      const changes: Change[] = [];
      const fields: CodexField[] = [];
      if (item) {
        if (!profileName.test(item.source) || item.source === name || item.flag !== "copy-setting" || item.value !== "model") throw new UsageError("choose a different local Codex profile and --copy-setting model");
        const sourceDir = home(ctx, item.source);
        if (!lstatSync(sourceDir, { throwIfNoEntry: false })?.isDirectory()) throw new RoamrError(`expected an independent Codex source directory at ${sourceDir}`);
        const model = supportedModel(readConfig(sourceDir).config);
        if (!model) throw new UsageError(`source ${item.source} has no supported top-level model preference`);
        const prior = supportedModel(config);
        if (config.model !== undefined && !prior) throw new RoamrError(`destination ${dir} has an unsupported model setting; correct it before importing`);
        details.push(`Copy once: ${item.source} → ${name}, model ${prior ?? "(unset)"} → ${model}. Later edits are independent.`);
        if (model !== prior) fields.push({ key: "model", before: prior, after: model });
      }
      const surface = native ? desktopPlan(ctx, name, dir, native, previousDesktop) : null;
      if (surface && native) {
        changes.push(...surface.changes);
        details.push(desktopVerification(surface.data, native));
        details.push(`Desktop: ${surface.bundle}, private app data at ${surface.data}`);
        if (config.cli_auth_credentials_store === undefined) fields.push({ key: "cli_auth_credentials_store", before: null, after: "file" });
      }
      if (fields.length) {
        const path = join(dir, "config.toml");
        const change = { kind: "codex-settings" as const, path, created: text === null, fields };
        editCodexSettings(text, change, path);
        changes.push(change);
      }
      return {
        details, changes, retainedPaths: surface ? [surface.data] : [],
        async signIn() {
          let email = await inspectAccount(ctx, dir);
          if (!ctx.prompt) return email && surface ? "desktop-pending" : false;
          if (email === null) {
            const code = await runInteractive(ctx, binary(ctx), { ...ctx.env, CODEX_HOME: dir }, [...fileStore(ctx), "login"]);
            if (code !== 0) throw new LoginExitError("Codex", name, code);
            email = await inspectAccount(ctx, dir);
            if (!email) throw new RoamrError(`Codex login returned without a ChatGPT account for ${name}`);
          }
          if (surface && native) return verifyDesktop(ctx, surface, native, email, launchDesktop);
          return ctx.prompt.confirm(`Codex reports ${email}. Did you verify the intended workspace for ${name} in the native sign-in or account menu?`, false);
        },
      };
    },
  };
}

export const codexAdapter = createCodexAdapter();
