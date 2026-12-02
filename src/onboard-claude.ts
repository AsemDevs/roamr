import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, join, win32 } from "node:path";
import { desktopName, desktopPlan, desktopVerification, installedDesktop, openDesktop, verifyDesktop } from "./desktop.js";
import { prepareCarry, unsafeSessionPath } from "./carry.js";
import { DEFAULT_INHERITANCE, profileSettingsChange } from "./claude-instructions.js";
import { CREDENTIAL_VARS, STORAGE_OVERRIDE, SUPPORTED_SERIES, claudeSeries, checkSetupVersion, claudeVersion, findOnPath, profileEnv, runInteractive } from "./claude.js";
import { NATIVE_PROVIDER_VARS, checkNativeEnvironment, inspectNativeAccount } from "./commands/switch.js";
import { RoamrError, UsageError, type Ctx } from "./context.js";
import type { Change } from "./changes.js";
import { LoginExitError, type ReuseItem, type RuntimeAdapter } from "./onboard-types.js";
import { line } from "./output.js";
import { listPath, ME, nameProblem, profileDir } from "./paths.js";
import { loadList, serializeList } from "./profiles.js";
import { endsMidLine, findRunning, findSessions, sessionTitle, transcriptCwd, type Copy } from "./sessions.js";
import { readOrNull, shQuote } from "./shell.js";
import { cmdLauncher, cmdPath } from "./windows.js";

function nativeClaude(ctx: Ctx): string | null {
  const path = findOnPath(ctx.env, "claude");
  if (path === null || realpathSync(path) !== join(ctx.home, ".local/share/cc-shim/claude")) return path;
  const installed = findOnPath({ PATH: join(ctx.home, ".local/bin") }, "claude");
  if (installed === null || realpathSync(installed) === realpathSync(path)) {
    throw new RoamrError("claude resolves to cc-shim; install native Claude Code before onboarding");
  }
  return installed;
}

function requireNative(ctx: Ctx): string {
  const executable = nativeClaude(ctx);
  if (executable === null) throw new RoamrError("install native Claude Code before onboarding");
  return executable;
}

function enroll(ctx: Ctx, name: string): Change[] {
  const list = loadList(ctx);
  if (list?.included.includes(name)) return [];
  const included = [...new Set([...(list?.included ?? []), name])];
  const excluded = list?.excluded.filter(other => other !== name) ?? [];
  const path = listPath(ctx);
  return [{ kind: "file", path, before: readOrNull(path), after: serializeList({ included, excluded }) }];
}

function isPrivateProfile(ctx: Ctx, name: string, source = false): boolean {
  const dir = profileDir(ctx, name);
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return true;
  if (!st.isDirectory()) return false;
  // Archived settings snapshots are inactive. Check other hidden entries without opening them.
  const hidden = readdirSync(dir).filter(entry => entry.startsWith(".") && !entry.startsWith(".settings.json.before-"));
  for (const entry of [...hidden, "projects", "history.jsonl", "file-history", ...(source ? [] : ["settings.json"])]) {
    const st = lstatSync(join(dir, entry), { throwIfNoEntry: false });
    if (st?.isSymbolicLink() || (st?.isFile() && st.nlink > 1)) return false;
  }
  return true;
}

function eligibleCopy(ctx: Ctx, copy: Copy, id: string, target: string): boolean {
  const project = basename(copy.projectDir);
  return !unsafeSessionPath(ctx, copy.profile, project, id) && !unsafeSessionPath(ctx, target, project, id) &&
    copy.size > 0 && !endsMidLine(copy) && transcriptCwd(copy.file) === ctx.cwd;
}

function sessionsReadable(version: string | undefined): boolean {
  return version === undefined || version === "" || claudeSeries(version) === "supported";
}

function sessionRefusal(name: string, found: string | undefined, saved: boolean): string {
  return `Copying a session needs Claude Code ${SUPPORTED_SERIES}; found ${found}. Run roamr init ${name} without --session.` +
    (saved ? " If a saved choice brings this back, run roamr undo first." : "");
}

async function reuse(ctx: Ctx, name: string, version?: string): Promise<ReuseItem[]> {
  // Session discovery reads Claude's session files and asks `ps` which are running.
  if (ctx.platform === "win32") return [];
  if (!isPrivateProfile(ctx, name) || !sessionsReadable(version)) return [];
  const profileNames = loadList(ctx)?.included ?? [];
  const existing = new Set(findSessions(ctx, [name]).map(s => s.id));
  const items: ReuseItem[] = [];
  for (const source of profileNames) {
    if (source === name || !isPrivateProfile(ctx, source, true)) continue;
    for (const session of findSessions(ctx, [source])) {
      if (existing.has(session.id) || !eligibleCopy(ctx, session.newest, session.id, name) || findRunning(ctx, profileNames, session.id)) continue;
      const title = (sessionTitle(session.newest) ?? "(untitled)").replace(/\p{C}/gu, " ").slice(0, 80);
      items.push({ source, cwd: ctx.cwd, flag: "session", value: session.id, label: `Copy once: ${title} (${session.id})` });
    }
  }
  return items;
}

function guard(name: string, variable: string, expansion: string): string {
  return `if [ -n "${expansion}" ]; then echo 'Unset ${variable} before starting claude-${name}.' >&2; exit 1; fi`;
}

function launcher(ctx: Ctx, name: string, blocked: string[], nativeVars: string[], headerGuard: string[]): string {
  if (ctx.platform === "win32") return claudeCmdLauncher(ctx.home, name, requireNative(ctx));
  return [
    "#!/bin/sh",
    ...blocked.map(variable => guard(name, variable, "${" + variable + "+set}")),
    ...nativeVars.map(variable => guard(name, variable, "${" + variable + "-}")),
    ...headerGuard,
    `export CLAUDE_CONFIG_DIR=${shQuote(profileDir(ctx, name))}`,
    `exec ${shQuote(requireNative(ctx))} "$@"`,
    "",
  ].join("\n");
}

/** The Windows launcher for a Claude profile: the same refusals as the sh launcher, then the native client. */
export function claudeCmdLauncher(home: string, name: string, native: string): string {
  const guards = [...CREDENTIAL_VARS, ...NATIVE_PROVIDER_VARS, "ANTHROPIC_CUSTOM_HEADERS"]
    .map(variable => ({ name: variable, message: `Unset ${variable} before starting claude-${name}.` }));
  return cmdLauncher(guards, "CLAUDE_CONFIG_DIR", cmdPath({ home }, win32.join(home, `.claude-${name}`)), `"${cmdPath({ home }, native)}"`);
}

const headerGuard = (name: string) => [guard(name, "ANTHROPIC_CUSTOM_HEADERS", "${ANTHROPIC_CUSTOM_HEADERS-}")];

/** Launcher templates written by earlier releases, kept byte-exact so setup can recognise and upgrade them. */
const LEGACY_NATIVE_VARS = ["ANTHROPIC_BASE_URL", "ANTHROPIC_PROFILE", "ANTHROPIC_FEDERATION_RULE_ID",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS"];
const LEGACY_HEADER_GUARD = [
  'if printf "%s\\n" "${ANTHROPIC_CUSTOM_HEADERS-}" | /usr/bin/grep -Eiq "^(authorization|proxy-authorization|x-api-key)[[:space:]]*:"; then',
  "  echo 'Remove authentication headers from ANTHROPIC_CUSTOM_HEADERS before starting Claude.' >&2; exit 1",
  "fi",
];
const LEGACY_CREDENTIAL_VARS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

// This build pair launched separate processes and data directories. Setup verifies the account after reopening.
const launchTested = new Set(["arm64/27.2.0/4.23118.1/2.1.322"]);

function desktopInstallation(version: string, explain?: (reason: string) => void) {
  return installedDesktop("/Applications/Claude.app", "Claude", version, launchTested, explain);
}

export function createClaudeAdapter(probe = desktopInstallation, open = openDesktop): RuntimeAdapter {
  const versions = new WeakMap<Ctx, string>();
  return {
    id: "claude",
    label: "Claude Code",
    async detect(ctx) {
      const native = nativeClaude(ctx);
      if (native === null) return null;
      const version = await claudeVersion(ctx, native);
      checkSetupVersion(ctx, version);
      versions.set(ctx, version);
      return version;
    },
    desktop: (ctx, explain) => probe(versions.get(ctx) ?? "", explain) !== null,
    desktopName: name => desktopName(name, "claude"),
    home: profileDir,
    launcher: (ctx, name) => launcher(ctx, name, CREDENTIAL_VARS, NATIVE_PROVIDER_VARS, headerGuard(name)),
    previousLaunchers: (ctx, name) => ctx.platform === "win32" ? [] : [
      launcher(ctx, name, [...LEGACY_CREDENTIAL_VARS, STORAGE_OVERRIDE], LEGACY_NATIVE_VARS, LEGACY_HEADER_GUARD),
      launcher(ctx, name, LEGACY_CREDENTIAL_VARS, LEGACY_NATIVE_VARS, LEGACY_HEADER_GUARD),
    ],
    validateName(name) {
      if (name.startsWith("-")) return "a new profile name cannot begin with a hyphen";
      return name === ME ? "'me' is the default Claude profile; choose another name" : nameProblem(name);
    },
    reuse: (ctx, name) => reuse(ctx, name, versions.get(ctx)),
    reuseUnavailable(ctx, name) {
      const found = versions.get(ctx);
      return sessionsReadable(found) ? undefined : sessionRefusal(name, found, false);
    },
    async plan(ctx, name, item, desktop, enrolled, previousDesktop = false, inherit) {
      const installation = desktop ? probe(versions.get(ctx) ?? "") : null;
      if (desktop && !installation) throw new UsageError("Claude Desktop launcher is unavailable for this installation");
      const surface = installation ? desktopPlan(ctx, name, profileDir(ctx, name), installation, previousDesktop, "claude") : null;
      checkNativeEnvironment(ctx);
      if (!isPrivateProfile(ctx, name)) throw new RoamrError(`cannot isolate '${name}': profile, credentials, settings or history use a shared link`);
      const native = requireNative(ctx);
      const details = ["Sign-in: native Claude Code login scoped to " + profileDir(ctx, name)];
      const instructions = profileSettingsChange(ctx, name, inherit?.choice ?? DEFAULT_INHERITANCE, inherit?.removeSync ?? false);
      details.push(instructions.detail);
      if (surface && installation) details.push(desktopVerification(surface.data, installation));
      if (surface) details.push(`Desktop launcher: ${surface.bundle}. Separate app data: ${surface.data}. Sign in and verify the workspace in Claude Desktop.`);
      let needsCarry = false;
      if (item !== null) {
        if (item.flag !== "session" || item.source === name) throw new UsageError("select one Claude session from a different enrolled profile");
        const found = versions.get(ctx);
        if (!sessionsReadable(found)) {
          throw new RoamrError(sessionRefusal(name, found, true));
        }
        const project = item.cwd ?? ctx.cwd;
        const hasCopy = findSessions({ ...ctx, cwd: project }, [name]).some(s => s.id === item.value);
        if (hasCopy && !enrolled) throw new RoamrError(`profile '${name}' already has session ${item.value}; use roamr carry to review the existing copy`);
        needsCarry = !hasCopy;
        if (needsCarry && project !== ctx.cwd) throw new RoamrError(`session ${item.value} is pending; rerun setup from ${project}`);
        if (needsCarry && !(await reuse(ctx, name)).some(choice => choice.source === item.source && choice.value === item.value)) {
          throw new RoamrError(`session ${item.value} in '${item.source}' is unavailable for carry in ${ctx.cwd}`);
        }
        details.push(needsCarry
          ? `${item.label} from ${item.source} into ${name}, including subagent transcripts and checkpoints. Future turns are separate. Resuming sends prior content under the destination account.`
          : `Session ${item.value} already exists in ${name}; preserve its copy.`);
      }
      return {
        changes: [...enroll(ctx, name), ...(instructions.change ? [instructions.change] : []), ...(surface?.changes ?? [])], details, retainedPaths: surface ? [surface.data] : [],
        async signedIn() {
          return (await inspectNativeAccount(ctx, native, name)).loggedIn;
        },
        async signIn() {
          let status = await inspectNativeAccount(ctx, native, name);
          if (!status.loggedIn) {
            if (!ctx.prompt) return false;
            const code = await runInteractive(ctx, native, profileEnv(ctx, name), ["auth", "login", "--claudeai"]);
            if (code !== 0) throw new LoginExitError("Claude", name, code);
            status = await inspectNativeAccount(ctx, native, name);
          }
          if (!status.loggedIn) return false;
          if (!status.email || /[\s\p{C}]/u.test(status.email)) throw new RoamrError(`native Claude did not report a usable account email for '${name}'`);
          if (ctx.mode !== "json") line(ctx, `Claude account for ${name}: ${status.email}`);
          if (surface && installation) return verifyDesktop(ctx, surface, installation, status.email, open);
          return true;
        },
        ...(item && needsCarry && {
          async finish() {
            if (!ctx.prompt) return false;
            if (!(await reuse(ctx, name)).some(choice => choice.source === item.source && choice.value === item.value)) {
              throw new RoamrError(`session ${item.value} changed during onboarding; inspect it before carrying`);
            }
            const launch = await prepareCarry(ctx, { profile: name, id: item.value, yes: false, from: item.source, claudeArgs: [] }, native, source => {
              if (!isPrivateProfile(ctx, name) || !isPrivateProfile(ctx, source.profile, true) ||
                  !eligibleCopy(ctx, source, item.value, name) || findSessions(ctx, [name]).some(s => s.id === item.value)) {
                throw new RoamrError(`session ${item.value} changed before transfer; review it again`);
              }
            });
            if (!launch) throw new RoamrError(`Claude carry for '${name}' cancelled; nothing launched`);
            return async () => {
              const code = await launch();
              if (code !== 0) throw new RoamrError(`Claude resumed session for '${name}' exited ${code}; verify the destination with claude-${name} --resume ${item.value}`, code);
            };
          },
        }),
      };
    },
  };
}

export const claudeAdapter = createClaudeAdapter();
