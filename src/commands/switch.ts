import { accessSync, constants, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authStatus, profileEnv, requireSupportedClaude, runInteractive, type AuthStatus } from "../claude.js";
import { checkEnvironment } from "../carry.js";
import { writeAtomic } from "../changes.js";
import { assertSupportedPlatform, errorCode, errorMessage, RoamrError, UsageError, type Ctx } from "../context.js";
import { ago, line } from "../output.js";
import { ME, profileDir, roamrHome, SESSION_ID } from "../paths.js";
import { requireList } from "../profiles.js";
import { findRunning, findSessions, registered, sessionTitle } from "../sessions.js";
import { readOrNull } from "../shell.js";

type Account = { name: string; email: string };

function usableEmail(email: unknown): email is string {
  return typeof email === "string" && /^[^\s@\p{C}]+@[^\s@\p{C}]+$/u.test(email);
}

function readAccounts(path: string): Account[] {
  const text = readOrNull(path);
  if (text === null) return [];
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new RoamrError(`invalid JSON in ${path}: ${errorMessage(e)}`);
  }
  const isAccount = (a: unknown): a is Account => typeof a === "object" && a !== null &&
    "name" in a && typeof a.name === "string" && "email" in a && usableEmail(a.email);
  if (!Array.isArray(data) || !data.every(isAccount) || new Set(data.map(a => a.name)).size !== data.length) {
    throw new RoamrError(`invalid account names or emails in ${path}; check the saved switch mapping`);
  }
  return data;
}

export async function inspectNativeAccount(ctx: Ctx, native: string, name: string): Promise<AuthStatus> {
  const status = await authStatus(ctx, name, profileEnv(ctx, name), native);
  if (status.loggedIn && (status.authMethod !== "claude.ai" || status.apiProvider !== "firstParty" ||
      !status.configDirectory || realpathSync(status.configDirectory) !== realpathSync(profileDir(ctx, name)))) {
    throw new RoamrError(`native Claude for '${name}' must report a first-party claude.ai login in ${profileDir(ctx, name)}; check /status and provider settings`);
  }
  return status;
}

async function accountChoices(ctx: Ctx, native: string, included: string[]): Promise<Account[]> {
  const path = join(roamrHome(ctx), "switch-accounts.json");
  const saved = readAccounts(path);
  const missing = included.filter(name => !saved.some(a => a.name === name));
  const additions: Account[] = [];
  for (const name of missing) {
    const { email, loggedIn } = await inspectNativeAccount(ctx, native, name);
    if (!loggedIn || !usableEmail(email)) throw new RoamrError(`sign in to '${name}' with native Claude before setting up its account name`);
    additions.push({ name, email });
  }
  const accounts = [...saved, ...additions];
  const enrolled = accounts.filter(a => included.includes(a.name));
  if (new Set(enrolled.map(a => a.email.toLowerCase())).size !== enrolled.length) {
    throw new RoamrError(`two enrolled account names have the same email; verify each profile's login and the mapping in ${path}`);
  }
  if (additions.length) {
    if (!ctx.prompt) throw new RoamrError("confirm the account mapping in an interactive terminal first");
    for (const a of enrolled) line(ctx, `  ${a.name}  ${a.email}`);
    if (!(await ctx.prompt.confirm("Save these account names for switching in ~/.claude?", false))) {
      throw new RoamrError("account mapping cancelled");
    }
    writeAtomic(path, JSON.stringify(accounts, null, 2) + "\n", 0o600);
  }
  return enrolled;
}

function sessionIsLive(ctx: Ctx, profiles: string[], id: string | null, account: Account): boolean {
  const live = id && findRunning(ctx, profiles, id);
  if (!live) return false;
  if (live.profile !== ME) throw new RoamrError(`session ${id} is running in '${live.profile}'; release it there before resuming it in the default profile`);
  line(ctx, `Session ${id} is already running (${live.detail}). Open its terminal, run /login for ${account.email}, then /status.`);
  return true;
}

async function verifyLogin(ctx: Ctx, native: string, account: Account): Promise<void> {
  const current = await inspectNativeAccount(ctx, native, ME);
  if (current.loggedIn && current.email?.toLowerCase() === account.email.toLowerCase()) return;
  line(ctx, `Signing into ${account.email} for the default profile. Other running sessions may keep their previous account.`);
  const code = await runInteractive(ctx, native, profileEnv(ctx, ME), ["auth", "login", "--claudeai", "--email", account.email]);
  if (code !== 0) throw new RoamrError(`native login to ${account.email} exited ${code}; no session launched`, code);
  const status = await inspectNativeAccount(ctx, native, ME);
  if (!status.loggedIn || status.email?.toLowerCase() !== account.email.toLowerCase()) {
    throw new RoamrError(`expected ${account.email}, native Claude reports ${status.email ?? "no email"}; no session launched`);
  }
}

function nativeBinary(ctx: Ctx): string {
  const path = join(ctx.home, ".local", "bin", "claude");
  try {
    const native = realpathSync(path);
    if (native === join(ctx.home, ".local/share/cc-shim/claude")) {
      throw new RoamrError(`${path} points to cc-shim; restore the native Claude install before switching`);
    }
    accessSync(native, constants.X_OK);
    return native;
  } catch (e) {
    throw new RoamrError(`cannot run native Claude at ${path}: ${errorMessage(e)}`);
  }
}

export const NATIVE_PROVIDER_VARS = ["ANTHROPIC_BASE_URL", "ANTHROPIC_PROFILE", "ANTHROPIC_FEDERATION_RULE_ID",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS"];

export function checkNativeEnvironment(ctx: Ctx): void {
  checkEnvironment(ctx);
  if (ctx.env.ANTHROPIC_CUSTOM_HEADERS) {
    throw new RoamrError("ANTHROPIC_CUSTOM_HEADERS is set and may carry authentication; unset it before switching");
  }
  for (const name of NATIVE_PROVIDER_VARS) {
    if (ctx.env[name]) throw new RoamrError(`${name} overrides native account selection; unset it before switching`);
  }
}

export async function switchAccount(ctx: Ctx, target?: string, requested?: string): Promise<number> {
  assertSupportedPlatform(ctx, "switch");
  checkNativeEnvironment(ctx);
  const { included } = requireList(ctx);
  if (!included.includes(ME)) throw new RoamrError("opt in 'me' with roamr init before using it for account switching");
  if (target !== undefined && !included.includes(target)) throw new UsageError(`account '${target}' is not enrolled`);
  if (requested !== undefined && !SESSION_ID.test(requested)) throw new UsageError(`'${requested}' is not a full session ID`);
  const native = nativeBinary(ctx);
  await requireSupportedClaude(ctx, "switch", native);
  const env = profileEnv(ctx, ME);
  // All XDG configurations switch the same native login.
  const lock = join(profileDir(ctx, ME), "roamr-switch.lock");
  mkdirSync(profileDir(ctx, ME), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(lock, String(process.pid) + "\n", { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (errorCode(e) !== "EEXIST") throw e;
    throw new RoamrError(`another switch is active or was interrupted; see ${lock} for its PID`);
  }

  let locked = true;
  const release = () => {
    if (locked) {
      unlinkSync(lock);
      locked = false;
    }
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    const accounts = await accountChoices(ctx, native, included);
    if (target === undefined) {
      if (!ctx.prompt) throw new UsageError("choose an account in a terminal or pass its name to roamr switch");
      target = await ctx.prompt.select("Switch the default profile to which account?",
        accounts.map(a => ({ value: a.name, label: a.name, hint: a.email })), null) ?? undefined;
      if (target === undefined) return 0;
    }
    const account = accounts.find(a => a.name === target);
    if (!account) throw new UsageError(`unknown account '${target}'`);

    const sessions = findSessions(ctx, [ME], requested);
    let id: string | null;
    if (requested !== undefined) {
      id = requested;
      if (!sessions.some(s => s.id === requested)) {
        if (sessionIsLive(ctx, included, requested, account)) return 0;
        throw new RoamrError(`no session ${requested} in the default profile for ${ctx.cwd}; if it is in another profile, use roamr carry me ${requested}`);
      }
    } else if (sessions.length === 1 && sessions[0]) {
      id = sessions[0].id;
    } else if (sessions.length > 1) {
      if (!ctx.prompt) throw new UsageError("pass a session ID or choose a conversation in a terminal");
      id = await ctx.prompt.select("Resume which conversation?", [
        { value: null, label: "Cancel" },
        ...sessions.map(s => ({
          value: s.id, label: (sessionTitle(s.newest) ?? "(untitled)").slice(0, 60),
          hint: `${ago(ctx.now() - s.newest.mtimeMs)} · ${s.id.slice(0, 8)}`,
        })),
      ], null);
      if (id === null) return 0;
    } else {
      id = null;
      if (!ctx.prompt) throw new RoamrError(`no conversation in ${ctx.cwd}; run in a terminal to start one`);
      if (!(await ctx.prompt.confirm("Start a new conversation in this project?", true))) return 0;
    }

    if (sessionIsLive(ctx, included, id, account)) return 0;
    await verifyLogin(ctx, native, account);
    if (sessionIsLive(ctx, included, id, account)) return 0;
    if (id && !findSessions(ctx, [ME], id).some(s => s.id === id)) {
      throw new RoamrError(`session ${id} disappeared before resume; no session launched`);
    }
    line(ctx, `Starting ${id ?? "a new conversation"} as ${account.email} in the default profile.`);
    return await runInteractive(ctx, native, env, id === null ? [] : ["--resume", id], pid => {
      // A second switch must wait until native Claude registers this launch or exits.
      timer = setInterval(() => {
        try {
          if (!registered(ctx, ME, pid, id)) return;
          release();
          clearInterval(timer);
        } catch (e) {
          clearInterval(timer);
          ctx.stderr.write(`Cannot verify session registration for PID ${pid}; holding the switch lock until exit: ${errorMessage(e)}\n`);
        }
      }, 150);
      timer.unref();
    });
  } finally {
    clearInterval(timer);
    release();
  }
}
