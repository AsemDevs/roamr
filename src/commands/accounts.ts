import { join } from "node:path";
import type { Ctx } from "../context.js";
import { line, paint, printJson } from "../output.js";
import { findProfileFolders, type SkippedEntry } from "../discovery.js";
import { claudeAdapter } from "../onboard-claude.js";
import { codexAdapter } from "../onboard-codex.js";
import { scanCustomPaths, type CustomPath, type ScanSkipped } from "../custom-paths.js";
import { ME, shortPath } from "../paths.js";
import { loadList } from "../profiles.js";
import { onboardingCommand } from "../shell.js";
import { enrolledAgentProfiles, managedProfileNames } from "./onboard.js";

interface Account {
  agent: string;
  name: string;
  command: string | null;
  desktop: string | null;
  excluded: boolean;
}

interface Discovered {
  agent: string;
  name: string;
  folder: string;
  /** The command that brings the profile under roamr, or null when there is none. */
  adopt: string | null;
  /** The folder is a symlink, which roamr does not adopt. */
  link: boolean;
  /** Another profile name for the same folder that takes precedence. */
  linkOf: string | null;
  /** Only on the excluded list, with no enrollment record. */
  excluded: boolean;
}

/** Profile folders on disk that roamr does not fully manage; reads folder names only. */
function discoveredProfiles(ctx: Ctx, legacy: ReturnType<typeof loadList>): { discovered: Discovered[]; skipped: Array<SkippedEntry & { agent: string }> } {
  const out: Discovered[] = [];
  const skippedAll: Array<SkippedEntry & { agent: string }> = [];
  const included = legacy?.included ?? [];
  for (const [agent, adapter] of [["claude", claudeAdapter], ["codex", codexAdapter]] as const) {
    const claude = agent === "claude";
    const excludedNames = new Set(claude ? legacy?.excluded ?? [] : []);
    const recorded = new Set(enrolledAgentProfiles(ctx).filter(p => p.agent === agent).map(p => p.name));
    const shown = new Set([...recorded, ...(claude ? included : [])]);
    const { found, skipped } = findProfileFolders(ctx.home, agent, name => adapter.validateName(name), managedProfileNames(ctx, agent));
    skippedAll.push(...skipped.map(s => ({ agent, ...s })));
    for (const { name, dir, isLink, linkOf } of found) {
      if (shown.has(name)) continue;
      const excluded = excludedNames.has(name);
      let adopt: string | null = null;
      if (!isLink && linkOf === null) {
        if (excluded) adopt = ctx.platform === "win32" ? null : includeCommand(included, name);
        else if (name !== ME) adopt = claude ? `roamr init ${name}` : `roamr init ${name} --codex`;
        else if (claude && ctx.platform !== "win32") adopt = includeCommand(included, ME);
      }
      out.push({ agent, name, folder: dir, adopt, link: isLink, linkOf, excluded });
    }
  }
  return { discovered: out.sort((a, b) => a.agent.localeCompare(b.agent) || a.name.localeCompare(b.name)), skipped: skippedAll };
}

/** The `roamr init --profiles` command that adds a profile to the current list. */
export function includeCommand(included: readonly string[], name: string): string {
  return `roamr init --profiles ${[...included, name].join(",")}`;
}

/** Lists configured accounts without querying provider login state; `scan` adds profiles set up at custom paths. */
export function accountsList(ctx: Ctx, scan = false): number {
  const legacy = loadList(ctx);
  const accounts: Account[] = enrolledAgentProfiles(ctx)
    .map(p => ({ ...p, excluded: p.agent === "claude" && (legacy?.excluded.includes(p.name) ?? false) }));
  const recordedClaude = new Set(accounts.filter(p => p.agent === "claude").map(p => p.name));
  for (const name of legacy?.included ?? []) {
    if (recordedClaude.has(name)) continue;
    let command = null;
    if (name === ME) command = "claude";
    else if (onboardingCommand(ctx, "claude", name).alias) command = "claude-" + name;
    accounts.push({ agent: "claude", name, command, desktop: null, excluded: false });
  }
  accounts.sort((a, b) => a.agent.localeCompare(b.agent) || a.name.localeCompare(b.name));
  const { discovered, skipped } = discoveredProfiles(ctx, legacy);
  const scanned = scan ? scanCustomPaths(ctx) : null;
  if (ctx.mode === "json") {
    printJson(ctx, scanned === null ? { accounts, discovered, skipped } : { accounts, discovered, skipped, custom: scanned.custom, customSkipped: scanned.skipped });
  } else {
    if (!accounts.length) line(ctx, "No configured accounts. Run roamr init to add one.");
    else printAccounts(ctx, accounts, legacy);
    if (discovered.length) printDiscovered(ctx, discovered);
    for (const s of skipped) line(ctx, paint(ctx, "dim", `skipped ${shortPath(ctx, join(ctx.home, s.entry))}: ${s.reason}`));
    if (scanned !== null) printCustom(ctx, scanned.custom, scanned.skipped);
  }
  return 0;
}

function printCustom(ctx: Ctx, custom: readonly CustomPath[], skipped: readonly ScanSkipped[]): void {
  line(ctx, "");
  line(ctx, paint(ctx, "bold", "Custom paths (--scan; reported only, roamr cannot manage these yet)"));
  const note = (c: CustomPath): string => {
    const status = c.status === "same-folder" ? `same folder as ${c.sameAs ?? "?"}` : c.status;
    return c.reason === null ? status : `${status}: ${c.reason}`;
  };
  const source = (c: CustomPath): string => {
    const at = c.source.lastIndexOf(":");
    return shortPath(ctx, c.source.slice(0, at)) + c.source.slice(at);
  };
  const rows = custom.map(c => [c.agent, c.command ?? "—", c.folder === null ? "—" : shortPath(ctx, c.folder), source(c), note(c)]);
  if (!rows.length) line(ctx, "None found.");
  const widths = [0, 1, 2, 3].map(i => Math.max(...rows.map(row => row[i]?.length ?? 0)));
  for (const row of rows) line(ctx, row.map((cell, i) => i < 4 ? cell.padEnd(widths[i] ?? 0) : cell).join("  ").trimEnd());
  line(ctx, paint(ctx, "dim", "Read: PATH files named claude* or codex*, and alias lines in your shell's startup files."));
  line(ctx, paint(ctx, "dim", "Not read: shell functions, conditionals, sourced files, per-directory tools."));
  for (const s of skipped) line(ctx, paint(ctx, "dim", s.path === null ? `skipped: ${s.reason}` : `skipped ${shortPath(ctx, s.path)}: ${s.reason}`));
}

function printDiscovered(ctx: Ctx, discovered: readonly Discovered[]): void {
  line(ctx, "");
  line(ctx, paint(ctx, "bold", "Found on disk, not managed by roamr"));
  const note = (d: Discovered): string => {
    if (d.linkOf !== null) return `${d.link ? "link to" : "same folder as"} ${d.linkOf}, not adoptable yet`;
    if (d.link) return "link, not adoptable yet";
    if (d.adopt === null) return "not adoptable yet";
    return d.excluded ? `excluded; include it with: ${d.adopt}` : d.adopt;
  };
  const rows = discovered.map(d => [d.agent, d.name, shortPath(ctx, d.folder), note(d)]);
  const widths = [0, 1, 2].map(i => Math.max(...rows.map(row => row[i]?.length ?? 0)));
  for (const row of rows) line(ctx, row.map((cell, i) => i < 3 ? cell.padEnd(widths[i] ?? 0) : cell).join("  ").trimEnd());
}

function printAccounts(ctx: Ctx, accounts: readonly Account[], legacy: ReturnType<typeof loadList>): void {
  const anyExcluded = accounts.some(a => a.excluded);
  const header = ["Agent", "Profile", "CLI", "Desktop launcher", ...(anyExcluded ? ["Note"] : [])];
  const table = [header,
    ...accounts.map(a => [a.agent, a.name, a.command ?? "—", a.desktop ?? "—", ...(anyExcluded ? [a.excluded ? "excluded" : "—"] : [])])];
  const widths = header.map((_, i) => Math.max(...table.map(row => row[i]?.length ?? 0)));
  for (const [index, row] of table.entries()) {
    const text = row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ").trimEnd();
    line(ctx, index === 0 ? paint(ctx, "bold", text) : text);
  }
  for (const a of accounts.filter(a => a.excluded)) {
    line(ctx, paint(ctx, "dim", `${a.name} is excluded, so switch, carry and --from skip it. Add it with: ${includeCommand(legacy?.included ?? [], a.name)}`));
  }
}
