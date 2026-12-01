import { execFile, execFileSync } from "node:child_process";
import { constants, accessSync, lstatSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { writeAtomic, type Change } from "./changes.js";
import { errorCode, errorMessage, RoamrError, type Ctx } from "./context.js";
import { shQuote } from "./shell.js";

export interface DesktopInstallation {
  executable: string;
  qualification: string;
}


export async function openDesktop(bundle: string, ctx: Ctx): Promise<void> {
  await promisify(execFile)("/usr/bin/open", [bundle], { env: ctx.env, timeout: 10_000 });
}

export function desktopName(name: string, runtime: "codex" | "claude" = "codex"): string {
  const product = runtime === "claude" ? "Claude " : "Codex ";
  return product + name.charAt(0).toUpperCase() + name.slice(1);
}

export function installedDesktop(app: string, binary: string, cliVersion: string, builds: ReadonlySet<string>, explain?: (reason: string) => void): DesktopInstallation | null {
  if (process.platform !== "darwin") {
    explain?.("Desktop launchers require macOS.");
    return null;
  }
  const executable = join(app, "Contents", "MacOS", binary);
  if (!lstatSync(executable, { throwIfNoEntry: false })?.isFile()) {
    explain?.(`Desktop app missing at ${app}.`);
    return null;
  }
  try {
    accessSync(executable, constants.X_OK);
  } catch (error) {
    explain?.(`Cannot run ${executable}: ${errorMessage(error)}`);
    return null;
  }
  let version: string;
  try {
    version = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleVersion", "raw", join(app, "Contents/Info.plist")], { encoding: "utf8", timeout: 5000 }).trim();
  } catch (error) {
    explain?.(`Cannot read the desktop build from ${app}: ${errorMessage(error)}`);
    return null;
  }
  const qualification = [process.arch, release(), version, cliVersion].join("/");
  if (builds.has(qualification)) return { executable, qualification };
  explain?.(`Build ${version}, CLI ${cliVersion}, Darwin ${release()} (${process.arch}): verify on this Mac.`);
  return { executable, qualification };
}

function verificationPath(data: string): string {
  return join(data, ".roamr-desktop-verification.json");
}

export function desktopVerification(data: string, native: DesktopInstallation): string {
  const path = verificationPath(data);
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return "Desktop verification pending on this Mac.";
  if (!file.isFile() || file.nlink !== 1) throw new RoamrError(`unexpected desktop verification record at ${path}`);
  let record: unknown;
  try {
    record = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new RoamrError(`cannot read desktop verification record at ${path}: ${errorMessage(error)}`);
  }
  if (!record || typeof record !== "object" || !("qualification" in record) || typeof record.qualification !== "string") {
    throw new RoamrError(`invalid desktop verification record at ${path}`);
  }
  return record.qualification === native.qualification ? "This desktop build was verified on this Mac for this profile."
    : "Desktop build changed since the last local verification.";
}

/** Records the operator's desktop check for this profile and installed build. */
export async function verifyDesktop(ctx: Ctx, surface: { bundle: string; data: string }, native: DesktopInstallation,
  email: string, open: typeof openDesktop): Promise<true | "desktop-pending"> {
  const receipt = verificationPath(surface.data);
  if (!ctx.prompt) return "desktop-pending";
  try {
    unlinkSync(receipt);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  try {
    await open(surface.bundle, ctx);
  } catch (error) {
    ctx.stderr.write(`Could not open ${surface.bundle}: ${errorMessage(error)}\n`);
    return "desktop-pending";
  }
  ctx.prompt.note(`Confirm the account and workspace. Quit only this profile when its work is idle and reopen ${surface.bundle}. If another account is open, check that it still shows its own workspace.`, "Verify on this Mac");
  if (!await ctx.prompt.confirm(`After reopening, does this desktop window show ${email} and the intended workspace?`, false)) return "desktop-pending";
  writeAtomic(receipt, JSON.stringify({ qualification: native.qualification, confirmedAt: new Date(ctx.now()).toISOString() }) + "\n", 0o600);
  return true;
}

function ensureDirectory(path: string, changes: Change[]): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) changes.push({ kind: "mkdir", path });
  else if (!stat.isDirectory()) throw new RoamrError(`desktop setup requires a directory at ${path}; a conflicting file or link exists`);
}

export function desktopPlan(ctx: Ctx, name: string, home: string, native: DesktopInstallation, previousDesktop: boolean, runtime: "codex" | "claude" = "codex") {
  const display = desktopName(name, runtime);
  const apps = join(ctx.home, "Applications");
  const bundle = join(apps, display + ".app");
  const contents = join(bundle, "Contents");
  const macOS = join(contents, "MacOS");
  const library = join(ctx.home, "Library");
  const support = join(library, "Application Support");
  const data = join(support, runtime === "claude" ? "Roamr-Claude-" + name : "ChatGPT-" + display.slice(6));
  const changes: Change[] = [];
  for (const path of [apps, bundle, contents, macOS, library, support, data]) ensureDirectory(path, changes);
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>launch</string>
<key>CFBundleIdentifier</key><string>local.roamr.${runtime}.${Buffer.from(name).toString("hex")}</string>
<key>CFBundleName</key><string>${display}</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
`;
  const profileEnv = runtime === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const guard = runtime === "claude" ? 'if [ "${CLAUDE_SECURESTORAGE_CONFIG_DIR+x}" ]; then echo "Unset CLAUDE_SECURESTORAGE_CONFIG_DIR before launching Claude." >&2; exit 1; fi\n' : "";
  const launcher = `#!/bin/sh\n${guard}export ${profileEnv}=${shQuote(home)}\nexec ${shQuote(native.executable)} --user-data-dir=${shQuote(data)} "$@"\n`;
  const bundleExists = lstatSync(bundle, { throwIfNoEntry: false }) !== undefined;
  for (const [dir, allowed] of [[bundle, ["Contents"]], [contents, ["Info.plist", "MacOS"]], [macOS, ["launch"]]] as const) {
    if (lstatSync(dir, { throwIfNoEntry: false }) && readdirSync(dir).some(entry => !allowed.some(a => a === entry))) {
      throw new RoamrError(`desktop launcher ${bundle} contains unmanaged files; choose another profile name`);
    }
  }
  for (const file of [{ path: join(contents, "Info.plist"), text: plist, mode: 0o644 }, { path: join(macOS, "launch"), text: launcher, mode: 0o755 }]) {
    const stat = lstatSync(file.path, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile() || stat.nlink !== 1 || readFileSync(file.path, "utf8") !== file.text || (file.mode === 0o755 && !(stat.mode & 0o111))) throw new RoamrError(`desktop launcher conflict at ${file.path}`);
    } else {
      if (bundleExists && !previousDesktop) throw new RoamrError(`existing desktop bundle at ${bundle} does not match this setup`);
      changes.push({ kind: "file", path: file.path, before: null, after: file.text, mode: file.mode });
    }
  }
  if (!previousDesktop && !bundleExists && lstatSync(data, { throwIfNoEntry: false }) && readdirSync(data).length) {
    throw new RoamrError(`existing desktop data at ${data} has no matching profile launcher; choose another profile name`);
  }
  return { changes, bundle, data };
}
